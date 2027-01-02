// Real Chromium Playwright E2E tests for ScreenSquire Live-Page MCP Server & Settings UI.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { chromium } from 'playwright';
import { loadConfig, writeUserMcp } from '../../src/config.js';
import { createHub } from '../../src/hub.js';
import { DEFAULT_MCP_TOOLS, OFF_MCP_TOOLS } from '../../widget/prefs.js';

const skip = process.env.SCREENSQUIRE_E2E_SKIP === '1' && 'SCREENSQUIRE_E2E_SKIP=1';
const TOKEN = 'mcp-e2e-token';
const GREEN = [18, 180, 90];

const PAGE_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>MCP App</title>
<style>
  body { margin: 0; font: 15px system-ui, sans-serif; min-height: 2000px; background: #fff; color: #111; }
  #green-box { position: absolute; left: 40px; top: 80px; width: 120px; height: 60px; background: rgb(18, 180, 90); border: 0; }
  #app { padding: 160px 24px 24px; display: flex; flex-direction: column; gap: 12px; max-width: 640px; }
  #scroll-box { width: 240px; height: 100px; overflow: auto; border: 1px solid #ccc; }
  #scroll-inner { height: 600px; }
</style></head>
<body>
  <button id="green-box" type="button">Green Target</button>
  <div id="app">
    <h1 id="heading">Home View</h1>
    <ul id="items">
      <li class="row-item"><button class="pick-item" type="button">Alpha</button></li>
      <li class="row-item"><button class="pick-item" type="button">Beta</button></li>
      <li class="row-item"><button class="pick-item" type="button">Gamma</button></li>
    </ul>
    <demo-card id="shadow-card"></demo-card>

    <div id="controls">
      <input id="controlled-input" type="text" value="" aria-label="Controlled input">
      <div id="editable-box" contenteditable="true">Hello</div>
      <input id="chk" type="checkbox" aria-label="Flag">
      <button id="disabled-btn" type="button" disabled>Disabled</button>
      <input id="pwd" type="password" name="password" autocomplete="current-password" aria-label="Password">
      <select id="color-sel" aria-label="Color">
        <option value="red">Red</option>
        <option value="blue">Blue</option>
      </select>
    </div>

    <div id="enter-tests">
      <div id="role-btn" role="button" tabindex="0">Role Button</div>
      <form id="form-cancel">
        <input id="fc-in" type="text">
        <button id="fc-cancel" type="button">Cancel</button>
        <button id="fc-submit" type="submit">Submit</button>
      </form>
      <form id="form-onclick">
        <input id="fo-in" type="text">
        <button id="fo-submit" type="submit">Save</button>
      </form>
      <form id="form-disabled-submit">
        <input id="fd-in" type="text">
        <button id="fd-submit" type="submit" disabled>Locked</button>
        <button id="fd-second" type="submit">Backup</button>
      </form>
      <form id="form-single-input">
        <input id="fs-in" type="text">
      </form>
      <a id="same-link" href="/page2">Go Page 2</a>
      <a id="spa-link" href="/spa-route">SPA Route</a>
      <a id="ext-link" href="https://example.com/evil">External</a>
      <a id="js-link" href="javascript:window.__jsRan=1">JS Link</a>
      <a id="blank-link" href="/page2" target="_blank">Blank Tab</a>
      <a id="hub-link" href="/__screensquire/">Hub Route</a>
      <form id="ext-form" action="https://example.com/post">
        <button id="ext-form-btn" type="submit">Ext Submit</button>
      </form>
    </div>

    <div id="scroll-box"><div id="scroll-inner">Scrollable content</div></div>
    <div id="bulk"></div>
  </div>
<script>
  window.__log = {
    clickedItems: [],
    shadowClicks: 0,
    controlledValue: '',
    roleBtnActivations: 0,
    formCancelSubmitted: 0,
    formCancelClicked: 0,
    formOnclickBtnClicks: 0,
    formDisabledSubmitted: 0,
    formSingleSubmitted: 0,
  };
  window.__SCREENSQUIRE_STATE__ = { counter: () => ({ value: 7 }) };

  document.querySelectorAll('.pick-item').forEach((btn) => {
    btn.addEventListener('click', () => window.__log.clickedItems.push(btn.textContent));
  });

  customElements.define('demo-card', class extends HTMLElement {
    connectedCallback() {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = 'Shadow Action';
      btn.addEventListener('click', () => window.__log.shadowClicks++);
      this.attachShadow({ mode: 'open' }).append(btn);
    }
  });

  // React-like controlled input + fiber metadata with source + password prop
  const cin = document.querySelector('#controlled-input');
  cin.addEventListener('input', (e) => { window.__log.controlledValue = e.target.value; });

  const green = document.querySelector('#green-box');
  green.__reactFiber$e2e = {
    type: 'button',
    stateNode: green,
    return: {
      type: function GreenCard() {},
      memoizedProps: { label: 'Green Target' },
      _debugSource: { fileName: 'src/GreenCard.jsx', lineNumber: 4, columnNumber: 3 },
      return: null,
    },
  };

  const pwd = document.querySelector('#pwd');
  const pwdOwner = {
    type: function SecretField() {},
    stateNode: null,
    return: null,
    child: null,
    sibling: null,
    memoizedProps: { value: 'TopSecretPwd!42', label: 'Password' },
  };
  const pwdFiber = { type: 'input', stateNode: pwd, return: pwdOwner, child: null, sibling: null, memoizedProps: {} };
  pwdOwner.child = pwdFiber;
  pwd.__reactFiber$e2e = pwdFiber;

  // Enter tests
  const roleBtn = document.querySelector('#role-btn');
  roleBtn.addEventListener('keydown', (e) => { if (e.key === 'Enter') window.__log.roleBtnActivations++; });
  roleBtn.addEventListener('click', () => { window.__log.roleBtnActivations += 10; });

  document.querySelector('#form-cancel').addEventListener('submit', (e) => { e.preventDefault(); window.__log.formCancelSubmitted++; });
  document.querySelector('#fc-cancel').addEventListener('click', () => { window.__log.formCancelClicked++; });

  document.querySelector('#form-onclick').addEventListener('submit', (e) => { e.preventDefault(); });
  document.querySelector('#fo-submit').addEventListener('click', (e) => { e.preventDefault(); window.__log.formOnclickBtnClicks++; });

  document.querySelector('#form-disabled-submit').addEventListener('submit', (e) => { e.preventDefault(); window.__log.formDisabledSubmitted++; });
  document.querySelector('#form-single-input').addEventListener('submit', (e) => { e.preventDefault(); window.__log.formSingleSubmitted++; });

  document.querySelector('#spa-link').addEventListener('click', (e) => {
    e.preventDefault();
    history.pushState({}, '', '/spa-route');
    document.querySelector('#heading').textContent = 'SPA View';
  });

  window.__addBulkNodes = (count) => {
    const frag = document.createDocumentFragment();
    for (let i = 0; i < count; i++) {
      const s = document.createElement('span');
      s.textContent = 'n' + i;
      frag.append(s);
    }
    document.querySelector('#bulk').append(frag);
  };
</script>
<script type="module" src="/__screensquire/widget.js"></script>
</body></html>`;

const PAGE2_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Page 2</title></head>
<body><h1 id="p2">Page Two</h1><script type="module" src="/__screensquire/widget.js"></script></body></html>`;

const WIDGET = '<script type="module" src="/__screensquire/widget.js"></script>';
// For replay_flow. `/flow?slow` takes long to come.
const FLOW_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Flow App</title>
<style>body{margin:0;padding:16px;background:#fff}#fields>*{display:block;width:300px;height:34px;margin:4px 0;font:20px monospace;box-sizing:border-box;overflow:hidden}</style></head><body>
  <h1 id="where">Flow</h1>
  <div id="fields"><input id="name" aria-label="Name"><input id="pwd" type="password" aria-label="Password"><div id="note" contenteditable="true"></div></div>
  <select id="color" aria-label="Color"><option value="red">Red</option><option value="blue">Blue</option></select>
  <select id="card-pin" name="password" aria-label="Pin"><option value="a">A</option></select>
  <input id="agree" type="checkbox" aria-label="Agree"><input id="size-m" type="radio" name="size" aria-label="M">
  <a href="https://example.com/x">Out <input id="in-ext" type="checkbox" aria-label="In a link"></a>
  <a href="/flow" target="_blank">Tab <input id="in-blank" type="checkbox" aria-label="In a tab link"></a>
  <form id="strict" action="/flow?sent"><input id="must" name="q" required aria-label="Must"><button id="strict-btn">Send</button></form>
  <form id="slow-form" action="/flow"><input type="hidden" name="slow"><button id="slow-btn">Slow send</button></form>
  <a id="slow-link" href="/flow?slow">Slow link</a><a id="file-link" href="/file" download>File</a><a id="bare-hash" href="#">Top</a>
  <button id="push">Push</button><button id="replace">Replace</button><button id="spa">Intercepted</button>
  <button id="soon">Soon</button><button id="locked" disabled>Locked</button>
  <button id="api">API</button><button id="boom">Boom</button><button id="server">Server</button><button id="count">Count</button>
<script>
  const on = (id, run) => document.getElementById(id).addEventListener('click', run);
  window.__count = 0;
  on('push', () => history.pushState({}, '', '/flow?pushed'));
  on('replace', () => history.replaceState({}, '', location.href));
  on('spa', () => {
    navigation.addEventListener('navigate', (e) => e.intercept({ handler: async () => {} }), { once: true });
    location.href = '/flow?intercepted';
  });
  on('soon', () => {
    setTimeout(() => { const b = document.createElement('button'); b.id = 'mounted'; b.onclick = () => window.__count++; document.body.append(b); }, 800);
    setTimeout(() => { document.getElementById('locked').disabled = false; }, 1600);
  });
  on('locked', () => window.__count++);
  on('count', () => window.__count++);
  on('boom', () => console.error('Boom in the page'));
  const typed = () => document.getElementById('name').value;
  on('api', () => fetch('/api/echo', { method: 'POST', body: typed() }));
  on('server', () => fetch('/api/crash/' + encodeURIComponent(typed()), { method: 'POST' }));
</script>${WIDGET}</body></html>`;

async function mcpPost(origin, body, headers = {}) {
  const res = await fetch(`${origin}/__screensquire/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${TOKEN}`,
      ...headers,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

async function callTool(origin, name, args = {}, id = 1) {
  const r = await mcpPost(origin, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  return r.json.result;
}

const parseToolJson = (res) => JSON.parse(res.content.find((c) => c.type === 'text').text);

async function waitUntil(fn, ms = 5000) {
  const end = Date.now() + ms;
  let lastErr;
  while (Date.now() < end) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw lastErr ?? new Error('waitUntil timed out');
}

describe('Live-Page MCP Server & Settings E2E (Chromium)', { skip }, () => {
  let browser;
  let tmp;
  let prefsFile;
  let mcpFile;
  let hub;
  let server;
  let origin;
  let otherServer;
  let otherOrigin;

  before(async () => {
    browser = await chromium.launch();
    tmp = mkdtempSync(path.join(tmpdir(), 'ss-mcp-e2e-'));
    mkdirSync(path.join(tmp, 'src'), { recursive: true });
    writeFileSync(path.join(tmp, 'src/GreenCard.jsx'), 'export function GreenCard() {\n  return (\n    <div>\n      <button>Green Target</button>\n    </div>\n  );\n}\n');
    prefsFile = path.join(tmp, 'cfg/preferences.json');
    mcpFile = path.join(tmp, 'cfg/mcp.json');
    const fake = { label: 'Fake', command: process.execPath, args: [path.join(import.meta.dirname, '../fake-agent.js')] };
    let baseUrl = null;
    hub = createHub({
      config: loadConfig(tmp, { agent: 'fake', agents: { fake } }),
      base: '/__screensquire',
      token: TOKEN,
      prefsFile,
      dictationFile: path.join(tmp, 'cfg/dictation.json'),
      getHubUrl: () => baseUrl,
      mcpReconnectGraceMs: 4000,
    });
    let slowAssetDelayMs = 0;
    server = http.createServer((req, res) => {
      const { pathname } = new URL(req.url, 'http://x');
      if (pathname.startsWith('/__screensquire/')) return hub.handle(req, res);
      if (pathname === '/slow-capture-asset.svg') {
        const delay = slowAssetDelayMs;
        slowAssetDelayMs = 0;
        const send = () => {
          res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' });
          res.end('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="green"/></svg>');
        };
        if (delay > 0) return setTimeout(send, delay);
        return send();
      }
      if (pathname === '/flow') {
        const send = () => res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(FLOW_HTML);
        return new URL(req.url, 'http://x').searchParams.has('slow') ? setTimeout(send, 1500) : send();
      }
      if (pathname === '/file') return res.writeHead(200, { 'content-disposition': 'attachment; filename="x.txt"' }).end('x');
      if (pathname === '/api/echo') { // an error behind a success status, with what was typed
        let body = '';
        req.on('data', (part) => { body += part; });
        return req.on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ errors: [{ message: `No ${body} here` }] })));
      }
      if (pathname.startsWith('/api/crash/')) {
        hub.serverLogs.ingest({ message: `Error: cannot save ${decodeURIComponent(pathname.slice(11))}`, method: 'POST', url: pathname, status: 500 });
        return res.writeHead(500, { 'content-type': 'application/json' }).end('{}');
      }
      if (pathname === '/page2') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(PAGE2_HTML);
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE_HTML);
    });
    hub.__setSlowAssetDelay = (ms) => { slowAssetDelayMs = ms; };
    server.on('upgrade', (req, socket, head) => hub.upgrade(req, socket, head) || socket.destroy());
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://127.0.0.1:${server.address().port}`;
    baseUrl = `${origin}/__screensquire`;

    otherServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Other Origin</title><p>External</p>');
    });
    await new Promise((r) => otherServer.listen(0, '127.0.0.1', r));
    otherOrigin = `http://127.0.0.1:${otherServer.address().port}`;
  });

  after(async () => {
    await browser?.close();
    hub?.close();
    if (server) await new Promise((r) => server.close(r));
    if (otherServer) await new Promise((r) => otherServer.close(r));
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  test('panel-closed presence works with zero agents, and Off -> Read-only reconnects on focus', async () => {
    writeUserMcp(mcpFile, { mode: 'read-only', autoAttach: true, tools: { ...DEFAULT_MCP_TOOLS } });
    const ctx = await browser.newContext();
    const tab1 = await ctx.newPage();
    const tab2 = await ctx.newPage();
    try {
      await tab2.goto(origin);
      // Panel is closed! MCP call should succeed with 0 open chats
      const ctxRes = await waitUntil(async () => {
        const r = await callTool(origin, 'get_page_context', {});
        return !r.isError ? r : null;
      });
      const data = parseToolJson(ctxRes);
      const tab2PageId = data.page.pageId;
      assert.ok(tab2PageId);
      assert.equal(data.appState.counter.value, 7);

      const health = await (await fetch(`${origin}/__screensquire/api/health`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
      assert.equal(health.chats.open, 0);

      // Open Tab 1 panel & turn MCP Off -> Tab 2 closes its presence socket
      await tab1.goto(origin);
      await tab1.locator('[data-screensquire] .fab').click();
      await tab1.locator('[data-screensquire] button[aria-label="Settings"]').click();
      await tab1.locator('[data-screensquire] button[data-id="mcp-mode-off"]').click();
      await waitUntil(async () => {
        const h = await (await fetch(`${origin}/__screensquire/api/health`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
        return h.mcp.enabled === false && h.mcp.connectedPages === 1; // only Tab 1 (panel open) remains connected
      });

      // Switch back to Read-only in Tab 1, focus Tab 2 -> Tab 2 re-probes /api/mcp/state & reconnects presence!
      await tab1.locator('[data-screensquire] button[data-id="mcp-mode-read-only"]').click();
      await waitUntil(async () => {
        const h = await (await fetch(`${origin}/__screensquire/api/health`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
        return h.mcp.enabled === true;
      });
      await tab2.bringToFront();
      await tab2.evaluate(() => window.dispatchEvent(new Event('focus')));
      await waitUntil(async () => {
        const r = await callTool(origin, 'get_page_context', { pageId: tab2PageId });
        return !r.isError ? r : null;
      });
    } finally {
      await ctx.close();
    }
  });

  test('tab duplication produces unique pageId while reload preserves pageId via pagehide', async () => {
    writeUserMcp(mcpFile, { mode: 'read-only', autoAttach: true, tools: { ...DEFAULT_MCP_TOOLS } });
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    try {
      await page.goto(origin);
      const r1 = await waitUntil(async () => {
        const r = await callTool(origin, 'get_page_context', {});
        return !r.isError ? r : null;
      });
      const id1 = parseToolJson(r1).page.pageId;

      // After load, sessionStorage must NOT hold pageId (so duplicating the tab generates a new ID)
      const storedWhileLive = await page.evaluate(() => sessionStorage.getItem('screensquire:pageId'));
      assert.equal(storedWhileLive, null);

      // Reload writes pageId on pagehide and preserves it
      await page.reload();
      const r2 = await waitUntil(async () => {
        const r = await callTool(origin, 'get_page_context', { pageId: id1 });
        return !r.isError ? r : null;
      });
      assert.equal(parseToolJson(r2).page.pageId, id1);
    } finally {
      await ctx.close();
    }
  });

  test('Settings MCP UI: ? tooltips, Reset isolation, Custom preservation, Setup sheet (zero tokens + live Test) & dark/light narrow check', async () => {
    writeUserMcp(mcpFile, { mode: 'read-only', autoAttach: true, tools: { ...DEFAULT_MCP_TOOLS } });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    try {
      await page.goto(origin);
      await page.locator('[data-screensquire] .fab').click();
      await page.locator('[data-screensquire] button[aria-label="Settings"]').click();

      // Default Read-only pressed
      assert.equal(await page.locator('[data-screensquire] button[data-id="mcp-mode-read-only"]').getAttribute('aria-pressed'), 'true');

      // ? tooltip opens on click, closes on Escape, and closes on outside click
      const tipBtn = page.locator('[data-screensquire] button[aria-label="Help: MCP server"]');
      await tipBtn.click();
      assert.equal(await tipBtn.getAttribute('aria-expanded'), 'true');
      await page.keyboard.press('Escape');
      assert.equal(await tipBtn.getAttribute('aria-expanded'), 'false');
      await tipBtn.click();
      assert.equal(await tipBtn.getAttribute('aria-expanded'), 'true');
      await page.locator('[data-screensquire] .settings h3').first().click();
      assert.equal(await tipBtn.getAttribute('aria-expanded'), 'false');

      // Switch Off + Reset to defaults leaves MCP Off!
      await page.locator('[data-screensquire] button[data-id="mcp-mode-off"]').click();
      await waitUntil(async () => (await page.locator('[data-screensquire] button[data-id="mcp-mode-off"]').getAttribute('aria-pressed')) === 'true');
      await page.locator('[data-screensquire] button', { hasText: 'Reset to defaults' }).click();
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(await page.locator('[data-screensquire] button[data-id="mcp-mode-off"]').getAttribute('aria-pressed'), 'true');

      // Custom -> Full -> Read-only -> Custom preserves selections
      await page.locator('[data-screensquire] button[data-id="mcp-mode-custom"]').click();
      await waitUntil(async () => (await page.locator('[data-screensquire] input[data-id="mcp-tool-get_page_context"]').count()) === 1);
      // Turn off all except get_page_context and scroll_page
      for (const id of ['get_runtime_problems', 'inspect_element', 'query_elements', 'capture_screenshot', 'audit_page', 'report_problem']) {
        const cb = page.locator(`[data-screensquire] input[data-id="mcp-tool-${id}"]`);
        if (await cb.isChecked()) await cb.click();
      }
      await page.locator('[data-screensquire] input[data-id="mcp-tool-scroll_page"]').click();
      await waitUntil(async () => /2 tools enabled/.test(await page.locator('[data-screensquire] [data-mcp-summary]').textContent()));

      await page.locator('[data-screensquire] button[data-id="mcp-mode-full"]').click();
      await waitUntil(async () => /11 tools enabled/.test(await page.locator('[data-screensquire] [data-mcp-summary]').textContent()));

      await page.locator('[data-screensquire] button[data-id="mcp-mode-read-only"]').click();
      await waitUntil(async () => /7 tools enabled/.test(await page.locator('[data-screensquire] [data-mcp-summary]').textContent()));

      await page.locator('[data-screensquire] button[data-id="mcp-mode-custom"]').click();
      await waitUntil(async () => /2 tools enabled/.test(await page.locator('[data-screensquire] [data-mcp-summary]').textContent()));

      // Switch to Read-only, open Setup… sheet, verify zero raw token, Copy feedback, and green Test MCP server
      await page.locator('[data-screensquire] button[data-id="mcp-mode-read-only"]').click();
      await waitUntil(async () => /7 tools enabled/.test(await page.locator('[data-screensquire] [data-mcp-summary]').textContent()));
      await page.locator('[data-screensquire] button[data-id="mcp-setup"]').click();

      const sheetText = await page.locator('[data-screensquire] .sheet').textContent();
      assert.equal(sheetText.includes(TOKEN), false, 'Setup sheet must never embed the raw bearer token');
      assert.match(sheetText, /screensquire mcp/);

      // Switch to HTTP tab and verify zero raw token there too
      await page.locator('[data-screensquire] button', { hasText: 'HTTP (Streamable)' }).click();
      const httpText = await page.locator('[data-screensquire] .sheet').textContent();
      assert.equal(httpText.includes(TOKEN), false);
      assert.match(httpText, /<run: screensquire token>/);

      // Copy button feedback
      await page.locator('[data-screensquire] button', { hasText: 'Copy URL' }).click();
      await waitUntil(async () => {
        const s = await page.locator('[data-screensquire] .preview-copy-msg').first().textContent();
        return /Copied|Press Ctrl\/Cmd\+C/.test(s);
      });

      // Test MCP server probe passes end-to-end
      await page.locator('[data-screensquire] button[data-id="mcp-test"]').click();
      await waitUntil(async () => {
        const res = await page.locator('[data-screensquire] [data-mcp-test-result]').textContent().catch(() => '');
        return /MCP server is working/.test(res) && /✓ Endpoint/.test(res) && /✓ Tools/.test(res) && /✓ Live page/.test(res);
      });

      // Visual check: dark & light themes at narrow (360px) and default widths with zero horizontal overflow
      for (const width of [360, 1280]) {
        await page.setViewportSize({ width, height: 740 });
        for (const theme of ['Dark', 'Light']) {
          await page.locator('[data-screensquire] button', { hasText: 'Back to Settings' }).click();
          await page.locator(`[data-screensquire] button[aria-label="${theme} theme"]`).click();
          const settingsOverflow = await page.evaluate(() => {
            const s = document.querySelector('[data-screensquire]').shadowRoot.querySelector('.settings');
            return s.scrollWidth - s.clientWidth;
          });
          assert.ok(settingsOverflow <= 2, `Settings overflowed horizontally at ${width}px (${theme}): ${settingsOverflow}`);
          await page.locator('[data-screensquire] button[data-id="mcp-setup"]').click();
          const setupOverflow = await page.evaluate(() => {
            const b = document.querySelector('[data-screensquire]').shadowRoot.querySelector('.mcp-sheet-body');
            return b.scrollWidth - b.clientWidth;
          });
          assert.ok(setupOverflow <= 2, `MCP Setup overflowed horizontally at ${width}px (${theme}): ${setupOverflow}`);
        }
      }
    } finally {
      await ctx.close();
    }
  });

  test('Settings shows project restriction banner when project caps MCP to Read-only', async () => {
    const rTmp = mkdtempSync(path.join(tmpdir(), 'ss-mcp-restr-'));
    const rPrefs = path.join(rTmp, 'cfg/preferences.json');
    const rMcp = path.join(rTmp, 'cfg/mcp.json');
    writeUserMcp(rMcp, { mode: 'full', autoAttach: true, tools: { ...DEFAULT_MCP_TOOLS } });
    const fake = { label: 'Fake', command: process.execPath, args: [path.join(import.meta.dirname, '../fake-agent.js')] };
    let rUrl = null;
    const rHub = createHub({
      config: loadConfig(rTmp, { agent: 'fake', agents: { fake }, mcp: { mode: 'read-only' } }),
      base: '/__screensquire',
      token: TOKEN,
      prefsFile: rPrefs,
      dictationFile: path.join(rTmp, 'cfg/dictation.json'),
      getHubUrl: () => rUrl,
    });
    const rSrv = http.createServer((req, res) => {
      if (new URL(req.url, 'http://x').pathname.startsWith('/__screensquire/')) return rHub.handle(req, res);
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(PAGE_HTML);
    });
    rSrv.on('upgrade', (req, socket, head) => rHub.upgrade(req, socket, head) || socket.destroy());
    await new Promise((r) => rSrv.listen(0, '127.0.0.1', r));
    const rOrigin = `http://127.0.0.1:${rSrv.address().port}`;
    rUrl = `${rOrigin}/__screensquire`;

    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    try {
      await page.goto(rOrigin);
      await page.locator('[data-screensquire] .fab').click();
      await page.locator('[data-screensquire] button[aria-label="Settings"]').click();
      const banner = await page.locator('[data-screensquire] [data-mcp-restriction]').textContent();
      assert.match(banner, /Limited to Read-only by (project config|plugin options)/);
      assert.match(await page.locator('[data-screensquire] [data-mcp-summary]').textContent(), /7 tools enabled/);
    } finally {
      await ctx.close();
      rHub.close();
      await new Promise((r) => rSrv.close(r));
      rmSync(rTmp, { recursive: true, force: true });
    }
  });

  test('read-only tools, open shadow DOM, >2000-node scanLimited, HiDPI 2x screenshot & activation-safe capture priority', async () => {
    writeUserMcp(mcpFile, { mode: 'read-only', autoAttach: true, tools: { ...DEFAULT_MCP_TOOLS } });
    const ctx = await browser.newContext({ viewport: { width: 1000, height: 700 }, deviceScaleFactor: 2 });
    const page = await ctx.newPage();
    try {
      await page.goto(origin);
      const first = await waitUntil(async () => {
        const r = await callTool(origin, 'get_page_context', {});
        return !r.isError ? r : null;
      });
      const pid = parseToolJson(first).page.pageId;

      // inspect_element resolves source file:line, returns selectorSteps, redacts password props
      const inspGreen = parseToolJson(await callTool(origin, 'inspect_element', { pageId: pid, selector: '#green-box' }));
      assert.equal(inspGreen.element.source.file, 'src/GreenCard.jsx');
      assert.equal(inspGreen.element.source.line, 4);
      assert.ok(Array.isArray(inspGreen.element.selectorSteps));

      const inspPwd = parseToolJson(await callTool(origin, 'inspect_element', { pageId: pid, selector: '#pwd' }));
      assert.equal(JSON.stringify(inspPwd).includes('TopSecretPwd!42'), false, 'password prop must be redacted');

      // query_elements finds button inside <demo-card> open shadow root
      const qShadow = parseToolJson(await callTool(origin, 'query_elements', { pageId: pid, text: 'Shadow Action' }));
      assert.equal(qShadow.elements.length, 1);
      assert.equal(qShadow.elements[0].selectorSteps.length, 2, 'shadow path should have host + inner step');

      // get_runtime_problems captures console error with latestAt timestamp
      await page.evaluate(() => console.error('E2E runtime boom'));
      const probs = parseToolJson(await callTool(origin, 'get_runtime_problems', { pageId: pid, includeConsole: true }));
      const boomProb = probs.activeProblems.find((p) => p.summary.includes('E2E runtime boom'));
      assert.ok(boomProb);
      assert.equal(typeof boomProb.latestAt, 'string', 'triage problem must include latestAt');

      // An error in a 200 response counts as a failed request; actions keep their short form
      const failedBefore = parseToolJson(await callTool(origin, 'get_page_context', { pageId: pid })).counts.failedRequests;
      await page.route('**/api/hidden-error', (route) => route.fulfill({ contentType: 'application/json', body: '{"errors":[{"message":"Hidden boom"}]}' }));
      await page.evaluate(() => {
        document.querySelector('#green-box').click();
        return fetch('/api/hidden-error');
      });
      const seen = await waitUntil(async () => {
        const r = parseToolJson(await callTool(origin, 'get_page_context', { pageId: pid }));
        return r.counts.failedRequests === failedBefore + 1 ? r : null;
      });
      await page.unroute('**/api/hidden-error'); // a route turns the HTTP cache off, which the timing below depends on
      assert.ok(seen.recentActions.length > 0);
      for (const action of seen.recentActions) assert.deepEqual(Object.keys(action).filter((k) => !['at', 'type', 'target', 'by'].includes(k)), []);

      // HiDPI 2x capture_screenshot of #green-box -> exact green pixel & 2x dimensions
      const shot = await callTool(origin, 'capture_screenshot', { pageId: pid, target: 'element', selector: '#green-box' });
      assert.equal(shot.isError, undefined);
      const imgBlock = shot.content.find((c) => c.type === 'image');
      assert.ok(imgBlock?.data);
      const pixel = await page.evaluate(async ({ b64, mime }) => {
        const img = new Image();
        img.src = `data:${mime};base64,${b64}`;
        await img.decode();
        const c = document.createElement('canvas');
        c.width = img.width;
        c.height = img.height;
        const g = c.getContext('2d');
        g.drawImage(img, 0, 0);
        const d = g.getImageData(Math.floor(img.width / 2), Math.floor(img.height / 2), 1, 1).data;
        return { width: img.width, height: img.height, rgb: [d[0], d[1], d[2]] };
      }, { b64: imgBlock.data, mime: imgBlock.mimeType });
      assert.ok(pixel.width >= 230 && pixel.width <= 250, `expected ~240px at 2x DPR, got ${pixel.width}`);
      assert.ok(pixel.height >= 110 && pixel.height <= 130, `expected ~120px at 2x DPR, got ${pixel.height}`);
      for (let i = 0; i < 3; i++) assert.ok(Math.abs(pixel.rgb[i] - GREEN[i]) <= 6, `rgb mismatch: ${pixel.rgb}`);

      // >2000 nodes -> scanLimited: true
      await page.evaluate(() => window.__addBulkNodes(2100));
      const qBulk = parseToolJson(await callTool(origin, 'query_elements', { pageId: pid, selector: 'span', limit: 5 }));
      assert.equal(qBulk.scanLimited, true);

      // Activation-safe capture priority with stubbed getDisplayMedia:
      // 1) Transient InvalidStateError must NOT permanently disable getDisplayMedia.
      // 2) With an MCP capture in flight and a 2nd queued, clicking Screen invokes getDisplayMedia BEFORE the 1st MCP capture completes,
      //    and finishes the user capture ahead of the 2nd queued MCP capture.
      // 3) Opening a ScreenSquire overlay aborts a queued MCP capture.
      await page.locator('[data-screensquire] .fab').click();
      await page.evaluate(() => {
        window.__gdmCalls = [];
        window.__events = [];
        navigator.mediaDevices = navigator.mediaDevices || {};
        navigator.mediaDevices.getDisplayMedia = async () => {
          window.__gdmCalls.push(Date.now());
          window.__events.push('gdm');
          throw new DOMException('transient', 'InvalidStateError');
        };
      });
      await page.locator('[data-screensquire] button.tool-btn', { hasText: 'Screen' }).click();
      await waitUntil(async () => (await page.locator('[data-screensquire] .chip').count()) === 1);

      // Add a tiny no-store SVG asset and arm a 400ms server delay on the next fetch so mcpShot1 stays genuinely in-flight asynchronously
      await page.evaluate(async () => {
        const img = document.createElement('img');
        img.src = '/slow-capture-asset.svg';
        img.width = 10;
        img.height = 10;
        document.body.append(img);
        await img.decode();
      });
      hub.__setSlowAssetDelay(400);

      // Kick off two concurrent MCP captures (1st held async for 400ms) and immediately click Screen!
      const mcpShot1 = callTool(origin, 'capture_screenshot', { pageId: pid, target: 'viewport' }, 101).then((r) => ({ kind: 'mcp1', at: Date.now(), r }));
      const mcpShot2 = callTool(origin, 'capture_screenshot', { pageId: pid, target: 'viewport' }, 102).then((r) => ({ kind: 'mcp2', at: Date.now(), r }));
      await new Promise((r) => setTimeout(r, 80));
      const clickAt = Date.now();
      await page.locator('[data-screensquire] button.tool-btn', { hasText: 'Screen' }).click();
      await waitUntil(async () => (await page.locator('[data-screensquire] .chip').count()) === 2);
      const userDoneAt = Date.now();
      const [s1, s2] = await Promise.all([mcpShot1, mcpShot2]);
      assert.equal(s1.r.isError, undefined);
      assert.equal(s2.r.isError, undefined);
      const gdmCalls = await page.evaluate(() => window.__gdmCalls);
      assert.equal(gdmCalls.length, 2, 'InvalidStateError must not permanently disable getDisplayMedia');
      assert.ok(gdmCalls[1] >= clickAt - 10 && gdmCalls[1] < s1.at, `getDisplayMedia (${gdmCalls[1]}) must fire while 1st MCP capture (${s1.at}) is still in flight`);
      assert.ok(userDoneAt <= s2.at + 50, `user capture (${userDoneAt}) should complete ahead of 2nd queued MCP capture (${s2.at})`);

      // Overlay abort: open Element Picker overlay while requesting capture_screenshot -> rejected while overlay is active
      await page.locator('[data-screensquire] button.tool-btn', { hasText: 'Pick' }).click();
      await waitUntil(async () => (await page.locator('[data-screensquire] .el-picker-shield').count()) > 0);
      const overlayShot = await callTool(origin, 'capture_screenshot', { pageId: pid, target: 'viewport' }, 103);
      assert.equal(overlayShot.isError, true);
      assert.match(overlayShot.content[0].text, /overlay is active/i);
      await page.keyboard.press('Escape');
    } finally {
      await ctx.close();
    }
  });

  test('click guard follows the composed path and labels, without blocking children of allowed controls', async () => {
    writeUserMcp(mcpFile, { mode: 'full', autoAttach: true, tools: { ...DEFAULT_MCP_TOOLS } });
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    try {
      await page.goto(origin);
      const initCtx = await waitUntil(async () => {
        const r = await callTool(origin, 'get_page_context', {});
        return !r.isError ? r : null;
      });
      const pid = parseToolJson(initCtx).page.pageId;

      await page.evaluate((ext) => {
        const box = document.createElement('div');
        box.innerHTML = `
          <form action="${ext}/post">
            <button type="submit"><span id="g-ext-child">Send</span></button>
            <button type="submit" id="g-ext-submit">Send</button>
          </form>
          <button type="button" disabled><span id="g-disabled-child">Off</span></button>
          <label id="g-label" for="g-ext-submit">Send <span id="g-label-child">now</span></label>
          <label for="g-disabled-chk"><span id="g-disabled-label-child">Off</span></label>
          <input id="g-disabled-chk" type="checkbox" disabled>
          <a href="${ext}/link"><span id="g-link-host"></span></a>
          <div id="g-slot-host"><span id="g-slotted">Slotted</span></div>
          <form id="g-ok-form" action="/page2"><button type="submit"><span id="g-ok-btn-child">OK</span></button></form>
          <a href="/page2"><span id="g-ok-link-child">OK</span></a>
          <label><span id="g-ok-label-child">On</span><input id="g-ok-chk" type="checkbox"></label>`;
        document.querySelector('#app').append(box);

        const inner = document.createElement('span');
        inner.id = 'inner';
        inner.textContent = 'Inner';
        document.querySelector('#g-link-host').attachShadow({ mode: 'open' }).append(inner);

        // Here the link is inside the shadow root and the light DOM child is slotted into it.
        const link = document.createElement('a');
        link.href = `${ext}/slot`;
        link.append(document.createElement('slot'));
        document.querySelector('#g-slot-host').attachShadow({ mode: 'open' }).append(link);

        window.__guard = { clicks: 0, submits: 0 };
        window.addEventListener('click', () => window.__guard.clicks++, true);
        window.addEventListener('submit', () => window.__guard.submits++, true);
        // Keeps the allowed clicks on this page.
        document.querySelector('#g-ok-form').addEventListener('submit', (e) => e.preventDefault());
        document.querySelector('#g-ok-link-child').addEventListener('click', (e) => e.preventDefault());
      }, otherOrigin);

      const click = (target) => callTool(origin, 'interact_element', { pageId: pid, action: 'click', ...target });
      const url = page.url();
      const refused = [
        [{ selector: '#g-ext-child' }, /cross-origin/],
        [{ selector: '#g-disabled-child' }, /is disabled/],
        [{ selector: '#g-label' }, /cross-origin/],
        [{ selector: '#g-label-child' }, /cross-origin/],
        [{ selector: '#g-disabled-label-child' }, /is disabled/],
        [{ selectorSteps: ['#g-link-host', '#inner'] }, /cross-origin/],
        [{ selector: '#g-slotted' }, /cross-origin/],
      ];
      for (const [target, reason] of refused) {
        const res = await click(target);
        assert.equal(res.isError, true, JSON.stringify(target));
        assert.match(res.content[0].text, reason, JSON.stringify(target));
      }
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(page.url(), url);
      assert.deepEqual(await page.evaluate(() => window.__guard), { clicks: 0, submits: 0 });

      assert.equal(parseToolJson(await click({ selector: '#g-ok-btn-child' })).ok, true);
      assert.deepEqual(await page.evaluate(() => window.__guard), { clicks: 1, submits: 1 });
      assert.equal(parseToolJson(await click({ selector: '#g-ok-link-child' })).ok, true);
      assert.equal(await page.evaluate(() => window.__guard.clicks), 2);
      assert.equal(parseToolJson(await click({ selector: '#g-ok-label-child' })).ok, true);
      assert.equal(await page.locator('#g-ok-chk').isChecked(), true);
      assert.equal(page.url(), url);
    } finally {
      await ctx.close();
    }
  });

  // ---------- replay_flow ----------
  async function openFlow(t) {
    writeUserMcp(mcpFile, { mode: 'full', autoAttach: true, tools: { ...DEFAULT_MCP_TOOLS } });
    const ctx = await browser.newContext({ viewport: { width: 900, height: 700 } });
    t.after(() => ctx.close());
    const page = await ctx.newPage();
    await page.goto(`${origin}/flow`);
    const pageId = await waitUntil(async () => {
      const r = await callTool(origin, 'get_page_context', {});
      if (r.isError) return null;
      const d = parseToolJson(r);
      return [d.page, ...(d.otherPages ?? [])].find((p) => p.url === `${origin}/flow`)?.pageId;
    });
    await new Promise((r) => setTimeout(r, 80)); // Full mode is read from the file
    const call = (steps, args = {}) => callTool(origin, 'replay_flow', { pageId, steps, ...args });
    const replay = async (steps, args) => {
      const started = Date.now();
      const res = await call(steps, args);
      assert.ok(!res.isError, res.content[0].text);
      return { ...parseToolJson(res), ms: Date.now() - started };
    };
    return { page, call, replay };
  }
  const click = (selector) => ({ action: 'click', selector });
  const type = (selector, text) => ({ action: 'type', selector, text, clear: true });
  const go = (url) => ({ action: 'navigate', url });
  const passed = (out) => assert.equal(out.ok, true, JSON.stringify(out));

  test('replay_flow runs all kinds of steps, through hash changes and full page loads', async (t) => {
    const { page, replay } = await openFlow(t);
    const fields = await replay([
      type('#name', 'Ada'), { action: 'select', selector: '#color', value: 'Blue' }, { action: 'check', selector: '#agree', checked: true },
      { action: 'check', selector: '#size-m', checked: true }, click('#count'), { action: 'wait', waitMs: 50 },
    ], { settleMs: 20 });
    passed(fields);
    assert.deepEqual([fields.steps[2].checked, fields.steps[3].checked], [true, true]);
    assert.deepEqual(await page.evaluate(() => [document.querySelector('#name').value, document.querySelector('#color').value, window.__count]), ['Ada', 'blue', 1]);
    assert.ok(fields.steps[0].target.selectorSteps.length);

    const moves = await replay([click('#boom'), go('/flow#part'), go('/flow#part'), go('/flow#'), go('/flow#'), go('/flow?next'), type('#name', 'Grace'), click('#boom')]);
    passed(moves);
    assert.deepEqual(
      moves.steps.slice(1, 6).map((s) => [s.status, s.navigated]),
      [['navigated', true], ['unchanged', false], ['navigated', true], ['unchanged', false], ['navigated', true]],
    );
    assert.deepEqual(moves.newProblems.map((p) => [p.summary, p.stepIndex]), [['Boom in the page', 0], ['Boom in the page', 7]]);
    assert.equal(page.url(), `${origin}/flow?next`);
    assert.equal(await page.locator('#name').inputValue(), 'Grace');

    const own = await replay([click('[data-screensquire]')]);
    assert.deepEqual([own.stoppedReason, own.steps[0].outcome], ['step_error', 'failed']);
    assert.ok(own.ms < 1500, `not waited for: ${own.ms} ms`);
    const away = await replay([go(`${otherOrigin}/x`), click('#count')]);
    assert.equal(away.stoppedReason, 'step_error');
    assert.match(away.steps[0].error, /cross-origin/);
    assert.equal(page.url(), `${origin}/flow?next`);
  });

  test('replay_flow does not wait for page loads that never come', async (t) => {
    const { page, replay } = await openFlow(t);
    const out = await replay([click('#push'), click('#replace'), click('#spa'), click('#file-link'), click('#count')], { settleMs: 100 });
    passed(out);
    assert.equal(out.steps.some((s) => s.navigated), false);
    assert.ok(out.ms < 4000, `${out.ms} ms`);
    assert.equal(await page.evaluate(() => window.__count), 1, 'still the same document');

    // Without Navigation API, a bare `#` link (where `new URL(href).hash === ''`) must still be treated as same-document.
    await page.evaluate(() => {
      window.__savedNavigation = window.navigation;
      Object.defineProperty(window, 'navigation', { value: undefined, configurable: true });
    });
    try {
      const hashOut = await replay([click('#bare-hash'), click('#bare-hash'), click('#count')], { settleMs: 50 });
      passed(hashOut);
      assert.equal(hashOut.steps.some((s) => s.navigated), false);
      assert.ok(hashOut.ms < 3000, `${hashOut.ms} ms`);
      assert.equal(await page.evaluate(() => window.__count), 2, 'still the same document');
    } finally {
      await page.evaluate(() => {
        Object.defineProperty(window, 'navigation', { value: window.__savedNavigation, configurable: true });
        delete window.__savedNavigation;
      });
    }
  });

  test('replay_flow waits for a slow page, and for elements that come or are enabled later', async (t) => {
    const { page, replay } = await openFlow(t);
    for (const step of [click('#slow-link'), { action: 'submit', selector: '#slow-form' }]) {
      await page.evaluate(() => (window.__old = true));
      const out = await replay([step, type('#name', 'after')]);
      passed(out);
      assert.equal(out.steps[0].navigated, true, step.action);
      assert.deepEqual(await page.evaluate(() => [window.__old, document.querySelector('#name').value]), [undefined, 'after'], step.action);
    }
    const out = await replay([click('#soon'), click('#mounted'), click('#locked')], { settleMs: 0 });
    passed(out);
    assert.equal(await page.evaluate(() => window.__count), 2);
  });

  test('replay_flow submits as the browser would, and keeps to the app', async (t) => {
    const { page, replay } = await openFlow(t);
    const blocked = await replay([{ action: 'submit', selector: '#strict' }]);
    passed(blocked);
    assert.equal(blocked.steps[0].effect, 'blocked_by_validation');
    const sent = await replay([type('#must', 'x1'), { action: 'submit', selector: '#strict-btn' }]);
    passed(sent);
    assert.equal(sent.steps[1].navigated, true);
    assert.equal(page.url(), `${origin}/flow?q=x1`);
    const slow = await replay([{ action: 'submit', selector: '#slow-form' }]); // the page has the time to tell
    assert.deepEqual([slow.steps[0].effect, slow.steps[0].navigated], ['submitted', true]);
    for (const selector of ['#in-ext', '#in-blank']) {
      const out = await replay([{ action: 'check', selector, checked: true }]);
      assert.equal(out.steps[0].outcome, 'failed', selector);
      assert.match(out.steps[0].error, /Refused/);
      assert.equal(await page.locator(selector).isChecked(), false);
    }
    const none = await replay([{ action: 'check', selector: '#size-m', checked: false }]);
    assert.match(none.steps[0].error, /radio button/);
  });

  test('what replay_flow types is neither in its report nor in its screenshot', async (t) => {
    const { page, call } = await openFlow(t);
    const shot = { captureFinalScreenshot: true, settleMs: 50 };
    const picture = (res) => res.content.find((c) => c.type === 'image').data;
    const focus = { action: 'press_key', selector: '#count', key: 'Shift' };
    const empty = await call([focus], shot);
    const secret = 'Sentinel "Q" 77';
    const filled = await call([
      type('#name', secret), type('#pwd', 'pw'), type('#note', secret), click('#api'), click('#server'), focus,
    ], shot);
    const out = parseToolJson(filled);
    passed(out);
    assert.equal(await page.locator('#name').inputValue(), secret);
    assert.deepEqual([out.steps[1].valueRedacted, out.typedTextMasked], [true, true]);
    assert.equal(picture(filled), picture(empty), 'the same picture as with empty fields');
    assert.deepEqual(out.newProblems.map((p) => [p.kind, p.stepIndex]), [['network', 3], ['server', 4]]);
    assert.equal(out.newProblems[0].apiError, true);
    assert.deepEqual([out.newProblems[1].correlated.path, out.newProblems[1].correlated.status], ['/api/crash/<supplied value>', 500]);
    assert.equal(/Sentinel/.test(JSON.stringify(out)), false);

    const query = parseToolJson(await call([type('#must', secret), { action: 'submit', selector: '#strict' }]));
    passed(query);
    assert.match(query.page.url, /\?q=<supplied value>/);
    for (const step of [{ action: 'select', selector: '#card-pin', value: secret }, { action: 'select', selector: '#color', value: secret }, type('#agree', secret)]) {
      const failed = await call([step]);
      assert.equal(parseToolJson(failed).steps[0].outcome, 'failed');
      assert.equal(JSON.stringify(failed).includes('Sentinel'), false, step.selector);
    }
  });

  test('interactive tools, selectorSteps, browser-exact Enter, SPA by:agent, navigate_page, guardrails & background tab', async () => {
    // 1. Blocked in Read-only mode
    writeUserMcp(mcpFile, { mode: 'read-only', autoAttach: true, tools: { ...DEFAULT_MCP_TOOLS } });
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    try {
      await page.goto(origin);
      const initCtx = await waitUntil(async () => {
        const r = await callTool(origin, 'get_page_context', {});
        return !r.isError ? r : null;
      });
      const pid = parseToolJson(initCtx).page.pageId;
      const blocked = await callTool(origin, 'interact_element', { pageId: pid, action: 'click', selector: '#green-box' });
      assert.equal(blocked.isError, true);

      // 2. Enable Full mode
      writeUserMcp(mcpFile, { mode: 'full', autoAttach: true, tools: { ...DEFAULT_MCP_TOOLS } });
      await new Promise((r) => setTimeout(r, 80));

      // Ambiguous selector refused with candidate selectorSteps; re-call with selectorSteps clicks Beta!
      const ambig = await callTool(origin, 'interact_element', { pageId: pid, action: 'click', selector: '.pick-item' });
      assert.equal(ambig.isError, true);
      assert.match(ambig.content[0].text, /matched 3 elements/);

      const qItems = parseToolJson(await callTool(origin, 'query_elements', { pageId: pid, selector: '.pick-item' }));
      const betaSteps = qItems.elements.find((e) => e.text === 'Beta').selectorSteps;
      const clickBeta = parseToolJson(await callTool(origin, 'interact_element', { pageId: pid, action: 'click', selectorSteps: betaSteps }));
      assert.equal(clickBeta.ok, true);
      assert.deepEqual(await page.evaluate(() => window.__log.clickedItems), ['Beta']);

      // Open shadow root button clicked via selectorSteps
      const qShadow = parseToolJson(await callTool(origin, 'query_elements', { pageId: pid, text: 'Shadow Action' }));
      const shadowClick = parseToolJson(await callTool(origin, 'interact_element', { pageId: pid, action: 'click', selectorSteps: qShadow.elements[0].selectorSteps }));
      assert.equal(shadowClick.ok, true);
      assert.equal(await page.evaluate(() => window.__log.shadowClicks), 1);

      // Controlled input typing + contenteditable + select + password redaction + disabled/checkbox rejection + scroll_page
      await callTool(origin, 'interact_element', { pageId: pid, action: 'type', selector: '#controlled-input', text: 'hello react' });
      assert.equal(await page.evaluate(() => window.__log.controlledValue), 'hello react');

      await callTool(origin, 'interact_element', { pageId: pid, action: 'type', selector: '#editable-box', text: ' world' });
      assert.match(await page.locator('#editable-box').textContent(), /Hello world/);

      await callTool(origin, 'interact_element', { pageId: pid, action: 'select', selector: '#color-sel', value: 'blue' });
      assert.equal(await page.locator('#color-sel').inputValue(), 'blue');

      const pwdRes = parseToolJson(await callTool(origin, 'interact_element', { pageId: pid, action: 'type', selector: '#pwd', text: 's3cr3t' }));
      assert.equal(pwdRes.valueRedacted, true);

      assert.equal((await callTool(origin, 'interact_element', { pageId: pid, action: 'click', selector: '#disabled-btn' })).isError, true);
      assert.equal((await callTool(origin, 'interact_element', { pageId: pid, action: 'type', selector: '#chk', text: 'x' })).isError, true);

      const scr = parseToolJson(await callTool(origin, 'scroll_page', { pageId: pid, selector: '#scroll-box', to: 'bottom' }));
      assert.ok(scr.scrollY > 0);

      // Browser-exact Enter cases:
      // (a) [role="button"] -> effect: 'none', handler fires ONCE (value 1, not 11)
      const rRole = parseToolJson(await callTool(origin, 'interact_element', { pageId: pid, action: 'press_key', selector: '#role-btn', key: 'Enter' }));
      assert.equal(rRole.effect, 'none');
      assert.equal(await page.evaluate(() => window.__log.roleBtnActivations), 1);

      // (b) <button type="button">Cancel</button> -> clicks Cancel (effect: 'clicked'), form NOT submitted
      const rCancel = parseToolJson(await callTool(origin, 'interact_element', { pageId: pid, action: 'press_key', selector: '#fc-cancel', key: 'Enter' }));
      assert.equal(rCancel.effect, 'clicked');
      assert.equal(await page.evaluate(() => window.__log.formCancelClicked), 1);
      assert.equal(await page.evaluate(() => window.__log.formCancelSubmitted), 0);

      // (c) text input in form with <button type="submit"> having onclick -> calls submitBtn.click(), effect: 'submitted'
      const rOnclick = parseToolJson(await callTool(origin, 'interact_element', { pageId: pid, action: 'press_key', selector: '#fo-in', key: 'Enter' }));
      assert.equal(rOnclick.effect, 'submitted');
      assert.equal(await page.evaluate(() => window.__log.formOnclickBtnClicks), 1);

      // (d) text input in form whose first submit button is disabled -> blocks submission, effect: 'none'
      const rDis = parseToolJson(await callTool(origin, 'interact_element', { pageId: pid, action: 'press_key', selector: '#fd-in', key: 'Enter' }));
      assert.equal(rDis.effect, 'none');
      assert.equal(await page.evaluate(() => window.__log.formDisabledSubmitted), 0);

      // (e) single text input in form with no submit button -> calls requestSubmit(), effect: 'submitted'
      const rSingle = parseToolJson(await callTool(origin, 'interact_element', { pageId: pid, action: 'press_key', selector: '#fs-in', key: 'Enter' }));
      assert.equal(rSingle.effect, 'submitted');
      assert.equal(await page.evaluate(() => window.__log.formSingleSubmitted), 1);

      // (f) same-origin <a href> -> follows link (effect: 'clicked')
      await page.evaluate(() => {
        window.__sameLinkClicks = 0;
        document.querySelector('#same-link').addEventListener('click', (e) => {
          e.preventDefault();
          window.__sameLinkClicks++;
        });
      });
      const rLink = parseToolJson(await callTool(origin, 'interact_element', { pageId: pid, action: 'press_key', selector: '#same-link', key: 'Enter' }));
      assert.equal(rLink.effect, 'clicked');
      assert.equal(await page.evaluate(() => window.__sameLinkClicks), 1);

      // Delayed page-side handling past expiresAt -> drops call without executing click
      const expiredErr = await page.evaluate(async () => {
        const { executeMcpTool } = await import('/__screensquire/mcp.js');
        const before = window.__log.clickedItems.length;
        try {
          await executeMcpTool({
            tool: 'interact_element',
            args: { action: 'click', selector: '#green-box' },
            pageId: 'exp-test',
            expiresAt: Date.now() - 100,
            effectiveTools: ['interact_element'],
          });
          return { threw: false, clicks: window.__log.clickedItems.length - before };
        } catch (err) {
          return { threw: true, msg: err.message, clicks: window.__log.clickedItems.length - before };
        }
      });
      assert.equal(expiredErr.threw, true);
      assert.equal(expiredErr.clicks, 0);

      // Guardrails: [data-screensquire], cross-origin, javascript:, target="_blank", hub-internal /__screensquire/
      assert.equal((await callTool(origin, 'interact_element', { pageId: pid, action: 'click', selector: '[data-screensquire]' })).isError, true);
      assert.equal((await callTool(origin, 'interact_element', { pageId: pid, action: 'click', selector: '#ext-link' })).isError, true);
      assert.equal((await callTool(origin, 'interact_element', { pageId: pid, action: 'click', selector: '#js-link' })).isError, true);
      assert.equal((await callTool(origin, 'interact_element', { pageId: pid, action: 'click', selector: '#blank-link' })).isError, true);
      assert.equal((await callTool(origin, 'interact_element', { pageId: pid, action: 'click', selector: '#hub-link' })).isError, true);
      assert.equal((await callTool(origin, 'interact_element', { pageId: pid, action: 'click', selector: '#ext-form-btn' })).isError, true);
      assert.equal((await callTool(origin, 'navigate_page', { pageId: pid, action: 'goto', url: `${otherOrigin}/x` })).isError, true);
      assert.equal((await callTool(origin, 'navigate_page', { pageId: pid, action: 'goto', url: '/__screensquire/' })).isError, true);

      // SPA route link click -> records navigate action with by: 'agent'
      await callTool(origin, 'interact_element', { pageId: pid, action: 'click', selector: '#spa-link' });
      const afterSpa = parseToolJson(await callTool(origin, 'get_page_context', { pageId: pid }));
      assert.ok(afterSpa.recentActions.some((a) => a.type === 'navigate' && a.by === 'agent' && a.target.includes('/spa-route')));

      // navigate_page: goto /page2 -> navigated, back -> navigated, reload -> navigated
      const gotoRes = parseToolJson(await callTool(origin, 'navigate_page', { pageId: pid, action: 'goto', url: '/page2' }));
      assert.equal(gotoRes.status, 'navigated');
      assert.match(gotoRes.page.url, /\/page2$/);

      const backRes = parseToolJson(await callTool(origin, 'navigate_page', { pageId: pid, action: 'back' }));
      assert.equal(backRes.status, 'navigated');
      assert.match(backRes.page.url, /\/spa-route$/);

      const reloadRes = parseToolJson(await callTool(origin, 'navigate_page', { pageId: pid, action: 'reload' }));
      assert.equal(reloadRes.status, 'navigated');
      const afterReload = parseToolJson(await callTool(origin, 'get_page_context', { pageId: pid }));
      assert.equal(afterReload.page.pageId, pid);

      // Cross-origin previous history entry -> navigate_page back MUST refuse via Navigation API without leaving app
      const crossPage = await ctx.newPage();
      await crossPage.goto(otherOrigin);
      await crossPage.goto(origin);
      await crossPage.bringToFront();
      const crossPid = await waitUntil(async () => {
        const r = await callTool(origin, 'get_page_context', {});
        if (r.isError) return null;
        const d = parseToolJson(r);
        if (d.page.pageId !== pid) return d.page.pageId;
        return d.otherPages?.find((p) => p.pageId !== pid)?.pageId ?? null;
      });
      const backRefused = await callTool(origin, 'navigate_page', { pageId: crossPid, action: 'back' });
      assert.equal(backRefused.isError, true);
      assert.match(backRefused.content[0].text, /Cannot navigate back safely/);
      assert.ok(crossPage.url().startsWith(origin), 'must not have navigated back to cross-origin page');
      await crossPage.close();

      // Simulated background-tab metadata & tools (headless Chromium keeps separate targets visible, so visibilityState is overridden here)
      const frontTab = await ctx.newPage();
      await frontTab.goto('about:blank');
      await frontTab.bringToFront();
      await page.evaluate(() => {
        if (document.visibilityState !== 'hidden') {
          Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
          Object.defineProperty(document, 'hidden', { value: true, configurable: true });
          document.dispatchEvent(new Event('visibilitychange'));
        }
      });
      await waitUntil(async () => (await page.evaluate(() => document.visibilityState)) === 'hidden');

      const bgCtx = parseToolJson(await callTool(origin, 'get_page_context', { pageId: pid }));
      assert.equal(bgCtx.page.visibilityState, 'hidden');
      const bgInteract = parseToolJson(await callTool(origin, 'interact_element', { pageId: pid, action: 'focus', selector: '#green-box' }));
      assert.equal(bgInteract.ok, true);
      assert.equal(bgInteract.page.visibilityState, 'hidden');
      const bgScroll = parseToolJson(await callTool(origin, 'scroll_page', { pageId: pid, y: 120 }));
      assert.equal(bgScroll.ok, true);
      const bgShot = await callTool(origin, 'capture_screenshot', { pageId: pid, target: 'viewport' });
      assert.equal(bgShot.isError, undefined);
      assert.ok(bgShot.content.some((c) => c.type === 'image'));
      await frontTab.close();
    } finally {
      await ctx.close();
    }
  });
});
