import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { createServer as createViteServer } from 'vite';
import WebSocket from 'ws';
import { AcpAgent, askOnce } from '../src/acp.js';
import { loadConfig, readUserMcp, resolveEffectiveMcpConfig, tokenFile, validateMcpLayer, writeUserMcp } from '../src/config.js';
import { createHub, startHub } from '../src/hub.js';
import {
  DEFAULT_PROTOCOL,
  MCP_CALL_BUDGET_MS,
  MCP_STDIO_DRAIN_MS,
  MAX_MCP_TEXT_BYTES,
  classifyTlsError,
  enrichToolResult,
  sanitizePayload,
  serializeMcpJson,
} from '../src/mcp.js';
import { runMcpStdio } from '../src/mcp-stdio.js';
import { summarise } from '../src/prompt.js';
import { createSourceResolver } from '../src/sourcemap.js';
import screensquireVite from '../src/vite.js';
import { executeMcpTool } from '../widget/mcp.js';
import {
  DEFAULT_MCP,
  DEFAULT_MCP_TOOLS,
  DEFAULT_PREFS,
  MCP_TOOL_IDS,
  OFF_MCP_TOOLS,
  READ_ONLY_MCP_TOOLS,
  resolveEffectiveMcp,
} from '../widget/prefs.js';

const FAKE_AGENT = path.join(import.meta.dirname, 'fake-agent.js');
const CLI_PATH = path.join(import.meta.dirname, '../bin/cli.js');

const makeTmp = (prefix = 'ss-mcp-') => mkdtempSync(path.join(tmpdir(), prefix));

function fakeConfig(cwd, extra = {}) {
  const fake = { label: 'Fake', command: process.execPath, args: [FAKE_AGENT], ...(extra.fakeAgent ?? {}) };
  const { fakeAgent: _, ...rest } = extra;
  return loadConfig(cwd, { agent: 'fake', agents: { fake }, port: 0, ...rest });
}

async function postMcp(url, token, body, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${token}`,
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, json, text };
}

function openWs(url, hello, { autoReply = null } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const inbox = [];
    const waiters = [];
    const push = (m) => {
      inbox.push(m);
      for (const w of [...waiters]) {
        if (w.pred(m)) {
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve(m);
        }
      }
    };
    ws.on('message', async (raw) => {
      const m = JSON.parse(raw.toString());
      push(m);
      if (m.t === 'mcpPing') {
        ws.send(JSON.stringify({ t: 'mcpPong', reqId: m.reqId, page: { pageId: m.pageId ?? hello.page?.pageId ?? 'p', url: hello.page?.url ?? 'http://localhost/', title: 'Test', visible: true, visibilityState: 'visible' } }));
      } else if (m.t === 'mcpCall' && autoReply) {
        try {
          const out = await autoReply(m, ws);
          if (out !== undefined) ws.send(JSON.stringify({ t: 'mcpResult', reqId: m.reqId, ...out }));
        } catch (err) {
          ws.send(JSON.stringify({ t: 'mcpResult', reqId: m.reqId, ok: false, error: err.message }));
        }
      }
    });
    ws.once('error', reject);
    ws.once('open', () => {
      if (hello) ws.send(JSON.stringify(hello));
      resolve({
        ws,
        inbox,
        send: (msg) => ws.send(JSON.stringify(msg)),
        waitFor: (pred, ms = 3000) => {
          const existing = inbox.find(pred);
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const t = setTimeout(() => rej(new Error('Timed out waiting for WS message')), ms);
            const w = {
              pred,
              resolve: (m) => {
                clearTimeout(t);
                res(m);
              },
            };
            waiters.push(w);
          });
        },
        close: () => new Promise((r) => {
          if (ws.readyState >= 2) return r();
          ws.once('close', r);
          ws.close();
        }),
      });
    });
  });
}

// =========================================================================
// 1. Policy, Storage & Restrict-Only Intersection
// =========================================================================

test('MCP policy defaults, damaged fail-closed, Full mode, custom preservation & restrict-only intersection', () => {
  const dir = makeTmp();
  try {
    const file = path.join(dir, 'mcp.json');

    // Missing file -> Read-only + autoAttach: true
    const missing = readUserMcp(file);
    assert.equal(missing.mode, 'read-only');
    assert.equal(missing.autoAttach, true);
    assert.equal(missing.damaged, false);

    // Damaged file -> fail closed to Off
    writeFileSync(file, '{not valid json');
    const damaged = readUserMcp(file);
    assert.equal(damaged.mode, 'off');
    assert.equal(damaged.autoAttach, false);
    assert.equal(damaged.damaged, true);

    // Invalid schema in file -> fail closed to Off
    writeFileSync(file, JSON.stringify({ mode: 'superadmin', autoAttach: true }));
    assert.equal(readUserMcp(file).damaged, true);
    assert.equal(readUserMcp(file).mode, 'off');

    // Full mode with DEFAULT_MCP_TOOLS -> all 8 tools enabled!
    const fullEff = resolveEffectiveMcp({ user: { mode: 'full', autoAttach: true, tools: { ...DEFAULT_MCP_TOOLS } } });
    assert.deepEqual(fullEff.effectiveTools, MCP_TOOL_IDS);
    assert.equal(fullEff.effectiveTools.length, 8);

    // Switching Custom (2 tools) -> Full (8) -> Read-only (5) -> Custom (preserves 2 tools)
    const customTools = { ...OFF_MCP_TOOLS, get_page_context: true, interact_element: true };
    const saved1 = writeUserMcp(file, { mode: 'custom', autoAttach: true, tools: customTools });
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(resolveEffectiveMcp({ user: saved1 }).effectiveTools, ['get_page_context', 'interact_element']);

    const savedFull = writeUserMcp(file, { ...readUserMcp(file), mode: 'full' });
    assert.equal(resolveEffectiveMcp({ user: savedFull }).effectiveTools.length, 8);

    const savedRead = writeUserMcp(file, { ...readUserMcp(file), mode: 'read-only' });
    assert.deepEqual(resolveEffectiveMcp({ user: savedRead }).effectiveTools, READ_ONLY_MCP_TOOLS);

    const savedCustomAgain = writeUserMcp(file, { ...readUserMcp(file), mode: 'custom' });
    assert.deepEqual(resolveEffectiveMcp({ user: savedCustomAgain }).effectiveTools, ['get_page_context', 'interact_element']);

    // Restrict-only intersection
    const offPlusFull = resolveEffectiveMcp({
      user: { mode: 'off', autoAttach: false, tools: { ...OFF_MCP_TOOLS } },
      project: { mode: 'full', autoAttach: true },
    });
    assert.deepEqual(offPlusFull.effectiveTools, []);
    assert.equal(offPlusFull.effectiveAutoAttach, false);

    const fullPlusRead = resolveEffectiveMcp({
      user: { mode: 'full', autoAttach: true, tools: { ...DEFAULT_MCP_TOOLS } },
      project: { mode: 'read-only' },
    });
    assert.deepEqual(fullPlusRead.effectiveTools, READ_ONLY_MCP_TOOLS);
    assert.equal(fullPlusRead.restrictionSummary, 'Limited to Read-only by project config');

    const customIntersect = resolveEffectiveMcp({
      user: { mode: 'custom', autoAttach: true, tools: { ...OFF_MCP_TOOLS, get_page_context: true, inspect_element: true, scroll_page: true } },
      project: { mode: 'custom', tools: { inspect_element: true, scroll_page: true, navigate_page: true } },
    });
    assert.deepEqual(customIntersect.effectiveTools, ['inspect_element', 'scroll_page']);

    // autoAttach AND semantics
    assert.equal(
      resolveEffectiveMcp({ user: { ...DEFAULT_MCP, autoAttach: true }, project: { autoAttach: false } }).effectiveAutoAttach,
      false,
    );
    assert.equal(
      resolveEffectiveMcp({ user: { ...DEFAULT_MCP, autoAttach: false }, project: { autoAttach: true } }).effectiveAutoAttach,
      false,
    );

    // validateMcpLayer rejections
    assert.throws(() => validateMcpLayer('bad', 'test'), /must be an object/);
    assert.throws(() => validateMcpLayer({ mode: 'admin' }, 'test'), /mcp\.mode/);
    assert.throws(() => validateMcpLayer({ autoAttach: 'yes' }, 'test'), /mcp\.autoAttach/);
    assert.throws(() => validateMcpLayer({ tools: { eval_js: true } }, 'test'), /unknown tool/);
    assert.throws(() => validateMcpLayer({ tools: { get_page_context: 1 } }, 'test'), /must be a boolean/);
    assert.throws(() => validateMcpLayer({ mode: 'custom' }, 'test'), /needs a tools object/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prefsFile sibling mcp.json isolation, prefs reset immunity & external mcp.json watch broadcast', async () => {
  const dir = makeTmp();
  const fakeXdg = path.join(dir, 'xdg');
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = fakeXdg;
  const prefsPath = path.join(dir, 'isolated/preferences.json');
  const expectedMcpPath = path.join(dir, 'isolated/mcp.json');
  const realXdgMcp = path.join(fakeXdg, 'screensquire/mcp.json');
  let hub;
  try {
    hub = await startHub({ config: fakeConfig(dir), token: 'tok', prefsFile: prefsPath });
    const client = await openWs(`${hub.url.replace('http', 'ws')}/ws`, { t: 'hello', token: 'tok', page: { pageId: 'p1', url: 'http://127.0.0.1/', mcp: 1 } });
    await client.waitFor((m) => m.t === 'chat');

    // Turn MCP Off via WS
    client.send({ t: 'mcpConfig', config: { mode: 'off' } });
    const saved = await client.waitFor((m) => m.t === 'mcpConfigSaved');
    assert.equal(saved.mcp.enabled, false);
    assert.equal(existsSync(expectedMcpPath), true);
    assert.equal(existsSync(realXdgMcp), false, 'must never touch user XDG mcp.json when prefsFile is given');

    // Reset general preferences -> MCP stays Off
    client.send({ t: 'prefs', prefs: DEFAULT_PREFS });
    await client.waitFor((m) => m.t === 'prefs');
    assert.equal(readUserMcp(expectedMcpPath).mode, 'off');

    // External write to mcp.json on disk -> picked up and broadcast via { t: 'mcp' }
    writeUserMcp(expectedMcpPath, { mode: 'full', autoAttach: true, tools: { ...DEFAULT_MCP_TOOLS } });
    const pushed = await client.waitFor((m) => m.t === 'mcp' && m.mcp.user.mode === 'full', 3000);
    assert.equal(pushed.mcp.effectiveTools.length, 8);
    await client.close();
  } finally {
    await hub?.close();
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 2. MCP JSON-RPC 2.0 Streamable HTTP Protocol, Auth, Batch, Off-Mode & 64KB Cap
// =========================================================================

test('MCP Streamable HTTP protocol: versions, header validation, ordered batches, off-mode, guardrails & 64KB cap', async () => {
  const dir = makeTmp();
  const prefsPath = path.join(dir, 'cfg/preferences.json');
  const mcpPath = path.join(dir, 'cfg/mcp.json');
  let hub;
  try {
    writeUserMcp(mcpPath, { mode: 'full', autoAttach: true, tools: { ...DEFAULT_MCP_TOOLS } });
    hub = await startHub({ config: fakeConfig(dir), token: 'secret-tok', prefsFile: prefsPath });
    const mcpUrl = `${hub.url}/mcp`;

    // Auth / Host / Origin guardrails
    const noAuth = await fetch(mcpUrl, { method: 'POST', body: '{}' });
    assert.equal(noAuth.status, 401);
    const badOrigin = await fetch(mcpUrl, { method: 'POST', headers: { origin: 'https://evil.example', authorization: 'Bearer secret-tok' }, body: '{}' });
    assert.equal(badOrigin.status, 403);

    // GET -> 405 with Allow, DELETE -> 204
    const getRes = await fetch(mcpUrl, { method: 'GET', headers: { authorization: 'Bearer secret-tok' } });
    assert.equal(getRes.status, 405);
    assert.match(getRes.headers.get('allow') ?? '', /POST/);
    const delRes = await fetch(mcpUrl, { method: 'DELETE', headers: { authorization: 'Bearer secret-tok' } });
    assert.equal(delRes.status, 204);

    // Protocol negotiation across all 3 supported versions
    for (const ver of ['2025-06-18', '2025-03-26', '2024-11-05']) {
      const r = await postMcp(mcpUrl, 'secret-tok', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: ver } });
      assert.equal(r.status, 200);
      assert.equal(r.json.result.protocolVersion, ver);
      assert.deepEqual(r.json.result.capabilities, { tools: {} });
    }

    // MCP-Protocol-Version header check
    const badProto = await postMcp(mcpUrl, 'secret-tok', { jsonrpc: '2.0', id: 1, method: 'ping' }, { 'mcp-protocol-version': '1999-01-01' });
    assert.equal(badProto.status, 400);
    assert.equal(badProto.json.error.code, -32600);
    const okProto = await postMcp(mcpUrl, 'secret-tok', { jsonrpc: '2.0', id: 1, method: 'ping' }, { 'mcp-protocol-version': DEFAULT_PROTOCOL });
    assert.equal(okProto.status, 200);

    // notifications/initialized -> 202
    const notif = await postMcp(mcpUrl, 'secret-tok', { jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(notif.status, 202);

    // Empty batch -> 400 / -32600; all-notification batch -> 202
    const emptyBatch = await postMcp(mcpUrl, 'secret-tok', []);
    assert.equal(emptyBatch.status, 400);
    assert.equal(emptyBatch.json.error.code, -32600);
    const notifBatch = await postMcp(mcpUrl, 'secret-tok', [{ jsonrpc: '2.0', method: 'notifications/initialized' }]);
    assert.equal(notifBatch.status, 202);

    // Body > 1MB -> 413
    const huge = await postMcp(mcpUrl, 'secret-tok', 'x'.repeat(1024 * 1024 + 10));
    assert.equal(huge.status, 413);

    // Ordered batch execution with real live page socket
    const order = [];
    const page = await openWs(
      `${hub.url.replace('http', 'ws')}/ws`,
      { t: 'hello', token: 'secret-tok', join: false, page: { pageId: 'batch-p', url: 'http://127.0.0.1/', mcp: 1 } },
      {
        autoReply: async (m) => {
          order.push(m.args.action);
          if (m.args.action === 'type') await new Promise((r) => setTimeout(r, 40));
          return { ok: true, result: { ok: true, action: m.args.action, defaultPrevented: false, target: { selector: '#x', selectorSteps: ['#x'], tag: 'input' }, activeElement: '#x', url: 'http://127.0.0.1/', page: { pageId: 'batch-p', url: 'http://127.0.0.1/', title: 'T', visible: true, visibilityState: 'visible' } } };
        },
      },
    );
    await page.waitFor((m) => m.t === 'presence');

    const batchRes = await postMcp(mcpUrl, 'secret-tok', [
      { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'interact_element', arguments: { action: 'type', selector: '#x', text: 'hi' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'interact_element', arguments: { action: 'click', selector: '#x' } } },
    ]);
    assert.equal(batchRes.status, 200);
    assert.equal(batchRes.json.length, 2);
    assert.deepEqual(order, ['type', 'click']);

    // Argument validation rejects bad params (-32602)
    const badArg = await postMcp(mcpUrl, 'secret-tok', { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'capture_screenshot', arguments: { target: 'viewport', maxWidth: 99999 } } });
    assert.equal(badArg.json.error.code, -32602);

    // Off-mode contract: initialize & ping succeed (200), tools/list -> [], tools/call -> 200 isError:true and NEVER dispatches
    writeUserMcp(mcpPath, { mode: 'off', autoAttach: false, tools: { ...OFF_MCP_TOOLS } });
    const dispatchesBefore = page.inbox.filter((m) => m.t === 'mcpCall').length;
    assert.equal((await postMcp(mcpUrl, 'secret-tok', { jsonrpc: '2.0', id: 20, method: 'initialize', params: {} })).status, 200);
    assert.equal((await postMcp(mcpUrl, 'secret-tok', { jsonrpc: '2.0', id: 21, method: 'ping' })).status, 200);
    const listOff = await postMcp(mcpUrl, 'secret-tok', { jsonrpc: '2.0', id: 22, method: 'tools/list' });
    assert.deepEqual(listOff.json.result.tools, []);
    const callOff = await postMcp(mcpUrl, 'secret-tok', { jsonrpc: '2.0', id: 23, method: 'tools/call', params: { name: 'get_page_context', arguments: {} } });
    assert.equal(callOff.status, 200);
    assert.equal(callOff.json.result.isError, true);
    assert.equal(page.inbox.filter((m) => m.t === 'mcpCall').length, dispatchesBefore);
    await page.close();

    // Structural 64 KB truncation emits valid JSON with truncated: true + omitted
    const giant = {
      page: { pageId: 'p1', url: 'http://127.0.0.1/' },
      elements: Array.from({ length: 50 }, (_, i) => ({ selector: `#el-${i}`, text: 'a'.repeat(1200) })),
      appState: { bigBlob: 'z'.repeat(40_000), small: 1 },
    };
    const serialized = serializeMcpJson(giant, MAX_MCP_TEXT_BYTES);
    assert.ok(Buffer.byteLength(serialized, 'utf8') <= MAX_MCP_TEXT_BYTES);
    const parsed = JSON.parse(serialized);
    assert.equal(parsed.truncated, true);
    assert.ok(parsed.omitted && Object.keys(parsed.omitted).length > 0);
  } finally {
    await hub?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 3. Path Sanitization & Source Enrichment (50 elements + allowedHosts + keys)
// =========================================================================

test('path sanitization strips home paths from keys, values, unresolvable stacks, preserves or omits selectorSteps, resolves all 50 elements', () => {
  const dir = makeTmp();
  try {
    mkdirSync(path.join(dir, 'src'), { recursive: true });
    const appFile = path.join(dir, 'src/App.jsx');
    writeFileSync(appFile, 'export function App() {\n  return <div />;\n}\n');
    const resolver = createSourceResolver({ cwd: dir });

    // Key + value sanitization + selectorSteps integrity
    const dirty = {
      '/home/alice/secret-dir/key': 'value from file:///home/alice/proj/x.js',
      element: {
        selector: '[data-testid="/home/alice/x"]',
        selectorSteps: ['[data-testid="/home/alice/x"]'],
        props: { path: '/@fs/home/alice/private/mod.js' },
      },
      cleanEl: {
        selectorSteps: ['#app > button'],
      },
    };
    const sanitized = sanitizePayload(dirty, resolver.sanitizeText);
    const serialized = JSON.stringify(sanitized);
    assert.equal(serialized.includes('/home/alice'), false, `leaked home path: ${serialized}`);
    assert.equal(sanitized.element.selectorSteps, null);
    assert.match(sanitized.element.selectorStepsOmitted, /local machine path/);
    assert.deepEqual(sanitized.cleanEl.selectorSteps, ['#app > button']);

    // get_page_context resolves all 50 elements (including #50) on non-loopback allowed host
    const elements = Array.from({ length: 50 }, (_, i) => ({
      selector: `#item-${i}`,
      selectorSteps: [`#item-${i}`],
      source: { file: 'https://dev.lan:5173/src/App.jsx', line: 2, framework: 'react', rawUrl: true },
    }));
    const [ctxBlock] = enrichToolResult(
      'get_page_context',
      {
        page: { pageId: 'p1', url: 'https://dev.lan:5173/dashboard' },
        elements,
        appState: { '/home/alice/store': { file: 'file:///home/alice/a.js' } },
      },
      { sourceResolver: resolver },
    );
    const ctxData = JSON.parse(ctxBlock.text);
    assert.equal(ctxData.elements.length, 50);
    assert.equal(ctxData.elements[49].source?.file, 'src/App.jsx');
    assert.equal(ctxBlock.text.includes('/home/alice'), false);

    // get_runtime_problems skips resolveStack on network/resource while sanitizing text
    const [probBlock] = enrichToolResult(
      'get_runtime_problems',
      {
        page: { pageId: 'p1', url: 'http://localhost:5173/' },
        activeProblems: [
          { kind: 'network', summary: 'GET /api/fail', detail: 'GET /api/fail -> 500\nfile:///home/alice/secret.txt', count: 1, source: { file: 'forged.js' } },
          { kind: 'exception', summary: 'Boom at /home/alice/x.js', detail: 'Error: Boom\n    at fn (/@fs/home/alice/unmapped.js:10:2)', count: 1 },
        ],
      },
      { sourceResolver: resolver },
    );
    const probData = JSON.parse(probBlock.text);
    assert.equal(probData.activeProblems[0].source, undefined, 'forged source stripped on network problem');
    assert.equal(probBlock.text.includes('/home/alice'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 4. Presence Isolation, Ping Collision, Buffering, Candidate Routing, Budgets & Grace
// =========================================================================

test('presence-only socket spawns zero agents and stays isolated from /api/trigger and /api/capture', async () => {
  const dir = makeTmp();
  const prefsPath = path.join(dir, 'cfg/preferences.json');
  let hub;
  try {
    hub = await startHub({ config: fakeConfig(dir), token: 'tok', prefsFile: prefsPath });
    const pres = await openWs(`${hub.url.replace('http', 'ws')}/ws`, {
      t: 'hello',
      token: 'tok',
      join: false,
      page: { pageId: 'p-only', url: 'http://127.0.0.1/', title: 'App', visible: true, mcp: 1 },
    });
    const helloReply = await pres.waitFor((m) => m.t === 'presence');
    assert.equal(helloReply.pageId, 'p-only');

    // Health reports 0 open chats, 1 connected page
    const health = await (await fetch(`${hub.url}/api/health`, { headers: { authorization: 'Bearer tok' } })).json();
    assert.equal(health.chats.open, 0);
    assert.equal(health.mcp.connectedPages, 1);

    // /api/trigger and /api/capture return 409 when only presence socket is connected
    const trig = await fetch(`${hub.url}/api/trigger`, { method: 'POST', headers: { authorization: 'Bearer tok' }, body: JSON.stringify({ kind: 'screen' }) });
    assert.equal(trig.status, 409);
    const cap = await fetch(`${hub.url}/api/capture`, { method: 'POST', headers: { authorization: 'Bearer tok' }, body: JSON.stringify({ app: 'a', images: [] }) });
    assert.equal(cap.status, 409);

    // Connect a joined chat socket -> shown === 1, presence socket receives nothing
    const joined = await openWs(`${hub.url.replace('http', 'ws')}/ws`, { t: 'hello', token: 'tok', page: { pageId: 'p-chat', url: 'http://127.0.0.1/', mcp: 1 } });
    await joined.waitFor((m) => m.t === 'chat');
    const trig2 = await (await fetch(`${hub.url}/api/trigger`, { method: 'POST', headers: { authorization: 'Bearer tok' }, body: JSON.stringify({ kind: 'screen' }) })).json();
    assert.equal(trig2.shown, 1);
    await joined.waitFor((m) => m.t === 'trigger');
    assert.equal(pres.inbox.some((m) => m.t === 'trigger'), false);

    await pres.close();
    await joined.close();
  } finally {
    await hub?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('get_runtime_problems adds the errors of the server: grouped, once, and those from before the last change at the end', async () => {
  const dir = makeTmp();
  const cwd = path.join(dir, 'app');
  mkdirSync(cwd);
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  for (const [key, value] of [['user.email', 'test@example.com'], ['user.name', 'Test'], ['commit.gpgsign', 'false']]) git('config', key, value);
  writeFileSync(path.join(cwd, 'api.js'), 'one\ntwo\nthree\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  let hub;
  try {
    hub = await startHub({ config: fakeConfig(cwd), token: 'tok', prefsFile: path.join(dir, 'cfg/preferences.json') });
    const problems = [
      { kind: 'console', summary: 'Error: in the page', detail: 'x', count: 1, latestAt: '2020-01-01T00:00:00.000Z' },
      { kind: 'network', summary: 'POST /api/users?x=1 -> 500', method: 'POST', url: 'http://127.0.0.1/api/users?x=1', status: 500, count: 20, latestAt: '2020-01-01T00:00:00.000Z' },
      { kind: 'network', summary: 'GET /other -> 500', method: 'GET', url: 'http://127.0.0.1/other', status: 500, count: 1, latestAt: '2020-01-01T00:00:00.000Z' },
      { kind: 'server', summary: 'Error: made up by the page', detail: 'x', count: 1 },
    ];
    const autoReply = () => ({ ok: true, result: { page: { url: 'http://127.0.0.1/' }, activeProblems: problems } });
    const page = (pageId) => ({ pageId, url: 'http://127.0.0.1/', title: 'App', visible: true, mcp: 1 });
    const connect = (pageId, more = {}) => openWs(`${hub.url.replace('http', 'ws')}/ws`, { t: 'hello', token: 'tok', page: page(pageId), ...more }, { autoReply });
    const read = async (pageId, args = {}) => {
      const { json } = await postMcp(`${hub.url}/mcp`, 'tok', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_runtime_problems', arguments: { pageId, ...args } } });
      assert.ok(!json.result.isError, JSON.stringify(json));
      return JSON.parse(json.result.content[0].text).activeProblems;
    };
    const present = await connect('present', { join: false });
    await present.waitFor((m) => m.t === 'presence');
    const joined = await connect('joined');
    await joined.waitFor((m) => m.t === 'chat');

    for (let i = 0; i < 20; i++) hub.serverLogs.ingest({ stack: `Error: db down\n    at save (${cwd}/api.js:2:1)`, method: 'POST', url: '/api/users', status: 500 });
    for (const pageId of ['joined', 'present']) {
      const found = await read(pageId);
      assert.deepEqual(found.map((p) => [p.kind, p.summary, p.count]), [['server', 'Error: db down', 20], ['console', 'Error: in the page', 1], ['network', 'GET /other -> 500', 1]], pageId);
      assert.deepEqual([found[0].source.file, found[0].source.line, found[0].correlated.path, found[0].mayBeResolved], ['api.js', 2, '/api/users', undefined]);
    }

    // Still during the turn, but after its edit.
    await new Promise((r) => setTimeout(r, 30));
    joined.send({ t: 'prompt', text: `edit-wait:${JSON.stringify({ path: 'api.js', content: 'changed\n' })}`, captures: [] });
    for (let i = 0; i < 200 && readFileSync(path.join(cwd, 'api.js'), 'utf8') !== 'changed\n'; i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 30));
    hub.serverLogs.ingest({ message: 'Error: after the edit' });
    joined.send({ t: 'cancel' });
    await joined.waitFor((m) => m.t === 'item' && m.item.type === 'changes', 8000);
    const later = await read('present');
    assert.deepEqual(later.map((p) => [p.summary, p.mayBeResolved]), [
      ['Error: after the edit', undefined], ['Error: in the page', undefined], ['GET /other -> 500', undefined], ['Error: db down', true],
    ]);
    assert.deepEqual((await read('present', { limit: 3 })).map((p) => p.summary), ['Error: after the edit', 'Error: in the page', 'GET /other -> 500']);

    assert.ok(joined.inbox.some((m) => m.t === 'serverError'));
    assert.equal(present.inbox.some((m) => m.t === 'serverError'), false);
    await present.close();
    await joined.close();
  } finally {
    await hub?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pageId collision uses WS protocol ping without killing live tab, and buffers joinChat during handshake', async () => {
  const dir = makeTmp();
  const prefsPath = path.join(dir, 'cfg/preferences.json');
  let hub;
  try {
    hub = await startHub({ config: fakeConfig(dir), token: 'tok', prefsFile: prefsPath });
    const wsUrl = `${hub.url.replace('http', 'ws')}/ws`;
    const tab1 = await openWs(wsUrl, { t: 'hello', token: 'tok', join: false, page: { pageId: 'dup-id', url: 'http://127.0.0.1/1', mcp: 1 } });
    await tab1.waitFor((m) => m.t === 'presence');

    // Tab 2 announces same pageId AND immediately sends joinChat before handshake completes
    const tab2 = await openWs(wsUrl, null);
    tab2.send({ t: 'hello', token: 'tok', join: false, page: { pageId: 'dup-id', url: 'http://127.0.0.1/2', mcp: 1 } });
    tab2.send({ t: 'joinChat' });

    const pres2 = await tab2.waitFor((m) => m.t === 'presence');
    const chat2 = await tab2.waitFor((m) => m.t === 'chat');
    assert.notEqual(pres2.pageId, 'dup-id', 'duplicate tab must receive a fresh pageId');
    assert.equal(tab1.ws.readyState, 1, 'original live tab must stay open');
    assert.equal(chat2.pageId, pres2.pageId);

    await tab1.close();
    await tab2.close();
  } finally {
    await hub?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('candidate-set routing, per-page queue timeout, read retry vs write no-retry, mcpCancel, hidden hint & pushedState fallback', async () => {
  assert.ok(MCP_STDIO_DRAIN_MS > MCP_CALL_BUDGET_MS, 'MCP_STDIO_DRAIN_MS must exceed MCP_CALL_BUDGET_MS');

  const dir = makeTmp();
  const prefsPath = path.join(dir, 'cfg/preferences.json');
  const mcpPath = path.join(dir, 'cfg/mcp.json');
  let hub;
  try {
    writeUserMcp(mcpPath, { mode: 'full', autoAttach: true, tools: { ...DEFAULT_MCP_TOOLS } });
    hub = await startHub({ config: fakeConfig(dir), token: 'tok', prefsFile: prefsPath, mcpReconnectGraceMs: 600, mcpCallBudgetMs: 900 });
    const mcpUrl = `${hub.url}/mcp`;
    const wsUrl = `${hub.url.replace('http', 'ws')}/ws`;

    // Fallback to pushedState when 0 pages connected
    await fetch(`${hub.url}/api/state`, { method: 'POST', headers: { authorization: 'Bearer tok' }, body: JSON.stringify({ app: 'game', state: { hp: 42 } }) });
    const fb = await postMcp(mcpUrl, 'tok', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_page_context', arguments: {} } });
    const fbData = JSON.parse(fb.json.result.content[0].text);
    assert.equal(fbData.connectedPage, false);
    assert.equal(fbData.pushedState.game.state.hp, 42);

    // Tab A disconnects (enters reconnecting), Tab B is live -> interactive without pageId refuses listing both
    const tabA = await openWs(wsUrl, { t: 'hello', token: 'tok', join: false, page: { pageId: 'tab-a', url: 'http://127.0.0.1/a', title: 'A', visible: true, focused: true, mcp: 1 } });
    await tabA.waitFor((m) => m.t === 'presence');
    const tabB = await openWs(wsUrl, { t: 'hello', token: 'tok', join: false, page: { pageId: 'tab-b', url: 'http://127.0.0.1/b', title: 'B', visible: true, focused: false, mcp: 1 } });
    await tabB.waitFor((m) => m.t === 'presence');
    await tabA.close();
    await new Promise((r) => setTimeout(r, 30));

    const ambig = await postMcp(mcpUrl, 'tok', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'scroll_page', arguments: { to: 'bottom' } } });
    assert.equal(ambig.json.result.isError, true);
    const ambigText = ambig.json.result.content[0].text;
    assert.match(ambigText, /tab-a/);
    assert.match(ambigText, /reconnecting/);
    assert.match(ambigText, /tab-b/);
    assert.match(ambigText, /live/);

    // Wait for tab-a grace to expire so only tab-b remains
    await new Promise((r) => setTimeout(r, 650));

    // Read tool drops mid-call & same pageId reconnects -> retries once and succeeds
    let calls = 0;
    const dropTab = await openWs(
      wsUrl,
      { t: 'hello', token: 'tok', join: false, page: { pageId: 'retry-p', url: 'http://127.0.0.1/r', mcp: 1 } },
      {
        autoReply: async (m, ws) => {
          calls++;
          if (calls === 1) {
            ws.close();
            setTimeout(async () => {
              const reborn = await openWs(
                wsUrl,
                { t: 'hello', token: 'tok', join: false, page: { pageId: 'retry-p', url: 'http://127.0.0.1/r', mcp: 1 } },
                {
                  autoReply: () => ({ ok: true, result: { page: { pageId: 'retry-p', url: 'http://127.0.0.1/r', title: 'R', visible: true, visibilityState: 'visible' }, viewport: { width: 800, height: 600 }, counts: { consoleErrors: 0, consoleWarnings: 0, failedRequests: 0, activeProblems: 0 }, recentActions: [] } }),
                },
              );
              await reborn.waitFor((x) => x.t === 'mcpCall');
              setTimeout(() => reborn.close(), 200);
            }, 60);
            return undefined;
          }
          return undefined;
        },
      },
    );
    await dropTab.waitFor((m) => m.t === 'presence');
    const retryRes = await postMcp(mcpUrl, 'tok', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_page_context', arguments: { pageId: 'retry-p' } } });
    assert.equal(retryRes.json.result.isError, undefined);
    assert.equal(JSON.parse(retryRes.json.result.content[0].text).page.pageId, 'retry-p');

    // Interactive tool drops mid-call -> NEVER retries
    const writeDrop = await openWs(
      wsUrl,
      { t: 'hello', token: 'tok', join: false, page: { pageId: 'write-p', url: 'http://127.0.0.1/w', mcp: 1 } },
      { autoReply: (_m, ws) => { ws.close(); return undefined; } },
    );
    await writeDrop.waitFor((m) => m.t === 'presence');
    const writeErr = await postMcp(mcpUrl, 'tok', { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'scroll_page', arguments: { pageId: 'write-p', to: 'top' } } });
    assert.equal(writeErr.json.result.isError, true);
    assert.match(writeErr.json.result.content[0].text, /disconnected|inspect/i);

    // Timeout on hidden tab sends mcpCancel + hidden hint + interactive warning, AND queued call expiring in queue returns "did not run" without dispatching!
    let slowDispatches = 0;
    const slowTab = await openWs(
      wsUrl,
      { t: 'hello', token: 'tok', join: false, page: { pageId: 'slow-p', url: 'http://127.0.0.1/s', visible: false, visibilityState: 'hidden', mcp: 1 } },
      {
        autoReply: async (m) => {
          slowDispatches++;
          if (slowDispatches === 1) {
            await new Promise((r) => setTimeout(r, 550));
            return { ok: true, result: { ok: true, target: 'window', scrollX: 0, scrollY: 10, scrollWidth: 800, scrollHeight: 1200, clientWidth: 800, clientHeight: 600, page: { pageId: 'slow-p', url: 'http://127.0.0.1/s', title: 'S', visible: false, visibilityState: 'hidden' } } };
          }
          return undefined; // 2nd call hangs until timeout
        },
      },
    );
    await slowTab.waitFor((m) => m.t === 'presence');
    const p1 = postMcp(mcpUrl, 'tok', { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'scroll_page', arguments: { pageId: 'slow-p', to: 'bottom' } } });
    await new Promise((r) => setTimeout(r, 30));
    const p2 = postMcp(mcpUrl, 'tok', { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'scroll_page', arguments: { pageId: 'slow-p', to: 'top' } } });
    const p3 = postMcp(mcpUrl, 'tok', { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'scroll_page', arguments: { pageId: 'slow-p', y: 50 } } });
    const [t1, t2, t3] = await Promise.all([p1, p2, p3]);
    assert.equal(t1.json.result.isError, undefined, 'first call succeeds');
    assert.equal(t2.json.result.isError, true);
    assert.match(t2.json.result.content[0].text, /may have already run/i);
    assert.match(t2.json.result.content[0].text, /background|hidden/i);
    assert.equal(t3.json.result.isError, true);
    assert.match(t3.json.result.content[0].text, /did not run/i);
    assert.equal(slowDispatches, 2, 'third queued interactive call must never be dispatched after budget expires');
    assert.ok(slowTab.inbox.some((m) => m.t === 'mcpCancel'), 'timed-out call must send mcpCancel');

    // POST /api/mcp/test runs real HTTP initialize + tools/list + page mcpPing, ignoring any body URL, with zero secrets
    const testRes = await (
      await fetch(`${hub.url}/api/mcp/test`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data' }),
      })
    ).json();
    assert.equal(testRes.ok, true);
    assert.equal(testRes.steps.endpoint.ok, true);
    assert.equal(testRes.steps.tools.ok, true);
    assert.equal(testRes.steps.page.ok, true);
    assert.equal(JSON.stringify(testRes).includes('tok'), false);

    await tabB.close();
    await slowTab.close();
  } finally {
    await hub?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 5. Vite non-root base, IPv6 ::1 & Self-Signed HTTPS TLS Classifier
// =========================================================================

test('Vite plugin with non-root base advertises /__screensquire/mcp (never /app/__screensquire/mcp)', async () => {
  const dir = makeTmp();
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(dir, 'xdg');
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><body>hi</body></html>');
  let server;
  try {
    server = await createViteServer({
      root: dir,
      base: '/app/',
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0, strictPort: false },
      plugins: [screensquireVite()],
    });
    await server.listen();
    const addr = server.httpServer.address();
    const origin = `http://127.0.0.1:${addr.port}`;
    const tokRes = await fetch(`${origin}/__screensquire/token`, { method: 'POST', headers: { origin } });
    const { token } = await tokRes.json();
    const stateRes = await (await fetch(`${origin}/__screensquire/api/mcp/state`, { headers: { authorization: `Bearer ${token}` } })).json();
    assert.equal(stateRes.mcp.endpoint, `${origin}/__screensquire/mcp`);
    assert.equal(stateRes.mcp.endpoint.includes('/app/__screensquire'), false);

    const init = await postMcp(`${origin}/__screensquire/mcp`, token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(init.status, 200);
    assert.equal(init.json.result.serverInfo.name, 'screensquire');

    const probe = await (await fetch(`${origin}/__screensquire/api/mcp/test`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{}' })).json();
    assert.equal(probe.steps.endpoint.ok, true);
    assert.equal(probe.steps.tools.ok, true);
  } finally {
    await server?.close();
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('standalone hub bound to ::1 works over HTTP and stdio bridge', async () => {
  const dir = makeTmp();
  const prefsPath = path.join(dir, 'cfg/preferences.json');
  let hub;
  try {
    hub = await startHub({ config: fakeConfig(dir, { host: '::1', port: 0 }), token: 'v6-tok', prefsFile: prefsPath });
    assert.match(hub.url, /^http:\/\/\[::1\]:\d+$/);

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = '';
    stdout.on('data', (d) => (out += d.toString()));

    const done = runMcpStdio({ url: `${hub.url}/mcp`, token: 'v6-tok', stdin, stdout, stderr, registerSignals: false });
    stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    await done;
    const reply = JSON.parse(out.trim());
    assert.equal(reply.result.serverInfo.name, 'screensquire');
  } finally {
    await hub?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('self-signed HTTPS returns distinct tls_untrusted / NODE_EXTRA_CA_CERTS guidance in both stdio bridge and /api/mcp/test', async () => {
  const dir = makeTmp();
  const prefsPath = path.join(dir, 'cfg/preferences.json');
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  let httpsServer;
  let hub;
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath,
      '-days', '1', '-nodes', '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
    ], { stdio: 'ignore' });

    let httpsUrl = null;
    hub = createHub({ config: fakeConfig(dir), token: 'tls-tok', prefsFile: prefsPath, getHubUrl: () => httpsUrl });
    httpsServer = https.createServer({ key: readFileSync(keyPath), cert: readFileSync(certPath) }, (req, res) => hub.handle(req, res));
    await new Promise((r) => httpsServer.listen(0, '127.0.0.1', r));
    httpsUrl = `https://127.0.0.1:${httpsServer.address().port}`;

    // 1. stdio bridge classifies TLS error with NODE_EXTRA_CA_CERTS
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = '';
    stdout.on('data', (d) => (out += d.toString()));
    const done = runMcpStdio({ url: `${httpsUrl}/mcp`, token: 'tls-tok', stdin, stdout, stderr, registerSignals: false });
    stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n');
    await done;
    const reply = JSON.parse(out.trim());
    assert.equal(reply.error.code, -32000);
    assert.match(reply.error.message, /NODE_EXTRA_CA_CERTS/);

    // 2. POST /api/mcp/test via hub.handle returns distinct tls_untrusted code
    const testResult = await new Promise((resolve, reject) => {
      const req = https.request(
        `${httpsUrl}/api/mcp/test`,
        { method: 'POST', rejectUnauthorized: false, headers: { authorization: 'Bearer tls-tok', 'content-type': 'application/json' } },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString())));
        },
      );
      req.on('error', reject);
      req.end('{}');
    });
    assert.equal(testResult.ok, false);
    assert.equal(testResult.code, 'tls_untrusted');
    assert.match(testResult.message, /NODE_EXTRA_CA_CERTS/);

    // Direct classifyTlsError helper check
    assert.equal(classifyTlsError({ cause: { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' } }).isTls, true);
    assert.equal(classifyTlsError({ code: 'ECONNREFUSED' }).isTls, false);
  } finally {
    hub?.close();
    if (httpsServer) await new Promise((r) => httpsServer.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 6. ACP Auto-Attachment & Stdio Bridge CLI + Concurrency + Prompt Summary
// =========================================================================

test('ACP auto-attachment: HTTP vs stdio fallback, distinct screensquire-live name, Off/autoAttach=false, askOnce & secret stripping', async () => {
  const dir = makeTmp();
  const prefsPath = path.join(dir, 'cfg/preferences.json');
  const mcpPath = path.join(dir, 'cfg/mcp.json');
  const logFile = path.join(dir, 'mcp-log.json');
  const prevTok = process.env.SCREENSQUIRE_TOKEN;
  const prevTokFile = process.env.SCREENSQUIRE_TOKEN_FILE;
  process.env.SCREENSQUIRE_TOKEN = 'leaked-parent-token';
  process.env.SCREENSQUIRE_TOKEN_FILE = '/tmp/leaked-token-file';

  let hub;
  try {
    // Case A: Agent advertises mcpCapabilities.http === true -> McpServerHttp named 'screensquire-live'
    hub = await startHub({
      config: fakeConfig(dir, { fakeAgent: { env: { FAKE_AGENT_MCP_HTTP: '1', FAKE_AGENT_MCP_LOG_FILE: logFile } } }),
      token: 'acp-tok',
      prefsFile: prefsPath,
    });
    const c1 = await openWs(`${hub.url.replace('http', 'ws')}/ws`, { t: 'hello', token: 'acp-tok' });
    await c1.waitFor((m) => m.t === 'status' && m.ready === true);
    const httpLog = JSON.parse(readFileSync(logFile, 'utf8'));
    assert.equal(httpLog.envToken, null, 'SCREENSQUIRE_TOKEN must be stripped from spawned ACP agent');
    assert.equal(httpLog.envTokenFile, null, 'SCREENSQUIRE_TOKEN_FILE must be stripped from spawned ACP agent');
    assert.equal(httpLog.mcpServers.length, 1);
    assert.equal(httpLog.mcpServers[0].type, 'http');
    assert.equal(httpLog.mcpServers[0].name, 'screensquire-live');
    assert.equal(httpLog.mcpServers[0].url, `${hub.url}/mcp`);
    await c1.close();
    await hub.close();

    // Case B: Agent does NOT advertise http -> McpServerStdio (no type field!) with token in env, never in args
    rmSync(logFile, { force: true });
    hub = await startHub({
      config: fakeConfig(dir, { fakeAgent: { env: { FAKE_AGENT_MCP_LOG_FILE: logFile } } }),
      token: 'acp-tok',
      prefsFile: prefsPath,
    });
    const c2 = await openWs(`${hub.url.replace('http', 'ws')}/ws`, { t: 'hello', token: 'acp-tok' });
    await c2.waitFor((m) => m.t === 'status' && m.ready === true);
    const stdioLog = JSON.parse(readFileSync(logFile, 'utf8'));
    assert.equal(stdioLog.mcpServers.length, 1);
    assert.equal(stdioLog.mcpServers[0].type, undefined, 'McpServerStdio must omit type');
    assert.equal(stdioLog.mcpServers[0].name, 'screensquire-live');
    assert.equal(stdioLog.mcpServers[0].args.includes('acp-tok'), false, 'token must never appear in CLI args');
    assert.ok(stdioLog.mcpServers[0].env.some((e) => e.name === 'SCREENSQUIRE_TOKEN' && e.value === 'acp-tok'));
    await c2.close();
    await hub.close();

    // Case C: autoAttach: false -> mcpServers: []
    rmSync(logFile, { force: true });
    writeUserMcp(mcpPath, { mode: 'read-only', autoAttach: false, tools: { ...DEFAULT_MCP_TOOLS } });
    hub = await startHub({
      config: fakeConfig(dir, { fakeAgent: { env: { FAKE_AGENT_MCP_HTTP: '1', FAKE_AGENT_MCP_LOG_FILE: logFile } } }),
      token: 'acp-tok',
      prefsFile: prefsPath,
    });
    const c3 = await openWs(`${hub.url.replace('http', 'ws')}/ws`, { t: 'hello', token: 'acp-tok' });
    await c3.waitFor((m) => m.t === 'status' && m.ready === true);
    assert.deepEqual(JSON.parse(readFileSync(logFile, 'utf8')).mcpServers, []);
    await c3.close();
    await hub.close();
    hub = null;

    // Case D: askOnce always passes mcpServers: []
    rmSync(logFile, { force: true });
    await askOnce({ command: process.execPath, args: [FAKE_AGENT], env: { FAKE_AGENT_MCP_HTTP: '1', FAKE_AGENT_MCP_LOG_FILE: logFile } }, { cwd: dir, text: 'hello' });
    assert.deepEqual(JSON.parse(readFileSync(logFile, 'utf8')).mcpServers, []);
  } finally {
    await hub?.close();
    if (prevTok === undefined) delete process.env.SCREENSQUIRE_TOKEN;
    else process.env.SCREENSQUIRE_TOKEN = prevTok;
    if (prevTokFile === undefined) delete process.env.SCREENSQUIRE_TOKEN_FILE;
    else process.env.SCREENSQUIRE_TOKEN_FILE = prevTokFile;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ACP auto-attachment names the token file instead of the token when the hub uses the saved one', async () => {
  const dir = makeTmp();
  const logFile = path.join(dir, 'mcp-log.json');
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(dir, 'xdg');
  let hub;
  try {
    hub = await startHub({
      config: fakeConfig(dir, { fakeAgent: { env: { FAKE_AGENT_MCP_LOG_FILE: logFile } } }),
      prefsFile: path.join(dir, 'cfg/preferences.json'),
    });
    assert.ok(tokenFile().startsWith(dir), 'the token file of the user is left alone');
    assert.equal(readFileSync(tokenFile(), 'utf8').trim(), hub.token);
    const c = await openWs(`${hub.url.replace('http', 'ws')}/ws`, { t: 'hello', token: hub.token });
    await c.waitFor((m) => m.t === 'status' && m.ready === true);
    const log = readFileSync(logFile, 'utf8');
    const { env } = JSON.parse(log).mcpServers[0];
    assert.deepEqual(env.filter((e) => e.name === 'SCREENSQUIRE_TOKEN_FILE'), [{ name: 'SCREENSQUIRE_TOKEN_FILE', value: tokenFile() }]);
    assert.equal(env.some((e) => e.name === 'SCREENSQUIRE_TOKEN'), false);
    assert.equal(log.includes(hub.token), false);
    await c.close();
  } finally {
    await hub?.close();
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stdio bridge: CLI round-trip, immediate EOF drain, concurrent ping during slow call, non-loopback refusal & --allow-remote', async () => {
  const dir = makeTmp();
  const prefsPath = path.join(dir, 'cfg/preferences.json');
  let hub;
  try {
    // Non-loopback rejected without allowRemote
    await assert.rejects(
      () => runMcpStdio({ url: 'https://example.com/mcp', token: 'tok', stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), registerSignals: false }),
      /non-loopback/,
    );
    // Allowed with allowRemote (using stub fetchImpl)
    const allowIn = new PassThrough();
    const allowOut = new PassThrough();
    let allowBuf = '';
    allowOut.on('data', (d) => (allowBuf += d.toString()));
    const allowDone = runMcpStdio({
      url: 'https://example.com/mcp',
      token: 'tok',
      allowRemote: true,
      stdin: allowIn,
      stdout: allowOut,
      stderr: new PassThrough(),
      registerSignals: false,
      fetchImpl: async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), { status: 200 }),
    });
    allowIn.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n');
    await allowDone;
    assert.deepEqual(JSON.parse(allowBuf.trim()).result, {});

    // Live hub + real CLI `screensquire mcp` with immediate EOF + concurrent ping during slow call
    hub = await startHub({ config: fakeConfig(dir), token: 'cli-tok', prefsFile: prefsPath });
    const page = await openWs(
      `${hub.url.replace('http', 'ws')}/ws`,
      { t: 'hello', token: 'cli-tok', join: false, page: { pageId: 'cli-p', url: 'http://127.0.0.1/', mcp: 1 } },
      {
        autoReply: async () => {
          await new Promise((r) => setTimeout(r, 150));
          return { ok: true, result: { page: { pageId: 'cli-p', url: 'http://127.0.0.1/', title: 'CLI', visible: true, visibilityState: 'visible' }, viewport: { width: 800, height: 600 }, counts: { consoleErrors: 0, consoleWarnings: 0, failedRequests: 0, activeProblems: 0 }, recentActions: [] } };
        },
      },
    );
    await page.waitFor((m) => m.t === 'presence');

    const child = spawn(process.execPath, [CLI_PATH, 'mcp', '--url', `${hub.url}/mcp`], {
      env: { ...process.env, SCREENSQUIRE_TOKEN: 'cli-tok' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdoutText = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (stdoutText += d));
    // Send slow tools/call followed immediately by fast ping, then close stdin immediately!
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_page_context', arguments: {} } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\n');
    child.stdin.end();

    const code = await new Promise((resolve) => child.once('close', resolve));
    assert.equal(code, 0);
    const replies = stdoutText.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(replies.length, 2);
    assert.equal(replies[0].id, 2, 'fast ping must be answered concurrently before slow tool call finishes');
    assert.equal(replies[1].id, 1);

    // Unreachable hub -> clean JSON-RPC -32000 error
    const deadIn = new PassThrough();
    const deadOut = new PassThrough();
    let deadBuf = '';
    deadOut.on('data', (d) => (deadBuf += d.toString()));
    const deadDone = runMcpStdio({ url: 'http://127.0.0.1:1/mcp', token: 'tok', stdin: deadIn, stdout: deadOut, stderr: new PassThrough(), registerSignals: false });
    deadIn.end(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' }) + '\n');
    await deadDone;
    const deadReply = JSON.parse(deadBuf.trim());
    assert.equal(deadReply.error.code, -32000);
    assert.match(deadReply.error.message, /Could not reach ScreenSquire MCP hub/);

    await page.close();
  } finally {
    await hub?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// get_page_context needs a whole page: test/e2e/widget.e2e.test.js has its part.
test('get_runtime_problems says which failed requests were errors in a successful response', async () => {
  const page = { location: { href: 'http://localhost/' }, document: { title: 'T', visibilityState: 'visible' } };
  Object.assign(globalThis, page);
  try {
    const groups = [
      { kind: 'network', summary: 's', detail: 'd', count: 1, method: 'POST', url: '/graphql', status: 200, apiError: true, apiErrorKind: 'graphql', operationName: 'CreateOrder' },
      { kind: 'network', summary: 's', detail: 'd', count: 1, method: 'GET', url: '/x', status: 500 },
    ];
    const { activeProblems } = await executeMcpTool({
      tool: 'get_runtime_problems', args: {}, pageId: 'p', effectiveTools: ['get_runtime_problems'], getHubNow: () => 0, isCancelled: () => false, getTriageGroups: () => groups,
    });
    assert.deepEqual(activeProblems, groups);
  } finally {
    for (const key of Object.keys(page)) delete globalThis[key];
  }
});

test('prompt summarise() tags by: "agent" actions with [agent]', () => {
  const text = summarise({
    url: 'http://127.0.0.1/',
    actions: [
      { type: 'click', target: '#buy "Buy"' },
      { type: 'click', target: '#save "Save"', by: 'agent' },
      { type: 'navigate', target: 'http://127.0.0.1/settings', by: 'agent' },
    ],
  });
  assert.match(text, /- click #buy "Buy"/);
  assert.match(text, /- \[agent\] click #save "Save"/);
  assert.match(text, /- \[agent\] navigate http:\/\/127\.0\.0\.1\/settings/);
});

test('both tabs reloading, chat-scoped x-screensquire-chat routing, immediate queued restriction, and non-loopback --allow-remote', async () => {
  const dir = makeTmp();
  const prefsPath = path.join(dir, 'cfg/preferences.json');
  const mcpPath = path.join(dir, 'cfg/mcp.json');
  const logFile = path.join(dir, 'mcp-remote-log.json');
  let hub;
  let remoteHub;
  try {
    writeUserMcp(mcpPath, { mode: 'full', autoAttach: true, tools: { ...DEFAULT_MCP_TOOLS } });
    hub = await startHub({ config: fakeConfig(dir), token: 'tok', prefsFile: prefsPath, mcpReconnectGraceMs: 800, mcpCallBudgetMs: 1500 });
    const mcpUrl = `${hub.url}/mcp`;
    const wsUrl = `${hub.url.replace('http', 'ws')}/ws`;

    // 1. Both Tab A and Tab B reloading simultaneously: write refuses listing both; read waits for most recently active tab (Tab A)
    const tabA = await openWs(wsUrl, { t: 'hello', token: 'tok', join: false, page: { pageId: 'rel-a', url: 'http://127.0.0.1/a', title: 'A', visible: true, focused: true, mcp: 1 } });
    await tabA.waitFor((m) => m.t === 'presence');
    const tabB = await openWs(wsUrl, { t: 'hello', token: 'tok', join: false, page: { pageId: 'rel-b', url: 'http://127.0.0.1/b', title: 'B', visible: true, focused: false, mcp: 1 } });
    await tabB.waitFor((m) => m.t === 'presence');
    await Promise.all([tabA.close(), tabB.close()]);
    await new Promise((r) => setTimeout(r, 30));

    const writeBoth = await postMcp(mcpUrl, 'tok', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'scroll_page', arguments: { to: 'top' } } });
    assert.equal(writeBoth.json.result.isError, true);
    assert.match(writeBoth.json.result.content[0].text, /rel-a/);
    assert.match(writeBoth.json.result.content[0].text, /rel-b/);

    // Read call waits for most recently active reloading tab (rel-a) to reconnect
    const readPromise = postMcp(mcpUrl, 'tok', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_page_context', arguments: {} } });
    await new Promise((r) => setTimeout(r, 60));
    const tabAReborn = await openWs(
      wsUrl,
      { t: 'hello', token: 'tok', join: false, page: { pageId: 'rel-a', url: 'http://127.0.0.1/a', title: 'A', visible: true, focused: true, mcp: 1 } },
      {
        autoReply: () => ({
          ok: true,
          result: {
            page: { pageId: 'rel-a', url: 'http://127.0.0.1/a', title: 'A', visible: true, visibilityState: 'visible' },
            viewport: { width: 800, height: 600 },
            counts: { consoleErrors: 0, consoleWarnings: 0, failedRequests: 0, activeProblems: 0 },
            recentActions: [],
          },
        }),
      },
    );
    const readRes = await readPromise;
    assert.equal(readRes.json.result.isError, undefined);
    assert.equal(JSON.parse(readRes.json.result.content[0].text).page.pageId, 'rel-a');

    // Wait for rel-b grace to expire
    await new Promise((r) => setTimeout(r, 850));

    // 2. Chat-scoped routing via x-screensquire-chat when chat's own tab closed: read falls back, write refuses
    const chatTab = await openWs(wsUrl, { t: 'hello', token: 'tok', page: { pageId: 'chat-own', url: 'http://127.0.0.1/chat', title: 'ChatTab', visible: true, mcp: 1 } });
    const chatSnap = await chatTab.waitFor((m) => m.t === 'chat');
    const chatId = chatSnap.id;
    await chatTab.close();
    // Wait for chat-own reconnect grace to expire so only rel-a remains
    await new Promise((r) => setTimeout(r, 850));

    const chatRead = await postMcp(
      mcpUrl,
      'tok',
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_page_context', arguments: {} } },
      { 'x-screensquire-chat': chatId },
    );
    assert.equal(chatRead.json.result.isError, undefined, 'read tool falls back to another tab when chat tab closed');
    assert.equal(JSON.parse(chatRead.json.result.content[0].text).page.pageId, 'rel-a');

    const chatWrite = await postMcp(
      mcpUrl,
      'tok',
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'scroll_page', arguments: { to: 'top' } } },
      { 'x-screensquire-chat': chatId },
    );
    assert.equal(chatWrite.json.result.isError, true, 'write tool refuses when chat tab closed');
    assert.match(chatWrite.json.result.content[0].text, /rel-a/);

    // 3. Switching MCP Off while a 2nd interactive call is queued prevents the queued call from dispatching
    let dispatches = 0;
    const queueTab = await openWs(
      wsUrl,
      { t: 'hello', token: 'tok', join: false, page: { pageId: 'q-off', url: 'http://127.0.0.1/q', mcp: 1 } },
      {
        autoReply: async () => {
          dispatches++;
          await new Promise((r) => setTimeout(r, 150));
          return {
            ok: true,
            result: { ok: true, target: 'window', scrollX: 0, scrollY: 10, scrollWidth: 800, scrollHeight: 1200, clientWidth: 800, clientHeight: 600, page: { pageId: 'q-off', url: 'http://127.0.0.1/q', title: 'Q', visible: true, visibilityState: 'visible' } },
          };
        },
      },
    );
    await queueTab.waitFor((m) => m.t === 'presence');
    const q1 = postMcp(mcpUrl, 'tok', { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'scroll_page', arguments: { pageId: 'q-off', to: 'bottom' } } });
    const q2 = postMcp(mcpUrl, 'tok', { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'scroll_page', arguments: { pageId: 'q-off', to: 'top' } } });
    await new Promise((r) => setTimeout(r, 30));
    writeUserMcp(mcpPath, { mode: 'off', autoAttach: false, tools: { ...OFF_MCP_TOOLS } });
    const [r1, r2] = await Promise.all([q1, q2]);
    assert.equal(r1.json.result.isError, undefined);
    assert.equal(r2.json.result.isError, true);
    assert.match(r2.json.result.content[0].text, /disabled/i);
    assert.equal(dispatches, 1, 'queued call must not dispatch after MCP was switched Off');
    await queueTab.close();
    await tabAReborn.close();

    // 4. Non-loopback advertised hub URL appends --allow-remote to ACP stdio fallback args
    writeUserMcp(mcpPath, { mode: 'read-only', autoAttach: true, tools: { ...DEFAULT_MCP_TOOLS } });
    remoteHub = await startHub({
      config: fakeConfig(dir, { fakeAgent: { env: { FAKE_AGENT_MCP_LOG_FILE: logFile } } }),
      token: 'rem-tok',
      prefsFile: prefsPath,
      getHubUrl: () => 'http://192.168.1.50:4747',
    });
    const rc = await openWs(`${remoteHub.url.replace('http', 'ws')}/ws`, { t: 'hello', token: 'rem-tok' });
    await rc.waitFor((m) => m.t === 'status' && m.ready === true);
    const remLog = JSON.parse(readFileSync(logFile, 'utf8'));
    assert.equal(remLog.mcpServers[0].name, 'screensquire-live');
    assert.ok(remLog.mcpServers[0].args.includes('--allow-remote'), 'non-loopback stdio auto-attach must include --allow-remote');
    await rc.close();
  } finally {
    await hub?.close();
    await remoteHub?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
