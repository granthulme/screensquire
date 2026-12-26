import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, test } from 'node:test';
import { askForMessage, commitAndPush, readRepo, switchBranch } from '../src/git.js';

const fake = { command: process.execPath, args: [path.join(import.meta.dirname, 'fake-agent.js')] };
let cwd, bare, run;
const put = (name, text) => writeFileSync(path.join(cwd, name), text);
beforeEach(() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'screensquire-git-'));
  bare = path.join(dir, 'github.com/me/app.git'); // reads as GitHub, but is a local folder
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
  assert.equal(repo.github, 'me/app');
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
  assert.equal(r.url, `https://github.com/me/app/commit/${run('rev-parse', 'HEAD')}`);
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
