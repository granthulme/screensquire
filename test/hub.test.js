import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import WebSocket from 'ws';
import { readSettings } from '../src/acp.js';
import { loadConfig } from '../src/config.js';
import { MAX_TURN_FILES } from '../src/git.js';
import { startHub } from '../src/hub.js';
import { DEFAULT_PREFS, cleanPrefs, comboOf, enterCombo, isUsable, keyLabels } from '../widget/prefs.js';
import { REDACTED, redactText, toPlain } from '../widget/redact.js';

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
  assert.deepEqual(prefs, { theme: 'light', send: 'Mod+Enter', newline: 'Enter', keys: { ...DEFAULT_PREFS.keys, screen: 'F8', region: '' }, cleanupModels: {} });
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
