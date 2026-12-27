import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import WebSocket from 'ws';
import { AcpAgent } from '../src/acp.js';
import {
  CONFIG_FILE,
  loadConfig,
  publicDictation,
  readUserDictation,
  resolveEffectiveDictation,
  writeUserDictation,
} from '../src/config.js';
import { cleanTranscript, transcribeAudio, validateCleanedTranscript } from '../src/dictation.js';
import { startHub } from '../src/hub.js';
import { mergeViteEnv } from '../src/vite.js';
import { cleanPrefs } from '../widget/prefs.js';

const fakeScript = path.join(import.meta.dirname, 'fake-agent.js');
const fakeSpec = { label: 'Fake', command: process.execPath, args: [fakeScript] };

// The fake agent writes { pid, cwd } to `file` when it gets a prompt.
const withInfo = (file) => ({ ...fakeSpec, env: { FAKE_AGENT_INFO_FILE: file } });
const readInfo = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null; // not written yet, or only partly
  }
};
const isGone = (pid) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err.code === 'ESRCH';
  }
};
async function eventually(check, what, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) {
    const hit = check();
    if (hit) return hit;
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const postJson = (hub, route, body, signal) =>
  fetch(`${hub.url}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
    body: JSON.stringify(body),
    signal,
  });

function startMockStt(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks).toString('utf8');
      await handler(req, res, body);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        origin: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function wsClient(port, token = 'secret') {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const seen = [];
  const waiters = [];
  ws.on('open', () => ws.send(JSON.stringify({ t: 'hello', token })));
  ws.on('message', (d) => {
    seen.push(JSON.parse(d));
    waiters.forEach((w) => w());
  });
  const until = (match) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out. Seen: ${JSON.stringify(seen).slice(-1200)}`)), 8000);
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
  return { ws, send: (m) => ws.send(JSON.stringify(m)), until };
}

test('dictation config merge, startup validation, precedence, damaged user file, and Vite .env.local', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'screensquire-dcfg-'));
  try {
    const userFile = path.join(dir, 'dictation.json');
    writeUserDictation(userFile, {
      url: 'http://127.0.0.1:8000/v1',
      language: 'fr',
      vocabulary: 'ScreenSquire, Vite',
      apiKeys: { 'http://127.0.0.1:8000': 'user-key-a' },
    });
    if (process.platform !== 'win32') {
      assert.equal(statSync(userFile).mode & 0o777, 0o600);
    }

    // Partial project config preserves defaults and user url
    writeFileSync(path.join(dir, CONFIG_FILE), JSON.stringify({ dictation: { model: 'whisper-large-v3-turbo' } }));
    const cfg = loadConfig(dir, {}, { env: { SCREENSQUIRE_STT_URL: '   ', SCREENSQUIRE_STT_CLEANUP: 'false' } });
    const eff = resolveEffectiveDictation(cfg, userFile);
    assert.equal(eff.url, 'http://127.0.0.1:8000/v1');
    assert.equal(eff.model, 'whisper-large-v3-turbo');
    assert.equal(eff.language, 'fr');
    assert.equal(eff.cleanup, false);
    assert.equal(eff.apiKey, 'user-key-a');
    assert.equal(eff.locked.url, null);
    assert.equal(eff.locked.model, 'project');
    assert.equal(eff.locked.cleanup, 'env');
    assert.equal(publicDictation(eff).hasKey, true);
    assert.equal(JSON.stringify(publicDictation(eff)).includes('user-key-a'), false);

    // Invalid env URL throws clear startup error naming SCREENSQUIRE_STT_URL
    assert.throws(
      () => loadConfig(dir, {}, { env: { SCREENSQUIRE_STT_URL: 'ftp://bad.example' } }),
      /SCREENSQUIRE_STT_URL/,
    );
    assert.throws(
      () => loadConfig(dir, {}, { env: { SCREENSQUIRE_STT_URL: 'javascript:alert(1)' } }),
      /SCREENSQUIRE_STT_URL/,
    );

    // Damaged dictation.json never throws
    writeFileSync(userFile, '{not valid json');
    assert.deepEqual(readUserDictation(userFile), {});
    writeFileSync(userFile, JSON.stringify({ url: 'ftp://bad', model: 'ok-model', cleanup: 'yes' }));
    assert.deepEqual(readUserDictation(userFile), { model: 'ok-model' });

    // Vite .env.local merging (process.env wins over .env.local)
    writeFileSync(path.join(dir, '.env.local'), 'SCREENSQUIRE_STT_URL=http://127.0.0.1:8123/v1\nSCREENSQUIRE_STT_API_KEY=from-local\n');
    const merged = mergeViteEnv(dir, { SCREENSQUIRE_STT_API_KEY: 'from-shell' });
    assert.equal(merged.SCREENSQUIRE_STT_URL, 'http://127.0.0.1:8123/v1');
    assert.equal(merged.SCREENSQUIRE_STT_API_KEY, 'from-shell');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AcpAgent strips SCREENSQUIRE_STT_API_KEY from child agent environment', async () => {
  const prev = process.env.SCREENSQUIRE_STT_API_KEY;
  process.env.SCREENSQUIRE_STT_API_KEY = 'super-secret-stt-key';
  const dir = mkdtempSync(path.join(tmpdir(), 'screensquire-acp-env-'));
  const acp = new AcpAgent(fakeSpec, dir);
  let reply = '';
  acp.on('update', (u) => {
    if (u.sessionUpdate === 'agent_message_chunk') reply += u.content?.text ?? '';
  });
  try {
    await acp.open();
    await acp.prompt([{ type: 'text', text: 'env-stt-key' }]);
    assert.equal(reply, 'STT_KEY=NONE');
  } finally {
    acp.kill();
    if (prev === undefined) delete process.env.SCREENSQUIRE_STT_API_KEY;
    else process.env.SCREENSQUIRE_STT_API_KEY = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('transcribeAudio sends multipart fields, handles errors/timeouts, and rejects bad media', async () => {
  let received = null;
  const stt = await startMockStt((req, res, body) => {
    received = { url: req.url, auth: req.headers.authorization, body };
    if (body.includes('TRIGGER_503')) {
      res.writeHead(503).end('busy');
      return;
    }
    if (body.includes('TRIGGER_422')) {
      res.writeHead(422).end('bad audio');
      return;
    }
    if (body.includes('TRIGGER_SLOW')) {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ text: '  hello from whisper  ' }));
      }, 250);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ text: '  hello from whisper  ' }));
  });

  try {
    const cfg = { url: stt.url, model: 'whisper-large-v3', apiKey: 'sk-test', language: 'en', vocabulary: 'ScreenSquire', timeoutMs: 5000 };
    const r = await transcribeAudio(cfg, { bytes: Buffer.from('abc'), contentType: 'audio/webm;codecs=opus' });
    assert.equal(r.raw, 'hello from whisper');
    assert.equal(received.url, '/v1/audio/transcriptions');
    assert.equal(received.auth, 'Bearer sk-test');
    assert.match(received.body, /name="model"[\s\S]*whisper-large-v3/);
    assert.match(received.body, /name="language"[\s\S]*en/);
    assert.match(received.body, /Glossary: ScreenSquire\./);

    await assert.rejects(transcribeAudio({ url: null }, { bytes: Buffer.from('a'), contentType: 'audio/webm' }), { status: 400, code: 'not_configured' });
    await assert.rejects(transcribeAudio(cfg, { bytes: Buffer.from('a'), contentType: 'text/plain' }), { status: 400 });
    await assert.rejects(transcribeAudio(cfg, { bytes: Buffer.from('TRIGGER_503'), contentType: 'audio/webm' }), { status: 502 });
    await assert.rejects(transcribeAudio(cfg, { bytes: Buffer.from('TRIGGER_422'), contentType: 'audio/webm' }), { status: 502 });
    await assert.rejects(transcribeAudio({ ...cfg, timeoutMs: 60 }, { bytes: Buffer.from('TRIGGER_SLOW'), contentType: 'audio/webm' }), { status: 504 });
  } finally {
    await stt.close();
  }
});

for (const [trigger, message] of [
  ['TRIGGER_TOOL', /attempted to use a tool/],
  ['TRIGGER_PERM', /requested permission/],
]) {
  test(`cleanTranscript kills the agent at once on ${trigger} and falls back to the raw text`, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'screensquire-contain-'));
    try {
      const infoFile = path.join(dir, 'info.json');
      const raw = `${trigger} make it blue`;
      const startedAt = Date.now();
      const res = await cleanTranscript(withInfo(infoFile), { projectCwd: dir, raw, timeoutMs: 15_000 });
      const elapsed = Date.now() - startedAt;
      assert.equal(res.cleaned, false);
      assert.equal(res.text, raw);
      assert.match(res.cleanupError, message);
      assert.ok(elapsed < 5000, `took ${elapsed} ms`);
      const info = readInfo(infoFile);
      assert.ok(path.basename(info.cwd).startsWith('screensquire-clean-'), info.cwd);
      assert.equal(existsSync(info.cwd), false);
      await eventually(() => isGone(info.pid), 'the agent process to exit');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('cleanTranscript validates output, resolves relative custom agents, and handles stale models', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'screensquire-clean-test-'));
  try {
    // Relative custom agent inside projectCwd succeeds while executing in empty temp dir
    copyFileSync(fakeScript, path.join(dir, 'local-fake.js'));
    const relSpec = { label: 'RelFake', command: process.execPath, args: ['./local-fake.js'] };
    const relRes = await cleanTranscript(relSpec, {
      projectCwd: dir,
      raw: 'um can you like make the header blue uh please',
      model: 'nonexistent-stale-model',
    });
    assert.equal(relRes.cleaned, true);
    assert.equal(relRes.text, 'Can you make the header blue, please?');
    assert.equal(relRes.modelFallback, true);

    // Output validation cases
    const shortAns = await cleanTranscript(fakeSpec, { projectCwd: dir, raw: 'TRIGGER_ANSWER make the header blue' });
    assert.equal(shortAns.cleaned, false);

    const longAns = await cleanTranscript(fakeSpec, { projectCwd: dir, raw: 'TRIGGER_LONG make the header blue' });
    assert.equal(longAns.cleaned, false);

    const lead1 = await cleanTranscript(fakeSpec, { projectCwd: dir, raw: 'um I have a bug here' });
    assert.equal(lead1.cleaned, true);
    assert.equal(lead1.text, 'I have a bug here.');

    const lead2 = await cleanTranscript(fakeSpec, { projectCwd: dir, raw: 'so let me see the header' });
    assert.equal(lead2.cleaned, true);
    assert.equal(lead2.text, 'Let me see the header.');

    const accented = await cleanTranscript(fakeSpec, { projectCwd: dir, raw: 'euh créez une icône café' });
    assert.equal(accented.cleaned, true);
    assert.equal(accented.text, 'Créez une icône café.');

    const ident = await cleanTranscript(fakeSpec, {
      projectCwd: dir,
      raw: 'use state hook in header',
      before: 'import { useState } from "react";',
    });
    assert.equal(ident.cleaned, true);
    assert.equal(ident.text, 'useState hook in header');

    assert.equal(validateCleanedTranscript('make the header blue', "I've made the header blue."), 'Cleanup appeared to answer the transcript instead of editing it.');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Runs `run(hub, dir)` against a hub with its own project, preferences and dictation file.
async function withHub(overrides, run) {
  const dir = mkdtempSync(path.join(tmpdir(), 'screensquire-hub-one-'));
  try {
    const hub = await startHub({
      config: loadConfig(dir, { port: 0, agent: 'fake', ...overrides(dir) }, { env: { PATH: process.env.PATH } }),
      token: 'secret',
      prefsFile: path.join(dir, 'prefs.json'),
      dictationFile: path.join(dir, 'user-dictation.json'),
    });
    try {
      await run(hub, dir);
    } finally {
      await hub.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('/api/dictate/clean: a slow reply succeeds, and a client disconnect kills the agent and removes its directory', async () => {
  const infoIn = (dir) => path.join(dir, 'info.json');
  await withHub((dir) => ({ agents: { fake: withInfo(infoIn(dir)) } }), async (hub, dir) => {
    const slow = await postJson(hub, '/api/dictate/clean', { raw: 'TRIGGER_SLOW slow cleaned transcript' });
    assert.equal(slow.status, 200);
    const data = await slow.json();
    assert.equal(data.cleaned, true);
    assert.equal(data.text, 'Slow cleaned transcript.');

    rmSync(infoIn(dir));
    const ac = new AbortController();
    const hung = postJson(hub, '/api/dictate/clean', { raw: 'TRIGGER_HANG make it blue' }, ac.signal);
    const rejected = assert.rejects(hung, { name: 'AbortError' });
    const info = await eventually(() => readInfo(infoIn(dir)), 'the agent to get the prompt');
    assert.equal(isGone(info.pid), false);
    assert.equal(existsSync(info.cwd), true);
    ac.abort();
    await rejected;
    await eventually(() => isGone(info.pid), 'the agent process to exit');
    await eventually(() => !existsSync(info.cwd), 'the temporary directory to be removed');
  });
});

test('/api/dictate answers 413 to too much audio and to a too large body', async () => {
  // Nothing listens on the speech server: neither request may get that far.
  await withHub(() => ({ agents: { fake: fakeSpec }, dictation: { url: 'http://127.0.0.1:9/v1' } }), async (hub) => {
    const audio = Buffer.alloc(15 * 1024 * 1024 + 3).toString('base64');
    const decoded = await postJson(hub, '/api/dictate', { audioBase64: audio, mimeType: 'audio/webm' });
    assert.equal(decoded.status, 413);
    assert.match((await decoded.json()).error, /15 MB/);

    // One byte over: with more left to send, the early reply can reset the connection before it is read.
    const status = await new Promise((resolve, reject) => {
      const req = http.request(`${hub.url}/api/dictate`, { method: 'POST', headers: { authorization: 'Bearer secret' } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end(Buffer.alloc(21 * 1024 * 1024 + 1, 'x'));
    });
    assert.equal(status, 413);
  });
});

test('/api/dictate/clean does not start the agent when cleanup is off', async () => {
  const ghost = { label: 'Ghost', command: '/nonexistent/screensquire-agent', args: [] };
  await withHub(() => ({ agents: { fake: ghost }, dictation: { cleanup: false } }), async (hub) => {
    const res = await postJson(hub, '/api/dictate/clean', { raw: 'um I have a bug here' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { text: 'um I have a bug here', raw: 'um I have a bug here', cleaned: false });
  });
});

test('saving the dictation setup reaches other clients, without the key', async () => {
  await withHub(() => ({ agents: { fake: fakeSpec } }), async (hub) => {
    const a = wsClient(hub.port);
    const b = wsClient(hub.port);
    await Promise.all([a, b].map((c) => c.until((m) => m.t === 'chat')));
    a.send({ t: 'dictationConfig', config: { url: 'http://127.0.0.1:8000/v1', apiKey: 'key-to-hide' } });
    const msg = await b.until((m) => m.t === 'dictation');
    assert.equal(msg.dictation.url, 'http://127.0.0.1:8000/v1');
    assert.equal(msg.dictation.hasKey, true);
    assert.equal(JSON.stringify(msg).includes('key-to-hide'), false);
    a.ws.close();
    b.ws.close();
  });
});

test('hub dictation: first-run setup, per-origin apiKeys, slow success vs disconnect abort, and cleanupModels prefs', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'screensquire-hub-dict-'));
  let lastAuthA = null;
  let lastAuthB = null;
  let sttAborted = false;

  const sttA = await startMockStt((req, res) => {
    lastAuthA = req.headers.authorization ?? null;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ text: 'um I have a bug here' }));
  });
  const sttB = await startMockStt((req, res, body) => {
    lastAuthB = req.headers.authorization ?? null;
    if (body.includes('DELAY_OK')) {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ text: 'slow success' }));
        }
      }, 150);
      return;
    }
    if (body.includes('DELAY_ABORT')) {
      res.on('close', () => {
        if (!res.writableEnded) sttAborted = true;
      });
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ text: 'too late' }));
        }
      }, 2000);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ text: 'from server B' }));
  });

  const userDictFile = path.join(dir, 'user-dictation.json');
  const prefsPath = path.join(dir, 'prefs.json');

  // 1. First-run unconfigured (damaged file too) -> setup via WS -> immediate /api/dictate + /api/dictate/clean
  writeFileSync(userDictFile, '{corrupt');
  const hub1 = await startHub({
    config: loadConfig(dir, { port: 0, agent: 'fake', agents: { fake: fakeSpec } }),
    token: 'secret',
    prefsFile: prefsPath,
    dictationFile: userDictFile,
  });

  try {
    const c = wsClient(hub1.port);
    const snap = await c.until((m) => m.t === 'chat');
    assert.equal(snap.dictation.url, null);
    assert.equal(snap.dictation.hasKey, false);

    // Unconfigured /api/dictate returns 400 not_configured
    const uncfg = await fetch(`${hub1.url}/api/dictate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
      body: JSON.stringify({ audioBase64: Buffer.from('hi').toString('base64'), mimeType: 'audio/webm' }),
    });
    assert.equal(uncfg.status, 400);
    assert.equal((await uncfg.json()).code, 'not_configured');

    // Save server A + key via dictationConfig
    c.send({ t: 'dictationConfig', config: { url: sttA.url, model: 'whisper-large-v3', apiKey: 'key-for-A', language: 'en', cleanup: true } });
    const saved = await c.until((m) => m.t === 'dictationConfigSaved');
    assert.equal(saved.dictation.url, sttA.url);
    assert.equal(saved.dictation.hasKey, true);
    assert.equal(JSON.stringify(saved).includes('key-for-A'), false);

    // Key is absent from /prefs
    const prefsRes = await (await fetch(`${hub1.url}/prefs`)).text();
    assert.equal(prefsRes.includes('key-for-A'), false);

    // Immediate /api/dictate works without restart
    const tr = await fetch(`${hub1.url}/api/dictate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
      body: JSON.stringify({ audioBase64: Buffer.from('hi').toString('base64'), mimeType: 'audio/webm' }),
    });
    assert.equal(tr.status, 200);
    assert.equal((await tr.json()).raw, 'um I have a bug here');
    assert.equal(lastAuthA, 'Bearer key-for-A');

    // Save cleanupModels per agent in prefs and clean transcript
    assert.deepEqual(cleanPrefs({ cleanupModels: { fake: 'small', 'bad key!': 'x', empty: '' } }).cleanupModels, { fake: 'small' });
    c.send({ t: 'prefs', prefs: { cleanupModels: { fake: 'small' } } });
    await c.until((m) => m.t === 'prefs');

    const cl = await fetch(`${hub1.url}/api/dictate/clean`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
      body: JSON.stringify({ raw: 'um I have a bug here', chatId: snap.id }),
    });
    assert.equal(cl.status, 200);
    const clData = await cl.json();
    assert.equal(clData.cleaned, true);
    assert.equal(clData.text, 'I have a bug here.');
    c.ws.close();
  } finally {
    await hub1.close();
  }

  // 2. Project-locked URL (server B) while user file has server A + key-for-A
  const hub2 = await startHub({
    config: loadConfig(dir, { port: 0, agent: 'fake', agents: { fake: fakeSpec }, dictation: { url: sttB.url } }),
    token: 'secret',
    prefsFile: prefsPath,
    dictationFile: userDictFile,
  });
  try {
    const c = wsClient(hub2.port);
    const snap = await c.until((m) => m.t === 'chat');
    assert.equal(snap.dictation.url, sttB.url);
    assert.equal(snap.dictation.locked.url, 'override');
    assert.equal(snap.dictation.hasKey, false); // A's key is NOT sent to B!

    await fetch(`${hub2.url}/api/dictate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
      body: JSON.stringify({ audioBase64: Buffer.from('ping').toString('base64'), mimeType: 'audio/webm' }),
    });
    assert.equal(lastAuthB, null);

    // Save B's key while url is locked -> stored under originB, A's key & user.url preserved!
    c.send({ t: 'dictationConfig', config: { url: 'http://ignored.example/v1', apiKey: 'key-for-B' } });
    const savedB = await c.until((m) => m.t === 'dictationConfigSaved');
    assert.equal(savedB.dictation.hasKey, true);
    const rawUser = readUserDictation(userDictFile);
    assert.equal(rawUser.url, sttA.url);
    assert.equal(rawUser.apiKeys[sttA.origin], 'key-for-A');
    assert.equal(rawUser.apiKeys[sttB.origin], 'key-for-B');

    // Slow successful /api/dictate completes with 200 (res.on('close') does not falsely abort)
    const slowRes = await fetch(`${hub2.url}/api/dictate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
      body: JSON.stringify({ audioBase64: Buffer.from('DELAY_OK').toString('base64'), mimeType: 'audio/webm' }),
    });
    assert.equal(slowRes.status, 200);
    assert.equal((await slowRes.json()).raw, 'slow success');
    assert.equal(lastAuthB, 'Bearer key-for-B');

    // Client disconnect aborts upstream STT request
    const ac = new AbortController();
    const p = fetch(`${hub2.url}/api/dictate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
      body: JSON.stringify({ audioBase64: Buffer.from('DELAY_ABORT').toString('base64'), mimeType: 'audio/webm' }),
      signal: ac.signal,
    }).catch(() => {});
    setTimeout(() => ac.abort(), 80);
    await p;
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(sttAborted, true);

    c.ws.close();
  } finally {
    await hub2.close();
    await sttA.close();
    await sttB.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
