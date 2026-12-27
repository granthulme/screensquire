import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { applyHunkEdit, decodeLines, encodeLines, extractHunkForEdit, hunkNewSideText, parseHunks } from '../widget/diff.js';

test('parseHunks handles multi-hunk patches and no-newline markers', () => {
  const patch = [
    'diff --git a/a.txt b/a.txt',
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1,3 +1,3 @@',
    ' a',
    '-b',
    '+B',
    ' c',
    '@@ -10,2 +10,2 @@ tail',
    ' x',
    '-y',
    '\\ No newline at end of file',
    '+Y',
    '\\ No newline at end of file',
    '',
  ].join('\n');
  const hunks = parseHunks(patch);
  assert.equal(hunks.length, 2);
  assert.equal(hunks[0].oldStart, 1);
  assert.equal(hunks[0].newCount, 3);
  assert.equal(hunks[0].noNewlineNew, false);
  assert.equal(hunks[1].oldStart, 10);
  assert.equal(hunks[1].noNewlineOld, true);
  assert.equal(hunks[1].noNewlineNew, true);
});

test('extractHunkForEdit and applyHunkEdit splice cleanly and reject shifted lines', () => {
  const patch = '@@ -2,3 +2,3 @@\n line2\n-line3\n+LINE3\n line4\n';
  const [hunk] = parseHunks(patch);
  const disk = 'line1\nline2\nLINE3\nline4\nline5\n';
  const extracted = extractHunkForEdit(disk, hunk);
  assert.equal(extracted.ok, true);
  assert.equal(extracted.text, 'line2\nLINE3\nline4');

  const applied = applyHunkEdit(disk, hunk, 'line2\nTWEAKED\nline4');
  assert.equal(applied.ok, true);
  assert.equal(applied.content, 'line1\nline2\nTWEAKED\nline4\nline5\n');

  // Shifted lines must be rejected.
  const shifted = 'extra\n' + disk;
  assert.deepEqual(extractHunkForEdit(shifted, hunk), { ok: false, reason: 'changed' });
  assert.deepEqual(applyHunkEdit(shifted, hunk, 'x'), { ok: false, reason: 'changed' });
});

test('real git diff round-trip preserves CRLF and UTF-8 BOM without mixed line endings', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'screensquire-diff-'));
  try {
    const run = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
    run('init', '-q', '-b', 'main');
    run('config', 'user.name', 'T');
    run('config', 'user.email', 't@example.com');
    run('config', 'commit.gpgsign', 'false');
    run('config', 'core.autocrlf', 'false');

    const file = path.join(dir, 'bom-crlf.css');
    writeFileSync(file, '\uFEFF.a {\r\n  padding: 8px;\r\n}\r\n', 'utf8');
    run('add', '.');
    run('commit', '-qm', 'init');

    writeFileSync(file, '\uFEFF.a {\r\n  padding: 12px;\r\n}\r\n', 'utf8');
    const patch = run('diff', '--no-textconv', '--no-ext-diff', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', '-U3', '--', 'bom-crlf.css');
    const [hunk] = parseHunks(patch);
    const disk = readFileSync(file, 'utf8');
    const extracted = extractHunkForEdit(disk, hunk);
    assert.equal(extracted.ok, true);
    assert.equal(extracted.text, '.a {\n  padding: 12px;\n}');

    const applied = applyHunkEdit(disk, hunk, '.a {\n  padding: 20px;\n  margin: 4px;\n}');
    assert.equal(applied.ok, true);
    assert.equal(applied.content, '\uFEFF.a {\r\n  padding: 20px;\r\n  margin: 4px;\r\n}\r\n');
    assert.equal(hunkNewSideText(hunk), '.a {\n  padding: 12px;\n}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preserves no-final-newline, blank-only hunks, empty textarea, and empty files', () => {
  // Reversible blank-only encoding for 0, 1, 2, 3 blank lines + text with leading/trailing blank lines
  assert.deepEqual(decodeLines(encodeLines([])), []);
  assert.equal(encodeLines(['']), '\n');
  assert.deepEqual(decodeLines('\n'), ['']);
  assert.equal(encodeLines(['', '']), '\n\n');
  assert.deepEqual(decodeLines('\n\n'), ['', '']);
  assert.equal(encodeLines(['', '', '']), '\n\n\n');
  assert.deepEqual(decodeLines('\n\n\n'), ['', '', '']);
  assert.deepEqual(decodeLines(encodeLines(['', 'hi', ''])), ['', 'hi', '']);

  // No-final-newline preservation
  const [noNlHunk] = parseHunks('@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+B\n\\ No newline at end of file\n');
  const resNoNl = applyHunkEdit('a\nB', noNlHunk, 'a\nC');
  assert.equal(resNoNl.ok, true);
  assert.equal(resNoNl.content, 'a\nC');

  // Clearing a middle hunk deletes lines cleanly without leaving a blank line
  const [midHunk] = parseHunks('@@ -2,2 +2,2 @@\n-old1\n-old2\n+new1\n+new2\n');
  const clearedMid = applyHunkEdit('top\nnew1\nnew2\nbottom\n', midHunk, '');
  assert.equal(clearedMid.ok, true);
  assert.equal(clearedMid.content, 'top\nbottom\n');

  // Clearing a hunk at the end of a file
  const [endHunk] = parseHunks('@@ -2,1 +2,1 @@\n-old\n+new\n');
  const clearedEnd = applyHunkEdit('top\nnew\n', endHunk, '');
  assert.equal(clearedEnd.ok, true);
  assert.equal(clearedEnd.content, 'top\n');

  // Clearing the entire file produces '' with no stray newline
  const [allHunk] = parseHunks('@@ -1,1 +1,1 @@\n-a\n+b\n');
  const clearedAll = applyHunkEdit('b\n', allHunk, '');
  assert.equal(clearedAll.ok, true);
  assert.equal(clearedAll.content, '');

  // Adding text to an empty file (0 lines on new side)
  const [emptyHunk] = parseHunks('@@ -1,1 +0,0 @@\n-gone\n');
  const added = applyHunkEdit('', emptyHunk, 'hello\nworld');
  assert.equal(added.ok, true);
  assert.equal(added.content, 'hello\nworld\n');
});

test('editing hunk 1 (adding lines) then editing regenerated hunk 2 succeeds', () => {
  const [hunk1] = parseHunks('@@ -1,2 +1,2 @@\n-a\n+A\n b\n');
  const disk1 = 'A\nb\nc\nd\ne\nf\nG\nh\n';
  const r1 = applyHunkEdit(disk1, hunk1, 'A1\nA2\nA3\nb');
  assert.equal(r1.ok, true);
  assert.equal(r1.content, 'A1\nA2\nA3\nb\nc\nd\ne\nf\nG\nh\n');

  // Regenerated hunk 2 now starts at line 9 (shifted +2)
  const [hunk2] = parseHunks('@@ -7,2 +9,2 @@\n-g\n+G\n h\n');
  const r2 = applyHunkEdit(r1.content, hunk2, 'G_EDITED\nh');
  assert.equal(r2.ok, true);
  assert.equal(r2.content, 'A1\nA2\nA3\nb\nc\nd\ne\nf\nG_EDITED\nh\n');
});
