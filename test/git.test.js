import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  askForMessage,
  commitAndPush,
  commitWebUrl,
  diffTrees,
  MAX_EDIT_BYTES,
  MAX_FILE_DIFF_BYTES,
  parseRemote,
  publicGitError,
  readFileForEdit,
  readRepo,
  revertPaths,
  sanitizeGitError,
  snapshotTree,
  switchBranch,
  writeFileEdit,
} from '../src/git.js';
import { applyHunkEdit } from '../widget/diff.js';
import { configureFakeSsh } from './git-ssh-fixture.js';

const fake = { command: process.execPath, args: [path.join(import.meta.dirname, 'fake-agent.js')] };
let dir, cwd, bare, run;
const put = (name, text) => writeFileSync(path.join(cwd, name), text);
const hook = (name, script) => {
  mkdirSync(path.join(dir, 'hooks'), { recursive: true });
  writeFileSync(path.join(dir, 'hooks', name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
};
const onRemote = (branch = 'main') => execFileSync('git', ['rev-parse', branch], { cwd: bare, encoding: 'utf8', stdio: 'pipe' }).trim();
const assertNoLeak = (text, ...secrets) => {
  for (const s of [dir, bare, cwd, ...secrets]) assert.equal(text.includes(s), false, `"${s}" in: ${text}`);
};
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'screensquire-git-'));
  bare = path.join(dir, 'bare.git');
  cwd = path.join(dir, 'work');
  execFileSync('git', ['init', '-q', '--bare', bare]);
  execFileSync('git', ['init', '-q', '-b', 'main', cwd]);
  run = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  run('config', 'user.name', 'T');
  run('config', 'user.email', 't@example.com');
  run('config', 'commit.gpgsign', 'false');
  put('a.txt', 'one\n');
  put('b.txt', 'one\n');
  run('add', '.');
  run('commit', '-qm', 'First');
  run('remote', 'add', 'origin', bare);
  run('config', 'core.hooksPath', path.join(dir, 'hooks'));
});

test('only the chosen files are committed, and an empty message is written by the agent', async () => {
  put('a.txt', 'two\n');
  put('b.txt', 'staged\n');
  run('add', 'b.txt');
  put('new [1].txt', 'x');
  rmSync(path.join(cwd, 'a.txt'));
  put('.env', 'KEY=1');
  const repo = await readRepo(cwd);
  assert.deepEqual([repo.remote, repo.provider, repo.providerLabel, repo.remoteLabel, repo.github], ['origin', null, null, null, null]);
  assert.deepEqual(repo.files.filter((f) => f.risky).map((f) => f.path), ['.env']);
  let asked;
  const r = await commitAndPush(cwd, { paths: ['a.txt', 'new [1].txt'], writeMessage: (c) => ((asked = c), askForMessage(fake, cwd, 'big', c)) });
  assert.match(asked.diff, /new \[1\]\.txt/);
  assert.doesNotMatch(asked.diff, /b\.txt/);
  assert.equal(run('log', '-1', '--format=%s'), 'Add the thing');
  assert.equal(run('show', '--name-status', '--format=', 'HEAD'), 'D\ta.txt\nA\tnew [1].txt');
  assert.equal(run('diff', '--cached', '--name-only'), 'b.txt'); // still staged
  assert.equal(r.pushError, undefined);
  assert.equal(run('ls-remote', 'origin', 'refs/heads/main').split('\t')[0], r.sha);
  assert.equal((await readRepo(cwd)).ahead, 0);
  assert.deepEqual([r.committed, r.pushed, r.url], [true, true, null]);
});

test('a failed message or commit changes nothing', async () => {
  put('new.txt', 'x');
  const before = run('status', '--porcelain');
  await assert.rejects(commitAndPush(cwd, { paths: ['new.txt'], writeMessage: () => askForMessage({ command: 'no-such-agent', args: [] }, cwd, null, {}) }), /nothing was committed/);
  run('config', 'user.useConfigOnly', 'true');
  run('config', 'commit.gpgsign', 'true');
  run('config', 'gpg.program', 'false');
  await assert.rejects(commitAndPush(cwd, { paths: ['new.txt'], message: 'x' }));
  await assert.rejects(commitAndPush(cwd, { paths: ['../outside'], message: 'x' }), /no longer has changes/);
  assert.equal(run('status', '--porcelain'), before);
});

test('a rejected push keeps the commit, which can be pushed later', async () => {
  run('push', '-q', '-u', 'origin', 'main');
  run('commit', '-q', '--allow-empty', '-m', 'Theirs');
  run('push', '-q');
  run('reset', '-q', '--hard', 'HEAD~1');
  put('a.txt', 'mine\n');
  const r = await commitAndPush(cwd, { paths: ['a.txt'], message: 'Mine' });
  assert.match(r.pushError, /rejected/);
  assert.match(r.pushError, /<remote>/);
  assert.deepEqual([r.committed, r.pushed, r.url], [true, false, null]);
  assertNoLeak(r.pushError);
  assert.equal((await readRepo(cwd)).ahead, 1);
  run('pull', '-q', '--rebase');
  assert.equal((await commitAndPush(cwd, {})).pushError, undefined);
  assert.equal(run('ls-remote', 'origin', 'refs/heads/main').split('\t')[0], run('rev-parse', 'HEAD'));
});

test('branches are created, switched and protected', async () => {
  put('a.txt', 'two\n');
  assert.equal(await switchBranch(cwd, 'feature', true), 1);
  run('commit', '-qam', 'Second');
  put('a.txt', 'three\n');
  await assert.rejects(switchBranch(cwd, 'main'), /overwritten/);
  assert.equal(run('branch', '--show-current'), 'feature');
  await assert.rejects(switchBranch(cwd, '-f', true), /not a valid/);
  run('worktree', 'add', '-q', path.join(cwd, '../other'), 'main');
  assert.equal((await readRepo(cwd)).branches.find((b) => b.name === 'main').usedIn, 'other');
  await assert.rejects(switchBranch(cwd, 'main'), /folder other/);
});

const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

test('remotes of known providers are recognized, and link to the commit', () => {
  const gh = `https://github.com/me/app/commit/${SHA}`;
  const nested = `https://gitlab.com/org/platform/web/app/-/commit/${SHA}`;
  const azure = `https://dev.azure.com/org/My%20Proj/_git/app/commit/${SHA}`;
  const cases = [
    ['https://github.com/me/app.git', 'github', 'GitHub', 'github.com/me/app', gh],
    ['https://github.com/me/app/', 'github', 'GitHub', 'github.com/me/app', gh],
    ['git@github.com:me/app.git', 'github', 'GitHub', 'github.com/me/app', gh],
    ['github.com:me/app.git', 'github', 'GitHub', 'github.com/me/app', gh],
    ['ssh://git@ssh.github.com:443/me/app.git', 'github', 'GitHub', 'github.com/me/app', gh],
    ['HTTPS://GitHub.COM/Me/App', 'github', 'GitHub', 'github.com/Me/App', `https://github.com/Me/App/commit/${SHA}`],
    ['https://user:ghp_secret@github.com/me/app.git', 'github', 'GitHub', 'github.com/me/app', gh],
    ['https://gitlab.com/team/app.git', 'gitlab', 'GitLab', 'gitlab.com/team/app', `https://gitlab.com/team/app/-/commit/${SHA}`],
    ['git@gitlab.com:org/platform/web/app.git', 'gitlab', 'GitLab', 'gitlab.com/org/platform/web/app', nested],
    ['ssh://git@altssh.gitlab.com:443/org/sub/app.git', 'gitlab', 'GitLab', 'gitlab.com/org/sub/app', `https://gitlab.com/org/sub/app/-/commit/${SHA}`],
    ['https://bitbucket.org/ws/app.git', 'bitbucket', 'Bitbucket', 'bitbucket.org/ws/app', `https://bitbucket.org/ws/app/commits/${SHA}`],
    ['ssh://git@altssh.bitbucket.org:443/ws/app.git', 'bitbucket', 'Bitbucket', 'bitbucket.org/ws/app', `https://bitbucket.org/ws/app/commits/${SHA}`],
    ['https://codeberg.org/me/app.git', 'codeberg', 'Codeberg', 'codeberg.org/me/app', `https://codeberg.org/me/app/commit/${SHA}`],
    ['git@codeberg.org:me/app.git', 'codeberg', 'Codeberg', 'codeberg.org/me/app', `https://codeberg.org/me/app/commit/${SHA}`],
    ['https://dev.azure.com/org/My%20Proj/_git/app', 'azure', 'Azure DevOps', 'dev.azure.com/org/My Proj/app', azure],
    ['git@ssh.dev.azure.com:v3/org/My%20Proj/app', 'azure', 'Azure DevOps', 'dev.azure.com/org/My Proj/app', azure],
    ['https://org@dev.azure.com/org/proj/_git/app.git', 'azure', 'Azure DevOps', 'dev.azure.com/org/proj/app', `https://dev.azure.com/org/proj/_git/app/commit/${SHA}`],
    ['ssh://git@ssh.dev.azure.com:22/v3/org/proj/app', 'azure', 'Azure DevOps', 'dev.azure.com/org/proj/app', `https://dev.azure.com/org/proj/_git/app/commit/${SHA}`],
  ];
  for (const [url, provider, providerLabel, remoteLabel, link] of cases) {
    const r = parseRemote(url);
    assert.deepEqual([r?.provider, r?.providerLabel, r?.remoteLabel], [provider, providerLabel, remoteLabel], url);
    assert.equal(r.github, provider === 'github' ? remoteLabel.replace('github.com/', '') : null, url);
    assert.equal(commitWebUrl(r, SHA), link, url);
    assert.doesNotMatch(JSON.stringify(r), /ghp_secret|user|git@/, url);
  }
});

test('other servers are generic and get no link, and anything unsafe is not a remote', () => {
  const generic = {
    'git@git.company.com:team/app.git': 'git.company.com/team/app',
    'https://bob:hunter22@git.corp.local:8443/team/app.git': 'git.corp.local/team/app',
    'git@my-alias:team/app.git': 'my-alias/team/app',
    'http://localhost:3000/me/app.git': 'localhost/me/app',
    'https://myorg.visualstudio.com/proj/_git/app': 'myorg.visualstudio.com/proj/_git/app',
    'myorg@vs-ssh.visualstudio.com:v3/myorg/proj/app': 'vs-ssh.visualstudio.com/v3/myorg/proj/app',
    'https://github.com.evil.com/me/app.git': 'github.com.evil.com/me/app',
    'https://evil.com/github.com/me/app.git': 'evil.com/github.com/me/app',
    'https://github.com/me/app/extra': 'github.com/me/app/extra',
    'https://gitlab.com/team/app/-/tree/main': 'gitlab.com/team/app/-/tree/main',
  };
  for (const [url, label] of Object.entries(generic)) {
    const r = parseRemote(url);
    assert.deepEqual([r?.provider, r?.providerLabel, r?.github, r?.remoteLabel], ['generic', null, null, label], url);
    assert.equal(commitWebUrl(r, SHA), null, url);
  }
  assert.equal(parseRemote(`https://git.corp.local/${'a'.repeat(300)}`).remoteLabel.length, 120);

  for (const url of [
    '', '   ', null, undefined, '/tmp/bare.git', '/tmp/github.com/me/app.git', 'file:///tmp/app.git', './bare.git', '../bare.git', '~/app.git', 'bare',
    'C:\\repos\\app.git', 'C:/repos/app.git', 'javascript:alert(1)', 'data:text/html,x', 'ftp://github.com/me/app', 'ext::sh -c id', 'ext::sh', 'fd::7',
    'https://github.com/me/app?x=1', 'https://github.com/me/app#x', 'https://github.com/me/app)evil', 'https://github.com/me/%2e%2e%2fapp',
    'https://github.com/me/app%0Aevil', 'https://github.com/me//app', 'https://github.com/me/.git', 'https://github.com\\@evil.com/me/app', 'https://github.com',
    'git@ssh.dev.azure.com:v3/org/My%2GProj/app', 'git@-host:me/app', 'git@a..b:me/app', `https://github.com/me/${'a'.repeat(2100)}`,
  ]) assert.equal(parseRemote(url), null, String(url));

  const known = parseRemote('https://github.com/me/app');
  for (const sha of ['', 'abc', 'main', `${SHA})`, null, 1234567]) assert.equal(commitWebUrl(known, sha), null);
  assert.equal(commitWebUrl(null, SHA), null);
  assert.equal(commitWebUrl({ provider: 'azure', host: 'dev.azure.com', segments: ['org', 'only'] }, SHA), null);
  assert.equal(commitWebUrl({ provider: 'azure', host: 'dev.azure.com' }, SHA), null);
});

test('credentials are removed from errors, in URLs and on their own', () => {
  const clean = (text, ...remoteUrls) => publicGitError(text, { remoteUrls, homeDir: null });
  assert.equal(clean('to https://alice:p@ss@host/repo.git failed'), 'to https://***@host/repo.git failed');
  assert.equal(clean('HTTPS://User:SecRet@Host/org/repo.git'), 'HTTPS://***@Host/org/repo.git');

  const dummy = clean("unexpected exit: ghp_token987654 at 'https://ghp_token987654:x@github.com/me/app.git'", 'https://ghp_token987654:x@github.com/me/app.git');
  assert.equal(dummy, "unexpected exit: *** at 'https://***@github.com/me/app.git'");
  for (const [token, suffix] of [['ghp_token987654', ''], ['longsecrettoken12345', ''], ['longsecrettoken12345', ':x-oauth-basic']]) {
    const url = `https://${token}${suffix}@host/repo.git`;
    assert.equal(clean(`${url} refused ${token}.`, url), 'https://***@host/repo.git refused ***.');
  }
  assert.equal(clean('denied for p%40ss-word and p@ss-word', 'https://bob:p%40ss-word@host/x'), 'denied for *** and ***');

  const plain = 'commit message for some organization file';
  for (const url of ['https://me@bitbucket.org/ws/app.git', 'https://org@dev.azure.com/org/proj/_git/app', 'https://@host/x']) {
    assert.equal(clean(`${plain} ${url}`, url), `${plain} ${url.replace(/\/\/[^@]*@/, '//***@')}`);
  }
  assert.equal(clean('git@github.com: Permission denied', 'git@github.com:me/app.git'), 'git@github.com: Permission denied');

  // Cutting first would leave the end of the password without the "https://" that gives it away.
  const secret = 'straddling-secret-value';
  const rawMessage = `${'x'.repeat(2100)} https://alice:${secret}@host/repo.git `.padEnd(2100 + 1530, 'y');
  const message = rawMessage.slice(-1500);
  assert.match(message, /^[a-z-]+@host/);
  const cut = publicGitError(Object.assign(new Error(message), { rawMessage }), { homeDir: null });
  assert.ok(cut.length <= 1500);
  assert.doesNotMatch(cut, /value|secret/);
});

test('local paths are removed from errors, but only whole ones', () => {
  const clean = (text, context) => publicGitError(text, { homeDir: null, ...context });
  for (const text of ['https://github.com/me/app.git', 'git@host:/app', '/application', '/app-2', '/app.git']) assert.equal(clean(text, { root: '/app' }), text);
  assert.equal(clean("'/app/.git/index.lock'", { root: '/app' }), "'<project>/.git/index.lock'");

  const root = '/srv/work/app';
  for (const [text, expected] of [
    ['file:///srv/work/app/scripts/check.js:3:9', '<project>/scripts/check.js:3:9'],
    ['`/srv/work/app`', '`<project>`'],
    ['/srv/work/app|cat', '<project>|cat'],
    ['/srv/work/app>', '<project>>'],
    ['in /srv/work/app.', 'in <project>.'],
    ['PATH=/usr/bin:/srv/work/app/bin', 'PATH=/usr/bin:<project>/bin'],
  ]) assert.equal(clean(text, { root }), expected);
  assert.equal(clean('file:///srv/my%20app/x.js', { root: '/srv/my app' }), '<project>/x.js');
  assert.equal(clean('a / b /etc', { root: '/', homeDir: '/' }), 'a / b /etc');

  assert.equal(clean('Done. See /srv/work/app/x', { root, remoteUrls: ['.'] }), 'Done. See <remote>/x');
  assert.equal(clean("'../bare.git' or /srv/work/bare.git", { root, remoteUrls: ['../bare.git'] }), "'<remote>' or <remote>");
  assert.equal(clean('/srv/app /srv/app.git /srv/app/.git', { root, remoteUrls: ['/srv/app'] }), '<remote> <remote> <remote>');
  assert.equal(clean('file:///srv/r.git and /srv/r.git', { root, remoteUrls: ['file:///srv/r.git'] }), '<remote> and <remote>');

  const worktree = { root: '/srv/wt', gitDir: '/srv/main/.git/worktrees/wt', gitCommonDir: '/srv/main/.git' };
  assert.equal(clean('/srv/wt/a /srv/main/.git/worktrees/wt/index.lock /srv/main/.git/config /srv/main/b', worktree),
    '<project>/a <project>/index.lock <project>/config <project>/b');
  assert.equal(publicGitError('/home/me/app/x /home/me/r.git /home/me/.netrc', { root: '/home/me/app', remoteUrls: ['/home/me/r.git'], homeDir: '/home/me' }),
    '<project>/x <remote> <home>/.netrc');

  // A remote that is gone is still known by the real path of its folder.
  mkdirSync(path.join(dir, 'real'));
  symlinkSync(path.join(dir, 'real'), path.join(dir, 'link'));
  const gone = path.join(dir, 'link/gone.git');
  assert.equal(clean(`${path.join(dir, 'real/gone.git')} ${gone}`, { root, remoteUrls: [gone] }), '<remote> <remote>');
});

test('errors are cleaned relative to the repository, also from a subfolder', async () => {
  mkdirSync(path.join(cwd, 'packages/web'), { recursive: true });
  const sibling = path.join(dir, 'other/.git');
  const text = await sanitizeGitError(path.join(cwd, 'packages/web'), new Error(`${cwd}/a.txt ${cwd}/.git/index.lock ${bare} ${sibling}`));
  assert.equal(text, `<project>/a.txt <project>/index.lock <remote> ${sibling}`);

  // A valueless boolean remote key in .git/config has no newline in `git config --null` output and must be ignored.
  writeFileSync(path.join(cwd, '.git/config'), `${readFileSync(path.join(cwd, '.git/config'), 'utf8')}\n[remote "broken"]\n\turl\n`);
  assert.equal(await sanitizeGitError(cwd, new Error(`bad config key ${cwd}/remote.broken.url`)), 'bad config key <project>/remote.broken.url');
});

test('a push to a folder that is gone fails without naming it', async () => {
  put('a.txt', 'two\n');
  rmSync(bare, { recursive: true });
  const r = await commitAndPush(cwd, { paths: ['a.txt'], message: 'Two' });
  assert.deepEqual([r.committed, r.pushed, r.url], [true, false, null]);
  assert.match(r.pushError, /<remote>/);
  assertNoLeak(r.pushError);
});

test('a locked index in a linked worktree does not reveal either folder', async () => {
  const tree = path.join(dir, 'linked');
  run('worktree', 'add', '-q', '-b', 'side', tree);
  const gitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: tree, encoding: 'utf8' }).trim();
  writeFileSync(path.join(gitDir, 'index.lock'), '');
  writeFileSync(path.join(tree, 'a.txt'), 'two\n');
  await assert.rejects(commitAndPush(tree, { paths: ['a.txt'], message: 'x' }), (err) => {
    assert.match(err.message, /<project>\S*index\.lock/);
    assertNoLeak(err.message, tree);
    return true;
  });
});

test('what hooks print is cleaned too', async () => {
  put('a.txt', 'two\n');
  hook('pre-commit', `echo "at ${pathToFileURL(cwd).href}/scripts/check.js:3:9" >&2\nexit 1`);
  await assert.rejects(commitAndPush(cwd, { paths: ['a.txt'], message: 'x' }), (err) => {
    assert.match(err.message, /at <project>\/scripts\/check\.js:3:9/);
    assertNoLeak(err.message);
    return true;
  });
  rmSync(path.join(dir, 'hooks/pre-commit'));
  hook('pre-push', `echo "https://alice:hook-p@ss-secret@gitlab.example/team/app.git ${bare}" >&2\nexit 1`);
  const r = await commitAndPush(cwd, { paths: ['a.txt'], message: 'x' });
  assert.deepEqual([r.committed, r.pushed, r.url], [true, false, null]);
  assert.match(r.pushError, /https:\/\/\*\*\*@gitlab\.example\/team\/app\.git <remote>/);
  assertNoLeak(r.pushError, 'hook-p@ss-secret', 'p@ss', 'ss-secret');
});

test('the password of an unreachable remote is not repeated', async () => {
  run('remote', 'set-url', 'origin', 'https://user:supersecret@127.0.0.1:1/me/app.git');
  put('a.txt', 'two\n');
  const r = await commitAndPush(cwd, { paths: ['a.txt'], message: 'x' });
  assert.deepEqual([r.provider, r.remoteLabel, r.pushed, r.url], ['generic', '127.0.0.1/me/app', false, null]);
  assert.ok(r.pushError);
  assertNoLeak(r.pushError, 'supersecret');
});

test('a repository without a remote takes commits only', async () => {
  run('remote', 'remove', 'origin');
  put('a.txt', 'two\n');
  put('b.txt', 'staged\n');
  run('add', 'b.txt');
  await assert.rejects(commitAndPush(cwd, { paths: ['a.txt'], message: 'x', push: true }), /no git remote/);
  await assert.rejects(commitAndPush(cwd, { paths: ['a.txt'], message: 'x', push: 'yes' }), /Invalid push option/);
  await assert.rejects(commitAndPush(cwd), /at least one file/);
  const r = await commitAndPush(cwd, { paths: ['a.txt'], message: 'Two' });
  assert.deepEqual([r.committed, r.pushed, r.remote, r.url, r.pushError], [true, false, null, null, undefined]);
  assert.equal(r.sha, run('rev-parse', 'HEAD'));
  assert.equal(run('show', '--name-only', '--format=', 'HEAD'), 'a.txt');
  assert.equal(run('diff', '--cached', '--name-only'), 'b.txt');
  await assert.rejects(commitAndPush(tmpdir(), { paths: ['a.txt'], message: 'x' }), /not in a git repository/);
});

test('the first commit of a repository leaves other staged files alone, and a failed one changes nothing', async () => {
  cwd = path.join(dir, 'fresh');
  execFileSync('git', ['init', '-q', '-b', 'main', cwd]);
  for (const [key, value] of [['user.name', 'T'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false'], ['core.hooksPath', path.join(dir, 'hooks')]]) run('config', key, value);
  put('first.txt', '1\n');
  put('staged.txt', '1\n');
  run('add', 'staged.txt');
  const before = run('status', '--porcelain');
  hook('pre-commit', 'exit 1');
  await assert.rejects(commitAndPush(cwd, { paths: ['first.txt'], message: 'First' }));
  assert.equal(run('status', '--porcelain'), before);
  rmSync(path.join(dir, 'hooks/pre-commit'));
  const r = await commitAndPush(cwd, { paths: ['first.txt'], message: 'First' });
  assert.deepEqual([r.committed, r.pushed], [true, false]);
  assert.equal(run('ls-tree', '--name-only', 'HEAD'), 'first.txt');
  assert.equal(run('status', '--porcelain'), 'A  staged.txt');
});

test('a commit can stay local, and be pushed later without the typed message counting as one', async () => {
  run('push', '-q', '-u', 'origin', 'main');
  put('a.txt', 'two\n');
  const local = await commitAndPush(cwd, { paths: ['a.txt'], message: 'Two', push: false });
  assert.deepEqual([local.committed, local.pushed, local.url, local.remote], [true, false, null, 'origin']);
  assert.equal((await readRepo(cwd)).ahead, 1);
  assert.notEqual(onRemote(), local.sha);
  await assert.rejects(commitAndPush(cwd, { push: false }), /at least one file/);
  const later = await commitAndPush(cwd, { paths: [], message: 'typed but unused' });
  assert.deepEqual([later.committed, later.message, later.pushed, later.sha], [false, '', true, local.sha]);
  assert.equal(onRemote(), local.sha);
  await assert.rejects(commitAndPush(cwd), /nothing to commit or push/);
});

test('a push to a known provider links to the commit', async () => {
  configureFakeSsh(cwd, bare);
  for (const [url, provider, providerLabel, link] of [
    ['git@github.com:me/app.git', 'github', 'GitHub', 'https://github.com/me/app/commit/'],
    ['git@gitlab.com:org/sub/app.git', 'gitlab', 'GitLab', 'https://gitlab.com/org/sub/app/-/commit/'],
  ]) {
    run('remote', 'set-url', 'origin', url);
    put('a.txt', `${provider}\n`);
    const r = await commitAndPush(cwd, { paths: ['a.txt'], message: provider });
    assert.equal(r.pushError, undefined);
    assert.deepEqual([r.pushed, r.provider, r.providerLabel, r.url], [true, provider, providerLabel, link + r.sha]);
    assert.equal(onRemote(), r.sha);
  }
});

test('the remote need not be called origin, and pushRemote is respected', async () => {
  run('remote', 'rename', 'origin', 'gitlab');
  put('a.txt', 'two\n');
  const only = await commitAndPush(cwd, { paths: ['a.txt'], message: 'Two' });
  assert.deepEqual([only.remote, only.pushed, onRemote()], ['gitlab', true, only.sha]);

  run('remote', 'add', 'origin', path.join(dir, 'unused.git'));
  run('config', 'branch.main.pushRemote', 'gitlab');
  put('a.txt', 'three\n');
  const chosen = await commitAndPush(cwd, { paths: ['a.txt'], message: 'Three' });
  assert.deepEqual([chosen.remote, chosen.pushed, onRemote()], ['gitlab', true, chosen.sha]);
});

test('snapshotTree and diffTrees detect changes without touching real index, handle brackets, secrets, truncation, caps, submodules, and racy-clean edits', async () => {
  // Stage an unrelated change in real index to confirm it stays untouched.
  put('b.txt', 'staged-before\n');
  run('add', 'b.txt');
  const indexBefore = run('diff', '--cached', '--name-only');

  const before = await snapshotTree(cwd);
  assert.ok(before?.tree);

  put('a.txt', 'modified\n');
  put('new [1].txt', 'bracketed\n');
  put('.env', 'SUPER_SECRET_TOKEN=xyz123\n');
  rmSync(path.join(cwd, 'b.txt'));

  const after = await snapshotTree(cwd);
  const diff = await diffTrees(before.root, before.tree, after.tree);
  assert.equal(diff.totalFiles, 4);
  assert.deepEqual(diff.files.map((f) => `${f.status}:${f.path}`).sort(), [
    'A:.env',
    'A:new [1].txt',
    'D:b.txt',
    'M:a.txt',
  ]);
  const envFile = diff.files.find((f) => f.path === '.env');
  assert.equal(envFile.risky, true);
  assert.deepEqual(envFile.hunks, []);
  assert.equal(JSON.stringify(diff).includes('SUPER_SECRET_TOKEN'), false);

  // Direct path-filtered diffTrees with glob characters
  const filtered = await diffTrees(before.root, before.tree, after.tree, { paths: ['new [1].txt'] });
  assert.equal(filtered.files.length, 1);
  assert.equal(filtered.files[0].path, 'new [1].txt');
  assert.equal(filtered.files[0].hunks.length, 1);

  // File-count cap preserves totalFiles/totals
  const capped = await diffTrees(before.root, before.tree, after.tree, { maxFiles: 2 });
  assert.equal(capped.filesTruncated, true);
  assert.equal(capped.totalFiles, 4);
  assert.equal(capped.files.length, 2);

  // Real index must be untouched
  assert.equal(run('diff', '--cached', '--name-only'), indexBefore);
});

test('snapshotTree detects racy-clean same-length edit, tracked-but-ignored file, unborn HEAD, truncation, and gitlink submodule', async () => {
  // 1. Racy-clean same-length edit
  put('racy.txt', 'one\n');
  run('add', 'racy.txt');
  run('commit', '-qm', 'add racy');
  const snap1 = await snapshotTree(cwd);
  put('racy.txt', 'two\n'); // exact same byte length within same second as commit
  await new Promise((r) => setTimeout(r, 1100));
  const snap2 = await snapshotTree(cwd);
  const racyDiff = await diffTrees(snap1.root, snap1.tree, snap2.tree);
  assert.equal(racyDiff?.files.some((f) => f.path === 'racy.txt'), true);

  // 2. Tracked-but-ignored file
  put('.gitignore', 'ignored.log\n');
  put('ignored.log', 'v1\n');
  run('add', '.gitignore');
  run('add', '-f', 'ignored.log');
  run('commit', '-qm', 'track ignored');
  const ignBefore = await snapshotTree(cwd);
  put('ignored.log', 'v2\n');
  const ignAfter = await snapshotTree(cwd);
  const ignDiff = await diffTrees(ignBefore.root, ignBefore.tree, ignAfter.tree);
  assert.equal(ignDiff?.files.some((f) => f.path === 'ignored.log'), true);

  // 3. Per-file hunk truncation does not starve sibling files
  const truncBefore = await snapshotTree(cwd);
  const bigLines = Array.from({ length: 400 }, (_, i) => `line-${String(i).padStart(4, '0')}-${'x'.repeat(50)}`).join('\n') + '\n';
  assert.ok(Buffer.byteLength(bigLines) > MAX_FILE_DIFF_BYTES);
  put('aaa-big.txt', bigLines);
  put('zzz-small.txt', 'hello\n');
  const truncAfter = await snapshotTree(cwd);
  const truncDiff = await diffTrees(truncBefore.root, truncBefore.tree, truncAfter.tree);
  assert.equal(truncDiff.files.find((f) => f.path === 'aaa-big.txt').truncated, true);
  assert.equal(truncDiff.files.find((f) => f.path === 'zzz-small.txt').truncated, false);
  assert.equal(truncDiff.files.find((f) => f.path === 'zzz-small.txt').hunks.length, 1);

  // 4. Unborn HEAD repo
  const emptyRepo = mkdtempSync(path.join(tmpdir(), 'screensquire-unborn-'));
  try {
    execFileSync('git', ['init', '-q', '-b', 'main', emptyRepo]);
    const uBefore = await snapshotTree(emptyRepo);
    writeFileSync(path.join(emptyRepo, 'first.txt'), 'hi\n');
    const uAfter = await snapshotTree(emptyRepo);
    const uDiff = await diffTrees(uBefore.root, uBefore.tree, uAfter.tree);
    assert.equal(uDiff.files[0].path, 'first.txt');
  } finally {
    rmSync(emptyRepo, { recursive: true, force: true });
  }

  // 5. Submodule / gitlink mode 160000
  const sub = path.join(cwd, 'submod');
  execFileSync('git', ['init', '-q', '-b', 'main', sub]);
  execFileSync('git', ['config', 'user.name', 'T'], { cwd: sub });
  execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: sub });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: sub });
  writeFileSync(path.join(sub, 's.txt'), '1\n');
  execFileSync('git', ['add', '.'], { cwd: sub });
  execFileSync('git', ['commit', '-qm', 'sub1'], { cwd: sub });
  const sha1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: sub, encoding: 'utf8' }).trim();
  run('update-index', '--add', '--cacheinfo', `160000,${sha1},submod`);
  run('commit', '-qm', 'add submod');
  const subBefore = await snapshotTree(cwd);
  writeFileSync(path.join(sub, 's.txt'), '2\n');
  execFileSync('git', ['commit', '-qam', 'sub2'], { cwd: sub });
  const subAfter = await snapshotTree(cwd);
  const subDiff = await diffTrees(subBefore.root, subBefore.tree, subAfter.tree);
  const subEntry = subDiff.files.find((f) => f.path === 'submod');
  assert.equal(subEntry.submodule, true);
  assert.deepEqual(subEntry.hunks, []);
});

test('readFileForEdit and writeFileEdit enforce guardrails, preserve the file mode, and regenerate hunks', async () => {
  const execFile = path.join(cwd, 'script.sh');
  writeFileSync(execFile, '#!/bin/sh\necho 1\na\nb\nc\nd\ne\nf\ng\nh\necho 2\n');
  chmodSync(execFile, 0o755);
  put('bad-utf8.txt', Buffer.from([0x61, 0xff, 0xfe, 0x62]));
  put('bin.dat', Buffer.from([0x00, 0x01, 0x02]));
  put('.env', 'SECRET=1\n');
  symlinkSync('.env', path.join(cwd, 'notes.txt'));
  symlinkSync('/etc/hosts', path.join(cwd, 'outside-link.txt'));
  run('add', 'script.sh', 'bad-utf8.txt', 'bin.dat');
  run('commit', '-qm', 'prep edit tests');

  const before = await snapshotTree(cwd);
  writeFileSync(execFile, '#!/bin/sh\necho one\na\nb\nc\nd\ne\nf\ng\nh\necho two\n');
  put('big.txt', 'a'.repeat(MAX_EDIT_BYTES + 10));
  const after = await snapshotTree(cwd);

  // Guardrail rejections
  await assert.rejects(readFileForEdit(cwd, '../outside', { before: before.tree, after: after.tree }), { code: 'unsupported' });
  await assert.rejects(readFileForEdit(cwd, '.git/config', { before: before.tree, after: after.tree }), { code: 'unsupported' });
  await assert.rejects(readFileForEdit(cwd, '.env', { before: before.tree, after: after.tree }), { code: 'unsupported' });
  await assert.rejects(readFileForEdit(cwd, 'notes.txt', { before: before.tree, after: after.tree }), { code: 'unsupported' });
  await assert.rejects(readFileForEdit(cwd, 'outside-link.txt', { before: before.tree, after: after.tree }), { code: 'unsupported' });
  await assert.rejects(readFileForEdit(cwd, 'bin.dat', { before: before.tree, after: after.tree }), { code: 'unsupported' });
  await assert.rejects(readFileForEdit(cwd, 'bad-utf8.txt', { before: before.tree, after: after.tree }), { code: 'unsupported' });
  await assert.rejects(readFileForEdit(cwd, 'big.txt', { before: before.tree, after: after.tree }), { code: 'unsupported' });

  // Read + stale hash rejection + prepare-before-write failure leaves disk untouched
  const r1 = await readFileForEdit(cwd, 'script.sh', { before: before.tree, after: after.tree });
  await assert.rejects(
    writeFileEdit(cwd, 'script.sh', { content: 'bad', expectedHash: '0'.repeat(64), before: before.tree, after: after.tree }),
    { code: 'conflict' },
  );
  await assert.rejects(
    writeFileEdit(cwd, 'script.sh', { content: 'bad', expectedHash: r1.hash, before: '0'.repeat(40), after: after.tree }),
    { code: 'unavailable' },
  );
  assert.equal(readFileSync(execFile, 'utf8'), '#!/bin/sh\necho one\na\nb\nc\nd\ne\nf\ng\nh\necho two\n');

  // Edit hunk 1 (adds a line), verify mode 0o755 preserved and hunk 2 line numbers shift cleanly
  const content2 = '#!/bin/sh\necho one-a\necho one-b\na\nb\nc\nd\ne\nf\ng\nh\necho two\n';
  const w1 = await writeFileEdit(cwd, 'script.sh', { content: content2, expectedHash: r1.hash, before: before.tree, after: after.tree });
  assert.equal(statSync(execFile).mode & 0o777, 0o755);
  assert.equal(w1.file.hunks.length, 2);
  assert.equal(w1.file.hunks[1].newStart, 9);

  // Now read and save hunk 2 using updated after tree
  const r2 = await readFileForEdit(cwd, 'script.sh', { before: before.tree, after: w1.after });
  const content3 = '#!/bin/sh\necho one-a\necho one-b\na\nb\nc\nd\ne\nf\ng\nh\necho two-edited\n';
  const w2 = await writeFileEdit(cwd, 'script.sh', { content: content3, expectedHash: r2.hash, before: before.tree, after: w1.after });
  assert.equal(readFileSync(execFile, 'utf8'), content3);
  assert.ok(w2.after);
});

test('revertPaths restores binary, executable, deleted-folder files, and guards against staleness, missing trees, and file-to-directory', async () => {
  const binPath = path.join(cwd, 'logo.bin');
  const binBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x01]);
  writeFileSync(binPath, binBytes);
  const exePath = path.join(cwd, 'run.sh');
  writeFileSync(exePath, '#!/bin/sh\necho ok\n');
  chmodSync(exePath, 0o755);
  mkdirSync(path.join(cwd, 'nested/deep'), { recursive: true });
  writeFileSync(path.join(cwd, 'nested/deep/file.txt'), 'deep\n');
  put('foo', 'was-a-file\n');
  put('.gitignore', 'foo/ignored.txt\nrecreated.ign\n');
  run('add', '.');
  run('commit', '-qm', 'prep revert');

  // Stage an unrelated change in real index
  put('b.txt', 'keep-staged\n');
  run('add', 'b.txt');

  const before = await snapshotTree(cwd);
  writeFileSync(binPath, Buffer.from([0x01, 0x02]));
  writeFileSync(exePath, '#!/bin/sh\necho changed\n');
  rmSync(path.join(cwd, 'nested'), { recursive: true, force: true });
  put('added.txt', 'brand-new\n');
  const after = await snapshotTree(cwd);

  // Missing tree SHA refuses without touching disk
  await assert.rejects(
    revertPaths(cwd, { before: '0'.repeat(40), after: after.tree, paths: ['added.txt'], statuses: new Map([['added.txt', 'A']]) }),
    { code: 'unavailable' },
  );
  assert.equal(existsSync(path.join(cwd, 'added.txt')), true);

  // Staleness check refuses if modified after turn
  put('added.txt', 'edited-in-ide\n');
  await assert.rejects(
    revertPaths(cwd, { before: before.tree, after: after.tree, paths: ['logo.bin', 'added.txt'], statuses: new Map([['logo.bin', 'M'], ['added.txt', 'A']]) }),
    { code: 'conflict' },
  );
  // Restore exact after content so revert succeeds
  put('added.txt', 'brand-new\n');
  await revertPaths(cwd, {
    before: before.tree,
    after: after.tree,
    paths: ['logo.bin', 'run.sh', 'nested/deep/file.txt', 'added.txt'],
    statuses: new Map([['logo.bin', 'M'], ['run.sh', 'M'], ['nested/deep/file.txt', 'D'], ['added.txt', 'A']]),
  });
  assert.deepEqual(readFileSync(binPath), binBytes);
  assert.notEqual(statSync(exePath).mode & 0o111, 0);
  assert.equal(readFileSync(path.join(cwd, 'nested/deep/file.txt'), 'utf8'), 'deep\n');
  assert.equal(existsSync(path.join(cwd, 'added.txt')), false);
  // Real index still has b.txt staged
  assert.equal(run('diff', '--cached', '--name-only'), 'b.txt');

  // File-to-directory guard: turn replaces file `foo` with `foo/bar` + ignored file inside `foo/`
  const f2dBefore = await snapshotTree(cwd);
  rmSync(path.join(cwd, 'foo'));
  mkdirSync(path.join(cwd, 'foo'));
  writeFileSync(path.join(cwd, 'foo/bar'), 'inside\n');
  writeFileSync(path.join(cwd, 'foo/ignored.txt'), 'keep-me\n');
  const f2dAfter = await snapshotTree(cwd);
  await assert.rejects(
    revertPaths(cwd, { before: f2dBefore.tree, after: f2dAfter.tree, paths: ['foo'], statuses: new Map([['foo', 'D']]) }),
    { code: 'conflict' },
  );
  assert.equal(readFileSync(path.join(cwd, 'foo/ignored.txt'), 'utf8'), 'keep-me\n');
  assert.equal(readFileSync(path.join(cwd, 'foo/bar'), 'utf8'), 'inside\n');
});

test('inline edits keep every other byte of CRLF, BOM and no-final-newline files', async () => {
  // Committed, after the turn, and after the inline edit
  const files = {
    'crlf-bom.txt': ['\uFEFFone\r\ntwo\r\nthree\r\n', '\uFEFFone\r\nTWO\r\nthree\r\n', '\uFEFFone\r\nTwo é\r\nthree\r\n'],
    'no-newline.txt': ['one\ntwo\nthree', 'one\nTWO\nthree', 'one\nTwo é\nthree'],
  };
  for (const [name, [original]] of Object.entries(files)) put(name, original);
  run('add', '.');
  run('commit', '-qm', 'prep endings');
  const before = await snapshotTree(cwd);
  for (const [name, [, turn]] of Object.entries(files)) put(name, turn);
  const after = await snapshotTree(cwd);

  for (const [name, [, turn, edited]] of Object.entries(files)) {
    const trees = { before: before.tree, after: after.tree };
    const r = await readFileForEdit(cwd, name, trees);
    assert.equal(r.content, turn);
    const { files: [file] } = await diffTrees(cwd, before.tree, after.tree, { paths: [name] });
    const spliced = applyHunkEdit(r.content, file.hunks[0], 'one\nTwo é\nthree');
    const w = await writeFileEdit(cwd, name, { content: spliced.content, expectedHash: r.hash, ...trees });
    assert.deepEqual(readFileSync(path.join(cwd, name)), Buffer.from(edited));
    // Reading it back against the updated tree gives the same content and hash
    assert.deepEqual(await readFileForEdit(cwd, name, { before: before.tree, after: w.after }), { path: name, content: edited, hash: w.hash });
  }
});

test('revertPaths does not overwrite an ignored file recreated after the turn deleted it', async () => {
  put('.gitignore', 'recreated.ign\n');
  put('recreated.ign', 'original\n');
  run('add', '.gitignore');
  run('add', '-f', 'recreated.ign');
  run('commit', '-qm', 'prep recreated');
  const before = await snapshotTree(cwd);
  // `git rm` also drops it from the index, so later snapshots ignore the file and only a look at the disk finds it.
  run('rm', '-q', 'recreated.ign');
  const after = await snapshotTree(cwd);
  put('recreated.ign', 'mine now\n');
  assert.equal((await snapshotTree(cwd)).tree, after.tree);
  await assert.rejects(
    revertPaths(cwd, { before: before.tree, after: after.tree, paths: ['recreated.ign'], statuses: new Map([['recreated.ign', 'D']]) }),
    { code: 'conflict' },
  );
  assert.equal(readFileSync(path.join(cwd, 'recreated.ign'), 'utf8'), 'mine now\n');
});

test('revertPaths reverts a regular file from a turn that also removed a gitlink, and rejects the gitlink', async () => {
  const sub = path.join(cwd, 'submod');
  const inSub = (...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: sub, encoding: 'utf8', stdio: 'pipe' }).trim();
  run('init', '-q', '-b', 'main', 'submod');
  inSub('commit', '-q', '--allow-empty', '-m', 'sub1');
  run('update-index', '--add', '--cacheinfo', `160000,${inSub('rev-parse', 'HEAD')},submod`);
  run('commit', '-qm', 'add submod');

  const before = await snapshotTree(cwd);
  put('a.txt', 'two\n');
  rmSync(sub, { recursive: true, force: true }); // a moved gitlink is covered by the hub's Revert all test
  const after = await snapshotTree(cwd);
  assert.deepEqual((await diffTrees(cwd, before.tree, after.tree)).files.map((f) => [f.path, f.submodule]), [['a.txt', false], ['submod', true]]);

  const turn = { before: before.tree, after: after.tree, statuses: new Map([['a.txt', 'M'], ['submod', 'D']]) };
  await assert.rejects(revertPaths(cwd, { ...turn, paths: ['submod'] }), { code: 'unsupported' });
  await revertPaths(cwd, { ...turn, paths: ['a.txt'] });
  assert.equal(readFileSync(path.join(cwd, 'a.txt'), 'utf8'), 'one\n');
  assert.equal(existsSync(sub), false);
});
