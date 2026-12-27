import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import WebSocket from 'ws';
import { readSettings } from '../src/acp.js';
import { loadConfig } from '../src/config.js';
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
  assert.deepEqual(prefs, { theme: 'light', send: 'Mod+Enter', newline: 'Enter', keys: { ...DEFAULT_PREFS.keys, screen: 'F8', region: '' } });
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
