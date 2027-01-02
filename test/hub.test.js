import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir, uptime } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import WebSocket from 'ws';
import { readSettings } from '../src/acp.js';
import { Chat, MAX_QUEUE, MAX_VERIFY_PERSIST_BYTES, QUEUE_DRAIN_DELAY_MS, enforceVerifyStorageBudget, sanitizeHealth, sanitizeVerifyMeta } from '../src/chat.js';
import { DEFAULT_CAPTURES, loadConfig } from '../src/config.js';
import { MAX_TURN_FILES } from '../src/git.js';
import { WIDGET_FILES } from '../src/hub-http.js';
import { createHub, startHub } from '../src/hub.js';
import { DEFAULT_PREFS, cleanPrefs, comboOf, enterCombo, isUsable, keyLabels } from '../widget/prefs.js';
import { REDACTED, redactText, toPlain } from '../widget/redact.js';
import { configureFakeSsh } from './git-ssh-fixture.js';

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const cwd = mkdtempSync(path.join(tmpdir(), 'screensquire-'));
const fake = { label: 'Fake', command: process.execPath, args: [path.join(import.meta.dirname, 'fake-agent.js')] };
const options = () => ({ config: loadConfig(cwd, { port: 0, agent: 'fake', agents: { fake, missing: { command: 'no-such-agent-binary' } } }), token: 'secret', prefsFile: path.join(cwd, 'prefs/preferences.json') });
let hub;
before(async () => {
  hub = await startHub(options());
});
after(() => hub.close());

function client({ token = 'secret', chat, at = hub } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${at.port}/ws`);
  const seen = [];
  const waiters = [];
  ws.on('open', () => ws.send(JSON.stringify({ t: 'hello', token, chat })));
  ws.on('message', (d) => {
    seen.push(JSON.parse(d));
    waiters.forEach((w) => w());
  });
  const until = (match) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out. Seen: ${JSON.stringify(seen).slice(-1500)}`)), 8000);
      const look = () => {
        const i = seen.findIndex(match);
        if (i < 0) return;
        clearTimeout(timer);
        waiters.splice(waiters.indexOf(look), 1);
        const [hit] = seen.splice(0, i + 1).slice(-1);
        resolve(hit);
      };
      waiters.push(look);
      look();
    });
  return { ws, until, send: (m) => ws.send(JSON.stringify(m)), closed: new Promise((r) => ws.on('close', r)) };
}
const isReady = (m) => m.t === 'status' && m.ready && !m.busy;
const agentText = (m) => m.t === 'append' || (m.t === 'item' && m.item.type === 'agent');

const raw = (method, url, headers) =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: hub.port, path: url, method, headers }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d)).on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });

test('createHub and startHub return exactly their documented keys', () => {
  const bare = createHub(options());
  try {
    assert.deepEqual(Object.keys(bare).sort(), ['close', 'config', 'handle', 'serverLogs', 'snapshotViteModules', 'token', 'upgrade']);
  } finally {
    bare.close();
  }
  assert.deepEqual(Object.keys(hub).sort(), ['close', 'closeSync', 'config', 'handle', 'port', 'serverLogs', 'snapshotViteModules', 'token', 'upgrade', 'url']);
});

const widgetDir = path.join(import.meta.dirname, '../widget');
const srcDir = path.join(import.meta.dirname, '../src');

test('every widget module is served, at the root and under a base', async (t) => {
  for (const name of readdirSync(widgetDir).filter((f) => f.endsWith('.js'))) assert.ok(WIDGET_FILES[`/${name}`], `widget/${name} is not in WIDGET_FILES`);
  const base = '/__screensquire';
  const mounted = createHub({ ...options(), base });
  const server = http.createServer((req, res) => mounted.handle(req, res));
  t.after(() => {
    mounted.close();
    server.closeAllConnections();
    server.close();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  for (const at of [`http://127.0.0.1:${hub.port}`, `http://127.0.0.1:${server.address().port}${base}`]) {
    for (const file of Object.keys(WIDGET_FILES)) {
      const res = await fetch(at + file);
      await res.arrayBuffer();
      assert.equal(res.status, 200, at + file);
      const type = { '.js': 'text/javascript', '.svg': 'image/svg+xml', '.jpeg': 'image/jpeg' }[path.extname(file)];
      assert.equal(res.headers.get('content-type').split(';')[0], type, at + file);
    }
  }
});

test('the replay module is served, and its shortcut never takes over a combination in use', () => {
  assert.ok(WIDGET_FILES['/flow.js']);
  const combo = 'Alt+Shift+KeyY';
  assert.equal(DEFAULT_PREFS.keys.replay, combo);
  assert.equal(cleanPrefs({ keys: { screen: 'F8' } }).keys.replay, combo);
  const { keys } = cleanPrefs({ keys: { clip: combo } });
  assert.deepEqual([keys.clip, keys.replay], [combo, '']);
});

test('the audit modules are served, and the shortcut never takes over a combination in use', () => {
  assert.ok(WIDGET_FILES['/audit.js'] && WIDGET_FILES['/audit-ui.js']);
  const combo = 'Alt+Shift+KeyA';
  assert.equal(cleanPrefs({}).keys.audit, combo);
  const { keys } = cleanPrefs({ keys: { clip: combo } });
  assert.deepEqual([keys.clip, keys.audit], [combo, '']);
  assert.deepEqual([{}, { auditAfterTurn: true }, { auditAfterTurn: 'yes' }].map((p) => cleanPrefs(p).auditAfterTurn), [false, true, false]);
});

test('the modules of the widget and of the hub import each other one way only', () => {
  const importsOf = (dir, name) => [...readFileSync(path.join(dir, name), 'utf8').matchAll(/^(?:import|export)\s(?:[^'";]*?\sfrom\s*)?['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  const graphOf = (dir, names) => new Map(names.map((name) => [name, importsOf(dir, name)]));
  const assertAcyclic = (graph) => {
    const done = new Set();
    const visit = (name, trail) => {
      assert.ok(!trail.includes(name), `Import cycle: ${[...trail, name].join(' -> ')}`);
      if (done.has(name) || !graph.has(name)) return;
      for (const spec of graph.get(name)) if (spec.startsWith('./')) visit(spec.slice(2), [...trail, name]);
      done.add(name);
    };
    for (const name of graph.keys()) visit(name, []);
  };

  const widget = graphOf(widgetDir, readdirSync(widgetDir).filter((f) => f.endsWith('.js')));
  assert.ok(widget.get('app.js').length > 5, 'the imports are found');
  for (const [name, specs] of widget) {
    for (const spec of specs) {
      assert.match(spec, /^\.\/[\w-]+\.js$/, `widget/${name}`);
      assert.ok(WIDGET_FILES[spec.slice(1)], `widget/${name} imports ${spec}, which is not served`);
      assert.notEqual(spec, './app.js', `widget/${name}`);
    }
  }
  assertAcyclic(widget);

  const hubModules = graphOf(srcDir, readdirSync(srcDir).filter((f) => /^hub.*\.js$/.test(f)));
  assert.ok(hubModules.get('hub.js').includes('./hub-http.js'), 'the imports are found');
  for (const [name, specs] of hubModules) if (name !== 'hub.js') assert.equal(specs.includes('./hub.js'), false, `src/${name}`);
  assertAcyclic(hubModules);
});

test('a prompt with a capture reaches the agent with image, summary and saved files', async () => {
  const c = client();
  await c.until(isReady);
  c.send({ t: 'set', id: 'model', value: 'big' });
  await c.until((m) => m.t === 'status' && m.settings[0].value === 'big');
  c.send({ t: 'prompt', text: 'fix it', captures: [{ kind: 'screenshot', images: [PNG], context: { url: 'http://localhost/cart' } }] });
  assert.match((await c.until(agentText)).item.text, /^big\|/);
  const blocks = JSON.parse((await c.until((m) => m.t === 'append')).text);
  assert.equal(blocks.at(-1).text, 'fix it');
  assert.equal(blocks.at(-2).type, 'image');
  assert.match(blocks.at(-3).text, /http:\/\/localhost\/cart/);
  const [dir] = readdirSync(path.join(cwd, '.screensquire/captures'));
  assert.deepEqual(readdirSync(path.join(cwd, '.screensquire/captures', dir)).sort(), ['context.json', 'image-1.png']);
  assert.equal(readFileSync(path.join(cwd, '.screensquire/.gitignore'), 'utf8'), '*\n');
  c.ws.close();
});

test('permission requests wait for the user, and stopping cancels them', async () => {
  const c = client();
  await c.until(isReady);
  c.send({ t: 'prompt', text: 'ask' });
  const { item } = await c.until((m) => m.item?.type === 'permission');
  assert.equal(item.title, 'Run this command?');
  assert.equal(item.detail, 'rm x');
  c.send({ t: 'answer', id: item.id, option: 'no' });
  assert.match((await c.until(agentText)).item.text, /"optionId":"no"/);
  await c.until(isReady);
  c.send({ t: 'prompt', text: 'ask' });
  await c.until((m) => m.item?.type === 'permission');
  c.send({ t: 'cancel' });
  await c.until((m) => m.item?.answer === 'cancelled');
  await c.until(isReady);
  c.ws.close();
});

test('a chat survives a page reload, an agent crash and a hub restart', async () => {
  const a = client();
  const { id } = await a.until((m) => m.t === 'chat');
  await a.until(isReady);
  a.send({ t: 'prompt', text: 'hello' });
  await a.until(isReady);
  a.ws.close();
  const b = client({ chat: id });
  assert.equal((await b.until((m) => m.t === 'chat')).items[0].text, 'hello');
  b.send({ t: 'prompt', text: 'die' });
  assert.match((await b.until((m) => m.item?.type === 'error')).item.text, /code 3/);
  await b.until((m) => m.t === 'status' && !m.busy);
  b.send({ t: 'prompt', text: 'again' });
  await b.until(agentText);
  await b.until(isReady);
  b.ws.close();
  const second = await startHub(options());
  try {
    const c = client({ chat: id, at: second });
    const chat = await c.until((m) => m.t === 'chat');
    assert.ok(chat.items.some((x) => x.text === 'again'));
    assert.ok(!chat.items.some((x) => x.type === 'notice'));
    c.ws.close();
  } finally {
    await second.close();
  }
});

test('earlier chats are listed, searched, reopened, deleted and restored', async () => {
  const c = client();
  const first = (await c.until((m) => m.t === 'chat')).id;
  await c.until(isReady);
  c.send({ t: 'prompt', text: 'Paint the\n shed Purple' });
  await c.until(agentText);
  await c.until(isReady);
  c.send({ t: 'new' });
  const second = (await c.until((m) => m.t === 'chat')).id;
  const list = async (query) => {
    c.send({ t: 'history', query });
    return (await c.until((m) => m.t === 'history')).chats;
  };
  const [top, ...rest] = await list('');
  assert.deepEqual([top.id, top.title, top.agent, top.text], [first, 'Paint the shed Purple', 'Fake', undefined]);
  assert.ok(!rest.some((x) => x.id === second)); // nothing said in it yet
  assert.deepEqual((await list('shed purple')).map((x) => x.id), [first]);
  assert.deepEqual(await list('no such words'), []);
  c.send({ t: 'open', id: first });
  assert.equal((await c.until((m) => m.t === 'chat')).items[0].text, 'Paint the\n shed Purple');
  await c.until(isReady);
  c.send({ t: 'prompt', text: 'wait' });
  await c.until((m) => m.t === 'status' && m.busy);
  assert.equal((await list(''))[0].state, 'working');
  c.send({ t: 'delete', id: first });
  assert.match((await c.until((m) => m.t === 'error')).text, /still working/);
  c.send({ t: 'cancel' });
  await c.until(isReady);
  const file = path.join(cwd, '.screensquire/chats', `${first}.json`);
  c.send({ t: 'delete', id: first });
  await c.until((m) => m.t === 'deleted' && m.id === first);
  assert.ok(!existsSync(file));
  assert.deepEqual(await list('shed purple'), []);
  c.send({ t: 'undelete', id: first });
  await c.until((m) => m.t === 'undeleted');
  assert.ok(existsSync(file));
  c.send({ t: 'open', id: '../../package' });
  assert.match((await c.until((m) => m.t === 'error')).text, /no longer there/);
  c.ws.close();
});

test('a chat whose agent was removed from the config still opens', async () => {
  const id = '00000000-0000-4000-8000-000000000000';
  writeFileSync(path.join(cwd, '.screensquire/chats', `${id}.json`), JSON.stringify({ id, agent: 'retired', items: [{ type: 'user', text: 'old one' }], sessionId: 'x', chosen: {} }));
  const c = client();
  await c.until(isReady);
  c.send({ t: 'open', id });
  const chat = await c.until((m) => m.t === 'chat');
  assert.deepEqual([chat.agent, chat.items[0].text, chat.items[1].type], ['fake', 'old one', 'notice']);
  await c.until(isReady);
  c.ws.close();
});

test('a missing agent program is explained', async () => {
  const c = client();
  await c.until(isReady);
  c.send({ t: 'new', agent: 'missing' });
  assert.match((await c.until((m) => m.item?.type === 'error')).item.text, /not installed/);
  c.ws.close();
});

test('strangers are kept out', async () => {
  assert.equal(await client({ token: 'wrong' }).closed, 4401);
  const local = { host: `localhost:${hub.port}`, origin: 'http://localhost:5173' };
  assert.equal((await raw('POST', '/token', local)).status, 200);
  assert.equal((await raw('POST', '/token', { host: local.host })).status, 403); // not a page
  assert.equal((await raw('POST', '/token', { ...local, 'cf-connecting-ip': '1.2.3.4' })).status, 403); // tunnel
  assert.equal((await raw('POST', '/token', { ...local, origin: 'https://evil.example' })).status, 403);
  assert.equal((await raw('GET', '/', { host: 'evil.example' })).status, 403); // DNS rebinding
  assert.equal((await raw('POST', '/api/state', local)).status, 401);
  const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/ws`, { origin: 'https://evil.example' });
  assert.match((await new Promise((r) => ws.on('error', r))).message, /403/);
});

test('a native app can push state and captures', async () => {
  const c = client();
  await c.until(isReady);
  const call = (route, body) => fetch(`${hub.url}/api/${route}`, { method: 'POST', headers: { authorization: 'Bearer secret' }, body: JSON.stringify(body) });
  assert.equal((await call('state', { app: 'game', state: { level: 3, apiToken: 'abc' } })).status, 200);
  assert.equal((await call('capture', { app: 'game', image: PNG, state: { hp: 5 } })).status, 200);
  assert.deepEqual((await c.until((m) => m.t === 'attach')).capture.context.appState, { game: { hp: 5 } });
  assert.equal((await call('capture', { image: 'nope' })).status, 400);
  c.send({ t: 'prompt', text: 'x', captures: [{ images: [PNG], context: {} }] });
  await c.until(isReady);
  const dirs = readdirSync(path.join(cwd, '.screensquire/captures')).sort();
  const saved = JSON.parse(readFileSync(path.join(cwd, '.screensquire/captures', dirs.at(-1), 'context.json')));
  assert.deepEqual(saved.pushedState.game.state, { level: 3, apiToken: REDACTED });

  c.send({ t: 'prompt', text: 'x', captures: [{ images: [PNG], context: { annotations: { count: 1, tools: { redact: 1 } } } }] });
  await c.until(isReady);
  const last = readdirSync(path.join(cwd, '.screensquire/captures')).filter((d) => !dirs.includes(d));
  assert.equal(last.length, 1);
  assert.equal('pushedState' in JSON.parse(readFileSync(path.join(cwd, '.screensquire/captures', last[0], 'context.json'))), false, 'not with a redaction');
  c.ws.close();
});

test('secrets are removed and hostile values survive', () => {
  const loop = { password: 'hunter2', nested: '{"access_token":"abc","name":"Ann"}', ok: true };
  loop.self = loop;
  assert.deepEqual(toPlain(loop), { password: REDACTED, nested: { access_token: REDACTED, name: 'Ann' }, ok: true, self: '[circular]' });
  assert.equal(redactText('/cb?token=abc&page=2'), `/cb?token=${REDACTED}&page=2`);
  assert.equal(redactText('Bearer abcdefghijklmnop'), REDACTED);
  assert.equal(toPlain({ monkey: 'banana', keyboard: 1 }).monkey, 'banana');
});

test('settings are read from both ACP styles', () => {
  const one = readSettings({ configOptions: [{ id: 'model', category: 'model', type: 'select', name: 'Model', currentValue: 'a', options: [{ value: 'a', name: 'A' }] }], modes: { currentModeId: 'm', availableModes: [{ id: 'm', name: 'M' }] } });
  assert.deepEqual(one.map((s) => [s.id, s.via]), [['model', 'config'], ['mode', 'mode']]);
});

test('preferences are shared by every chat and keep only valid values', async () => {
  const get = async () => (await fetch(`${hub.url}/prefs`)).json();
  assert.deepEqual(await get(), DEFAULT_PREFS);
  const [a, b] = [client(), client()];
  await Promise.all([a.until(isReady), b.until(isReady)]);
  a.send({ t: 'prefs', prefs: { theme: 'light', send: 'Mod+Enter', newline: 'Enter', keys: { screen: 'F8', region: '', clip: '<b>' }, extra: 1 } });
  const { prefs } = await b.until((m) => m.t === 'prefs');
  assert.deepEqual(prefs, { theme: 'light', send: 'Mod+Enter', newline: 'Enter', keys: { ...DEFAULT_PREFS.keys, screen: 'F8', region: '' }, cleanupModels: {}, panel: DEFAULT_PREFS.panel, errorBadge: true, auditAfterTurn: false });
  assert.deepEqual(await get(), prefs);
  a.ws.close();
  b.ws.close();
  assert.equal(cleanPrefs({ send: 'Enter', newline: 'Enter' }).newline, 'Shift+Enter');
});

test('key combinations are read by position and shown per platform', () => {
  assert.equal(comboOf({ code: 'KeyS', key: 'Í', altKey: true, shiftKey: true }), 'Alt+Shift+KeyS');
  assert.equal(comboOf({ code: 'ShiftLeft', shiftKey: true }), null);
  assert.deepEqual([isUsable('Shift+KeyS'), isUsable('Alt+KeyS'), isUsable('F8')], [false, true, true]);
  assert.equal(enterCombo({ metaKey: true }, true), 'Mod+Enter');
  assert.equal(enterCombo({ metaKey: true }, false), 'Enter');
  assert.deepEqual(keyLabels('Alt+Shift+KeyS', true), ['⌥', '⇧', 'S']);
  assert.deepEqual(keyLabels('Mod+Enter', false), ['Ctrl', 'Enter']);
});

test('git hub: turn changes card, secret redaction, crash/cancel cards, inline edit, revert, and overlapping chats', async () => {
  const gitCwd = mkdtempSync(path.join(tmpdir(), 'screensquire-hub-git-'));
  const run = (...args) => execFileSync('git', args, { cwd: gitCwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  run('init', '-q', '-b', 'main');
  run('config', 'user.name', 'T');
  run('config', 'user.email', 't@example.com');
  run('config', 'commit.gpgsign', 'false');
  const origCss = '.card {\n  padding: 8px;\n}\n/* 1 */\n/* 2 */\n/* 3 */\n/* 4 */\n/* 5 */\n/* 6 */\n/* 7 */\n.btn {\n  margin: 4px;\n}\n';
  writeFileSync(path.join(gitCwd, 'app.css'), origCss);
  writeFileSync(path.join(gitCwd, '.env'), 'API_KEY=old\n');
  symlinkSync('.env', path.join(gitCwd, 'link.txt'));
  run('add', 'app.css');
  run('commit', '-qm', 'init');

  const slowFake = {
    label: 'SlowFake',
    command: process.execPath,
    args: [path.join(import.meta.dirname, 'fake-agent.js')],
    env: { FAKE_AGENT_SLOW_INIT_MS: '600' },
  };
  const gitHub = await startHub({
    config: loadConfig(gitCwd, { port: 0, agent: 'fake', agents: { fake, slow: slowFake } }),
    token: 'secret',
    prefsFile: path.join(gitCwd, 'prefs/preferences.json'),
  });
  try {
    // 1. Normal edit turn + secret file never leaks into WS item or saved chat JSON
    const c1 = client({ at: gitHub });
    const snap1 = await c1.until((m) => m.t === 'chat');
    await c1.until((m) => m.t === 'status' && m.ready);

    const edits1 = [
      { path: 'app.css', content: '.card {\n  padding: 12px;\n}\n/* 1 */\n/* 2 */\n/* 3 */\n/* 4 */\n/* 5 */\n/* 6 */\n/* 7 */\n.btn {\n  margin: 8px;\n}\n' },
      { path: '.env', content: 'API_KEY=TOP_SECRET_DO_NOT_LEAK\n' },
    ];
    c1.send({ t: 'prompt', text: `edit:${JSON.stringify(edits1)}`, captures: [] });
    const chgMsg = await c1.until((m) => m.t === 'item' && m.item.type === 'changes');
    await c1.until((m) => m.t === 'status' && !m.busy);

    assert.equal(chgMsg.item.totalFiles, 2);
    assert.equal(JSON.stringify(chgMsg.item).includes('TOP_SECRET_DO_NOT_LEAK'), false);
    const savedChat = JSON.parse(readFileSync(path.join(gitCwd, '.screensquire/chats', `${snap1.id}.json`), 'utf8'));
    const savedChanges = savedChat.items.find((it) => it.type === 'changes' && it.id === chgMsg.item.id);
    assert.ok(savedChanges);
    assert.equal(JSON.stringify(savedChanges).includes('TOP_SECRET_DO_NOT_LEAK'), false);

    // Guardrail rejections via WebSocket echo requestId
    for (const badPath of ['.git/config', 'unlisted.txt', 'link.txt', '.env']) {
      const reqId = `req-bad-${badPath}`;
      c1.send({ t: 'fileRead', requestId: reqId, itemId: chgMsg.item.id, path: badPath });
      const err = await c1.until((m) => m.t === 'fileError' && m.requestId === reqId);
      assert.equal(err.code, 'unsupported');
    }

    // 2. Inline read + write hunk 1 (adding a line) + write hunk 2 + coalesced note + second chat notification
    const c2 = client({ at: gitHub });
    await c2.until((m) => m.t === 'chat');
    c2.send({ t: 'new' });
    await c2.until((m) => m.t === 'chat');
    await c2.until((m) => m.t === 'status' && m.ready);
    c2.send({ t: 'prompt', text: 'hello', captures: [] });
    await c2.until((m) => m.t === 'status' && !m.busy);

    // Saves must not add notices to either transcript, so record everything both sockets receive meanwhile.
    const duringSaves = [];
    const record = (d) => duringSaves.push(JSON.parse(d));
    c1.ws.on('message', record);
    c2.ws.on('message', record);
    c1.send({ t: 'fileRead', requestId: 'r1', itemId: chgMsg.item.id, path: 'app.css' });
    const fd1 = await c1.until((m) => m.t === 'fileData' && m.requestId === 'r1');
    // Stale hash returns conflict fileError
    c1.send({ t: 'fileWrite', requestId: 'w-stale', itemId: chgMsg.item.id, path: 'app.css', content: 'x', hash: '0'.repeat(64) });
    const staleErr = await c1.until((m) => m.t === 'fileError' && m.requestId === 'w-stale');
    assert.equal(staleErr.code, 'conflict');

    const updated1 = '.card {\n  padding: 16px;\n  color: cyan;\n}\n/* 1 */\n/* 2 */\n/* 3 */\n/* 4 */\n/* 5 */\n/* 6 */\n/* 7 */\n.btn {\n  margin: 8px;\n}\n';
    c1.send({ t: 'fileWrite', requestId: 'w1', itemId: chgMsg.item.id, path: 'app.css', content: updated1, hash: fd1.hash });
    const updatedItemMsg = await c1.until((m) => m.t === 'item' && m.item.type === 'changes' && m.item.id === chgMsg.item.id);
    const saved1 = await c1.until((m) => m.t === 'fileSaved' && m.requestId === 'w1');
    assert.equal(updatedItemMsg.item.files.find((f) => f.path === 'app.css').hunks.length, 2);

    // Edit hunk 2 right after
    c1.send({ t: 'fileRead', requestId: 'r2', itemId: chgMsg.item.id, path: 'app.css' });
    const fd2 = await c1.until((m) => m.t === 'fileData' && m.requestId === 'r2');
    assert.equal(fd2.hash, saved1.hash);
    const updated2 = '.card {\n  padding: 16px;\n  color: cyan;\n}\n/* 1 */\n/* 2 */\n/* 3 */\n/* 4 */\n/* 5 */\n/* 6 */\n/* 7 */\n.btn {\n  margin: 12px;\n}\n';
    c1.send({ t: 'fileWrite', requestId: 'w2', itemId: chgMsg.item.id, path: 'app.css', content: updated2, hash: fd2.hash });
    await c1.until((m) => m.t === 'fileSaved' && m.requestId === 'w2');

    // The next prompt in c1 and in c2 each carries exactly one edit note, although app.css was saved twice
    for (const c of [c1, c2]) {
      c.send({ t: 'prompt', text: 'check-notes', captures: [] });
      const echo = await c.until((m) => m.t === 'item' && m.item.type === 'agent');
      const append = await c.until((m) => m.t === 'append');
      await c.until((m) => m.t === 'status' && !m.busy);
      const promptDump = echo.item.text + append.text;
      assert.equal((promptDump.match(/Edited `app\.css` from the diff preview\./g) ?? []).length, 1);
    }
    c1.ws.off('message', record);
    c2.ws.off('message', record);
    assert.ok(duringSaves.some((m) => m.t === 'fileSaved'));
    assert.deepEqual(duringSaves.filter((m) => m.t === 'item' && m.item.type === 'notice'), []);

    // 3. Revert app.css from turn 1: the card records it, and both chats are told
    c1.send({ t: 'revertTurn', requestId: 'rev1', itemId: chgMsg.item.id, paths: ['app.css'] });
    const revItem = await c1.until((m) => m.t === 'item' && m.item.type === 'changes' && m.item.id === chgMsg.item.id);
    assert.deepEqual(revItem.item.reverted, ['app.css']);
    for (const c of [c1, c2]) {
      const told = await c.until((m) => m.t === 'item' && m.item.type === 'notice');
      assert.equal(told.item.text, 'Reverted `app.css` to before that turn.');
    }
    const revDone = await c1.until((m) => m.t === 'revertDone' && m.requestId === 'rev1');
    assert.deepEqual(revDone.paths, ['app.css']);
    assert.equal(readFileSync(path.join(gitCwd, 'app.css'), 'utf8'), origCss);

    // 4. Turn 1 edit -> Turn 2 edit -> revert Turn 1 refused with conflict
    c1.send({ t: 'prompt', text: `edit:${JSON.stringify({ path: 'app.css', content: 'turn1\n' })}`, captures: [] });
    const turn1Chg = await c1.until((m) => m.t === 'item' && m.item.type === 'changes');
    await c1.until((m) => m.t === 'status' && !m.busy);

    c1.send({ t: 'prompt', text: `edit:${JSON.stringify({ path: 'app.css', content: 'turn2\n' })}`, captures: [] });
    await c1.until((m) => m.t === 'item' && m.item.type === 'changes');
    await c1.until((m) => m.t === 'status' && !m.busy);

    c1.send({ t: 'revertTurn', requestId: 'rev-stale', itemId: turn1Chg.item.id, paths: ['app.css'] });
    const revErr = await c1.until((m) => m.t === 'fileError' && m.requestId === 'rev-stale');
    assert.equal(revErr.code, 'conflict');

    // 5. Agent edit-then-crash still emits a changes card and returns busy: false
    c1.send({ t: 'prompt', text: `edit-die:${JSON.stringify({ path: 'crash.txt', content: 'before-crash\n' })}`, captures: [] });
    const crashChg = await c1.until((m) => m.t === 'item' && m.item.type === 'changes');
    await c1.until((m) => m.t === 'status' && !m.busy);
    assert.equal(crashChg.item.files.some((f) => f.path === 'crash.txt'), true);

    // 6. Overlapping turns in two chats both get shared: true and refuse revert
    c1.send({ t: 'prompt', text: `edit-wait:${JSON.stringify({ path: 'overlap1.txt', content: 'a\n' })}`, captures: [] });
    await c1.until((m) => m.t === 'status' && m.busy);
    c2.send({ t: 'prompt', text: `edit:${JSON.stringify({ path: 'overlap2.txt', content: 'b\n' })}`, captures: [] });
    const ov2 = await c2.until((m) => m.t === 'item' && m.item.type === 'changes');
    await c2.until((m) => m.t === 'status' && !m.busy);
    c1.send({ t: 'cancel' });
    const ov1 = await c1.until((m) => m.t === 'item' && m.item.type === 'changes');
    await c1.until((m) => m.t === 'status' && !m.busy);
    assert.equal(ov1.item.shared, true);
    assert.equal(ov2.item.shared, true);
    for (const [c, item] of [[c1, ov1.item], [c2, ov2.item]]) {
      c.send({ t: 'revertTurn', requestId: 'rev-shared', itemId: item.id });
      const sharedErr = await c.until((m) => m.t === 'fileError' && m.requestId === 'rev-shared');
      assert.equal(sharedErr.code, 'unsupported');
    }

    // 7. Cancel while slow agent is still starting (join pre-warm pending) emits notice with zero error items
    const cSlow = client({ at: gitHub });
    await cSlow.until((m) => m.t === 'chat');
    cSlow.send({ t: 'new', agent: 'slow' });
    await cSlow.until((m) => m.t === 'chat' && m.agent === 'slow');
    const slowEvents = [];
    cSlow.ws.on('message', (d) => slowEvents.push(JSON.parse(d)));
    cSlow.send({ t: 'prompt', text: 'never-runs', captures: [] });
    await cSlow.until((m) => m.t === 'status' && m.busy);
    cSlow.send({ t: 'cancel' });
    await cSlow.until((m) => m.t === 'item' && m.item.type === 'notice' && m.item.text === 'Stopped: cancelled');
    await cSlow.until((m) => m.t === 'status' && !m.busy);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(slowEvents.some((m) => m.t === 'item' && m.item.type === 'error'), false);

    c1.ws.close();
    c2.ws.close();
    cSlow.ws.close();
  } finally {
    await gitHub.close();
  }
});

// A hub on a git repository of its own, with app.css committed.
async function gitHubFor(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'screensquire-hub-git-'));
  const run = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
  run('init', '-q', '-b', 'main');
  run('config', 'user.name', 'T');
  run('config', 'user.email', 't@example.com');
  run('config', 'commit.gpgsign', 'false');
  writeFileSync(path.join(dir, 'app.css'), 'a{}\n');
  run('add', 'app.css');
  run('commit', '-qm', 'init');
  const at = await startHub({ config: loadConfig(dir, { port: 0, agent: 'fake', agents: { fake } }), token: 'secret', prefsFile: path.join(dir, 'prefs/preferences.json') });
  t.after(() => at.close());
  const c = client({ at });
  const { id } = await c.until((m) => m.t === 'chat');
  await c.until(isReady);
  // Runs one agent turn that writes `files`, and returns its changes item.
  const edit = async (files) => {
    c.send({ t: 'prompt', text: `edit:${JSON.stringify(files)}`, captures: [] });
    const { item } = await c.until((m) => m.t === 'item' && m.item.type === 'changes');
    await c.until((m) => m.t === 'status' && !m.busy);
    return item;
  };
  const read = (name) => readFileSync(path.join(dir, name), 'utf8');
  return { dir, run, c, id, edit, read };
}

// The same, with a local bare repository as `origin`, and a way to commit and read what the chat says about it.
async function committing(t) {
  const site = await gitHubFor(t);
  const { dir, run, c } = site;
  const outside = mkdtempSync(path.join(tmpdir(), 'screensquire-hub-bare-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const bare = path.join(outside, 'bare.git');
  run('init', '-q', '--bare', bare);
  run('remote', 'add', 'origin', bare);
  const frames = [];
  c.ws.on('message', (d) => frames.push(String(d)));
  const change = (text) => writeFileSync(path.join(dir, 'app.css'), text);
  // `notes` are the items added to the chat.
  const commit = async (m) => {
    const from = frames.length;
    c.send({ t: 'commit', paths: ['app.css'], message: '', ...m });
    const { error } = await c.until((x) => x.t === 'gitDone');
    const notes = frames.slice(from).map((f) => JSON.parse(f)).filter((x) => x.t === 'item').map((x) => x.item.text);
    return { error, notes, sha: run('rev-parse', 'HEAD') };
  };
  const assertClean = () => {
    for (const f of frames) for (const s of [dir, outside]) assert.equal(f.includes(s), false, `"${s}" in: ${f}`);
  };
  return { ...site, bare, change, commit, assertClean };
}

test('git hub: the chat says what was committed and what was pushed', async (t) => {
  const { dir, run, c, bare, change, commit, assertClean } = await committing(t);
  const repoNow = async () => {
    c.send({ t: 'git' });
    return (await c.until((m) => m.t === 'git' && m.agents)).repo;
  };
  const local = await repoNow();
  assert.equal('root' in local, false);
  assert.deepEqual([local.remote, local.provider, local.providerLabel, local.remoteLabel, local.github], ['origin', null, null, null, null]);

  change('b{}\n');
  const both = await commit({ message: 'Two' });
  assert.deepEqual([both.error, both.notes], [undefined, [`Committed \`${both.sha.slice(0, 7)}\` and pushed to \`origin/main\`.\nTwo`]]);

  change('c{}\n');
  const only = await commit({ message: 'Three', push: false });
  assert.deepEqual([only.error, only.notes], [undefined, [`Committed \`${only.sha.slice(0, 7)}\` on \`main\`.\nThree`]]);
  assert.equal((await repoNow()).ahead, 1);

  const push = await commit({ paths: [], message: 'typed' });
  assert.deepEqual([push.error, push.notes, push.sha], [undefined, ['Pushed to `origin/main`.'], only.sha]);

  configureFakeSsh(dir, bare);
  run('remote', 'set-url', 'origin', 'git@gitlab.com:team/web/app.git');
  const hosted = await repoNow();
  assert.deepEqual([hosted.remote, hosted.provider, hosted.providerLabel, hosted.remoteLabel, hosted.github], ['origin', 'gitlab', 'GitLab', 'gitlab.com/team/web/app', null]);
  change('d{}\n');
  const linked = await commit({ message: 'Four' });
  assert.deepEqual(linked.notes, [`Committed \`${linked.sha.slice(0, 7)}\` and pushed to \`origin/main\`. [View on GitLab](https://gitlab.com/team/web/app/-/commit/${linked.sha})\nFour`]);

  run('remote', 'remove', 'origin');
  change('e{}\n');
  const alone = await commit({ message: 'Five' });
  assert.deepEqual([alone.error, alone.notes], [undefined, [`Committed \`${alone.sha.slice(0, 7)}\` on \`main\`.\nFive`]]);
  assertClean();
});

test('git hub: no error names a local folder', async (t) => {
  const { dir, run, c, bare, change, commit, assertClean } = await committing(t);
  run('push', '-q', '-u', 'origin', 'main');
  run('commit', '-q', '--allow-empty', '-m', 'Theirs');
  run('push', '-q');
  run('reset', '-q', '--hard', 'HEAD~1');
  change('b{}\n');
  const rejected = await commit({ message: 'Mine' });
  assert.match(rejected.notes[0], /^Committed `\w{7}` on `main`, but it was not pushed\.\nMine$/);
  assert.match(rejected.notes[1], /^Push failed: [\s\S]*<remote>/);

  rmSync(bare, { recursive: true });
  const gone = await commit({ paths: [], message: 'typed' });
  assert.equal(gone.notes[0], '`main` could not be pushed.');
  assert.match(gone.notes[1], /^Push failed: [\s\S]*<remote>/);

  change('c{}\n');
  writeFileSync(path.join(dir, '.git/index.lock'), '');
  const locked = await commit({ message: 'Locked' });
  assert.match(locked.error, /<project>\/\S*index\.lock/);
  assert.deepEqual(locked.notes, []);
  rmSync(path.join(dir, '.git/index.lock'));

  writeFileSync(path.join(dir, '.git/index'), 'not an index');
  c.send({ t: 'git' });
  assert.match((await c.until((m) => m.t === 'error')).text, /index/);
  assertClean();
});

for (const kind of ['fileWrite', 'revertTurn']) {
  test(`git hub: ${kind} updates the chat it was sent from, even when the socket moves to a new chat meanwhile`, async (t) => {
    const { c, id, edit, read } = await gitHubFor(t);
    const item = await edit({ path: 'app.css', content: 'b{}\n' });
    c.send({ t: 'fileRead', requestId: 'r', itemId: item.id, path: 'app.css' });
    const { hash } = await c.until((m) => m.t === 'fileData');

    const events = [];
    c.ws.on('message', (d) => events.push(JSON.parse(d)));
    if (kind === 'fileWrite') c.send({ t: kind, requestId: 'q', itemId: item.id, path: 'app.css', content: 'c{}\n', hash });
    else c.send({ t: kind, requestId: 'q', itemId: item.id, paths: ['app.css'] });
    c.send({ t: 'new' });
    const fresh = await c.until((m) => m.t === 'chat');
    assert.notEqual(fresh.id, id);
    const reply = await c.until((m) => m.requestId === 'q');
    assert.equal(reply.t, kind === 'fileWrite' ? 'fileSaved' : 'revertDone');
    // The socket left the first chat before the work was done, so any item it received was added to the new chat.
    assert.deepEqual(events.filter((m) => m.t === 'item'), []);
    assert.equal(read('app.css'), kind === 'fileWrite' ? 'c{}\n' : 'a{}\n');

    const check = (items) => {
      const updated = items.find((x) => x.type === 'changes');
      assert.equal(updated.id, item.id);
      if (kind === 'fileWrite') {
        assert.notEqual(updated.after, item.after);
        assert.ok(updated.files[0].hunks[0].lines.some((l) => l.kind === '+' && l.text === 'c{}'));
      } else assert.deepEqual(updated.reverted, ['app.css']);
    };
    check(JSON.parse(read(`.screensquire/chats/${id}.json`)).items);
    c.send({ t: 'open', id });
    check((await c.until((m) => m.t === 'chat' && m.id === id)).items);
    c.send({ t: 'open', id: fresh.id });
    assert.deepEqual((await c.until((m) => m.t === 'chat' && m.id === fresh.id)).items, []);
    c.ws.close();
  });
}

test('git hub: Revert all is refused when the turn changed more files than the card lists', async (t) => {
  const { c, edit, read } = await gitHubFor(t);
  const many = Array.from({ length: MAX_TURN_FILES + 1 }, (_, i) => ({ path: `many/${String(i).padStart(3, '0')}.txt`, content: 'x\n' }));
  const item = await edit(many);
  assert.deepEqual([item.filesTruncated, item.files.length, item.totalFiles], [true, MAX_TURN_FILES, MAX_TURN_FILES + 1]);
  c.send({ t: 'revertTurn', requestId: 'all', itemId: item.id });
  assert.equal((await c.until((m) => m.requestId === 'all')).code, 'unsupported');
  assert.equal(read(many[0].path), 'x\n');
  c.ws.close();
});

test('git hub: Revert all restores ordinary files and leaves a changed submodule alone', async (t) => {
  const { dir, run, c, edit, read } = await gitHubFor(t);
  const inSub = (...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: path.join(dir, 'sub'), encoding: 'utf8', stdio: 'pipe' }).trim();
  run('init', '-q', '-b', 'main', 'sub');
  inSub('commit', '-q', '--allow-empty', '-m', 'one');
  const one = inSub('rev-parse', 'HEAD');
  inSub('commit', '-q', '--allow-empty', '-m', 'two');
  run('update-index', '--add', '--cacheinfo', `160000,${inSub('rev-parse', 'HEAD')},sub`);
  run('commit', '-qm', 'add sub');

  // Writing the branch file moves the submodule back to its first commit, as a reset by the agent would.
  const item = await edit([{ path: 'app.css', content: 'b{}\n' }, { path: 'sub/.git/refs/heads/main', content: `${one}\n` }]);
  assert.deepEqual(item.files.map((f) => [f.path, f.submodule]), [['app.css', false], ['sub', true]]);
  c.send({ t: 'revertTurn', requestId: 'sub', itemId: item.id, paths: ['sub'] });
  assert.equal((await c.until((m) => m.requestId === 'sub')).code, 'unsupported');
  c.send({ t: 'revertTurn', requestId: 'all', itemId: item.id });
  const done = await c.until((m) => m.requestId === 'all');
  assert.deepEqual([done.t, done.paths], ['revertDone', ['app.css']]);
  assert.equal(read('app.css'), 'a{}\n');
  assert.equal(inSub('rev-parse', 'HEAD'), one);
  c.ws.close();
});

test('git hub: cancelling a ready agent during the snapshot stops the prompt before it reaches the agent', async (t) => {
  const { dir, c } = await gitHubFor(t);
  const events = [];
  c.ws.on('message', (d) => events.push(JSON.parse(d)));
  // An edit rather than `wait`: a cancel that came too late would leave the file behind.
  c.send({ t: 'prompt', text: `edit:${JSON.stringify({ path: 'never.txt', content: 'x\n' })}`, captures: [] });
  c.send({ t: 'cancel' });
  await c.until((m) => m.t === 'status' && m.busy);
  await c.until((m) => m.t === 'status' && !m.busy);
  const items = events.filter((m) => m.t === 'item').map((m) => m.item);
  assert.deepEqual(items.map((x) => x.type), ['user', 'notice']); // no error and no changes card
  assert.equal(items[1].text, 'Stopped: cancelled');
  assert.equal(existsSync(path.join(dir, 'never.txt')), false);
  c.ws.close();
});

// ---------- capture storage and diagnostics ----------
const HOUR = 3_600_000;
const CHAT_A = '00000000-0000-4000-8000-00000000000a';
const captureId = (n) => `2026-01-01T00-00-00-000Z-${n.toString(16).padStart(4, '0')}`;
const deadPid = () => Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }));

// A project folder of its own, with helpers to fill it, look at it and start hubs on it.
function storage(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'screensquire-storage-'));
  const hubs = [];
  t.after(async () => {
    for (const one of hubs) await one.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const at = (...parts) => path.join(dir, '.screensquire', ...parts);
  const names = (part) => (existsSync(at(part)) ? readdirSync(at(part)).sort() : []);
  const writeJson = (file, data) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(data));
  };
  const start = async (captures, extra = {}) => {
    const one = await startHub({
      config: loadConfig(dir, { port: 0, agent: 'fake', agents: { fake: { ...fake, env: { FAKE_AGENT_INFO_FILE: path.join(dir, 'agent.json') } } }, captures, ...extra }, { env: { PATH: process.env.PATH } }),
      token: 'secret',
      prefsFile: path.join(dir, 'prefs.json'),
      dictationFile: path.join(dir, 'dictation.json'),
    });
    hubs.push(one);
    return one;
  };
  const age = (id, ms) => {
    const when = new Date(Date.now() - ms);
    for (const name of readdirSync(at('captures', id))) utimesSync(at('captures', id, name), when, when);
    utimesSync(at('captures', id), when, when);
  };
  const addCapture = (n, ms = HOUR) => {
    writeJson(at('captures', captureId(n), 'context.json'), {});
    age(captureId(n), ms);
    return captureId(n);
  };
  const saveChat = (id, captureIds) => writeJson(at('chats', `${id}.json`), { id, agent: 'fake', items: [{ type: 'user', text: 'x', captureIds }], sessionId: null, chosen: {} });
  const addRecord = (chatId, captureIds, owner = {}) =>
    writeJson(at('deleted', `${chatId}.json`), { chatId, captureIds, ownerPid: process.pid, instanceId: 'gone', deletedAt: Date.now(), refreshedAt: Date.now(), ...owner });
  return { dir, at, start, age, addCapture, saveChat, addRecord, captures: () => names('captures'), records: () => names('deleted') };
}

// Opens a chat and sends one message with a capture.
async function capturedChat(one, text = 'look') {
  const c = client({ at: one });
  const { id } = await c.until((m) => m.t === 'chat');
  await c.until(isReady);
  rmSync(path.join(one.config.cwd, 'agent.json'), { force: true });
  c.send({ t: 'prompt', text, captures: [{ images: [PNG], context: {} }] });
  const { item } = await c.until((m) => m.item?.type === 'user');
  if (text !== 'wait') await c.until(isReady);
  else {
    // Until the agent has the message, closing the hub would only make the turn start another agent.
    const got = path.join(one.config.cwd, 'agent.json');
    for (let i = 0; i < 400 && !existsSync(got); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(existsSync(got), 'the agent did not get the message');
  }
  return { c, id, capture: item.captureIds[0] };
}
async function deleteChat(c, id) {
  c.send({ t: 'delete', id });
  await c.until((m) => m.t === 'deleted');
}
async function prune(c) {
  c.send({ t: 'pruneCaptures' });
  return c.until((m) => m.t === 'capturesPruned');
}

test('/api/health needs the token and holds no secrets, with or without git', async (t) => {
  const s = storage(t);
  s.addCapture(1);
  const one = await s.start({ maxCount: 9 }, { dictation: { url: 'http://user:pass@127.0.0.1:9/v1', apiKey: 'sk-hidden' } });
  const get = (route, init) => fetch(`${one.url}${route}`, init);
  const headers = { authorization: 'Bearer secret' };
  assert.equal((await get('/api/health')).status, 401);
  assert.equal((await get('/api/health', { headers: { authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await get('/api/health', { method: 'POST', headers })).status, 405);
  assert.equal((await get('/api/state', { headers })).status, 405);
  assert.equal((await get('/token')).status, 405);

  const res = await get('/api/health', { headers });
  assert.deepEqual([res.status, res.headers.get('cache-control')], [200, 'no-store']);
  const text = await res.text();
  for (const secret of ['sk-hidden', 'user:pass', '"secret"', s.dir]) assert.equal(text.includes(secret), false, secret);
  const d = JSON.parse(text);
  assert.equal(d.version, JSON.parse(readFileSync(path.join(import.meta.dirname, '../package.json'), 'utf8')).version);
  assert.deepEqual([d.node, d.agent, d.git], [process.version, 'fake', null]);
  assert.deepEqual(d.agents.find((a) => a.id === 'fake'), { id: 'fake', label: 'Fake', installed: true });
  assert.deepEqual(d.dictation, { configured: true, origin: 'http://127.0.0.1:9', model: 'whisper-large-v3', hasKey: true, cleanup: true });
  assert.deepEqual(d.captures, { count: 1, bytes: 2, unsafePath: false, unreadable: false, limits: { ...DEFAULT_CAPTURES, maxCount: 9 } });
  assert.deepEqual(d.chats, { open: 0, busy: 0 });

  execFileSync('git', ['init', '-q', '-b', 'trunk'], { cwd: s.dir });
  const { git } = await (await get('/api/health', { headers })).json();
  assert.deepEqual([git.branch, git.remote, git.provider, git.github, typeof git.dirty], ['trunk', null, null, null, 'number']);

  execFileSync('git', ['remote', 'add', 'origin', 'https://user:hidden-pass@gitlab.com/team/app.git'], { cwd: s.dir });
  const withRemote = await (await get('/api/health', { headers })).text();
  for (const secret of ['hidden-pass', 'user:', s.dir]) assert.equal(withRemote.includes(secret), false, secret);
  const after = JSON.parse(withRemote).git;
  assert.deepEqual(Object.keys(after), ['branch', 'dirty', 'remote', 'provider', 'github']);
  assert.deepEqual([after.remote, after.provider, after.github], ['origin', 'gitlab', null]);
});

test('diagnostics and pruning answer over the socket, also when something is wrong', async (t) => {
  const s = storage(t);
  const one = await s.start();
  mkdirSync(s.at(), { recursive: true });
  const c = client({ at: one });
  await c.until(isReady);
  c.send({ t: 'diagnostics' });
  assert.equal((await c.until((m) => m.t === 'diagnostics')).diagnostics.chats.open, 1);

  const nothing = { removedCount: 0, freedBytes: 0, remainingCount: 0, remainingBytes: 0, protectedCount: 0, overLimit: false, failedCount: 0, skippedReason: null, removedIds: [], failedIds: [] };
  assert.deepEqual((await prune(c)).result, nothing);
  symlinkSync(tmpdir(), s.at('captures'));
  const unsafe = await prune(c);
  assert.deepEqual(unsafe.result, { ...nothing, skippedReason: 'unsafe_path' });
  assert.equal(unsafe.diagnostics.captures.unsafePath, true);
  rmSync(s.at('captures'));

  if (process.platform !== 'win32' && process.getuid() !== 0) {
    mkdirSync(s.at('captures'), { mode: 0 });
    const unreadable = await prune(c);
    chmodSync(s.at('captures'), 0o700);
    assert.deepEqual(unreadable.result, { ...nothing, skippedReason: 'unreadable' });
    assert.equal(unreadable.diagnostics.captures.unreadable, true);
  }

  one.config.captures = null; // stands in for any unexpected failure
  const failed = await prune(c);
  assert.ok(failed.error);
  assert.equal(failed.result, undefined);
  assert.equal(failed.diagnostics.node, process.version);
  c.ws.close();
});

test('a chat file names its captures while the agent is still working', async (t) => {
  const s = storage(t);
  const { c, id, capture } = await capturedChat(await s.start(), 'wait');
  assert.deepEqual(s.captures(), [capture]);
  const saved = JSON.parse(readFileSync(s.at('chats', `${id}.json`), 'utf8'));
  assert.deepEqual(saved.items[0].captureIds, [capture]);
  c.send({ t: 'cancel' });
  await c.until(isReady);
  c.ws.close();
});

test('limits spare chats that are open or working, not idle ones', async (t) => {
  const s = storage(t);
  const one = await s.start({ maxAgeDays: 1 });
  const idle = await capturedChat(one);
  s.age(idle.capture, 48 * HOUR);
  assert.deepEqual([(await prune(idle.c)).result.removedCount, s.captures()], [0, [idle.capture]]); // still being looked at

  idle.c.send({ t: 'new' });
  await idle.c.until((m) => m.t === 'chat');
  const working = await capturedChat(one, 'wait');
  s.age(working.capture, 48 * HOUR);
  working.c.ws.close();
  await working.c.closed;
  const { result } = await prune(idle.c);
  assert.deepEqual([result.removedIds, s.captures()], [[idle.capture], [working.capture]]);
  idle.c.ws.close();
});

test('a restart over the limit leaves the captures of a chat that reconnects', async (t) => {
  const s = storage(t);
  const [first, second, stray] = [s.addCapture(1, 3 * HOUR), s.addCapture(2, 2 * HOUR), s.addCapture(3)];
  s.saveChat(CHAT_A, [first, second]);
  const one = await s.start({ maxCount: 1 });
  assert.equal(s.captures().length, 3); // limits do not apply before tabs had time to come back
  const c = client({ at: one, chat: CHAT_A });
  await c.until(isReady);
  const { result } = await prune(c);
  assert.deepEqual([result.removedIds, result.protectedCount, result.overLimit], [[stray], 2, true]);
  assert.deepEqual(s.captures(), [first, second]);
  c.ws.close();
});

test('a deleted chat keeps its captures until Undo ends', async (t) => {
  const s = storage(t);
  const one = await s.start({ maxAgeDays: 1 });
  const { c, id, capture } = await capturedChat(one);
  s.age(capture, 48 * HOUR);
  c.send({ t: 'new' });
  await c.until((m) => m.t === 'chat');
  await deleteChat(c, id);
  const record = JSON.parse(readFileSync(s.at('deleted', `${id}.json`), 'utf8'));
  assert.deepEqual([record.chatId, record.captureIds, record.ownerPid], [id, [capture], process.pid]);
  const { result } = await prune(c);
  assert.deepEqual([result.removedCount, result.protectedCount, s.captures()], [0, 1, [capture]]);

  c.send({ t: 'undelete', id });
  await c.until((m) => m.t === 'undeleted');
  assert.deepEqual([s.records(), s.captures()], [[], [capture]]);
  await deleteChat(c, id);
  await one.close();
  assert.deepEqual([s.records(), s.captures()], [[], []]);
  await s.start();
  assert.deepEqual([s.records(), s.captures()], [[], []]);
});

test('closing removes captures of deleted chats even when their record is missing', async (t) => {
  const s = storage(t);
  const one = await s.start();
  const { c, id, capture } = await capturedChat(one);
  const kept = s.addCapture(1);
  await deleteChat(c, id);
  rmSync(s.at('deleted', `${id}.json`));
  assert.ok(s.captures().includes(capture));
  await one.close();
  assert.deepEqual(s.captures(), [kept]);
});

test('a deletion record outlives a captures folder that cannot be used', async (t) => {
  const s = storage(t);
  const one = await s.start();
  const { c, id, capture } = await capturedChat(one);
  await deleteChat(c, id);
  rmSync(s.at('deleted', `${id}.json`)); // so that closing has to write it again
  const moved = path.join(s.dir, 'moved');
  renameSync(s.at('captures'), moved);
  symlinkSync(moved, s.at('captures'));
  await one.close();
  assert.deepEqual([s.records(), readdirSync(moved)], [[`${id}.json`], [capture]]);
  await (await s.start()).close();
  assert.deepEqual([s.records(), readdirSync(moved)], [[`${id}.json`], [capture]]);

  rmSync(s.at('captures'));
  renameSync(moved, s.at('captures'));
  await s.start();
  assert.deepEqual([s.records(), s.captures()], [[], []]);
});

test('starting sweeps up after hubs that are gone, and only those', async (t) => {
  const s = storage(t);
  const chat = (n) => CHAT_A.replace(/a$/, n);
  const old = Date.now() - 25 * HOUR;
  const beforeBoot = Date.now() - uptime() * 1000 - 60_000;
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => other.kill());
  const owners = [
    { ownerPid: deadPid() },
    {}, // this process, but a hub that is closed
    { ownerPid: other.pid, refreshedAt: old, deletedAt: old }, // a reused process ID
    { ownerPid: other.pid, refreshedAt: beforeBoot, deletedAt: beforeBoot },
    { ownerPid: other.pid, refreshedAt: 'soon' },
    { ownerPid: other.pid }, // the only one that is alive
  ];
  owners.forEach((owner, i) => s.addRecord(chat(i), [s.addCapture(i, 0)], owner));
  // The other hub has written the record but not yet removed the chat's file.
  s.saveChat(chat(6), [s.addCapture(6)]);
  s.addRecord(chat(6), [captureId(6)], { ownerPid: other.pid });
  // The owner is gone but the chat is there, so the record is outdated.
  s.saveChat(chat(7), [s.addCapture(7)]);
  s.addRecord(chat(7), [captureId(7)], { ownerPid: deadPid() });
  // Another chat uses the capture of a deleted one.
  s.saveChat(chat(8), [s.addCapture(8)]);
  s.addRecord(chat(9), [captureId(8), '../../outside'], { ownerPid: deadPid() });

  await s.start();
  assert.deepEqual(s.captures(), [5, 6, 7, 8].map(captureId));
  assert.deepEqual(s.records(), [`${chat(5)}.json`, `${chat(6)}.json`]);
});

test('Prune now reports leftovers of dead hubs and spares those of a live one', async (t) => {
  const s = storage(t);
  const one = await s.start({ maxCount: 1 });
  const second = await s.start({ maxCount: 1 });
  const { c, id, capture } = await capturedChat(second);
  s.age(capture, 5 * HOUR);
  await deleteChat(c, id);
  const [orphan, stray] = [s.addCapture(1, 0), s.addCapture(2)];
  s.addRecord(CHAT_A, [orphan], { ownerPid: deadPid() });

  const a = client({ at: one });
  await a.until(isReady);
  const { result, diagnostics } = await prune(a);
  assert.deepEqual([result.removedIds, result.protectedCount], [[orphan, stray], 1]); // the oldest one is not among them
  assert.deepEqual([s.captures(), diagnostics.captures.count], [[capture], 1]);
  assert.deepEqual(s.records(), [`${id}.json`]);
  a.ws.close();
  c.ws.close();
});

test('the hourly run renews the records of chats that can be restored, and applies the limits', async (t) => {
  const s = storage(t);
  const real = globalThis.setInterval;
  let hourly;
  let one;
  globalThis.setInterval = (fn, ms, ...rest) => {
    if (ms === HOUR) hourly = fn;
    return real(fn, ms, ...rest);
  };
  try {
    one = await s.start({ maxAgeDays: 1 });
  } finally {
    globalThis.setInterval = real;
  }
  const { c, id, capture } = await capturedChat(one);
  await deleteChat(c, id);
  const file = s.at('deleted', `${id}.json`);
  const { deletedAt } = JSON.parse(readFileSync(file, 'utf8'));
  rmSync(file);
  s.age(capture, 48 * HOUR);
  s.addCapture(1, 48 * HOUR);
  await new Promise((r) => setTimeout(r, 5));
  hourly();
  const renewed = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(renewed.deletedAt, deletedAt);
  assert.ok(renewed.refreshedAt > deletedAt);
  assert.deepEqual(s.captures(), [capture]);
  c.ws.close();
});

test('a hub closed in the middle of a turn closes once and starts no timer afterwards', async (t) => {
  const s = storage(t);
  const one = await s.start({ maxCount: 1 });
  const { id } = await capturedChat(one, 'wait');
  s.addCapture(1);
  s.addCapture(2);
  const real = globalThis.setTimeout;
  const delays = [];
  globalThis.setTimeout = (fn, ms, ...rest) => {
    delays.push(ms);
    return real(fn, ms, ...rest);
  };
  try {
    await Promise.all([one.close(), one.close()]);
    // The agent is killed, so the turn ends with an error, which is saved last.
    const ended = () => JSON.parse(readFileSync(s.at('chats', `${id}.json`), 'utf8')).items.some((x) => x.type === 'error');
    for (let i = 0; i < 200 && !ended(); i++) await new Promise((r) => real(r, 20));
    assert.ok(ended());
    await new Promise((r) => real(r, 50));
  } finally {
    globalThis.setTimeout = real;
  }
  assert.equal(delays.includes(60_000), false);
  assert.equal(s.captures().length, 3);
});

// ---------- the result of a turn ----------
const watchToken = (n) => `22222222-2222-4222-8222-${String(n).padStart(12, '0')}`;
const hashes = (n, from = 0) => Array.from({ length: n }, (_, i) => (from + i).toString(16).padStart(16, '0'));
const goodHealth = { status: 'clean', newCount: 0, recurringCount: 0, knownCount: 0, allBeforeCard: false, hasBaseline: true };
const pickedMeta = (more = {}) => ({
  captureIndex: 0, kind: 'picked element', name: ' Buy ', annotated: true, selectorSteps: ['#card', 'button'], tag: 'button',
  savedBox: [1, 2, 3, 4], savedViewport: { width: 100, height: 50 }, ...more,
});

test('GET /api/captures serves the images of a capture, and nothing else', async (t) => {
  const s = storage(t);
  const one = await s.start();
  const { c, capture } = await capturedChat(one);
  const headers = { authorization: 'Bearer secret' };
  const status = async (route, init = { headers }) => (await fetch(`${one.url}/api/captures/${route}`, init)).status;
  const res = await fetch(`${one.url}/api/captures/${capture}/image-1.png`, { headers });
  assert.equal(res.status, 200);
  assert.deepEqual(['content-type', 'cache-control', 'x-content-type-options'].map((h) => res.headers.get(h)), ['image/png', 'private, no-store', 'nosniff']);
  assert.equal(Buffer.from(await res.arrayBuffer()).toString('base64'), PNG.split(',')[1]);

  assert.equal(await status(`${capture}/image-1.png`, {}), 401);
  assert.equal(await status(`${capture}/image-1.png`, { headers: { authorization: 'Bearer wrong' } }), 401);
  assert.equal(await status(`${capture}/image-1.png`, { method: 'POST', headers }), 405);
  for (const file of ['context.json', 'image-0.png', 'image-13.png', 'image-1.svg', '..%2Fcontext.json']) assert.equal(await status(`${capture}/${file}`), 400, file);
  assert.equal(await status('nope/image-1.png'), 400);
  assert.equal(await status(`${capture}/image-2.png`), 404);
  assert.equal(await status(`${captureId(77)}/image-1.png`), 404, 'pruned');

  writeFileSync(path.join(s.dir, 'secret.png'), 'secret');
  symlinkSync(path.join(s.dir, 'secret.png'), s.at('captures', capture, 'image-3.png'));
  assert.equal(await status(`${capture}/image-3.png`), 404, 'a link to a file');
  symlinkSync(s.at('captures', capture), s.at('captures', captureId(78)));
  assert.equal(await status(`${captureId(78)}/image-1.png`), 404, 'a link to a folder');
  c.ws.close();
});

test('what the page says about a target is only kept within its limits', () => {
  const captures = [{ id: 'one', images: [{ file: '.screensquire/captures/one/image-1.png' }], context: {} }, { id: 'none', images: [], context: {} }];
  const target = (raw, saved = captures) => sanitizeVerifyMeta({ target: raw }, saved).target;
  assert.deepEqual(target(pickedMeta({ beforeCaptureId: 'forged', extra: 1 })), {
    kind: 'picked element', name: 'Buy', annotated: true, selectorSteps: ['#card', 'button'], tag: 'button', savedBox: [1, 2, 3, 4],
    savedViewport: { width: 100, height: 50 }, beforeCaptureId: 'one', beforeImageFile: 'image-1.png',
  });
  const redaction = { style: 'solid', x: 0, y: 0, width: 1, height: 0.5 };
  assert.deepEqual(target(pickedMeta({ redactions: [redaction] })).redactions, [redaction]);
  assert.equal(target(pickedMeta({ pageOnly: true })).pageOnly, true);
  const bad = {
    'another capture': { captureIndex: 2 },
    'neither yes nor no': { pageOnly: 1 },
    'no whole number': { captureIndex: 0.5 },
    'another kind': { kind: 'clip' },
    'a long name': { name: 'x'.repeat(41) },
    '13 steps': { selectorSteps: Array(13).fill('a') },
    'no steps': { selectorSteps: [] },
    'an empty step': { selectorSteps: [' '] },
    'a long step': { selectorSteps: ['x'.repeat(301)] },
    'a long tag': { tag: 'x'.repeat(33) },
    'a short box': { savedBox: [1, 2, 3] },
    'an endless box': { savedBox: [1, 2, 3, null] },
    'an empty window': { savedViewport: { width: 0, height: 5 } },
    '51 redactions': { redactions: Array(51).fill(redaction) },
    'a redaction outside': { redactions: [{ ...redaction, x: 1.1 }] },
    'another style': { redactions: [{ ...redaction, style: 'none' }] },
  };
  for (const [name, change] of Object.entries(bad)) assert.equal(target(pickedMeta(change)), null, name);
  const region = { captureIndex: 0, kind: 'screenshot of a selected region', name: 'Region', region: { x: 1, y: 2, width: 3, height: 4 }, scrollX: 0, scrollY: 9 };
  assert.deepEqual([target(region).region, target(region).scrollY], [region.region, 9]);
  assert.equal(target({ ...region, region: { ...region.region, width: 0 } }), null);
  assert.equal(target({ ...region, region: undefined }), null);
  assert.equal(target(pickedMeta(), [{ ...captures[0], context: { annotations: { tools: { redact: 1 } } } }]), null, 'redacted, but not where');

  const meta = sanitizeVerifyMeta({ watchToken: 'nope', baselineHashes: [...hashes(250), 'x', 5], attachedHashes: hashes(12) });
  assert.deepEqual([meta.watchToken, meta.hasBaseline, meta.baselineHashes.length, meta.attachedHashes.length], [null, true, 200, 10]);
  assert.deepEqual([sanitizeVerifyMeta(null).hasBaseline, sanitizeVerifyMeta({ watchToken: watchToken(1) }).watchToken], [false, watchToken(1)]);
});

test('a reported result is checked and holds no secrets', () => {
  assert.deepEqual(sanitizeHealth({ ...goodHealth, summaryProblems: ['Bearer abcdefghijklmnop failed', 'x'.repeat(300)], more: 1 }), { ...goodHealth, summaryProblems: [`${REDACTED} failed`, 'x'.repeat(200)] });
  for (const change of [{ status: 'great' }, { newCount: 101 }, { newCount: -1 }, { knownCount: 1.5 }, { summaryProblems: Array(11).fill('x') }]) {
    assert.equal(sanitizeHealth({ ...goodHealth, ...change }), null, JSON.stringify(change));
  }
  assert.equal(sanitizeHealth(null), null);
});

test('what is kept with the cards stays small', () => {
  const failing = (n, chars) => ({ status: 'failed', results: Array.from({ length: n }, (_, i) => ({ id: `c${i}`, label: `C${i}`, status: 'failed', exitCode: 1, durationMs: 1, summary: 'bad', output: `${'é'.repeat(chars)}END${i}` })) });
  const card = (id, verify) => ({ type: 'changes', id, verify: { ...sanitizeVerifyMeta({ baselineHashes: hashes(200), attachedHashes: hashes(3) }), ...verify } });
  const passed = { id: 'ok', label: 'Ok', status: 'passed', exitCode: 0, durationMs: 1, summary: '', output: 'noise' };
  const items = [card('old', { checks: failing(1, 10) }), { type: 'user', text: 'x' }, card('new', { checks: { ...failing(10, 8000), results: [...failing(9, 8000).results, passed] } })];
  assert.deepEqual(enforceVerifyStorageBudget(items), [0, 2]);
  const [old, , latest] = items;
  assert.deepEqual([old.verify.baselineHashes, old.verify.attachedHashes], [[], []]);
  assert.deepEqual(old.verify.checks.results.map((r) => ['output' in r, r.summary]), [[false, 'bad']]);
  for (const { verify } of [old, latest]) assert.ok(Buffer.byteLength(JSON.stringify(verify)) <= MAX_VERIFY_PERSIST_BYTES);
  const [first] = latest.verify.checks.results;
  assert.match(first.output, /END0\n… \[truncated for storage\]$/, 'the end of the output is kept');
  assert.equal('output' in latest.verify.checks.results.at(-1), false);
  assert.equal(latest.verify.baselineHashes.length, 200, 'the output goes first');
  assert.deepEqual(enforceVerifyStorageBudget(items), [], 'nothing left to do');
});

test('git hub: a result is kept for its own tab and the newest card only, and outlives the hub', async (t) => {
  const { dir, c, id, read } = await gitHubFor(t);
  const edit = async (content, verifyMeta, captures = []) => {
    c.send({ t: 'prompt', text: `edit:${JSON.stringify({ path: 'app.css', content })}`, captures, verifyMeta });
    const { item } = await c.until((m) => m.t === 'item' && m.item.type === 'changes');
    await c.until((m) => m.t === 'status' && !m.busy);
    return item;
  };
  const first = await edit('b{}\n', { target: pickedMeta(), watchToken: watchToken(1), baselineHashes: hashes(3) }, [{ images: [PNG], context: {} }]);
  assert.match(first.verify.target.beforeCaptureId, /^\d{4}-/);
  assert.ok(first.verify.lastChangedAt >= first.verify.turnStartedAt);
  const saved = () => JSON.parse(read(`.screensquire/chats/${id}.json`)).items;
  assert.deepEqual(saved().find((x) => x.type === 'user').captureIds, [first.verify.target.beforeCaptureId], 'so pruning spares it');

  const synced = () => c.until((m) => m.t === 'verifySynced');
  const report = (itemId, n, health = {}) => c.send({ t: 'verifyUpdate', itemId, watchToken: watchToken(n), health: { ...goodHealth, ...health } });
  report(first.id, 2, { knownCount: 9 }); // another tab: ignored
  report(first.id, 1, { status: 'nonsense' });
  report(first.id, 1, { knownCount: 1 });
  const answer = await synced();
  assert.deepEqual([answer.chatId, answer.itemId, answer.verify.health], [id, first.id, { ...goodHealth, knownCount: 1 }]);
  assert.equal(Chat.restore(loadConfig(dir, { agent: 'fake', agents: { fake } }), id).items.find((x) => x.id === first.id).verify.health.knownCount, 1);

  // An edit from the card makes the result outdated, until the page has reported again.
  c.send({ t: 'fileRead', requestId: 'r', itemId: first.id, path: 'app.css' });
  const { hash } = await c.until((m) => m.t === 'fileData');
  c.send({ t: 'fileWrite', requestId: 'w', itemId: first.id, path: 'app.css', content: 'c{}\n', hash });
  const edited = (await c.until((m) => m.t === 'item' && m.item.id === first.id)).item.verify;
  assert.deepEqual([edited.healthStale, edited.healthStaleReason, edited.checksStale], [true, 'edited', false]);
  assert.ok(edited.lastChangedAt > first.verify.lastChangedAt);
  await c.until((m) => m.t === 'fileSaved');
  report(first.id, 1);
  assert.deepEqual([(await synced()).verify.healthStale, saved().find((x) => x.id === first.id).verify.healthStale], [false, false]);

  // A later turn does so for good.
  const secondCard = c.until((m) => m.t === 'verifySynced' && m.itemId === first.id);
  c.send({ t: 'prompt', text: `edit:${JSON.stringify({ path: 'app.css', content: 'd{}\n' })}`, captures: [], verifyMeta: { watchToken: watchToken(1), baselineHashes: hashes(5) } });
  const old = (await secondCard).verify;
  assert.deepEqual([old.healthStale, old.healthStaleReason, old.baselineHashes], [true, 'later-turn', []]);
  await c.until((m) => m.t === 'status' && !m.busy);
  report(first.id, 1);
  c.send({ t: 'diagnostics' });
  await c.until((m) => m.t === 'diagnostics');
  assert.equal(saved().find((x) => x.id === first.id).verify.healthStale, true);
  c.ws.close();
});

test('git hub: a queued turn takes the baseline of the tab that queued it, while it runs', async (t) => {
  const { c, read } = await gitHubFor(t);
  c.send({ t: 'prompt', text: 'ask' });
  const { item } = await c.until((m) => m.item?.type === 'permission');
  const text = `edit-wait:${JSON.stringify({ path: 'app.css', content: 'q{}\n' })}`;
  c.send({ t: 'queue', id: queueId(1), text, verifyMeta: { watchToken: watchToken(1), baselineHashes: hashes(1) } });
  assert.equal('verifyMeta' in (await c.until((m) => m.t === 'queue')).queue[0], false);
  const baseline = (n, tab, list) => c.send({ t: 'queueBaseline', queueId: queueId(n), watchToken: watchToken(tab), baselineHashes: list });
  baseline(1, 1, hashes(9)); // it has not begun
  c.send({ t: 'answer', id: item.id, option: 'yes' });
  await c.until((m) => m.t === 'queueStarted');
  await c.until((m) => m.item?.type === 'user');
  baseline(1, 2, hashes(8)); // another tab
  baseline(2, 1, hashes(7)); // another message
  baseline(1, 1, hashes(2, 50));
  await waitFor(() => read('app.css') === 'q{}\n'); // the agent has the message
  c.send({ t: 'cancel' });
  const card = (await c.until((m) => m.item?.type === 'changes')).item;
  assert.deepEqual([card.verify.hasBaseline, card.verify.baselineHashes, card.verify.watchToken], [true, hashes(2, 50), watchToken(1)]);
  c.ws.close();
});

// ---------- follow-up queue ----------
const queueId = (n) => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (check) => {
  for (let i = 0; i < 800; i++) {
    const hit = check();
    if (hit) return hit;
    await pause(10);
  }
  throw new Error(`Timed out: ${check}`);
};
// A chat without a hub, with a short drain delay. `sent` is everything a browser would have received.
function soloChat(t, more = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'screensquire-queue-'));
  const sent = [];
  const chat = new Chat(loadConfig(dir, { agent: 'fake', agents: { fake } }), { queueDrainDelayMs: 30, ...more });
  chat.clients.add({ readyState: 1, send: (data) => sent.push(JSON.parse(data)) });
  t.after(() => {
    chat.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const said = () => chat.items.filter((x) => x.type === 'user').map((x) => x.text);
  const idle = () => waitFor(() => !chat.busy && !chat.drainTimer && (!chat.queue.length || chat.queuePaused));
  // Starts a turn that ends when answer() is called.
  const ask = async () => {
    const turn = chat.prompt('ask', []);
    const { id } = await waitFor(() => chat.items.find((x) => x.type === 'permission' && !x.answer));
    return { turn, answer: () => chat.answer(id, 'yes') };
  };
  const paused = () => [chat.queuePaused, chat.queuePauseReason, chat.queuePauseDetail];
  return { dir, chat, sent, said, idle, ask, paused };
}

test('queue: follow-ups run in order after the turn, and can be edited and removed until then', async (t) => {
  const { dir, chat, sent, said, idle, ask } = soloChat(t);
  const { answer } = await ask();
  for (let n = 1; n <= MAX_QUEUE; n++) assert.equal(chat.enqueue(`m${n}`, [], { id: queueId(n) }), queueId(n));
  assert.throws(() => chat.enqueue('one more'), /Queue is full \(up to 5 follow-up messages\)/);
  chat.editQueued(queueId(2), 'm2, edited');
  assert.throws(() => chat.editQueued(queueId(2), '  '), /cannot be empty/);
  assert.throws(() => chat.editQueued(queueId(9), 'x'), /no longer in the queue/);
  chat.removeQueued(queueId(3));
  chat.removeQueued(queueId(4));
  const { queue, queuePaused, queuePauseReason, queuePauseDetail } = chat.snapshot();
  assert.deepEqual(queue[1], { id: queueId(2), text: 'm2, edited', thumbs: [], captureCount: 0 });
  assert.deepEqual([queue.length, queuePaused, queuePauseReason, queuePauseDetail], [3, false, null, null]);
  assert.equal(readFileSync(chat.file, 'utf8').includes('m2'), false, 'the queue is not saved');
  assert.throws(() => chat.resumeQueue(), /still working/);
  assert.throws(() => chat.sendQueuedNow(queueId(1)), /still working/);

  answer();
  await waitFor(() => said().length === 4);
  await idle();
  assert.deepEqual(said(), ['ask', 'm1', 'm2, edited', 'm5']);
  assert.deepEqual(sent.filter((m) => m.t === 'queueStarted').map((m) => [m.id, m.queue.length]), [[queueId(1), 2], [queueId(2), 1], [queueId(5), 0]]);
  const saved = JSON.parse(readFileSync(path.join(dir, '.screensquire/chats', `${chat.id}.json`), 'utf8'));
  assert.deepEqual(saved.items.filter((x) => x.type === 'user').map((x) => x.queueId), [undefined, queueId(1), queueId(2), queueId(5)]);
});

test('queue: a message to an idle chat runs at once', async (t) => {
  const { chat, sent, said, idle } = soloChat(t, { queueDrainDelayMs: 60_000 });
  chat.enqueue('now', [], { id: queueId(1) });
  assert.equal(chat.busy, true);
  assert.deepEqual(sent.filter((m) => m.t.startsWith('queue')).map((m) => [m.t, m.queue.length]), [['queue', 1], ['queueStarted', 0]]);
  await idle();
  assert.deepEqual(said(), ['now']);
});

test('queue: a stop, a crash and an unusual end pause it, and say so before the turn is over', async (t) => {
  const { chat, sent, said, idle, ask, paused } = soloChat(t);
  const assertPausedFirst = () => {
    const at = sent.findIndex((m) => m.t === 'queue' && m.queuePaused);
    const ended = sent.findIndex((m) => m.t === 'status' && !m.busy);
    assert.ok(at >= 0 && at < ended, `paused at ${at}, ended at ${ended}`);
  };
  const first = await ask();
  chat.enqueue('a', [], { id: queueId(1) });
  sent.length = 0;
  chat.cancel();
  await first.turn;
  assertPausedFirst();
  assert.deepEqual(paused(), [true, 'stopped', null]);

  // What the user stopped stays stopped when something new arrives.
  chat.enqueue('c', [], { id: queueId(3) });
  await pause(100);
  assert.deepEqual([said(), paused()], [['ask'], [true, 'stopped', null]]);
  chat.resumeQueue();
  await waitFor(() => said().length === 3);
  await idle();
  assert.deepEqual(said(), ['ask', 'a', 'c']);

  // The queued messages themselves end badly. The rest waits.
  const { answer } = await ask();
  chat.enqueue('die', [], { id: queueId(4) });
  chat.enqueue('stop:max_tokens', [], { id: queueId(5) });
  chat.enqueue('last', [], { id: queueId(6) });
  answer();
  await waitFor(() => chat.busy === false);
  sent.length = 0;
  await waitFor(() => chat.queuePaused);
  assertPausedFirst();
  assert.deepEqual([paused(), chat.queue.length], [[true, 'error', null], 2]);
  sent.length = 0;
  chat.sendQueuedNow(queueId(5));
  assert.equal(chat.queuePaused, true, 'only that one was sent');
  await waitFor(() => chat.queuePauseReason === 'stop_reason');
  assertPausedFirst();
  assert.deepEqual(paused(), [true, 'stop_reason', 'max tokens']);
  chat.resumeQueue();
  assert.deepEqual(paused(), [false, null, null]);
  await waitFor(() => said().at(-1) === 'last');
  await idle();
  assert.throws(() => chat.resumeQueue(), /queue is empty/);
});

test('queue: Stop between two turns keeps the next one from starting, and a new message during a turn lifts a pause', async (t) => {
  const { chat, said, idle, ask, paused } = soloChat(t, { queueDrainDelayMs: 60_000 });
  const first = await ask();
  chat.enqueue('next', [], { id: queueId(1) });
  first.answer();
  await first.turn;
  assert.ok(chat.drainTimer);
  chat.cancel();
  assert.deepEqual([chat.drainTimer, paused()], [null, [true, 'stopped', null]]);
  const second = await ask();
  chat.enqueue('and this', [], { id: queueId(2) });
  assert.deepEqual(paused(), [false, null, null]);
  chat.queueDrainDelayMs = 10;
  second.answer();
  await waitFor(() => said().length === 4);
  await idle();
  assert.deepEqual(said(), ['ask', 'ask', 'next', 'and this']);
});

test('queue: a message that cannot be saved goes back to the front, and nothing is rejected', async (t) => {
  const rejected = [];
  const onRejection = (err) => rejected.push(err);
  process.on('unhandledRejection', onRejection);
  t.after(() => process.off('unhandledRejection', onRejection));
  const counts = [];
  const { dir, chat, sent, said, idle, ask, paused } = soloChat(t, { onCapturesSaved: (n) => counts.push(n) });
  const { answer } = await ask();
  chat.enqueue('with a picture', [{ images: [PNG], thumb: PNG, context: {} }], { id: queueId(1) });
  chat.enqueue('after it', [], { id: queueId(2) });
  const captures = path.join(dir, '.screensquire/captures');
  writeFileSync(captures, 'in the way'); // a folder is needed here
  answer();
  await waitFor(() => chat.queuePauseReason === 'error');
  await idle();
  assert.deepEqual(chat.queue.map((q) => q.id), [queueId(1), queueId(2)]);
  assert.deepEqual([paused(), said()], [[true, 'error', null], ['ask']]);
  assert.equal(chat.items.at(-1).type, 'error');
  assert.equal(sent.at(-1).t, 'status');
  assert.deepEqual([sent.at(-2).t, sent.at(-2).queue.length], ['queue', 2]);
  rmSync(captures);
  chat.resumeQueue();
  await waitFor(() => said().length === 3);
  await idle();
  const item = chat.items.find((x) => x.queueId === queueId(1));
  assert.deepEqual([item.captureIds.length, item.thumbs], [1, [PNG]]);
  assert.deepEqual(counts, [0, 1, 0]);
  assert.ok(chat.items.some((x) => x.type === 'agent' && x.text.includes('captured before the previous turn finished')));

  // The disk is full at the end of a turn: that is told, and the queue waits.
  const last = await ask();
  chat.enqueue('later', [], { id: queueId(3) });
  chat.save = () => {
    throw new Error('disk full');
  };
  last.answer();
  await last.turn;
  assert.deepEqual([chat.items.at(-1), paused(), chat.busy], [{ type: 'error', text: 'disk full' }, [true, 'error', null], false]);
  delete chat.save;
  chat.resumeQueue();
  await waitFor(() => said().at(-1) === 'later');
  await idle();
  await pause(20);
  assert.deepEqual(rejected, []);
});

test('queue: a paused queue lets go of an idle agent, and one about to go on does not', async (t) => {
  const { chat, said, idle, ask } = soloChat(t, { queueDrainDelayMs: 60_000 });
  chat.clients.clear();
  const longAgo = () => (chat.lastUsed = Date.now() - HOUR);
  const first = await ask();
  chat.enqueue('next', [], { id: queueId(1) });
  first.answer();
  await first.turn;
  longAgo();
  chat.releaseIfIdle();
  await pause(100);
  assert.equal(chat.ready, true);

  chat.cancel();
  longAgo();
  chat.releaseIfIdle();
  await waitFor(() => !chat.ready);
  chat.resumeQueue();
  await waitFor(() => said().at(-1) === 'next');
  await idle();
  assert.equal(chat.items.some((x) => x.type === 'error' || x.type === 'notice'), false);

  const second = await ask();
  chat.enqueue('never', [], { id: queueId(2) });
  second.answer();
  await second.turn;
  assert.ok(chat.drainTimer);
  chat.delete();
  assert.deepEqual([chat.queue, chat.drainTimer, chat.queuePaused], [[], null, false]);
  assert.throws(() => chat.enqueue('x'), /deleted/);
});

test('queue: the hub takes messages with their id and gives bad ones back', async () => {
  const c = client();
  await c.until(isReady);
  const refused = async (m) => {
    c.send({ t: 'queue', text: 'x', ...m });
    return c.until((x) => x.t === 'queueError');
  };
  c.send({ t: 'prompt', text: 'ask' });
  const { item } = await c.until((m) => m.item?.type === 'permission');
  assert.match((await refused({ id: 'nope' })).text, /no valid id/);
  const bad = await refused({ id: queueId(1), captures: [{ images: ['data:text/html,x'] }] });
  assert.equal(bad.id, queueId(1));
  assert.match(bad.text, /base64 data URL/);
  assert.match((await refused({ id: queueId(1), text: '  ' })).text, /Write a message/);

  const redacted = { images: [PNG], thumb: PNG, context: { annotations: { count: 1, tools: { redact: 1 } } } };
  c.send({ t: 'queue', id: queueId(1), text: 'first', captures: [redacted] });
  assert.deepEqual((await c.until((m) => m.t === 'queue')).queue, [{ id: queueId(1), text: 'first', thumbs: [PNG], captureCount: 1 }]);
  assert.match((await refused({ id: queueId(1) })).text, /already in the queue/);
  c.send({ t: 'queue', id: queueId(2), text: 'second' });
  c.send({ t: 'queueEdit', id: queueId(2), text: 'second, edited' });
  await c.until((m) => m.t === 'queue' && m.queue[1]?.text === 'second, edited');
  c.send({ t: 'queue', id: queueId(3), text: 'third' });
  await c.until((m) => m.t === 'queue' && m.queue.length === 3);
  c.send({ t: 'queueRemove', id: queueId(3) });
  await c.until((m) => m.t === 'queue' && m.queue.length === 2);
  const before = new Set(readdirSync(path.join(cwd, '.screensquire/captures')));
  c.send({ t: 'answer', id: item.id, option: 'yes' });
  assert.equal((await c.until((m) => m.t === 'queueStarted')).id, queueId(1));
  assert.equal((await c.until((m) => m.item?.type === 'user')).item.queueId, queueId(1));
  assert.equal((await c.until((m) => m.t === 'queueStarted')).id, queueId(2));
  await c.until(isReady);
  const [saved] = readdirSync(path.join(cwd, '.screensquire/captures')).filter((d) => !before.has(d));
  const context = JSON.parse(readFileSync(path.join(cwd, '.screensquire/captures', saved, 'context.json'), 'utf8'));
  assert.equal('pushedState' in context, false, 'an app has pushed state to this hub, but the capture is redacted');

  c.send({ t: 'prompt', text: 'ask' });
  await c.until((m) => m.item?.type === 'permission');
  for (const n of [4, 5]) c.send({ t: 'queue', id: queueId(n), text: `m${n}` });
  c.send({ t: 'cancel' });
  assert.equal((await c.until((m) => m.t === 'queue' && m.queuePaused)).queuePauseReason, 'stopped');
  await c.until((m) => m.t === 'status' && !m.busy);
  c.send({ t: 'queueSendNow', id: queueId(5) });
  assert.equal((await c.until((m) => m.t === 'queueStarted')).id, queueId(5));
  await c.until(isReady);
  c.send({ t: 'queueClear' });
  assert.deepEqual((await c.until((m) => m.t === 'queue')).queue, []);
  c.ws.close();
});

test('queue: a git action holds it back', async (t) => {
  const { dir, c } = await gitHubFor(t);
  const go = path.join(dir, '.git/go');
  const hook = path.join(dir, '.git/hooks/pre-commit');
  mkdirSync(path.dirname(hook), { recursive: true });
  writeFileSync(hook, `#!/bin/sh\ni=0\nwhile [ ! -e "${go}" ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done\n`);
  chmodSync(hook, 0o755);
  writeFileSync(path.join(dir, 'app.css'), 'b{}\n');
  c.send({ t: 'commit', paths: ['app.css'], message: 'Change it', push: false });
  await c.until((m) => m.t === 'gitStep');
  c.send({ t: 'queue', id: queueId(1), text: 'after git' });
  const held = await c.until((m) => m.t === 'queue');
  assert.deepEqual([held.queuePaused, held.queuePauseReason], [true, 'git']);
  c.send({ t: 'queueResume' });
  assert.match((await c.until((m) => m.t === 'error')).text, /git action is still running/);
  writeFileSync(go, '');
  assert.equal((await c.until((m) => m.t === 'gitDone')).error, undefined);
  c.send({ t: 'queueResume' });
  assert.equal((await c.until((m) => m.t === 'queueStarted')).id, queueId(1));
  await c.until(isReady);
  c.ws.close();
});

test('queue: a hub closed while a turn is ending starts no other', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'screensquire-queue-close-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  const one = await startHub({ config: loadConfig(dir, { port: 0, agent: 'fake', agents: { fake } }), token: 'secret', prefsFile: path.join(dir, 'prefs.json') });
  t.after(() => one.close());
  const c = client({ at: one });
  const { id } = await c.until((m) => m.t === 'chat');
  await c.until(isReady);
  c.send({ t: 'prompt', text: `edit:${JSON.stringify({ path: 'a.txt', content: 'x\n' })}` });
  c.send({ t: 'queue', id: queueId(1), text: 'must not run' });
  await c.until((m) => m.t === 'queue');
  await c.until(agentText); // the turn's last word: next come the snapshots
  const real = globalThis.setTimeout;
  const delays = [];
  globalThis.setTimeout = (fn, ms, ...rest) => {
    delays.push(ms);
    return real(fn, ms, ...rest);
  };
  const types = () => JSON.parse(readFileSync(path.join(dir, '.screensquire/chats', `${id}.json`), 'utf8')).items.map((x) => x.type);
  try {
    assert.deepEqual(types(), ['user'], 'the turn has not ended yet');
    await one.close();
    for (let i = 0; i < 400 && types().length < 3; i++) await new Promise((r) => real(r, 10));
    await new Promise((r) => real(r, 50));
  } finally {
    globalThis.setTimeout = real;
  }
  assert.deepEqual(types(), ['user', 'agent', 'changes']);
  assert.equal(delays.includes(QUEUE_DRAIN_DELAY_MS), false);
});

test('queue: malformed capture entries give a clean validation error even with pushed app state', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'screensquire-queue-bad-cap-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const one = await startHub({ config: loadConfig(dir, { port: 0, agent: 'fake', agents: { fake } }), token: 'secret', prefsFile: path.join(dir, 'prefs.json') });
  t.after(() => one.close());
  const c = client({ at: one });
  await c.until((m) => m.t === 'chat');
  const res = await fetch(`${one.url}/api/state`, {
    method: 'POST',
    headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
    body: JSON.stringify({ app: 'game', state: { hp: 10 } }),
  });
  assert.equal(res.status, 200);
  c.send({ t: 'queue', id: queueId(1), text: 'bad cap', captures: [null] });
  const err = await c.until((m) => m.t === 'queueError');
  assert.equal(err.id, queueId(1));
  assert.doesNotMatch(err.text, /Cannot read properties/);
  c.ws.close();
});
