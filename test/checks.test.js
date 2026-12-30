// The project's checks: their configuration, what they print, how they run and stop, and how the hub treats them.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import WebSocket from 'ws';
import { MAX_VERIFY_PERSIST_BYTES } from '../src/chat.js';
import { MAX_CHECK_OUTPUT_CHARS, MAX_CHECK_RAW_BYTES, createCheckRunner, createOutputBuffer, sanitizeCheckOutput } from '../src/checks.js';
import { loadConfig, publicChecks, validateChecksConfig } from '../src/config.js';
import { startHub } from '../src/hub.js';
import { collectEnvSecretValues, redactLogText, stripAnsi } from '../src/log-redact.js';
import { buildPrompt } from '../src/prompt.js';
import { createSourceResolver } from '../src/sourcemap.js';

const posixOnly = { skip: process.platform === 'win32' && 'POSIX process groups' };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (check, what = String(check)) => {
  for (let i = 0; i < 800; i++) {
    const hit = check();
    if (hit) return hit;
    await pause(10);
  }
  throw new Error(`Timed out: ${what}`);
};
const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const script = (code, more = {}) => ({ command: process.execPath, args: ['-e', code], ...more });
function folder(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'screensquire-checks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

// ---------- configuration ----------
test('checks from the config file and the options are validated, merged and shown without their commands', (t) => {
  const dir = folder(t);
  assert.deepEqual(loadConfig(dir).checks, {});
  writeFileSync(path.join(dir, 'screensquire.config.json'), JSON.stringify({ checks: { types: { command: 'tsc', args: ['--noEmit'] }, test: { command: 'npm', args: ['test'] } } }));
  const config = loadConfig(dir, { checks: { test: { command: 'pnpm', label: 'Tests', auto: true, timeoutMs: 5000, env: { API_KEY: 'hunter2hunter2' } } } });
  assert.deepEqual(config.checks, {
    types: { command: 'tsc', args: ['--noEmit'], label: 'types', timeoutMs: 60_000, auto: false, env: {} },
    test: { command: 'pnpm', args: [], label: 'Tests', timeoutMs: 5000, auto: true, env: { API_KEY: 'hunter2hunter2' } },
  });
  assert.deepEqual(publicChecks(config), [{ id: 'types', label: 'types', auto: false }, { id: 'test', label: 'Tests', auto: true }]);

  for (const none of [undefined, null, {}]) assert.deepEqual(validateChecksConfig(none, 'x'), {});
  const many = (n, from = 0) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`c${from + i}`, { command: 'x' }]));
  assert.equal(Object.keys(validateChecksConfig(many(10), 'x')).length, 10);
  const bad = [
    [[], /Invalid checks in here/], ['tsc', /Invalid checks/], [many(11), /at most 10/],
    [{ 'a b': { command: 'x' } }, /check name/], [{ a: 'tsc' }, /checks\.a/],
    ...[{}, { command: ' ' }, { command: 'x'.repeat(257) }, { command: 'a\nb' }].map((c) => [{ a: c }, /checks\.a\.command/]),
    ...['x', [1], Array(65).fill('x'), ['x'.repeat(1025)], ['a\0']].map((args) => [{ a: { command: 'x', args } }, /checks\.a\.args/]),
    ...['', 'x'.repeat(49), 3].map((label) => [{ a: { command: 'x', label } }, /checks\.a\.label/]),
    ...[999, 600_001, 1000.5, '5000'].map((timeoutMs) => [{ a: { command: 'x', timeoutMs } }, /checks\.a\.timeoutMs/]),
    [{ a: { command: 'x', auto: 'yes' } }, /checks\.a\.auto/],
    ...[[], { '1A': 'x' }, { A: 1 }, { A: 'a\0' }, { A: 'x'.repeat(4097) }].map((env) => [{ a: { command: 'x', env } }, /checks\.a\.env/]),
  ];
  for (const [raw, message] of bad) assert.throws(() => validateChecksConfig(raw, 'here'), message, JSON.stringify(raw).slice(0, 80));
  assert.throws(() => loadConfig(dir, { checks: many(9) }), /at most 10/);
});

// ---------- output ----------
test('secrets in the output of a program are masked', () => {
  const gone = (raw, ...secrets) => {
    const text = redactLogText(raw);
    for (const s of secrets) assert.equal(text.includes(s), false, `${s} in ${text}`);
    return text;
  };
  assert.equal(gone('at postgres://admin:hunter2pass@db/x', 'admin', 'hunter2pass'), 'at postgres://[redacted]:[redacted]@db/x');
  assert.equal(gone('redis://:secret@localhost:6379', ':secret@'), 'redis://:[redacted]@localhost:6379');
  assert.equal(gone('https://abcdefghij0123456789@github.com/x', 'abcdefghij'), 'https://[redacted]@github.com/x');
  assert.equal(redactLogText('ssh://git@github.com/x and http://localhost:3000/a@b'), 'ssh://git@github.com/x and http://localhost:3000/a@b');
  assert.equal(gone('starting\nDB_PASSWORD=hunter2 ok', 'hunter2'), 'starting\nDB_PASSWORD=[redacted] ok');
  assert.equal(gone('login password=hunter2 failed', 'hunter2'), 'login password=[redacted] failed');
  gone('export API_KEY="two words"', 'two', 'words');
  gone('API_KEY="cut off he\nnext', 'cut off');
  gone('Bearer abcdefghijklmnop and {"token":"abc"}', 'abcdefghijklmnop', 'abc"');
  const dump = gone('PATH=/usr/bin\nDB_PASSWORD=one1one\nHOME_DIR=/srv\nAWS_SECRET_ACCESS_KEY=two2two\nJWT_TOKEN=three3', 'one1one', 'two2two', 'three3');
  assert.match(dump, /^PATH=\/usr\/bin$/m);
  assert.match(dump, /^HOME_DIR=\/srv$/m);

  const env = { DB_PASSWORD: 'correct-horse', LONG_TOKEN: 'correct-horse-battery', SHORT_TOKEN: 'abc', PATH: '/usr/bin/env', SCREENSQUIRE_TOKEN: 'hub-token-1' };
  const extraSecretValues = collectEnvSecretValues(env);
  assert.deepEqual(extraSecretValues, ['correct-horse-battery', 'correct-horse', 'hub-token-1']);
  assert.equal(redactLogText('saw correct-horse-battery, correct-horse', { extraSecretValues }), 'saw [redacted], [redacted]');
  assert.equal(stripAnsi('\x1b[31mred\x1b[0m \x1b]8;;http://x\x07link\x1b]8;;\x1b\\'), 'red link');
  const started = Date.now();
  redactLogText('a'.repeat(300_000));
  assert.ok(Date.now() - started < 2000, 'a long run of letters does not take long');
});

test('long output loses whole lines from its middle, so no secret is cut in two', (t) => {
  const secret = 'S3cr3tValue'.repeat(6);
  const line = `DB_PASSWORD=${secret}`;
  // The secret crosses each place where a cut could be made, one byte at a time.
  for (const at of [16 * 1024, MAX_CHECK_RAW_BYTES]) {
    for (let shift = 0; shift <= line.length; shift += 7) {
      const buffer = createOutputBuffer();
      const out = buffer.stream();
      const before = 'x'.repeat(99) + '\n';
      const text = before.repeat(Math.floor((at - shift) / 100)) + 'y'.repeat((at - shift) % 100) + `\n${line}\n` + before.repeat(900);
      for (let i = 0; i < text.length; i += 4099) out.push(text.slice(i, i + 4099));
      out.end();
      const kept = buffer.text();
      assert.ok(kept.length <= MAX_CHECK_RAW_BYTES + 100);
      assert.match(kept, /\n… \[buffer trimmed\] …\n/);
      const clean = sanitizeCheckOutput(kept, { maxChars: Infinity });
      assert.equal(clean.includes('S3cr3t'), false, `at ${at}, shifted ${shift}`);
    }
  }
  const buffer = createOutputBuffer();
  const [out, err] = [buffer.stream(), buffer.stream()];
  out.push('first\nDB_PASSWORD=');
  err.push('warning\n');
  out.push(`${secret}\n\nlast`);
  err.push('z'.repeat(20_000));
  err.push(secret);
  out.end();
  err.end();
  assert.equal(buffer.text(), `first\nwarning\n${line}\n\nlast\n[overlong line omitted]`);

  const dir = folder(t);
  writeFileSync(path.join(dir, 'a.ts'), '');
  const sourceResolver = createSourceResolver({ cwd: dir });
  const text = sanitizeCheckOutput(`\x1b[31m${dir}/a.ts:3:1 - error\x1b[0m\r\nsee ${homedir()}/notes/x.txt`, { sourceResolver });
  assert.equal(text, 'a.ts:3:1 - error\nsee x.txt');
  const long = sanitizeCheckOutput(Array.from({ length: 2000 }, (_, i) => `line ${i}`).join('\n'));
  assert.ok(long.length <= MAX_CHECK_OUTPUT_CHARS);
  assert.match(long, /^line 0\n[^]*\nline \d+\n… \[output truncated\] …\nline \d+\n[^]*\nline 1999$/);
});

// ---------- running ----------
function runner(t, checks, cwd = folder(t)) {
  const r = createCheckRunner({ cwd, checks: validateChecksConfig(checks, 'test'), sourceResolver: createSourceResolver({ cwd }) });
  t.after(() => r.cancelAllAndWait());
  const updates = [];
  const start = (more = {}) => r.start({ chatId: 'c', itemId: 'i', onUpdate: (s) => updates.push(s), ...more });
  const finished = () => waitFor(() => updates.at(-1)?.status !== 'running' && updates.at(-1), 'the run ends');
  return { ...r, cwd, updates, start, finished };
}

test('checks run one after the other, and say how each ended', async (t) => {
  process.env.SCREENSQUIRE_TOKEN = 'do-not-pass-on';
  t.after(() => delete process.env.SCREENSQUIRE_TOKEN);
  const say = (what) => `const fs = require('fs'); fs.appendFileSync('order', '${what} '); `;
  const r = runner(t, {
    good: script(`${say('good')} console.log('fine')`, { label: 'Good' }),
    bad: script(`${say('bad')} console.log('Checking'); console.error('\\x1b[31mError: it broke\\x1b[0m', process.env.SCREENSQUIRE_TOKEN, process.env.MY_PASSWORD, process.env.CI, process.env.NO_COLOR); process.exit(3)`, { env: { MY_PASSWORD: 'swordfish1' } }),
    gone: { command: 'no-such-program-at-all' },
    last: script(say('last')),
  });
  r.start();
  assert.throws(() => r.start(), /already running\./);
  assert.throws(() => r.start({ itemId: 'other' }), /another card/);
  assert.equal(r.active().checks.status, 'running');
  const end = await r.finished();
  assert.equal(r.active(), null);
  assert.equal(end.status, 'failed');
  assert.deepEqual(end.results.map((x) => [x.id, x.label, x.status, x.exitCode, 'output' in x]), [
    ['good', 'Good', 'passed', 0, false], ['bad', 'bad', 'failed', 3, true], ['gone', 'gone', 'error', null, false], ['last', 'last', 'passed', 0, false],
  ]);
  assert.equal(end.results[1].output.split('\n').at(-1), 'Error: it broke undefined [redacted] true 1');
  assert.equal(end.results[1].summary, 'Error: it broke undefined [redacted] true 1');
  assert.equal(end.results[2].summary, '"no-such-program-at-all" is not installed or not on PATH');
  assert.equal(readFileSync(path.join(r.cwd, 'order'), 'utf8'), 'good bad last ');
  assert.deepEqual(r.updates[0].results.map((x) => x.status), ['pending', 'pending', 'pending', 'pending']);
  assert.deepEqual(r.updates[1].results.map((x) => x.status), ['running', 'pending', 'pending', 'pending']);

  for (const checkIds of [['nope'], ['__proto__'], [], 'good', [3]]) assert.throws(() => r.start({ checkIds }), /not set up|No checks were chosen/);
  r.updates.length = 0;
  r.start({ checkIds: ['good', 'good'] });
  assert.deepEqual((await r.finished()).results.map((x) => x.id), ['good']);
  assert.throws(() => runner(t, {}).start(), /No checks are set up/);
});

// Two processes that ignore SIGTERM: the check itself and one it starts, in the same group.
const STUBBORN = `
  process.on('SIGTERM', () => {});
  const child = require('child_process').spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); process.stdout.write('up'); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'inherit'] });
  child.stdout.once('data', () => require('fs').writeFileSync('pids', process.pid + ' ' + child.pid));
  setInterval(() => {}, 1000)`;
const pidsIn = (cwd) => waitFor(() => existsSync(path.join(cwd, 'pids')) && readFileSync(path.join(cwd, 'pids'), 'utf8')).then((s) => s.split(' ').map(Number));

test('a check that takes too long is ended with everything it started', posixOnly, async (t) => {
  const r = runner(t, { slow: script(STUBBORN, { timeoutMs: 1500 }), next: script('') });
  r.start();
  const pids = await pidsIn(r.cwd);
  const end = await r.finished();
  assert.deepEqual(end.results.map((x) => [x.status, x.summary]), [['timeout', 'Timed out after 2 s'], ['passed', '']]);
  assert.equal(end.status, 'failed');
  await waitFor(() => !pids.some(isAlive), 'both processes are gone');
});

test('cancelling ends the check and leaves the others out', posixOnly, async (t) => {
  const r = runner(t, { slow: script(STUBBORN), next: script("require('fs').writeFileSync('next', '')") });
  r.start();
  const pids = await pidsIn(r.cwd);
  assert.equal(r.cancel('other'), false);
  assert.equal(r.cancelChat('other'), false);
  const started = Date.now();
  await r.cancelAllAndWait();
  assert.ok(Date.now() - started < 3500);
  assert.equal(pids.some(isAlive), false, 'nothing is left when the wait is over');
  assert.deepEqual([r.updates.at(-1).status, ...r.updates.at(-1).results.map((x) => x.status)], ['cancelled', 'cancelled', 'cancelled']);
  assert.equal(existsSync(path.join(r.cwd, 'next')), false);
  await r.cancelAllAndWait(); // nothing runs: at once
});

test('a process that left the group and keeps the pipe open holds nothing up', posixOnly, async (t) => {
  const spawnDetached = `const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }); c.unref(); require('fs').writeFileSync('pids', process.pid + ' ' + c.pid);`;
  const r = runner(t, { leaves: script(`${spawnDetached} console.log('done')`), stays: script(`${spawnDetached} setInterval(() => {}, 1000)`) });
  const left = [];
  t.after(() => left.forEach((pid) => isAlive(pid) && process.kill(pid, 'SIGKILL')));
  r.start({ checkIds: ['leaves'] });
  assert.equal((await r.finished()).status, 'passed');
  left.push((await pidsIn(r.cwd))[1]);
  rmSync(path.join(r.cwd, 'pids'));

  r.updates.length = 0;
  r.start({ checkIds: ['stays'] });
  left.push((await pidsIn(r.cwd))[1]);
  const started = Date.now();
  await r.cancelAllAndWait();
  assert.ok(Date.now() - started < 3000);
  assert.equal(r.updates.at(-1).status, 'cancelled');
});

// ---------- in the hub ----------
const fake = { label: 'Fake', command: process.execPath, args: [path.join(import.meta.dirname, 'fake-agent.js')] };
async function hubWith(t, checks) {
  const cwd = folder(t);
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(path.join(cwd, 'app.css'), 'a{}\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  const hub = await startHub({ config: loadConfig(cwd, { port: 0, agent: 'fake', agents: { fake }, checks }), token: 'secret', prefsFile: path.join(cwd, '.git/preferences.json') });
  t.after(() => hub.close());
  const join = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/ws`);
    const seen = [];
    ws.on('open', () => ws.send(JSON.stringify({ t: 'hello', token: 'secret' })));
    ws.on('message', (d) => seen.push(JSON.parse(d)));
    const until = async (match) => {
      const i = await waitFor(() => seen.findIndex(match) + 1, `a message as ${match}; seen ${JSON.stringify(seen).slice(-1200)}`);
      return seen.splice(0, i).at(-1);
    };
    const send = (m) => ws.send(JSON.stringify(m));
    const chat = await until((m) => m.t === 'chat');
    await until((m) => m.t === 'status' && m.ready);
    const edit = async (content) => {
      send({ t: 'prompt', text: `edit:${JSON.stringify({ path: 'app.css', content })}` });
      const { item } = await until((m) => m.item?.type === 'changes');
      await until((m) => m.t === 'status' && !m.busy);
      return item;
    };
    const ended = () => until((m) => m.t === 'checksUpdate' && m.checks.status !== 'running');
    // Everything sent up to now has been dealt with.
    const flush = async () => {
      send({ t: 'diagnostics' });
      const before = seen.length;
      await waitFor(() => seen.findIndex((m, i) => i >= before && m.t === 'diagnostics') + 1, 'diagnostics');
      return seen;
    };
    return { ws, seen, until, send, chat, edit, ended, flush };
  };
  const saved = (chatId, itemId) => JSON.parse(readFileSync(path.join(cwd, `.screensquire/chats/${chatId}.json`), 'utf8')).items.find((x) => x.id === itemId);
  return { cwd, hub, join, saved };
}
const isUpdate = (m) => m.t === 'checksUpdate';

test('the hub runs checks for a card, tells everyone in the chat, and keeps how they ended', async (t) => {
  const { cwd, join, saved } = await hubWith(t, { good: script(''), bad: script("console.log('Error: no'); process.exit(1)"), slow: script("require('fs').writeFileSync('.git/started', ''); setInterval(() => {}, 1000)") });
  const c = await join();
  assert.deepEqual(c.chat.checks, [{ id: 'good', label: 'good', auto: false }, { id: 'bad', label: 'bad', auto: false }, { id: 'slow', label: 'slow', auto: false }]);
  const card = await c.edit('b{}\n');
  c.send({ t: 'runChecks', itemId: card.id, checkIds: ['nope'] });
  assert.match((await c.until((m) => m.t === 'error')).text, /not set up/);
  c.send({ t: 'runChecks', itemId: 'nope' });
  assert.match((await c.until((m) => m.t === 'error')).text, /not found/);

  c.send({ t: 'runChecks', itemId: card.id, checkIds: ['good', 'bad'] });
  assert.equal((await c.until(isUpdate)).checks.status, 'running');
  const end = await c.ended();
  assert.deepEqual([end.chatId, end.itemId, end.checks.status, end.checks.results.map((r) => r.status)], [c.chat.id, card.id, 'failed', ['passed', 'failed']]);
  assert.deepEqual(saved(c.chat.id, card.id).verify.checks, end.checks);

  // Someone who opens the chat in the middle of a run sees it.
  c.send({ t: 'runChecks', itemId: card.id, checkIds: ['slow'] });
  await waitFor(() => existsSync(path.join(cwd, '.git/started')));
  c.send({ t: 'open', id: c.chat.id });
  await c.until((m) => m.t === 'chat');
  assert.deepEqual((await c.until(isUpdate)).checks.results.map((r) => r.status), ['running']);
  c.send({ t: 'cancelChecks', itemId: card.id });
  assert.equal((await c.ended()).checks.status, 'cancelled');
});

test('the result of the checks and that of the page go out of date and come back each on their own', async (t) => {
  const { join, saved } = await hubWith(t, { good: script('') });
  const c = await join();
  const watchToken = '22222222-2222-4222-8222-222222222222';
  c.send({ t: 'prompt', text: `edit:${JSON.stringify({ path: 'app.css', content: 'b{}\n' })}`, verifyMeta: { watchToken, baselineHashes: [] } });
  const card = (await c.until((m) => m.item?.type === 'changes')).item;
  await c.until((m) => m.t === 'status' && !m.busy);
  const verify = () => saved(c.chat.id, card.id).verify;
  const stale = () => [verify().healthStale, verify().checksStale];
  const report = async (itemId = card.id) => {
    c.send({ t: 'verifyUpdate', itemId, watchToken, health: { status: 'clean', newCount: 0, recurringCount: 0, knownCount: 0, allBeforeCard: false, hasBaseline: true } });
    await c.flush();
  };
  const run = async (itemId = card.id) => {
    c.send({ t: 'runChecks', itemId });
    return c.ended();
  };
  await report();
  await run();
  assert.deepEqual(stale(), [false, false]);
  const save = async (content) => {
    c.send({ t: 'fileRead', requestId: 'r', itemId: card.id, path: 'app.css' });
    const { hash } = await c.until((m) => m.t === 'fileData');
    c.send({ t: 'fileWrite', requestId: 'w', itemId: card.id, path: 'app.css', content, hash });
    await c.until((m) => m.t === 'fileSaved');
  };
  await save('c{}\n');
  assert.deepEqual(stale(), [true, true]);
  await report();
  assert.deepEqual(stale(), [false, true]);
  await save('d{}\n');
  await run();
  assert.deepEqual(stale(), [true, false]);
  assert.deepEqual([verify().healthStaleReason, verify().checksStaleReason], ['edited', null]);

  await c.edit('e{}\n');
  assert.deepEqual([verify().healthStaleReason, verify().checksStaleReason], ['later-turn', 'later-turn']);
  await report(); // too late
  assert.deepEqual(stale(), [true, true]);
});

test('ten checks that fail at length stay within the limit of a card, and only the newest card keeps what they said', async (t) => {
  const loud = script("console.log(('Error: é' + 'x'.repeat(90) + '\\n').repeat(200)); process.exit(1)");
  const { join, saved } = await hubWith(t, Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`c${i}`, loud])));
  const c = await join();
  const watchToken = '22222222-2222-4222-8222-222222222222';
  const first = await c.edit('b{}\n');
  const run = async (itemId) => {
    c.send({ t: 'runChecks', itemId });
    await c.ended();
    const { verify } = saved(c.chat.id, itemId);
    assert.ok(Buffer.byteLength(JSON.stringify(verify)) <= MAX_VERIFY_PERSIST_BYTES);
    return verify.checks.results;
  };
  const before = await run(first.id);
  assert.equal(before.length, 10);
  assert.ok(before.every((r) => r.status === 'failed' && r.output.length > 200));
  c.send({ t: 'prompt', text: `edit:${JSON.stringify({ path: 'app.css', content: 'c{}\n' })}`, verifyMeta: { watchToken, baselineHashes: ['0'.repeat(16)] } });
  const second = (await c.until((m) => m.item?.type === 'changes')).item;
  await c.until((m) => m.t === 'status' && !m.busy);
  await run(second.id);
  const old = saved(c.chat.id, first.id).verify;
  assert.deepEqual([old.checks.results.length, old.checks.results.some((r) => r.output), old.baselineHashes], [10, false, []]);
});

test('no check starts while any chat works, nor goes on into a turn or a git action', async (t) => {
  // The check writes to the project for as long as it runs, and once more when it is told to stop.
  const writer = script("const fs = require('fs'); const w = (s) => fs.writeFileSync('app.css', s); process.on('SIGTERM', () => setTimeout(() => { w('last{}'); process.exit(1) }, 150)); w('check{}'); setInterval(() => {}, 1000)");
  const { cwd, join } = await hubWith(t, { writer });
  const [a, b] = [await join(), await join()];
  assert.notEqual(a.chat.id, b.chat.id);
  const css = () => readFileSync(path.join(cwd, 'app.css'), 'utf8');
  const card = await a.edit('b{}\n');
  b.send({ t: 'prompt', text: 'ask' });
  const { item } = await b.until((m) => m.item?.type === 'permission');
  a.send({ t: 'runChecks', itemId: card.id });
  assert.match((await a.until((m) => m.t === 'error')).text, /^Wait for the current turn or git action to finish/);
  b.send({ t: 'answer', id: item.id, option: 'yes' });
  await b.until((m) => m.t === 'status' && !m.busy);

  const start = async () => {
    a.send({ t: 'runChecks', itemId: card.id });
    await a.until((m) => isUpdate(m) && m.checks.status === 'running');
    await waitFor(() => css() === 'check{}', 'the check has begun');
  };
  // A turn in another chat: what the check did last is not that turn's doing.
  await start();
  b.send({ t: 'prompt', text: `edit:${JSON.stringify({ path: 'other.css', content: 'x{}\n' })}` });
  const other = (await b.until((m) => m.item?.type === 'changes')).item;
  assert.deepEqual(other.files.map((f) => f.path), ['other.css']);
  assert.equal(css(), 'last{}');
  assert.equal((await a.ended()).checks.status, 'cancelled');
  await b.until((m) => m.t === 'status' && !m.busy);

  // The same for a follow-up from the queue. An idle chat runs it at once.
  await start();
  a.send({ t: 'queue', id: '11111111-1111-4111-8111-111111111111', text: `edit:${JSON.stringify({ path: 'third.css', content: 'x{}\n' })}` });
  const third = (await a.until((m) => m.item?.type === 'changes')).item;
  assert.deepEqual(third.files.map((f) => f.path), ['third.css']);
  await a.until((m) => m.t === 'status' && !m.busy);

  // A git action, during whose wait for the check no other check can start.
  await start();
  a.send({ t: 'branch', name: 'topic', create: true });
  b.send({ t: 'runChecks', itemId: other.id });
  assert.match((await b.until((m) => m.t === 'error')).text, /^Wait for the current turn or git action/);
  assert.equal((await a.until((m) => m.t === 'gitDone')).error, undefined);
  assert.equal(css(), 'last{}');
});

test('checks with `auto` run once the last queued turn has ended well', async (t) => {
  const { cwd, join } = await hubWith(t, { auto: script("require('fs').appendFileSync('.git/runs', 'x')", { auto: true }), manual: script('process.exit(1)') });
  const [a, b] = [await join(), await join()];
  const runs = () => (existsSync(path.join(cwd, '.git/runs')) ? readFileSync(path.join(cwd, '.git/runs'), 'utf8').length : 0);
  const text = (content) => `edit:${JSON.stringify({ path: 'app.css', content })}`;
  a.send({ t: 'prompt', text: 'ask' });
  const { item } = await a.until((m) => m.item?.type === 'permission');
  a.send({ t: 'queue', text: text('b{}\n') });
  a.send({ t: 'queue', text: text('c{}\n') });
  await a.until((m) => m.t === 'queue' && m.queue.length === 2);
  a.send({ t: 'answer', id: item.id, option: 'yes' });
  await a.until((m) => m.item?.type === 'changes');
  const last = (await a.until((m) => m.item?.type === 'changes')).item;
  const end = await a.ended();
  assert.deepEqual([end.itemId, end.checks.results.map((r) => r.id), runs()], [last.id, ['auto'], 1]);

  // Not after a turn that was stopped, nor while another chat works.
  a.send({ t: 'prompt', text: `edit-wait:${JSON.stringify({ path: 'app.css', content: 'd{}\n' })}` });
  await waitFor(() => readFileSync(path.join(cwd, 'app.css'), 'utf8') === 'd{}\n');
  a.send({ t: 'cancel' });
  await a.until((m) => m.item?.type === 'changes');
  await a.until((m) => m.t === 'status' && !m.busy);
  b.send({ t: 'prompt', text: 'wait' });
  await b.until((m) => m.t === 'status' && m.busy);
  await a.edit('e{}\n');
  assert.equal((await a.flush()).some(isUpdate), false);
  assert.equal(runs(), 1);
  b.send({ t: 'cancel' });
});

// ---------- in the prompt ----------
test('failed checks reach the agent inside the fence of what is only data', () => {
  const output = Array.from({ length: 1000 }, (_, i) => `out ${i}`).join('\n');
  const checkFailures = [{ id: 'types', label: 'Types', status: 'failed', exitCode: 2, durationMs: 3400, summary: 'error TS1', output }, { id: 't', label: 'Tests', status: 'timeout', exitCode: null, durationMs: 60_000, summary: 'Timed out after 60 s' }];
  const [block] = buildPrompt({ text: 'fix', captures: [{ kind: 'check failures', images: [], contextFile: 'c.json', context: { checkFailures } }], first: false });
  const [, tag, inside] = /<(app-data-[0-9a-f]+)>\n([^]*)\n<\/\1>$/.exec(block.text);
  assert.ok(tag);
  assert.match(block.text, /^Attachment 1: check failures, no image\./);
  assert.match(inside, /Failed project checks \(2\):\n- Types: failed, exit code 2, 3\.4 s: error TS1\n {2}Output:\n {4}out 0\n/);
  assert.match(inside, /more in the context file[^]* {4}out 999\n- Tests: timeout, 60\.0 s: Timed out after 60 s/);
  assert.ok(inside.replace(/^ {4}/gm, '').length < 3400);
});
