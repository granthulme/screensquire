import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CAPTURE_ID_RE, listCaptureDirs, measureCaptures, pruneCaptures, saveCapture, verifySafeSubdir } from '../src/captures.js';
import { CONFIG_FILE, DEFAULT_CAPTURES, loadConfig, validateCapturesConfig } from '../src/config.js';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = Date.now();
const NONE = { maxCount: 0, maxBytes: 0, maxAgeDays: 0 };
const idOf = (n) => `2026-01-01T00-00-00-000Z-${n.toString(16).padStart(4, '0')}`;
const capturesOf = (cwd) => path.join(cwd, '.screensquire', 'captures');

function project(t) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'screensquire-captures-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}
function add(cwd, n, { age = HOUR, bytes = 10 } = {}) {
  const id = idOf(n);
  const dir = path.join(capturesOf(cwd), id);
  const file = path.join(dir, 'context.json');
  const at = new Date(NOW - age);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, 'x'.repeat(bytes));
  utimesSync(file, at, at);
  utimesSync(dir, at, at);
  return id;
}
const left = (cwd) => readdirSync(capturesOf(cwd)).sort();

test('captures config: defaults, merging, and errors that name the source and the field', (t) => {
  const cwd = project(t);
  assert.deepEqual(loadConfig(cwd).captures, DEFAULT_CAPTURES);
  writeFileSync(path.join(cwd, CONFIG_FILE), JSON.stringify({ captures: { maxCount: 5, maxAgeDays: 0 } }));
  assert.deepEqual(loadConfig(cwd, { captures: { maxCount: 7 } }).captures, { ...DEFAULT_CAPTURES, maxCount: 7, maxAgeDays: 0 });

  assert.deepEqual(validateCapturesConfig(undefined, 'x'), {});
  assert.deepEqual(validateCapturesConfig({ maxBytes: 0, other: 1 }, 'x'), { maxBytes: 0 });
  for (const bad of [null, [], 'big', 5, false]) assert.throws(() => validateCapturesConfig(bad, 'here'), /captures in here/);
  for (const bad of [true, '5', null, -1, 1.5, NaN, Infinity, 1_000_001]) {
    assert.throws(() => validateCapturesConfig({ maxCount: bad }, 'here'), /captures\.maxCount in here/);
  }
  assert.throws(() => validateCapturesConfig({ maxBytes: 100 * 1024 ** 3 + 1 }, 'here'), /maxBytes/);
  assert.throws(() => validateCapturesConfig({ maxAgeDays: 36_501 }, 'here'), /maxAgeDays/);
  assert.throws(() => loadConfig(cwd, { captures: { maxAgeDays: '1' } }), /captures\.maxAgeDays in plugin\/options/);
  writeFileSync(path.join(cwd, CONFIG_FILE), JSON.stringify({ captures: { maxBytes: 'lots' } }));
  assert.throws(() => loadConfig(cwd), /captures\.maxBytes in screensquire\.config\.json/);
});

test('saved captures have an ID that listing recognizes', (t) => {
  const cwd = project(t);
  assert.deepEqual(measureCaptures(cwd), { count: 0, bytes: 0, unsafePath: false, unreadable: false });
  const saved = saveCapture(cwd, { context: { a: 1 } });
  assert.match(saved.id, CAPTURE_ID_RE);
  assert.deepEqual(listCaptureDirs(cwd).entries.map((e) => e.id), [saved.id]);
});

test('listing is oldest first and leaves out symlinks, files and other names', (t) => {
  const cwd = project(t);
  const newer = add(cwd, 1, { age: HOUR, bytes: 5 });
  const older = add(cwd, 2, { age: 2 * HOUR, bytes: 7 });
  const outside = path.join(cwd, 'outside');
  mkdirSync(outside);
  writeFileSync(path.join(outside, 'keep.txt'), 'keep');
  symlinkSync(outside, path.join(capturesOf(cwd), idOf(3)));
  writeFileSync(path.join(capturesOf(cwd), idOf(4)), 'a file');
  mkdirSync(path.join(capturesOf(cwd), 'my-notes'));
  symlinkSync(path.join(outside, 'keep.txt'), path.join(capturesOf(cwd), newer, 'link'));

  assert.deepEqual(listCaptureDirs(cwd).entries.map((e) => [e.id, e.bytes]), [[older, 7], [newer, 5]]);
  assert.deepEqual(measureCaptures(cwd), { count: 2, bytes: 12, unsafePath: false, unreadable: false });
  const r = pruneCaptures(cwd, { ...NONE, maxCount: 1 }, { now: NOW + 100 * DAY, orphanIds: new Set([idOf(3), idOf(4), 'my-notes']) });
  assert.deepEqual(r.removedIds, [older]);
  pruneCaptures(cwd, NONE, { orphanIds: new Set([newer]) });
  assert.deepEqual(left(cwd), [idOf(3), idOf(4), 'my-notes'].sort());
  assert.ok(existsSync(path.join(outside, 'keep.txt')));
});

test('age, count and size limits remove the oldest captures first, and 0 turns a limit off', (t) => {
  const cwd = project(t);
  const ids = [1, 2, 3, 4].map((n) => add(cwd, n, { age: (5 - n) * DAY, bytes: 100 }));
  assert.deepEqual(pruneCaptures(cwd, NONE, { now: NOW }), {
    removedCount: 0, freedBytes: 0, remainingCount: 4, remainingBytes: 400, protectedCount: 0, overLimit: false, failedCount: 0, skippedReason: null, removedIds: [], failedIds: [],
  });
  assert.deepEqual(pruneCaptures(cwd, { ...NONE, maxAgeDays: 3 }, { now: NOW + 1000 }).removedIds, [ids[0], ids[1]]);
  const r = pruneCaptures(cwd, { ...NONE, maxCount: 1 }, { now: NOW });
  assert.deepEqual([r.removedIds, r.freedBytes, r.remainingCount, r.remainingBytes, r.overLimit], [[ids[2]], 100, 1, 100, false]);
  add(cwd, 5, { bytes: 60 });
  assert.deepEqual(pruneCaptures(cwd, { ...NONE, maxBytes: 100 }, { now: NOW }).removedIds, [ids[3]]);
  assert.deepEqual(left(cwd), [idOf(5)]);
});

test('unreferenced captures stay while under the limits, and go before referenced ones when over', (t) => {
  const cwd = project(t);
  const old = add(cwd, 1, { age: 3 * HOUR });
  const legacy = add(cwd, 2, { age: 2 * HOUR });
  const recent = add(cwd, 3, { age: HOUR });
  const referencedIds = new Set([old, recent]);
  assert.equal(pruneCaptures(cwd, { ...NONE, maxCount: 3 }, { referencedIds }).removedCount, 0);
  assert.deepEqual(pruneCaptures(cwd, { ...NONE, maxCount: 2 }, { referencedIds }).removedIds, [legacy]);
  assert.deepEqual(pruneCaptures(cwd, { ...NONE, maxCount: 1 }, { referencedIds }).removedIds, [old]);
});

test('protected and very recent captures stay even over the limits, and are reported', (t) => {
  const cwd = project(t);
  const kept = add(cwd, 1, { age: 30 * DAY });
  const fresh = add(cwd, 2, { age: 60_000 });
  const gone = add(cwd, 3);
  const r = pruneCaptures(cwd, { maxCount: 1, maxBytes: 1, maxAgeDays: 1 }, { protectedIds: new Set([kept]), now: NOW });
  assert.deepEqual([r.removedIds, r.protectedCount, r.overLimit, r.remainingCount], [[gone], 2, true, 2]);
  assert.deepEqual(left(cwd), [kept, fresh]);
});

test('captures of deleted chats go at once, unless protected or used by another chat', (t) => {
  const cwd = project(t);
  const [orphan, shared, undoable] = [1, 2, 3].map((n) => add(cwd, n, { age: 0 }));
  const r = pruneCaptures(cwd, NONE, { orphanIds: new Set([orphan, shared, undoable]), referencedIds: new Set([shared]), protectedIds: new Set([undoable]) });
  assert.deepEqual(r.removedIds, [orphan]);
  assert.deepEqual(left(cwd), [shared, undoable]);
});

test('one capture that cannot be removed does not stop the others', (t) => {
  const cwd = project(t);
  const [stuck, vanished, next, last] = [1, 2, 3, 4].map((n) => add(cwd, n, { age: (9 - n) * HOUR }));
  const removeDir = (dir) => {
    if (dir.endsWith(stuck)) throw Object.assign(new Error('locked'), { code: 'EPERM' });
    rmSync(dir, { recursive: true });
    if (dir.endsWith(vanished)) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
  };
  const r = pruneCaptures(cwd, { ...NONE, maxCount: 2 }, { removeDir, orphanIds: new Set([stuck]) });
  assert.deepEqual([r.removedIds, r.failedIds, r.failedCount], [[next], [stuck], 1]);
  assert.deepEqual([r.removedCount, r.freedBytes, r.remainingCount, r.remainingBytes, r.overLimit], [1, 10, 2, 20, false]);
  assert.deepEqual(left(cwd), [stuck, last]);
});

for (const which of ['.screensquire', '.screensquire/captures']) {
  test(`a symlinked ${which} is reported and never followed`, (t) => {
    const cwd = project(t);
    const elsewhere = project(t);
    const id = add(elsewhere, 1, { age: 30 * DAY });
    if (which === '.screensquire/captures') mkdirSync(path.join(cwd, '.screensquire'));
    symlinkSync(path.join(elsewhere, which), path.join(cwd, which));
    assert.deepEqual(verifySafeSubdir(cwd, 'captures'), { exists: true, safe: false, reason: 'unsafe_path' });
    assert.deepEqual(measureCaptures(cwd), { count: 0, bytes: 0, unsafePath: true, unreadable: false });
    const r = pruneCaptures(cwd, { ...NONE, maxAgeDays: 1 }, { orphanIds: new Set([id]) });
    assert.deepEqual([r.skippedReason, r.removedCount, r.remainingCount], ['unsafe_path', 0, 0]);
    assert.deepEqual(left(elsewhere), [id]);
  });
}

test('an unreadable captures folder is reported, not taken for an empty one', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, (t) => {
  const cwd = project(t);
  const id = add(cwd, 1);
  chmodSync(capturesOf(cwd), 0);
  try {
    assert.equal(listCaptureDirs(cwd).skippedReason, 'unreadable');
    assert.deepEqual(measureCaptures(cwd), { count: 0, bytes: 0, unsafePath: false, unreadable: true });
    assert.equal(pruneCaptures(cwd, NONE, { orphanIds: new Set([id]) }).skippedReason, 'unreadable');
  } finally {
    chmodSync(capturesOf(cwd), 0o700);
  }
  assert.deepEqual(left(cwd), [id]);
});
