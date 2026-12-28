import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import WebSocket from 'ws';
import { loadConfig } from '../src/config.js';
import { startHub } from '../src/hub.js';
import { applyAxisResize, effectiveDimensions, resetAxisSize } from '../widget/layout.js';
import { DEFAULT_PREFS, cleanPrefs } from '../widget/prefs.js';

const DEFAULTS = { mode: 'floating', width: 390, height: 600, dockWidth: 440 };
const panel = (change) => ({ ...DEFAULTS, ...change });
const cleaned = (value) => cleanPrefs({ panel: value }).panel;
function assertSubset(actual, expected) {
  for (const [k, v] of Object.entries(expected)) assert.equal(actual[k], v, k);
}

test('panel preferences are filled, validated and clamped', () => {
  assert.deepEqual(DEFAULT_PREFS.panel, DEFAULTS);
  assert.deepEqual(cleanPrefs().panel, DEFAULTS);
  assert.deepEqual(cleanPrefs({ theme: 'dark' }).panel, DEFAULTS);
  assert.notEqual(cleanPrefs().panel, DEFAULT_PREFS.panel, 'the defaults are copied');
  for (const mode of ['floating', 'dock-left', 'dock-right']) {
    const saved = { mode, width: 500, height: 700, dockWidth: 520 };
    assert.deepEqual(cleaned(saved), saved);
  }
  for (const bad of [null, 'dock-left', 7, true, [], ['dock-left']]) assert.deepEqual(cleaned(bad), DEFAULTS);
  for (const mode of ['left', '', 'toString', '__proto__', 1, null, ['dock-left'], {}]) assert.equal(cleaned({ mode }).mode, 'floating');
  for (const bad of [NaN, Infinity, -Infinity, '500', true, null, {}]) assert.deepEqual(cleaned({ width: bad, height: bad, dockWidth: bad }), DEFAULTS);
  assert.deepEqual(cleaned({ width: 1, height: 1, dockWidth: 1 }), panel({ width: 360, height: 360, dockWidth: 360 }));
  assert.deepEqual(cleaned({ width: 9999, height: 9999, dockWidth: 9999 }), panel({ width: 720, height: 1000, dockWidth: 720 }));
  assert.deepEqual(cleaned({ width: 400.4, height: 500.5, dockWidth: 450.6 }), panel({ width: 400, height: 501, dockWidth: 451 }));
});

test('the shown size fits a wide, narrow, short and medium window', () => {
  const wide = { vw: 1440, vh: 900 };
  assert.deepEqual(effectiveDimensions(panel({ width: 500, height: 700 }), wide), {
    width: 500, height: 700, minW: 360, maxW: 720, minH: 360, maxH: 868, gap: 16, borderX: 2, histOverlay: false, narrow: false, docked: false,
  });
  for (const mode of ['dock-left', 'dock-right']) {
    assertSubset(effectiveDimensions(panel({ mode, dockWidth: 520 }), wide), { width: 520, height: 900, borderX: 1, histOverlay: false, docked: true });
  }

  const narrow = { vw: 420, vh: 700 };
  assertSubset(effectiveDimensions(DEFAULTS, narrow), { gap: 8, width: 390, height: 490, borderX: 2, narrow: true, histOverlay: true });
  assertSubset(effectiveDimensions(panel({ mode: 'dock-right' }), narrow), { width: 420, height: 700, borderX: 0, narrow: true, histOverlay: true });

  const short = effectiveDimensions(DEFAULTS, { vw: 1280, vh: 350 });
  assertSubset(short, { minH: 318, height: 318, maxH: 318 });
  assert.deepEqual(applyAxisResize(DEFAULTS, { axis: 'y', startEff: short, width: short.width, height: 200 }), { panel: DEFAULTS, changed: false });

  const medium = { vw: 800, vh: 800 };
  assert.equal(effectiveDimensions(DEFAULTS, medium).histOverlay, false);
  assert.equal(effectiveDimensions(panel({ width: 498 }), medium).histOverlay, false);
  assert.equal(effectiveDimensions(panel({ width: 499 }), medium).histOverlay, true);
});

test('the shown size always lies within its own limits', () => {
  for (const mode of ['floating', 'dock-left', 'dock-right']) {
    for (const size of [360, 720]) {
      for (let vw = 200; vw <= 1600; vw += 40) {
        for (let vh = 150; vh <= 1300; vh += 50) {
          const e = effectiveDimensions({ mode, width: size, height: size, dockWidth: size }, { vw, vh });
          assert.ok(e.minW <= e.width && e.width <= e.maxW && e.minH <= e.height && e.height <= e.maxH, `${mode} ${size} in ${vw}x${vh}: ${JSON.stringify(e)}`);
        }
      }
    }
  }
});

test('a resize changes only the axes that moved', () => {
  const resize = (from, view, change) => {
    const startEff = effectiveDimensions(from, view);
    return applyAxisResize(from, { startEff, width: startEff.width, height: startEff.height, ...change });
  };
  const low = { vw: 1280, vh: 500 };
  const roomy = { vw: 1440, vh: 900 };
  assert.equal(effectiveDimensions(DEFAULTS, low).height, 468);

  assert.deepEqual(resize(DEFAULTS, low, { axis: 'x', width: 470, height: 400 }), { panel: panel({ width: 470 }), changed: true });
  assert.deepEqual(resize(DEFAULTS, low, { axis: 'y', height: 468 }), { panel: DEFAULTS, changed: false });
  assert.deepEqual(resize(DEFAULTS, low, { axis: 'y', height: 900 }), { panel: DEFAULTS, changed: false });
  assert.deepEqual(resize(DEFAULTS, low, { axis: 'xy', width: 470 }), { panel: panel({ width: 470 }), changed: true });
  assert.deepEqual(resize(DEFAULTS, roomy, { axis: 'xy', width: 470, height: 650 }), { panel: panel({ width: 470, height: 650 }), changed: true });
  assert.deepEqual(resize(DEFAULTS, roomy, { axis: 'y', width: 500, height: 650.4 }), { panel: panel({ height: 650 }), changed: true });
  const docked = panel({ mode: 'dock-left' });
  assert.deepEqual(resize(docked, roomy, { axis: 'x', width: 560 }), { panel: { ...docked, dockWidth: 560 }, changed: true });
  assert.deepEqual(resize(docked, roomy, { axis: 'y', height: 400 }), { panel: docked, changed: false });
  assert.deepEqual(DEFAULTS, { mode: 'floating', width: 390, height: 600, dockWidth: 440 }, 'the input is not changed');
});

test('a reset touches only its own axis', () => {
  const custom = { mode: 'floating', width: 500, height: 700, dockWidth: 520 };
  assert.deepEqual(resetAxisSize(custom, 'x'), { ...custom, width: 390 });
  assert.deepEqual(resetAxisSize(custom, 'y'), { ...custom, height: 600 });
  assert.deepEqual(resetAxisSize(custom, 'xy'), { ...custom, width: 390, height: 600 });
  const docked = { ...custom, mode: 'dock-right' };
  assert.deepEqual(resetAxisSize(docked, 'x'), { ...docked, dockWidth: 440 });
});

test('the hub serves the module, and stores and broadcasts the panel preferences', async (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'screensquire-layout-'));
  const file = path.join(cwd, 'prefs/preferences.json');
  const fake = { label: 'Fake', command: process.execPath, args: [path.join(import.meta.dirname, 'fake-agent.js')] };
  const hub = await startHub({ config: loadConfig(cwd, { port: 0, agent: 'fake', agents: { fake } }), token: 'secret', prefsFile: file });
  t.after(async () => {
    await hub.close();
    rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const res = await fetch(`${hub.url}/layout.js`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/javascript/);
  await res.text();

  const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/ws`);
  t.after(() => ws.close());
  const next = (match) => new Promise((resolve) => {
    const look = (data) => {
      const m = JSON.parse(data);
      if (!match(m)) return;
      ws.off('message', look);
      resolve(m);
    };
    ws.on('message', look);
  });
  const ready = next((m) => m.t === 'status' && m.ready);
  ws.on('open', () => ws.send(JSON.stringify({ t: 'hello', token: 'secret' })));
  await ready;
  const save = async (value) => {
    const answer = next((m) => m.t === 'prefs');
    ws.send(JSON.stringify({ t: 'prefs', prefs: { ...DEFAULT_PREFS, panel: value } }));
    return (await answer).prefs.panel;
  };
  const wanted = { mode: 'dock-right', width: 500, height: 700, dockWidth: 520 };
  assert.deepEqual(await save(wanted), wanted);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).panel, wanted);
  assert.deepEqual(await save({ ...wanted, mode: 'top', width: 5000, extra: 1 }), { ...wanted, mode: 'floating', width: 720 });
});
