// `screensquire proxy` in a real Chromium: policies, streaming, forms, redirects, hot reload, frames and duplicate scripts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, describe, test } from 'node:test';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { WebSocketServer } from 'ws';
import { loadConfig } from '../../src/config.js';
import { startHub } from '../../src/hub.js';
import { startDevProxy } from '../../src/proxy.js';
import screensquire from '../../src/vite.js';

const skip = process.env.SCREENSQUIRE_E2E_SKIP === '1' && 'SCREENSQUIRE_E2E_SKIP=1';
const TOKEN = 'proxy-e2e-token';
const POLICY_1 = "default-src 'self'; script-src 'self' 'nonce-e2e123' 'strict-dynamic'; style-src 'self' 'nonce-e2e123'; connect-src 'self'; img-src https://cdn.example.test";
const POLICY_2 = "script-src 'self' 'unsafe-inline'";
const NATIVE = 'native123';
const page = (body, head = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="icon" href="data:,">${head}</head><body>${body}</body></html>`;

async function waitUntil(fn, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('waitUntil timed out');
}

describe('dev proxy (Chromium)', { skip }, () => {
  let browser;
  let tmp;
  let app;
  let proxy;
  let hub;
  let releaseStream;
  let savedXdg;
  const wss = new WebSocketServer({ noServer: true });

  before(async () => {
    tmp = mkdtempSync(path.join(tmpdir(), 'ss-proxy-e2e-'));
    savedXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(tmp, 'xdg');
    const fake = { label: 'Fake', command: process.execPath, args: [path.join(import.meta.dirname, '../fake-agent.js')] };
    const config = () => loadConfig(tmp, { agent: 'fake', agents: { fake }, port: 0 });
    hub = await startHub({ config: config(), token: TOKEN });

    const hubTag = (more = '') => `<script type="module" src="${hub.url}/widget.js"${more}></script>`;
    const pages = {
      '/csp': { csp: `${POLICY_1}, ${POLICY_2}`, html: page('<h1 id="title">Strict</h1>', '<script nonce="e2e123">window.__INLINE_OK__ = true;</script>') },
      '/form': { html: page('<form method="post" action="/submit"><button id="go">Go</button></form>') },
      '/landed': { html: page('<h1 id="landed">Landed</h1>') },
      '/framed': { html: page('<h1>Top</h1><iframe src="/frame"></iframe><iframe src="/frame-tagged"></iframe>') },
      '/frame': { html: page('<p id="inner">Frame</p>') },
      '/frame-tagged': { html: page('<p id="inner">Tagged</p>', '<script type="module" src="/__screensquire/widget.js" data-proxy></script>') },
      '/double': { html: page(`<h1>Double</h1>${hubTag()}`) },
      '/native': {
        csp: `script-src 'nonce-${NATIVE}' 'strict-dynamic'; style-src 'self' 'unsafe-inline'; connect-src 'self' ${hub.url} ${hub.url.replace('http', 'ws')}; img-src 'self' ${hub.url} data: blob:`,
        html: page('<h1>Native</h1>', hubTag(` nonce="${NATIVE}"`)),
      },
    };
    app = http.createServer((req, res) => {
      const { pathname } = new URL(req.url, 'http://x');
      if (pathname === '/stream') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.write('<!doctype html><html><head><title>S</title></head><body><p id="shell">shell</p>');
        releaseStream = () => res.end('<p id="late">late</p></body></html>');
        return undefined;
      }
      if (pathname === '/submit') {
        const same = new URL(req.headers.origin).host === (req.headers['x-forwarded-host'] ?? req.headers.host);
        if (req.method !== 'POST' || !same) return res.writeHead(403).end('CSRF');
        return res.writeHead(302, { location: `http://localhost:${app.address().port}/landed?ok=1` }).end();
      }
      const found = pages[pathname];
      if (!found) return res.writeHead(404).end();
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...(found.csp && { 'content-security-policy': found.csp }) });
      return res.end(found.html);
    });
    app.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => ws.on('message', (m) => ws.send(`hmr ${m}`))));
    app.listen(0, '127.0.0.1');
    await once(app, 'listening');
    proxy = await startDevProxy({ target: String(app.address().port), config: config(), token: TOKEN });
    browser = await chromium.launch();
  });
  after(async () => {
    await browser?.close();
    await proxy?.close();
    await hub?.close();
    app?.closeAllConnections();
    app?.close();
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  async function open(t, url) {
    const context = await browser.newContext();
    t.after(() => context.close());
    context.setDefaultTimeout(8000);
    const tab = await context.newPage();
    tab.problems = [];
    tab.infos = [];
    tab.on('console', (m) => (m.type() === 'error' ? tab.problems : tab.infos).push(m.text()));
    tab.on('pageerror', (err) => tab.problems.push(String(err)));
    await tab.addInitScript(() => {
      window.__violations = [];
      document.addEventListener('securitypolicyviolation', (e) => window.__violations.push(`${e.violatedDirective} ${e.blockedURI}`));
    });
    tab.response = await tab.goto(url);
    return tab;
  }
  const connected = async (base) => {
    const res = await fetch(`${base}/api/health`, { headers: { authorization: `Bearer ${TOKEN}` } });
    return (await res.json()).mcp.connectedPages;
  };
  const connects = (base, n) => waitUntil(async () => (await connected(base)) === n);
  async function callTool(name, args = {}) {
    const res = await fetch(`${proxy.url}/__screensquire/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const { result } = await res.json();
    assert.ok(!result.isError, JSON.stringify(result).slice(0, 500));
    return result;
  }
  const ownBase = () => `${proxy.url}/__screensquire`;
  const imageLoads = (tab) => tab.waitForFunction(() => document.querySelector('[data-screensquire]')?.shadowRoot.querySelector('.fab img')?.naturalWidth > 0);

  test('the widget works under a strict policy, and the app keeps what it had', async (t) => {
    const tab = await open(t, `${proxy.url}/csp`);
    await tab.locator('.fab').waitFor();
    await imageLoads(tab);
    assert.equal(await tab.evaluate(() => window.__INLINE_OK__), true);
    const header = tab.response.headers()['content-security-policy'];
    assert.equal(header.split(', ').at(-1), POLICY_2);
    assert.equal(await tab.locator('.fab').evaluate((el) => getComputedStyle(el).borderRadius), '50%', 'the styles apply');
    await connects(ownBase(), 1); // paired without a token having been typed
    const context = JSON.parse((await callTool('get_page_context')).content.find((c) => c.type === 'text').text);
    assert.equal(context.page.url, `${proxy.url}/csp`);
    assert.deepEqual(await tab.evaluate(() => window.__violations), []);
    assert.deepEqual(tab.problems, []);
    const shot = await callTool('capture_screenshot');
    assert.ok(shot.content.some((c) => c.type === 'image' && c.data.length > 100));
  });

  test('a streamed page shows its start before its end', async (t) => {
    const context = await browser.newContext();
    t.after(() => context.close());
    const tab = await context.newPage();
    await tab.goto(`${proxy.url}/stream`, { waitUntil: 'commit' });
    await tab.locator('#shell').waitFor();
    assert.equal(await tab.locator('#late').count(), 0);
    releaseStream();
    await tab.locator('#late').waitFor();
    await tab.locator('.fab').waitFor();
  });

  test('a form with a CSRF check, and its redirect, stay on the address in use', async (t) => {
    for (const host of ['localhost', '127.0.0.1']) {
      const origin = `http://${host}:${proxy.port}`;
      const tab = await open(t, `${origin}/form`);
      await tab.locator('#go').click();
      await tab.locator('#landed').waitFor();
      assert.equal(tab.url(), `${origin}/landed?ok=1`);
    }
  });

  test('the WebSocket for hot reload gets through', async (t) => {
    const tab = await open(t, `${proxy.url}/landed`);
    const answer = await tab.evaluate(() => new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://${location.host}/_next/webpack-hmr`);
      ws.onopen = () => ws.send('ping');
      ws.onmessage = (e) => resolve(e.data);
      ws.onerror = () => reject(new Error('failed'));
    }));
    assert.equal(answer, 'hmr ping');
  });

  test('frames of a proxied page get no widget of their own', async (t) => {
    const tab = await open(t, `${proxy.url}/framed`);
    await tab.locator('.fab').waitFor();
    for (const frame of tab.frames()) if (frame !== tab.mainFrame()) await frame.locator('#inner').waitFor();
    await connects(ownBase(), 1);
    await tab.waitForLoadState('networkidle');
    const hosts = await Promise.all(tab.frames().map((frame) => frame.locator('[data-screensquire]').count()));
    assert.deepEqual(hosts, [1, 0, 0]);
    assert.equal(await connected(ownBase()), 1);
  });

  test('a second script on the page is skipped', async (t) => {
    const tab = await open(t, `${proxy.url}/double`);
    await tab.locator('.fab').waitFor();
    await waitUntil(() => tab.infos.some((text) => text.includes('Widget already loaded on this page')));
    await waitUntil(async () => (await connected(ownBase())) + (await connected(hub.url)) === 1);
    assert.equal(await tab.locator('[data-screensquire]').count(), 1);
    assert.equal(await tab.locator('.fab').count(), 1);
  });

  test('the policy documented for <ScreenSquire nonce> is enough', async (t) => {
    const tab = await open(t, `http://127.0.0.1:${app.address().port}/native`);
    await tab.locator('.fab').waitFor();
    await imageLoads(tab);
    await connects(hub.url, 1);
    assert.deepEqual(await tab.evaluate(() => window.__violations), []);
    assert.deepEqual(tab.problems, []);
  });

  test('an error of the dev server is one problem with its request, can be fixed, and does not come back after a reload', async (t) => {
    const cwd = path.join(tmp, 'server-app');
    mkdirSync(cwd);
    const free = http.createServer().listen(0, '127.0.0.1');
    await once(free, 'listening');
    const { port } = free.address();
    free.close();
    writeFileSync(path.join(cwd, 'server.js'), `const http = require('node:http');
function boom() {
  throw new TypeError('boom happened');
}
http.createServer((req, res) => {
  if (req.url === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html><head><link rel="icon" href="data:,"></head><body><h1>App</h1></body></html>');
  try { boom(); } catch (err) { console.error(err); res.writeHead(500).end(); }
}).listen(${port}, '127.0.0.1', () => console.log('up'));
`);
    const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    for (const [key, value] of [['user.email', 'test@example.com'], ['user.name', 'Test'], ['commit.gpgsign', 'false']]) git('config', key, value);
    git('add', '.');
    git('commit', '-qm', 'init');
    const fake = { label: 'Fake', command: process.execPath, args: [path.join(import.meta.dirname, '../fake-agent.js')] };
    const stdout = new PassThrough();
    const own = await startDevProxy({
      target: String(port), config: loadConfig(cwd, { agent: 'fake', agents: { fake }, port: 0 }), token: TOKEN,
      childCommand: [process.execPath, 'server.js'], stdout, stderr: new PassThrough().resume(),
    });
    t.after(() => own.close());
    await once(stdout, 'data');

    const tab = await open(t, own.url);
    await tab.locator('.fab').click();
    await tab.locator('button.send').waitFor();
    await tab.evaluate(() => fetch('/boom'));
    const row = tab.locator('.triage-row');
    await tab.locator('.triage', { hasText: '1 runtime problem' }).waitFor();
    await tab.locator('.triage-toggle').click();
    await row.filter({ hasText: 'TypeError: boom happened' }).waitFor();
    await waitUntil(async () => (await row.count()) === 1);
    assert.equal(await row.locator('.triage-kind').textContent(), 'server');
    assert.equal(await row.locator('.triage-corr').textContent(), 'GET /boom → 500');
    await row.locator('.triage-detail summary').click();
    assert.match(await row.locator('.triage-loc span').first().textContent(), /^server\.js:3(:\d+)?$/);
    {
      const shots = path.join(import.meta.dirname, '.tmp');
      mkdirSync(shots, { recursive: true });
      for (const theme of ['dark', 'light']) {
        await tab.evaluate((name) => (document.querySelector('[data-screensquire]').shadowRoot.querySelector('.root').dataset.theme = name), theme);
        await tab.screenshot({ path: path.join(shots,`server-error-${theme}.png`) });
      }
    }

    await tab.getByRole('button', { name: 'Attach & fix', exact: true }).click();
    await tab.locator('.chip').waitFor();
    const message = tab.locator('textarea[aria-label="Message"]');
    assert.equal(await message.inputValue(), 'Fix the server error in the attached triage data.');
    await message.fill(`edit:${JSON.stringify({ path: 'fixed.txt', content: 'fixed\n' })}`);
    await tab.locator('button.send').click();
    const status = tab.locator('.changes .verify-status:not(.settling)');
    await status.waitFor();
    assert.match(await status.textContent(), /No new runtime errors/);
    assert.equal(await row.count(), 0);

    await tab.reload();
    await status.waitFor();
    await waitUntil(async () => /No new runtime errors/.test(await status.textContent()));
    await tab.waitForTimeout(1200); // past the time a card needs to settle
    assert.match(await status.textContent(), /No new runtime errors/);
    assert.equal(await tab.locator('.triage').isVisible(), false);
    assert.equal(await tab.locator('.fab-badge').isVisible(), false);
  });

  test('a Vite app in a frame, such as a preview pane, keeps its widget', async (t) => {
    const root = path.join(tmp, 'vite');
    mkdirSync(root);
    writeFileSync(path.join(root, 'index.html'), page('<h1>Vite</h1>'));
    const fake = { label: 'Fake', command: process.execPath, args: [path.join(import.meta.dirname, '../fake-agent.js')] };
    const saved = process.env.SCREENSQUIRE;
    process.env.SCREENSQUIRE = '1';
    const vite = await createServer({ configFile: false, root, logLevel: 'error', server: { host: '127.0.0.1', port: 0 }, plugins: [screensquire({ agent: 'fake', agents: { fake } })] });
    t.after(async () => {
      await vite.close();
      if (saved === undefined) delete process.env.SCREENSQUIRE;
      else process.env.SCREENSQUIRE = saved;
    });
    await vite.listen();
    const tab = await open(t, `http://127.0.0.1:${app.address().port}/landed`);
    await tab.evaluate((src) => document.body.append(Object.assign(document.createElement('iframe'), { src })), vite.resolvedUrls.local[0]);
    await tab.frameLocator('iframe').locator('.fab').waitFor();
    assert.equal(await tab.locator('[data-screensquire]').count(), 0);
  });
});
