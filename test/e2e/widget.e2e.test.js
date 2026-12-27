// Drives the real widget in Chromium against a real hub and the fake agent.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { loadConfig } from '../../src/config.js';
import { createHub } from '../../src/hub.js';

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

let tmp;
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
  const fake = { label: 'Fake', command: process.execPath, args: [path.join(import.meta.dirname, '../fake-agent.js')] };
  hub = createHub({
    config: loadConfig(tmp, { agent: 'fake', agents: { fake } }),
    base: '/__screensquire',
    token: TOKEN,
    prefsFile: path.join(tmp, 'prefs/preferences.json'),
    dictationFile: path.join(tmp, 'prefs/dictation.json'),
  });
  server = http.createServer((req, res) => hub.handle(req, res, () => {
    res.writeHead(req.url === '/' ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
    res.end(req.url === '/' ? FIXTURE : '');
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

async function open(t, { init = declineSharing, setup, ...options } = {}) {
  const context = await browser.newContext({ viewport: { width: 1000, height: 760 }, ...options });
  t.after(() => context.close());
  context.setDefaultTimeout(5000);
  const page = await context.newPage();
  await page.addInitScript(init);
  await setup?.(page);
  await page.goto(origin);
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
