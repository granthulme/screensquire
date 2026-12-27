import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, test } from 'node:test';
import {
  askForMessage,
  commitAndPush,
  diffTrees,
  MAX_EDIT_BYTES,
  MAX_FILE_DIFF_BYTES,
  readFileForEdit,
  readRepo,
  revertPaths,
  snapshotTree,
  switchBranch,
  writeFileEdit,
} from '../src/git.js';
import { applyHunkEdit } from '../widget/diff.js';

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
