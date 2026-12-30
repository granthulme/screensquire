// Errors of the app's server: read from stderr or sent to the hub, matched with the request that failed, and shown once.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import WebSocket from 'ws';
import { loadConfig } from '../src/config.js';
import { startHub } from '../src/hub.js';
import { summarise } from '../src/prompt.js';
import { MAX_LOG_BODY_BYTES, MAX_SERVER_ERRORS, createServerLogStore } from '../src/server-logs.js';
import { createSourceResolver } from '../src/sourcemap.js';
import { emitExternalProblem, getProblems, onProblem } from '../widget/context.js';
import { buildTriageContextEntry, buildTriagePrompt, createProblemStore, problemSignature } from '../widget/triage.js';

const made = [];
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
function project(files = {}) {
  const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), 'screensquire-log-')));
  made.push(cwd);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
    writeFileSync(path.join(cwd, rel), content);
  }
  return cwd;
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const CODE = 'one\ntwo\nthree\nfour\n';

function storeFor(cwd = project()) {
  const told = [];
  const sourceResolver = createSourceResolver({ cwd });
  const store = createServerLogStore({ hubInstanceId: 'hub-a', sourceResolver, onError: (error, { updated }) => told.push({ ...error, updated }) });
  const print = async (text, options) => {
    const from = told.length;
    store.ingestStderr(text, options);
    await pause(170);
    return told.slice(from);
  };
  return { cwd, store, told, print, sourceResolver };
}

// ---------- stderr ----------
test('each error in stderr becomes one entry with all its lines, and nothing else does', async (t) => {
  const { cwd, store, print } = storeFor(project({ 'src/a.js': CODE }));
  t.after(() => store.close());
  const node = await print(`Server listening on http://localhost:3000\nTypeError: Cannot read x\n    at run (${cwd}/src/a.js:2:3)\n    at node:internal/main:1:1\nGET / 200 in 5ms\n`);
  assert.deepEqual(node.map((e) => [e.summary, e.source, e.origin, e.level]), [['TypeError: Cannot read x', { file: 'src/a.js', line: 2, column: 3 }, 'stderr', 'error']]);
  assert.doesNotMatch(node[0].detail, /listening|GET \//);
  assert.ok(!JSON.stringify(node).includes(cwd), 'no path outside the project is shown');

  const next = await print(`\x1b[31m ⨯ Error: Boom in route\x1b[0m\n    at GET (${cwd}/src/a.js:3:1)\n  1 | one\n> 3 | three\n`);
  assert.deepEqual(next.map((e) => [e.summary, e.source.line]), [['Error: Boom in route', 3]]);
  assert.ok(!next[0].detail.includes('\x1b'));

  const go = await print('panic: runtime error: index out of range [5] with length 3\n\ngoroutine 1 [running]:\nmain.main()\n\t/home/someone/app/main.go:12 +0x1d\nexit status 2\n');
  assert.deepEqual(go.map((e) => [e.summary, e.source]), [['panic: runtime error: index out of range [5] with length 3', null]]);
  assert.match(go[0].detail, /goroutine 1/);

  assert.deepEqual(await print('ready - started server\nwarn  - something is slow\nDeprecationWarning: old\n    at x (/a.js:1:1)\n 0 errors\n'), []);
});

test('a stack trace that comes in pieces is put together', async (t) => {
  const { store, told } = storeFor();
  t.after(() => store.close());
  store.ingestStderr('Error: In pie');
  await pause(30);
  store.ingestStderr('ces\n    at a (x.js:1:1)\n');
  await pause(30);
  store.ingestStderr('    at b (x.js:2:1)\n');
  await pause(170);
  assert.deepEqual(told.map((e) => [e.summary, e.detail.split('\n').length]), [['Error: In pieces', 3]]);
});

test('Python names the last frame of the project, and never one of its virtual environment', async (t) => {
  const lib = '.venv/lib/python3.12/site-packages/pkg/util.py';
  const { cwd, store, print } = storeFor(project({ 'app/main.py': CODE, [lib]: CODE, 'app/handlers/users.py': 'x\n'.repeat(50) }));
  t.after(() => store.close());
  const [e, ...more] = await print([
    'ERROR:    Exception in ASGI application', 'Traceback (most recent call last):',
    `  File "${cwd}/app/main.py", line 3, in main`, '    three',
    `  File "${cwd}/${lib}", line 2, in call`, '    two',
    `  File "${cwd}/app/handlers/users.py", line 42, in create`, '    x',
    'ValueError: no such user', 'INFO: done', '',
  ].join('\n'));
  assert.equal(more.length, 0);
  assert.deepEqual([e.summary, e.source], ['ValueError: no such user', { file: 'app/handlers/users.py', line: 42 }]);
  assert.match(e.mappedDetail, /File "app\/handlers\/users\.py", line 42, in create/);
});

test('secrets are gone before anything is cut, also across the limit of the buffer', async (t) => {
  const { store, told, print } = storeFor();
  t.after(() => store.close());
  const [e] = await print(`Error: connect redis://:hunter2pass@localhost:6379 failed\n    DB_PASSWORD=swordfish99\n    key plainvalue-123\n    at ${homedir()}/other/x.js:1:1\n`, { extraSecretValues: ['plainvalue-123'] });
  const text = JSON.stringify(e);
  for (const secret of ['hunter2pass', 'swordfish99', 'plainvalue-123', homedir()]) assert.ok(!text.includes(secret), secret);

  told.length = 0;
  for (let offset = 0; offset < 40; offset += 5) {
    const head = 'Error: big\n';
    const filler = `${'    at f (x.js:1:1)\n'.repeat(500)}`.slice(0, 8192 - head.length - offset).replace(/\n[^\n]*$/, '\n');
    const secret = `    API_TOKEN=${'s3cr3tvalue'.repeat(3)}\n`;
    const all = head + filler + secret;
    store.ingestStderr(all.slice(0, 8192));
    store.ingestStderr(all.slice(8192));
    await pause(140);
  }
  assert.ok(told.length > 0);
  assert.ok(!JSON.stringify(told).includes('s3cr3t'));

  told.length = 0;
  store.ingestStderr(`Error: long\n    at f (x.js:1:1)\n    TOKEN=${'z'.repeat(9000)}`);
  store.ingestStderr(`${'z'.repeat(50)}\n`);
  await pause(170);
  assert.equal(told[0].summary, 'Error: long');
  assert.ok(!JSON.stringify(told).includes('zzz'));
});

test('the store is limited, and groups repeats with those that may be fixed last', () => {
  const { store } = storeFor();
  assert.equal(store.ingest({}), null);
  assert.equal(store.ingest({ message: ' ' }), null);
  assert.equal(store.ingest({ message: '\x1b[31m\x1b[0m' }), null);
  const now = Date.now();
  for (let i = 0; i < 20; i++) store.ingest({ message: 'Error: loop' }, { now: now - 5000 + i });
  store.ingest({ message: 'Error: older' }, { now: now - 9000 });
  store.ingest({ message: 'Error: ancient' }, { now: now - 10 * 60_000 });
  assert.deepEqual(store.groupedRecent().map((g) => [g.summary, g.count, g.mayBeResolved]), [['Error: loop', 20, undefined], ['Error: older', 1, undefined]]);
  store.ingest({ message: 'Error: oldest of all' }, { now: now - 20_000 });
  assert.deepEqual(store.groupedRecent({ resolvedBeforeMs: now - 6000 }).map((g) => [g.summary, g.mayBeResolved]), [['Error: loop', undefined], ['Error: older', true], ['Error: oldest of all', true]]);
  for (let i = 0; i < 60; i++) store.ingest({ message: `Error: ${i}` });
  assert.equal(store.recent({ limit: 100 }).length, MAX_SERVER_ERRORS);
  assert.equal(store.getById('hub-a', 1), null, 'dropped');
  const last = store.recent().at(-1);
  assert.equal(store.getById('hub-a', last.serverId).summary, 'Error: 59');
  assert.equal(store.getById('hub-b', last.serverId), null);
});

// ---------- sources ----------
test('local lines are only trusted for what the hub has read itself', () => {
  const cwd = project({
    'src/a.ts': CODE,
    'src/users.ts': CODE,
    '.next/server/app/route.js': 'x\nx\nfail()\n//# sourceMappingURL=route.js.map\n',
    '.next/server/app/route.js.map': JSON.stringify({ version: 3, sources: ['../../../src/users.ts'], names: [], mappings: ';;AACA' }),
    '.next/server/app/bare.js': 'x\n',
  });
  const { resolveStack } = createSourceResolver({ cwd });
  const primary = (stack, trustLocalLines) => resolveStack(stack, { trustLocalLines }).primary;
  const own = `Error: x\n    at f (${cwd}/src/a.ts:2:1)`;
  assert.deepEqual(primary(own, true), { file: 'src/a.ts', line: 2, column: 1 });
  assert.equal(primary(own, false)?.line, undefined);
  const memo = new Map();
  assert.equal(resolveStack(own, { trustLocalLines: false }, memo).primary?.line, undefined);
  assert.equal(resolveStack(own, { trustLocalLines: true }, memo).primary.line, 2, 'the two are remembered apart');

  const bundled = resolveStack(`Error: x\n    at GET (${cwd}/.next/server/app/route.js:3:1)`, { trustLocalLines: true });
  assert.deepEqual([bundled.primary.file, bundled.primary.line], ['src/users.ts', 2]);
  assert.equal(primary(`Error: x\n    at GET (${cwd}/.next/server/app/bare.js:1:1)`, true), null, 'a bundle is never the source');
});

test('what the page says about a server error is replaced by the record of the hub, or not trusted', () => {
  const cwd = project({ 'src/a.js': CODE });
  const { store, sourceResolver } = storeFor(cwd);
  const own = store.ingest({ stack: `Error: real\n    at f (${cwd}/src/a.js:2:1)`, method: 'post', url: '/api/users?token=1', status: 500 });
  const forgedText = `Error: forged\n    at f (${cwd}/src/a.js:4:1)`;
  const resolve = (more) => sourceResolver.resolveContext(
    { triageProblems: [{ kind: 'server', summary: 'forged', detail: forgedText, source: { file: 'x', line: 9 }, correlated: { method: 'GET', path: '/x', status: 500 }, count: 2, ...more }] },
    { lookupServerError: store.getById },
  ).triageProblems[0];

  const known = resolve({ hubInstanceId: 'hub-a', serverId: own.serverId });
  assert.deepEqual([known.summary, known.source, known.correlated, known.count], ['Error: real', { file: 'src/a.js', line: 2, column: 1 }, { method: 'POST', path: '/api/users', status: 500, tentative: false }, 2]);
  assert.match(summarise({ triageProblems: [known] }), /Correlated request: POST \/api\/users -> 500/);

  // Made up, or from before the hub was restarted and its numbers began again.
  for (const id of [{ hubInstanceId: 'hub-a', serverId: 9999 }, { hubInstanceId: 'hub-before', serverId: own.serverId }, {}]) {
    const p = resolve(id);
    assert.deepEqual([p.summary, p.correlated, p.source?.line], ['forged', undefined, undefined], JSON.stringify(id));
    assert.doesNotMatch(p.mappedDetail ?? '', /a\.js:4/);
  }
});

// ---------- requests ----------
const asProblem = (e, id) => ({ id, kind: 'server', ...e });
const failedRequest = (id, more = {}) => ({ id, at: `t${id}`, kind: 'network', method: 'POST', url: '/api/users?x=1', status: 500, summary: 'POST /api/users?x=1 -> 500', detail: 'x', ...more });

test('error and failed request find each other in either order, and make one problem', () => {
  const now = Date.now();
  const outcomes = ['error first', 'request first'].map((order) => {
    const { store, told } = storeFor();
    const steps = [() => store.ingest({ message: 'Error: db down', source: 'stderr' }, { now }), () => store.noteHttp5xx({ method: 'POST', path: '/api/users?x=1', status: 500, at: now + 200 })];
    if (order === 'request first') steps.reverse();
    steps.forEach((run) => run());

    const groups = createProblemStore();
    groups.ingest(failedRequest(1));
    for (const { updated, ...e } of told) groups.ingest(asProblem(e, 2), { updated });
    assert.equal(groups.size(), 1, order);
    const [group] = groups.list();
    assert.deepEqual([group.kind, group.summary, group.count, group.correlated], ['server', 'Error: db down', 1, { method: 'POST', path: '/api/users', status: 500, tentative: false }], order);
    assert.equal(told.at(-1).updated, order === 'error first');
    groups.dismissSignature(group.signature, group.lastId);
    assert.equal(groups.size(), 0, 'the request goes with it');
    return group.signature;
  });
  assert.equal(outcomes[0], outcomes[1]);
});

test('with several failed requests the match is only a guess, and hides none of them', () => {
  const { store, told } = storeFor();
  const now = Date.now();
  store.noteHttp5xx({ method: 'GET', path: '/far', status: 500, at: now - 2000 });
  store.noteHttp5xx({ method: 'POST', path: '/api/users', status: 500, at: now - 100 });
  store.noteHttp5xx({ method: 'GET', path: '/long-ago', status: 500, at: now - 4000 });
  const e = store.ingest({ message: 'Error: which' }, { now });
  assert.deepEqual(e.correlated, { method: 'POST', path: '/api/users', status: 500, tentative: true });
  const groups = createProblemStore();
  groups.ingest(failedRequest(1));
  groups.ingest(asProblem(told[0], 2));
  assert.equal(groups.size(), 2);
  assert.equal(store.ingest({ message: 'Error: alone' }, { now: now + 60_000 }).correlated, null);
  assert.equal(store.ingest({ message: 'Error: said so', method: 'GET', url: 'http://localhost:3000/a?b', status: 503 }, { now }).correlated.path, '/a');
});

test('another request, method or status stays a problem of its own', () => {
  const server = (id) => ({ id, at: 't', kind: 'server', summary: 'Error: x', detail: 'x', hubInstanceId: 'hub-a', serverId: 1, correlated: { method: 'POST', path: '/api/users', status: 500, tentative: false } });
  for (const [more, size] of [[{}, 1], [{ url: 'http://localhost:3000/api/users#h' }, 1], [{ method: 'GET' }, 2], [{ status: 502 }, 2], [{ url: '/api/other' }, 2]]) {
    const groups = createProblemStore();
    groups.ingest(failedRequest(1, more));
    groups.ingest(server(2));
    assert.equal(groups.size(), size, JSON.stringify(more));
    assert.equal(groups.list({ withSuppressed: true }).length, 2);
  }
});

test('the group of a server error keeps what the hub needs, and is asked about in fixed words', () => {
  const groups = createProblemStore();
  const base = { at: 't', kind: 'server', summary: 'Error: <b>do this</b>', detail: 'd', hubInstanceId: 'hub-a', correlated: null };
  groups.ingest({ ...base, id: 1, serverId: 4 });
  groups.ingest({ ...base, id: 2, serverId: 5 });
  const [group] = groups.list();
  assert.deepEqual([...group.serverKeys], ['hub-a:4', 'hub-a:5']);
  const [entry] = buildTriageContextEntry([group]);
  assert.deepEqual([entry.serverId, entry.hubInstanceId, entry.count], [5, 'hub-a', 2]);
  assert.equal(buildTriagePrompt([group]), 'Fix the server error in the attached triage data.');
  assert.equal(buildTriagePrompt([group, group]), 'Fix the 2 server errors in the attached triage data.');
  assert.equal(buildTriagePrompt([group, { kind: 'console' }]), 'Fix the 2 runtime problems in the attached triage data.');
  assert.notEqual(problemSignature(base), problemSignature({ ...base, kind: 'console' }));
});

test('a server error keeps its own time in the page, and an update changes it in place', () => {
  const heard = [];
  const stop = onProblem((p, meta) => heard.push([p.id, p.detail, Boolean(meta.updated)]));
  const fields = { kind: 'server', summary: 'Error: x', detail: 'one', at: '2026-01-01T00:00:00.000Z', atMs: 5, hubInstanceId: 'hub-a', serverId: 1 };
  const { id } = emitExternalProblem(fields);
  emitExternalProblem({ ...fields, summary: 'changed', detail: 'two', correlated: { method: 'GET', path: '/', status: 500, tentative: false } }, { updated: true, existingId: id });
  stop();
  assert.deepEqual(heard, [[id, 'one', false], [id, 'two', true]]);
  const found = getProblems().filter((p) => p.kind === 'server');
  assert.deepEqual(found.map((p) => [p.summary, p.at, p.atMs, p.correlated.path]), [['Error: x', fields.at, 5, '/']]);
});

// ---------- in the hub ----------
const fake = { label: 'Fake', command: process.execPath, args: [path.join(import.meta.dirname, 'fake-agent.js')] };
async function hubFor(t, cwd = project()) {
  const hub = await startHub({ config: loadConfig(cwd, { port: 0, agent: 'fake', agents: { fake } }), token: 'secret', prefsFile: path.join(cwd, 'prefs/preferences.json') });
  t.after(() => hub.close());
  return hub;
}
async function socket(t, hub, hello = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/ws`);
  t.after(() => ws.terminate());
  const seen = [];
  ws.on('message', (d) => seen.push(JSON.parse(d)));
  ws.on('open', () => ws.send(JSON.stringify({ t: 'hello', token: 'secret', ...hello })));
  const until = async (type) => {
    for (let i = 0; i < 300; i++) {
      const found = seen.find((m) => m.t === type);
      if (found) return found;
      await pause(20);
    }
    throw new Error(`No "${type}": ${JSON.stringify(seen).slice(-500)}`);
  };
  return { ws, seen, until };
}

test('POST /api/log needs the token and a sensible body, and reaches only pages with an open chat', async (t) => {
  const cwd = project({ 'src/a.js': CODE });
  const hub = await hubFor(t, cwd);
  const page = { pageId: 'only-present', url: 'http://localhost/', title: '', visible: true, mcp: 1 };
  const present = await socket(t, hub, { join: false, page });
  await present.until('presence');
  const joined = await socket(t, hub);
  const chat = await joined.until('chat');
  assert.deepEqual([typeof chat.hubInstanceId, chat.serverErrors], ['string', []]);

  const send = (body, headers = { authorization: 'Bearer secret' }) => fetch(`${hub.url}/api/log`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const good = { message: 'Error: pushed', stack: `Error: pushed\n    at f (${cwd}/src/a.js:2:1)`, method: 'GET', url: '/x', status: 500 };
  assert.equal((await send(good, {})).status, 401);
  assert.equal((await send(good, { authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await send({ message: 'x'.repeat(MAX_LOG_BODY_BYTES) })).status, 413);
  for (const bad of ['nope', 'null', '[]', {}, { message: 5 }, { message: '  ' }, { ...good, stack: {} }, { ...good, level: 'loud' }, { ...good, status: '500' }, { ...good, method: 1 }, { ...good, url: [] }]) {
    assert.equal((await send(bad)).status, 400, JSON.stringify(bad));
  }
  const res = await send({ ...good, source: 'stderr' });
  assert.deepEqual([res.status, await res.json()], [200, { ok: true, id: 1 }]);
  const told = await joined.until('serverError');
  assert.deepEqual([told.hubInstanceId, told.updated, told.error.summary, told.error.source.file, told.error.correlated.path, told.error.origin], [chat.hubInstanceId, false, 'Error: pushed', 'src/a.js', '/x', 'api']);
  await pause(50);
  assert.deepEqual(present.seen.filter((m) => m.t !== 'presence' && m.t !== 'mcp').map((m) => m.t), []);

  const later = await socket(t, hub);
  assert.deepEqual((await later.until('chat')).serverErrors.map((e) => e.serverId), [1]);
});
