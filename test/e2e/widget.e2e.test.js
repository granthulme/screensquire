// Drives the real widget in Chromium against a real hub and the fake agent.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import WebSocket from 'ws';
import { loadConfig } from '../../src/config.js';
import { createHub } from '../../src/hub.js';
import { DEFAULT_PREFS } from '../../widget/prefs.js';

const skip = process.env.SCREENSQUIRE_E2E_SKIP === '1' && 'SCREENSQUIRE_E2E_SKIP=1';
const TOKEN = 'e2e-test-token';
const GREEN = [18, 180, 90];
const SECRETS = ['SuperSecretPass!99', 'InitSecret!88', 'LeakValText!77'];

const FIXTURE = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Fixture</title>
<style>
  body{margin:0;background:#fff;font:16px sans-serif}
  #box{position:absolute;left:40px;top:100px;width:300px;height:140px;background:#dde}
  #target{position:absolute;left:60px;top:40px;width:120px;height:48px;padding:0;border:0;background:rgb(18,180,90)}
  #off{position:absolute;left:400px;top:100px;width:120px;height:40px}
  #frame{position:absolute;left:400px;top:180px;width:160px;height:90px;border:0;background:#eee}
  #card{position:absolute;left:40px;top:300px;width:220px;height:90px;display:block;background:#eed}
  #login{position:absolute;left:400px;top:320px;display:flex;gap:12px;align-items:center}
</style>
<body>
<script>
  window.__captureTargets = [];
  window.__hits = { pointerup: 0, mouseup: 0, click: 0 };
  window.addEventListener('click', (e) => window.__captureTargets.push(e.target), true);
</script>
<section id="box" aria-label="Buy box"><button id="target" aria-label="Buy"></button></section>
<button id="off" disabled>Sold out</button>
<iframe id="frame" srcdoc="<p>Inside</p>"></iframe>
<demo-card id="card"></demo-card>
<div id="login"><label>Password</label><input type="password" name="password" autocomplete="current-password" aria-valuetext="LeakValText!77" aria-label="Password"><button type="button">Show</button></div>
<script>
  for (const type of Object.keys(window.__hits)) document.querySelector('#target').addEventListener(type, () => window.__hits[type]++);
  customElements.define('demo-card', class extends HTMLElement {
    connectedCallback() {
      const inner = document.createElement('button');
      inner.textContent = 'Nested';
      inner.style.cssText = 'margin:20px;width:100px;height:40px';
      this.attachShadow({ mode: 'open' }).append(inner);
    }
  });
  // What React leaves on the page for <PasswordInput value={...}>.
  const owner = { type: function PasswordInput() {}, stateNode: null, return: null, child: null, sibling: null, memoizedProps: { value: 'SuperSecretPass!99', defaultValue: 'InitSecret!88', label: 'Password' } };
  let last = null;
  for (const el of document.querySelector('#login').children) {
    const fiber = { type: el.localName, stateNode: el, return: owner, child: null, sibling: null, memoizedProps: {} };
    if (last) last.sibling = fiber;
    else owner.child = fiber;
    last = el.__reactFiber$e2e = fiber;
  }
</script>
<script type="module" src="/__screensquire/widget.js"></script>
</body></html>`;
// No doctype: the page's clientHeight is then that of the whole document.
const QUIRKS = `<html><title>Quirks</title><body style="margin:0"><div style="height:3000px">Tall</div>
<script type="module" src="/__screensquire/widget.js"></script></body></html>`;
const PAGES = { '/': FIXTURE, '/quirks': QUIRKS };

let tmp;
let prefsFile;
let hub;
let server;
let origin;
let browser;

before(async () => {
  if (skip) return;
  try {
    browser = await chromium.launch();
  } catch (err) {
    if (!/Executable doesn't exist/.test(err.message)) throw err;
    throw new Error('Chromium is not installed. Run: pnpm exec playwright install chromium (or set SCREENSQUIRE_E2E_SKIP=1 to skip).');
  }
  tmp = mkdtempSync(path.join(tmpdir(), 'screensquire-e2e-'));
  prefsFile = path.join(tmp, 'prefs/preferences.json');
  const fake = { label: 'Fake', command: process.execPath, args: [path.join(import.meta.dirname, '../fake-agent.js')] };
  hub = createHub({
    config: loadConfig(tmp, { agent: 'fake', agents: { fake } }),
    base: '/__screensquire',
    token: TOKEN,
    prefsFile,
    dictationFile: path.join(tmp, 'prefs/dictation.json'),
  });
  server = http.createServer((req, res) => hub.handle(req, res, () => {
    res.writeHead(PAGES[req.url] ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PAGES[req.url] ?? '');
  }));
  server.on('upgrade', (req, socket, head) => hub.upgrade(req, socket, head) || socket.destroy());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await browser?.close();
  hub?.close();
  server?.closeAllConnections();
  await new Promise((r) => (server ? server.close(r) : r()));
  if (tmp) rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// ---------- helpers ----------
const declineSharing = () => {
  navigator.mediaDevices.getDisplayMedia = () => Promise.reject(new DOMException('Declined', 'NotAllowedError'));
};
// A shared monitor that shows only magenta.
const shareMonitor = () => {
  const screen = document.createElement('canvas');
  screen.width = 640;
  screen.height = 400;
  const paint = () => {
    const ctx = screen.getContext('2d');
    ctx.fillStyle = '#ff00ff';
    ctx.fillRect(0, 0, screen.width, screen.height);
  };
  window.__monitorGrabCount = 0;
  navigator.mediaDevices.getDisplayMedia = async () => {
    paint();
    const stream = screen.captureStream(5);
    stream.getVideoTracks()[0].getSettings = () => ({ displaySurface: 'monitor' });
    return stream;
  };
  window.ImageCapture = class {
    grabFrame() {
      window.__monitorGrabCount++;
      return createImageBitmap(screen);
    }
  };
};

async function open(t, { init = declineSharing, setup, from = browser, at = '/', ...options } = {}) {
  const context = await from.newContext({ viewport: { width: 1000, height: 760 }, ...options });
  t.after(() => context.close());
  context.setDefaultTimeout(5000);
  const page = await context.newPage();
  await page.addInitScript(init);
  await setup?.(page);
  await page.goto(origin + at);
  await page.locator('.fab').click();
  await page.locator('button.send[aria-label=Send]:not(:disabled)').waitFor();
  return page;
}

const shield = (page) => page.locator('.el-picker-shield');
const middle = async (locator) => {
  const b = await locator.boundingBox();
  return [b.x + b.width / 2, b.y + b.height / 2];
};
async function startPick(page) {
  await page.locator('.bar .tool-btn', { hasText: 'Pick' }).click();
  await shield(page).waitFor();
}
async function pick(page, locator) {
  await startPick(page);
  const at = await middle(locator);
  await page.mouse.move(...at);
  await page.mouse.click(...at);
  await page.locator('.chip').waitFor();
}
const captureDirs = () => {
  try {
    return readdirSync(path.join(tmp, '.screensquire/captures'));
  } catch {
    return [];
  }
};
// Sends the one attachment and returns what the hub saved for it.
async function send(page) {
  const old = new Set(captureDirs());
  await page.locator('button.send').click();
  await page.locator('button.send[aria-label=Send]').waitFor();
  const fresh = captureDirs().filter((d) => !old.has(d));
  assert.equal(fresh.length, 1, 'one capture is saved');
  const file = (name) => path.join(tmp, '.screensquire/captures', fresh[0], name);
  const raw = readFileSync(file('context.json'), 'utf8');
  return { raw, context: JSON.parse(raw), png: readFileSync(file('image-1.png')) };
}
const decode = (page, png) =>
  page.evaluate(async (url) => {
    const img = new Image();
    img.src = url;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    return { width: c.width, height: c.height, center: [...ctx.getImageData(c.width >> 1, c.height >> 1, 1, 1).data].slice(0, 3) };
  }, `data:image/png;base64,${png.toString('base64')}`);
function assertGreenCrop(shot, scale) {
  assert.ok(Math.abs(shot.width - 152 * scale) <= 2 && Math.abs(shot.height - 80 * scale) <= 2, `crop is ${shot.width}x${shot.height}`);
  assert.ok(shot.center.every((v, i) => Math.abs(v - GREEN[i]) <= 4), `center is ${shot.center}`);
}

// Preferences are shared by all tests, so those that change the layout start and end without any.
function resetPrefs(t) {
  const remove = () => rmSync(prefsFile, { force: true });
  remove();
  t.after(remove);
}
const savedPanel = () => {
  try {
    return JSON.parse(readFileSync(prefsFile, 'utf8')).panel;
  } catch {
    return null; // nothing saved, or being written
  }
};
async function eventually(check, what) {
  const end = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() > end) assert.fail(`Timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
const panelBox = (page) => page.locator('.panel').evaluate((el) => {
  const { left, top, right, bottom, width, height } = el.getBoundingClientRect();
  return { left, top, right, bottom, width, height };
});
function assertNear(actual, expected, what, slack = 2) {
  assert.ok(Math.abs(actual - expected) <= slack, `${what}: ${actual}, expected ${expected}`);
}
// Presses the mouse on the middle of a handle and moves it, without letting go.
async function grabHandle(page, name, dx, dy = 0) {
  const [x, y] = await middle(page.locator(name));
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 4 });
}
async function dragHandle(page, name, dx, dy) {
  await grabHandle(page, name, dx, dy);
  await page.mouse.up();
}
const openSettings = (page) => page.getByRole('button', { name: 'Settings', exact: true }).click();
const closeSettings = (page) => page.locator('.sheet').getByRole('button', { name: 'Close', exact: true }).click();
const settingsButton = (page, name) => page.locator('.settings').getByRole('button', { name, exact: true });
const chatInert = (page) => page.locator('.chat').evaluate((el) => el.inert);
// Another tab that saves preferences.
async function saveElsewhere(prefs) {
  const ws = new WebSocket(`${origin.replace('http', 'ws')}/__screensquire/ws`);
  await new Promise((resolve, reject) => {
    ws.on('error', reject);
    ws.on('open', () => ws.send(JSON.stringify({ t: 'hello', token: TOKEN })));
    ws.on('message', (data) => {
      const m = JSON.parse(data);
      if (m.t === 'chat') ws.send(JSON.stringify({ t: 'prefs', prefs }));
      if (m.t === 'prefs') resolve();
    });
  });
  ws.close();
}
const assertUntouched = async (page) => assert.deepEqual(await page.evaluate(() => window.__hits), { pointerup: 0, mouseup: 0, click: 0 });

// ---------- tests ----------
test('the widget mounts in a shadow root, connects, switches theme and lists the pick shortcut', { skip }, async (t) => {
  const page = await open(t);
  assert.equal(await page.evaluate(() => Boolean(document.querySelector('[data-screensquire]').shadowRoot.querySelector('.fab'))), true);
  assert.equal(await page.locator('.panel').isVisible(), true);
  await page.locator('select[aria-label=Agent]').waitFor();
  assert.equal(await page.locator('select[aria-label=Agent]').inputValue(), 'fake');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  for (const theme of ['Dark', 'Light']) {
    await page.getByRole('button', { name: `${theme} theme` }).click();
    await page.locator(`.root[data-theme=${theme.toLowerCase()}]`).waitFor({ state: 'attached' }); // it has no size of its own
  }
  await page.locator('.settings .set', { hasText: 'Pick element' }).waitFor();
  await page.locator('.settings').getByRole('button', { name: 'Pick element' }).waitFor();
  await page.locator('.sheet').getByRole('button', { name: 'Close', exact: true }).click();
  const bar = await page.locator('.bar').evaluate((el) => ({ extra: el.scrollWidth - el.clientWidth, rows: new Set([...el.children].map((b) => b.offsetTop + b.offsetHeight / 2)).size }));
  assert.deepEqual(bar, { extra: 0, rows: 1 }, 'the toolbar fits the panel in one row');
});

test('picking shields the app, works from the keyboard and reaches disabled, framed and shadow elements', { skip }, async (t) => {
  const page = await open(t);
  const target = page.locator('#target');
  const badge = page.locator('.el-picker-badge');

  // Other shortcuts do nothing while picking, and Cancel can be reached and used from the keyboard.
  await startPick(page);
  await page.keyboard.press('Alt+Shift+K');
  assert.equal(await page.locator('.panel').isVisible(), false);
  assert.equal(await shield(page).isVisible(), true);
  await page.keyboard.press('Tab');
  await page.waitForFunction(() => document.querySelector('[data-screensquire]').shadowRoot.activeElement?.textContent === 'Cancel');
  await page.keyboard.press('Enter');
  await shield(page).waitFor({ state: 'detached' });
  assert.equal(await page.locator('.panel').isVisible(), true);
  assert.equal(await page.locator('.chip').count(), 0);

  await startPick(page);
  await page.evaluate(() => (window.__captureTargets.length = 0));
  const at = await middle(target);
  await page.mouse.move(...at);
  await badge.filter({ hasText: '#target' }).waitFor();
  await page.keyboard.press('ArrowUp');
  await badge.filter({ hasText: '#box' }).waitFor();
  await page.keyboard.press('ArrowDown');
  await badge.filter({ hasText: '#target' }).waitFor();
  await page.mouse.click(...at);
  await page.locator('.chip').waitFor();
  await assertUntouched(page);
  const targets = await page.evaluate(() => window.__captureTargets.map((el) => el instanceof Element && el.matches('[data-screensquire]')));
  assert.ok(targets.length > 0 && targets.every(Boolean), `click targets: ${targets}`);
  const { context } = await send(page);
  assert.equal(context.pickedElement.selector, '#target');
  assert.deepEqual(context.pickedElement.box, [100, 140, 120, 48]);
  assert.deepEqual(context.actions, []);

  await pick(page, page.locator('#off'));
  assert.equal((await send(page)).context.pickedElement.selector, '#off');
  await pick(page, page.locator('#frame'));
  assert.equal((await send(page)).context.pickedElement.tag, 'iframe');

  // Into an open shadow root, up to its host and back down.
  await startPick(page);
  const inner = await middle(page.locator('#card button'));
  await page.mouse.move(...inner);
  await badge.filter({ hasText: '#card > button' }).waitFor();
  await page.keyboard.press('ArrowUp');
  await badge.filter({ hasText: /^#card$/ }).waitFor();
  await page.keyboard.press('ArrowDown');
  await badge.filter({ hasText: '#card > button' }).waitFor();
  await page.mouse.click(...inner);
  await page.locator('.chip').waitFor();
  assert.equal((await send(page)).context.pickedElement.selector, '#card > button');

  // A native modal dialog lies above any shield.
  await page.evaluate(() => {
    const dialog = document.createElement('dialog');
    document.body.append(dialog);
    dialog.showModal();
  });
  await page.keyboard.press('Alt+Shift+E');
  await page.locator('.error', { hasText: 'A native modal dialog is open' }).waitFor();
  assert.equal(await shield(page).count(), 0);
});

test('a touch pick attaches the element without touching the app', { skip }, async (t) => {
  const page = await open(t, { hasTouch: true });
  await startPick(page);
  await page.touchscreen.tap(...(await middle(page.locator('#target'))));
  await page.locator('.chip').waitFor();
  await assertUntouched(page);
  assert.equal((await send(page)).context.pickedElement.selector, '#target');
});

for (const scale of [1, 2]) {
  test(`the crop is pixel-accurate at ${scale}x`, { skip }, async (t) => {
    const page = await open(t, { deviceScaleFactor: scale });
    await pick(page, page.locator('#target'));
    const { png, context } = await send(page);
    assertGreenCrop(await decode(page, png), scale);
    assert.deepEqual(context.region, { x: 84, y: 124, width: 152, height: 80 });
  });
}

test('a shared monitor is not cropped: the page is drawn instead', { skip }, async (t) => {
  const page = await open(t, { init: shareMonitor });
  await pick(page, page.locator('#target'));
  assert.equal(await page.evaluate(() => window.__monitorGrabCount), 1);
  assertGreenCrop(await decode(page, (await send(page)).png), 1);
});

test('a layout shift while the page is drawn is retried without reading the monitor again', { skip }, async (t) => {
  let shifts = 0;
  const page = await open(t, {
    init: shareMonitor,
    setup: (p) => p.route('**/__screensquire/modern-screenshot.js', async (route) => {
      if (!shifts++) await p.evaluate(() => (document.querySelector('#target').style.top = '80px'));
      await route.continue();
    }),
  });
  await pick(page, page.locator('#target'));
  assert.equal(shifts, 1);
  assert.equal(await page.evaluate(() => window.__monitorGrabCount), 1);
  const { png, context } = await send(page);
  assertGreenCrop(await decode(page, png), 1);
  assert.deepEqual(context.pickedElement.box, [100, 180, 120, 48]);
});

test('no part of a password component leaks its value, masked or revealed', { skip }, async (t) => {
  const page = await open(t);
  const check = async (selector) => {
    await pick(page, page.locator(selector));
    const { raw, context } = await send(page);
    for (const secret of SECRETS) assert.equal(raw.includes(secret), false, `${selector} leaks ${secret}`);
    assert.deepEqual(context.pickedElement.components, ['PasswordInput']);
    assert.deepEqual(context.pickedElement.props, { value: '[redacted]', defaultValue: '[redacted]', label: 'Password' });
    assert.ok(context.elements.some((e) => e.components?.includes('PasswordInput')));
    return context.pickedElement;
  };
  assert.deepEqual((await check('#login input')).attributes, { type: 'password', name: 'password', 'aria-label': 'Password' });
  assert.equal((await check('#login label')).text, 'Password');
  assert.deepEqual((await check('#login button')).attributes, { type: 'button' });
  await page.evaluate(() => {
    const field = document.querySelector('#login input');
    field.type = 'text';
    field.removeAttribute('autocomplete');
  });
  assert.equal((await check('#login input')).attributes.type, 'text');
});

test('annotations are drawn, counted, cleared without loss and announced to the agent', { skip }, async (t) => {
  const prompts = [];
  const page = await open(t, {
    setup: (p) => p.on('websocket', (ws) => ws.on('framesent', ({ payload }) => {
      const m = JSON.parse(String(payload));
      if (m.t === 'prompt') prompts.push(m);
    })),
  });
  const knownPng = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 400;
    c.height = 300;
    const ctx = c.getContext('2d');
    ctx.fillStyle = 'rgb(240, 240, 240)';
    ctx.fillRect(0, 0, 400, 300);
    return c.toDataURL('image/png');
  });
  const inject = async () => {
    const res = await fetch(`${origin}/__screensquire/api/capture`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ app: 'e2e', image: knownPng }) });
    assert.equal(res.status, 200);
    await page.locator('.chip').waitFor();
  };
  const editor = page.locator('.annotate');
  const canvas = editor.locator('canvas');
  const press = (name) => editor.getByRole('button', { name, exact: true }).click();
  const annotate = async () => {
    await page.locator('.chip').getByRole('button', { name: 'Annotate screenshot' }).click();
    await editor.waitFor();
  };
  const drag = async (from, to) => {
    const b = await canvas.boundingBox();
    const at = ([x, y]) => [b.x + b.width * x, b.y + b.height * y];
    await page.mouse.move(...at(from));
    await page.mouse.down();
    await page.mouse.move(...at(to), { steps: 5 });
    await page.mouse.up();
  };
  const finish = async () => {
    await press('Done');
    await editor.waitFor({ state: 'detached' });
  };
  const previewed = async () => {
    await page.locator('.chip > button').first().click();
    const data = JSON.parse(await page.locator('.sheet pre').textContent());
    await page.locator('.sheet').getByRole('button', { name: 'Close' }).click();
    return data;
  };
  const edgePixel = () => canvas.evaluate((c) => [...c.getContext('2d').getImageData(c.width * 0.2, c.height * 0.4, 1, 1).data].slice(0, 3)); // on the box's left side

  await inject();
  await annotate();
  await drag([0.2, 0.2], [0.6, 0.6]);
  await press('Arrow');
  await drag([0.9, 0.9], [0.7, 0.7]);
  await press('Undo');
  await finish();
  assert.deepEqual((await previewed()).annotations, { count: 1, tools: { box: 1 } });
  assert.equal(await page.locator('.chip .marked').textContent(), 'Annotated');

  await annotate();
  assert.deepEqual(await edgePixel(), [255, 59, 107]);
  await press('Clear');
  assert.deepEqual(await edgePixel(), [240, 240, 240]);
  await finish();
  assert.equal('annotations' in (await previewed()), false);
  const cleared = await send(page);
  assert.equal(prompts.at(-1).captures[0].images[0], knownPng);
  assert.deepEqual(Object.keys(prompts.at(-1).captures[0]).sort(), ['context', 'images', 'kind', 'thumb']);
  assert.equal('annotations' in cleared.context, false);

  await inject();
  await annotate();
  await drag([0.2, 0.2], [0.6, 0.6]);
  await press('Arrow');
  await drag([0.9, 0.9], [0.7, 0.7]);
  await finish();
  const marked = await send(page);
  assert.notEqual(prompts.at(-1).captures[0].images[0], knownPng);
  assert.notEqual(marked.png.toString('base64'), knownPng.split(',')[1]);
  assert.deepEqual(marked.context.annotations, { count: 2, tools: { box: 1, arrow: 1 } });
  await page.locator('.agent', { hasText: 'Annotations: The user drew 1 box and 1 arrow on this image' }).waitFor();
});

test('the floating panel is resized by dragging, survives a reload, a cancelled drag and other tabs', { skip }, async (t) => {
  resetPrefs(t);
  const page = await open(t, { viewport: { width: 1280, height: 800 } });
  const start = await panelBox(page);
  assert.deepEqual([start.width, start.height, start.right, start.bottom], [390, 600, 1264, 784]);

  // The size in Settings follows the drag, in the same sheet.
  await openSettings(page);
  const size = page.locator('[data-panel-size]');
  assert.equal(await size.textContent(), '390 × 600 px');
  assert.equal(await settingsButton(page, 'Reset size').isDisabled(), true);
  await page.locator('.settings .set', { hasText: 'Hub' }).waitFor(); // the diagnostics have arrived, which redraws the sheet
  const heading = await page.locator('.settings h3').first().elementHandle();
  await grabHandle(page, '.ss-resize-x', -50);
  assert.equal(await size.textContent(), '440 × 600 px');
  assert.equal(await heading.evaluate((el) => el.isConnected), true, 'Settings is not redrawn');
  assert.equal(savedPanel(), null, 'nothing is saved during the drag');
  await page.mouse.up();
  await closeSettings(page);

  await dragHandle(page, '.ss-resize-x', -60);
  await dragHandle(page, '.ss-resize-y', 0, -70);
  const resized = await panelBox(page);
  assertNear(resized.width, 500, 'width');
  assertNear(resized.height, 670, 'height');
  await eventually(() => savedPanel()?.width === 500 && savedPanel()?.height === 670, 'the size is saved');
  await page.reload();
  await page.locator('.panel').waitFor();
  await page.locator('button.send[aria-label=Send]:not(:disabled)').waitFor();
  assert.deepEqual(await panelBox(page), resized);

  // Preferences from elsewhere do not move the panel during a drag, and a cancelled drag leaves no trace.
  await page.evaluate(() => addEventListener('pointerdown', (e) => (window.__pointerId = e.pointerId), true));
  await grabHandle(page, '.ss-resize-x', -80);
  assertNear((await panelBox(page)).width, 580, 'preview');
  await saveElsewhere({ ...DEFAULT_PREFS, theme: 'light', panel: { ...DEFAULT_PREFS.panel, width: 500, height: 670 } });
  await page.locator('.root[data-theme=light]').waitFor({ state: 'attached' });
  assertNear((await panelBox(page)).width, 580, 'preview after a broadcast');
  await page.locator('.ss-resize-x').dispatchEvent('pointercancel', { pointerId: await page.evaluate(() => window.__pointerId) });
  assertNear((await panelBox(page)).width, 500, 'width after the cancel');
  assert.equal(await page.locator('.panel.resizing').count(), 0);
  await page.mouse.up();
  assert.equal(savedPanel().width, 500);

  await page.locator('.ss-resize-xy').dblclick();
  const reset = await panelBox(page);
  assert.deepEqual([reset.width, reset.height], [390, 600]);
  await eventually(() => savedPanel()?.width === 390 && savedPanel()?.height === 600, 'the reset is saved');
  await dragHandle(page, '.ss-resize-xy', -30, -20);
  const corner = await panelBox(page);
  assert.deepEqual([corner.width, corner.height], [420, 620]);

  const quirks = await open(t, { at: '/quirks', viewport: { width: 1000, height: 500 } });
  assert.equal(await quirks.evaluate(() => document.compatMode), 'BackCompat');
  const low = await panelBox(quirks);
  assert.ok(low.top >= 0 && low.bottom <= 500, JSON.stringify(low));
});

test('the panel docks to either side, with a width of its own and clear of scrollbars', { skip }, async (t) => {
  resetPrefs(t);
  const page = await open(t, { viewport: { width: 1280, height: 800 } });
  await page.getByRole('button', { name: 'Dock panel to right side' }).click();
  assert.deepEqual(await panelBox(page), { left: 840, top: 0, right: 1280, bottom: 800, width: 440, height: 800 });
  assert.equal(await page.locator('.panel').evaluate((el) => getComputedStyle(el).borderRadius), '0px');
  assert.equal(await page.locator('.ss-resize-x').isVisible(), true);
  assert.equal(await page.locator('.ss-resize-y').isVisible(), false);
  assert.equal(await page.locator('.ss-resize-xy').isVisible(), false);
  assert.ok(!(await page.evaluate(() => document.body.getAttribute('style'))));

  await dragHandle(page, '.ss-resize-x', -80);
  assertNear((await panelBox(page)).width, 520, 'docked width');
  await eventually(() => savedPanel()?.dockWidth === 520, 'the docked width is saved');
  assert.equal(savedPanel().width, 390);

  await openSettings(page);
  await settingsButton(page, 'Reset size').click();
  assert.equal((await panelBox(page)).width, 440);
  await eventually(() => savedPanel()?.dockWidth === 440, 'the reset is saved');
  assert.equal(savedPanel().mode, 'dock-right');
  await dragHandle(page, '.ss-resize-x', -60);
  await settingsButton(page, 'Dock left').click();
  assert.deepEqual(await panelBox(page), { left: 0, top: 0, right: 500, bottom: 800, width: 500, height: 800 });
  await closeSettings(page);

  // The handle leaves every pixel of the log to the log, also the outermost one of its scrollbar.
  const hits = await page.locator('.log').evaluate((log) => {
    const r = log.getBoundingClientRect();
    const at = (x) => log.getRootNode().elementFromPoint(x, r.top + r.height / 2).className;
    return { last: at(Math.floor(r.right) - 1), scrollbar: at(Math.floor(r.right) - 8), beyond: at(r.right + 4) };
  });
  assert.notEqual(hits.last, 'ss-resize-x');
  assert.notEqual(hits.scrollbar, 'ss-resize-x');
  assert.equal(hits.beyond, 'ss-resize-x');

  await openSettings(page);
  await settingsButton(page, 'Reset to defaults').click();
  const floating = await panelBox(page);
  assert.deepEqual([floating.width, floating.height, floating.right], [390, 600, 1264]);
  await closeSettings(page);

  await page.setViewportSize({ width: 420, height: 700 });
  await page.getByRole('button', { name: 'Dock panel to right side' }).click();
  const full = await panelBox(page);
  assert.deepEqual([full.left, full.right, full.height], [0, 420, 700]);
  assert.equal(await page.locator('.ss-resize-x').isVisible(), false);
});

test('a docked panel in a narrow window stays beside a classic scrollbar', { skip }, async (t) => {
  resetPrefs(t);
  const classic = await chromium.launch({ ignoreDefaultArgs: ['--hide-scrollbars'] });
  t.after(() => classic.close());
  const page = await open(t, { from: classic, viewport: { width: 420, height: 700 } });
  await page.addStyleTag({ content: 'html{overflow-y:scroll}html::-webkit-scrollbar{width:15px}body{min-height:2000px}' });
  await page.evaluate(() => dispatchEvent(new Event('resize')));
  assert.deepEqual(await page.evaluate(() => [document.documentElement.clientWidth, innerWidth]), [405, 420]);
  await page.getByRole('button', { name: 'Dock panel to right side' }).click();
  const box = await panelBox(page);
  assert.deepEqual([box.left, box.width], [0, 405]);
});

test('the panel is resized from the keyboard and stays usable at its smallest', { skip }, async (t) => {
  resetPrefs(t);
  // The hub answers every save with the saved preferences.
  const saves = { sent: 0, answered: 0 };
  const count = (key) => ({ payload }) => JSON.parse(String(payload)).t === 'prefs' && saves[key]++;
  const page = await open(t, {
    viewport: { width: 1280, height: 800 },
    setup: (p) => p.on('websocket', (ws) => ws.on('framesent', count('sent')).on('framereceived', count('answered'))),
  });
  const press = async (key) => {
    const before = saves.sent;
    await page.keyboard.press(key);
    await eventually(() => saves.sent > before && saves.answered === saves.sent, `${key} is saved`);
    assert.equal(saves.sent, before + 1, `${key} is saved once`);
  };
  const edge = page.getByRole('separator', { name: 'Resize panel width' });
  const expectWidth = async (width) => {
    assert.equal((await panelBox(page)).width, width);
    assert.equal(await edge.getAttribute('aria-valuenow'), String(width));
  };
  await edge.focus();
  await press('ArrowLeft');
  await expectWidth(410);
  assert.equal(savedPanel().width, 410);
  await press('Shift+ArrowLeft');
  await expectWidth(450);
  await press('Home');
  await expectWidth(390);
  assert.equal(savedPanel().width, 390);

  // Without a keyup the size is saved once the keys rest.
  await page.keyboard.down('ArrowLeft');
  await expectWidth(410);
  await eventually(() => savedPanel()?.width === 410, 'the held key is saved');
  await page.keyboard.up('ArrowLeft');

  const top = page.getByRole('separator', { name: 'Resize panel height' });
  await top.focus();
  await press('ArrowUp');
  assert.equal((await panelBox(page)).height, 620);
  assert.equal(await top.getAttribute('aria-valuenow'), '620');

  await edge.focus();
  await press('Shift+ArrowRight');
  await press('Shift+ArrowRight'); // stops at the smallest width
  await expectWidth(360);
  for (const name of ['.panel-body', '.bar', '.chat > header']) {
    assert.ok(await page.locator(name).evaluate((el) => el.scrollWidth <= el.clientWidth), `${name} does not overflow`);
  }
  const panel = await panelBox(page);
  const sendBox = await page.locator('button.send').boundingBox();
  assert.ok(sendBox.x >= panel.left && sendBox.x + sendBox.width <= panel.right && sendBox.y + sendBox.height <= panel.bottom, 'Send is inside the panel');
  const widths = await page.locator('.picks select').evaluateAll((all) => all.map((el) => el.getBoundingClientRect().width));
  assert.ok(widths.length > 0 && widths.every((w) => w >= 40), `selects are ${widths}`);
});

test('the chat history stays inside the window, and beside the chat on the side away from the edge', { skip }, async (t) => {
  resetPrefs(t);
  const page = await open(t, { viewport: { width: 900, height: 760 } });
  await page.getByRole('button', { name: 'Dock panel to right side' }).click();
  await dragHandle(page, '.ss-resize-x', -200);
  assert.equal((await panelBox(page)).width, 640);
  await page.getByRole('button', { name: 'Open chat history' }).click();
  await page.locator('.panel.hist-overlay .hist.open').waitFor();
  const over = await panelBox(page);
  assert.ok(over.left >= 0 && over.right <= 900, JSON.stringify(over));
  assert.equal(await chatInert(page), true);
  for (const name of ['.hist', '.hist > div']) assertNear((await page.locator(name).boundingBox()).width, over.width - 1, name, 1);
  const close = page.locator('.hist').getByRole('button', { name: 'Close chat history' });
  assert.equal(await close.isVisible(), true);
  await close.click();
  assert.equal(await page.locator('.hist.open').count(), 0);
  assert.equal(await chatInert(page), false);

  // Docked right while the button is on the left.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.locator('.chat > header').getByRole('button', { name: 'Close', exact: true }).click();
  await page.locator('.fab').press('ArrowLeft');
  assert.equal(await page.locator('.root').getAttribute('data-x'), 'left');
  await page.locator('.fab').click();
  await openSettings(page);
  await settingsButton(page, 'Dock left').click();
  await settingsButton(page, 'Dock right').click();
  await closeSettings(page);
  assert.equal(await page.locator('.root').getAttribute('data-side'), 'right');
  await page.getByRole('button', { name: 'Open chat history' }).click();
  await eventually(async () => (await page.locator('.hist').boundingBox()).width === 270, 'the list slides open');
  const panel = await panelBox(page);
  const [list, chat, handle] = await Promise.all(['.hist', '.chat', '.ss-resize-x'].map((name) => page.locator(name).boundingBox()));
  assert.ok(panel.left >= 0 && panel.right === 1280, JSON.stringify(panel));
  assertNear(list.x + list.width, chat.x, 'the list ends where the chat starts', 1);
  assertNear(handle.x + handle.width, panel.left + 1, 'the handle ends with the left border', 0);
  assert.equal(await chatInert(page), false);
  const look = await page.locator('.panel').evaluate((el) => {
    const inner = getComputedStyle(el.querySelector('.hist > div'));
    return [inner.borderRightWidth, inner.borderLeftWidth, getComputedStyle(el.querySelector('.side svg')).transform];
  });
  assert.deepEqual(look, ['1px', '0px', 'none']);
});

test('an element is picked and captured while the panel is docked', { skip }, async (t) => {
  resetPrefs(t);
  const page = await open(t);
  await page.getByRole('button', { name: 'Dock panel to right side' }).click();
  await pick(page, page.locator('#target'));
  assertGreenCrop(await decode(page, (await send(page)).png), 1);
  assert.equal(await page.locator('.panel').isVisible(), true);
  assert.equal(await page.locator('.root').getAttribute('data-dock'), 'dock-right');
  const box = await panelBox(page);
  assert.deepEqual([box.top, box.right, box.height], [0, 1000, 760]);
});

test('the companion page has no layout controls and survives a resize with Settings open', { skip }, async (t) => {
  resetPrefs(t);
  const context = await browser.newContext({ viewport: { width: 1000, height: 760 } });
  t.after(() => context.close());
  context.setDefaultTimeout(5000);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto(`${origin}/__screensquire/`);
  await page.locator('button.send[aria-label=Send]:not(:disabled)').waitFor();
  assert.equal(await page.locator('.root.full').count(), 1);
  const dock = page.locator('button[title^="Dock panel"]');
  assert.equal(await dock.count(), 1);
  assert.equal(await dock.isVisible(), false);
  for (const axis of ['x', 'y', 'xy']) assert.equal(await page.locator(`.ss-resize-${axis}`).isVisible(), false, axis);
  await openSettings(page);
  await page.setViewportSize({ width: 600, height: 500 });
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  assert.equal(await page.getByRole('group', { name: 'Theme' }).count(), 1);
  assert.equal(await page.getByRole('group', { name: 'Panel layout' }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Reset size' }).count(), 0);
  assert.deepEqual(errors, []);
});
