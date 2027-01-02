import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { CALLOUT_TEXT, INKS } from '../widget/annotate.js';

const widgetDir = path.join(import.meta.dirname, '../widget');
const source = (name) => readFileSync(path.join(widgetDir, name), 'utf8');
const widgetSrc = source('app.js');

function parseHex(hex) {
  let h = hex.replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
}

function luminance(hex) {
  const [r, g, b] = parseHex(hex).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(fg, bg) {
  const l1 = luminance(fg);
  const l2 = luminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function extractTokens(selectorRegex) {
  const m = selectorRegex.exec(widgetSrc);
  assert.ok(m, `Could not find token block for ${selectorRegex}`);
  const tokens = {};
  for (const [, name, val] of m[1].matchAll(/(--[a-z0-9-]+):\s*(#[0-9a-fA-F]{3,6})/g)) {
    tokens[name] = val;
  }
  return tokens;
}

test('Tron/Cyberpunk dark and light themes meet WCAG AA (>= 4.5:1) across --bg, --soft, and --deep', () => {
  const dark = extractTokens(/\.root\{([^}]+)\}/);
  const light = extractTokens(/\.root\[data-theme=light\]\{([^}]+)\}/);

  for (const [label, t] of [['dark', dark], ['light', light]]) {
    for (const fg of ['--text', '--dim', '--link', '--bad', '--add', '--del']) {
      for (const bg of ['--bg', '--soft', '--deep']) {
        const ratio = contrast(t[fg], t[bg]);
        assert.ok(ratio >= 4.5, `${label}: ${fg} (${t[fg]}) on ${bg} (${t[bg]}) contrast ${ratio.toFixed(2)} < 4.5`);
      }
    }
    for (const bg of ['--act', '--act2']) {
      const ratio = contrast(t['--onact'], t[bg]);
      assert.ok(ratio >= 4.5, `${label}: --onact (${t['--onact']}) on ${bg} (${t[bg]}) contrast ${ratio.toFixed(2)} < 4.5`);
    }
    const badRatio = contrast(t['--onbad'], t['--bad']);
    assert.ok(badRatio >= 4.5, `${label}: --onbad (${t['--onbad']}) on --bad (${t['--bad']}) contrast ${badRatio.toFixed(2)} < 4.5`);
  }
});

test('app.js and widget.js have zero leftover legacy amber, old charcoal, or hardcoded diff hex colors', () => {
  const forbidden = ['#f2b84b', '#ffcc6b', '#e5a732', '#855600', '#1b1505', '#111315', '#e9ecef', '#17191c', '#4ade80', '#f87171', '#15803d', '#b91c1c'];
  for (const name of ['app.js', 'widget.js']) {
    const src = source(name).toLowerCase();
    for (const hex of forbidden) assert.equal(src.includes(hex), false, `Found leftover color ${hex} in widget/${name}`);
  }
});

// Split off from app.js, which keeps the theme itself.
const APP_PARTS = ['fab.js', 'git-ui.js', 'settings.js', 'dictation.js', 'captures-ui.js'];

test('the modules beside app.js take their colors from the theme, apart from the drawing inks', () => {
  const inks = /export const INKS = \{[^}]*\};/;
  assert.match(source('annotate.js'), inks);
  for (const name of ['dom.js', 'picker.js', 'style-editor.js', 'annotate.js', 'layout.js', 'triage.js', 'verify.js', 'stack.js', 'mcp.js', 'flow.js', 'audit.js', 'audit-ui.js', 'report.js', ...APP_PARTS]) {
    const src = name === 'annotate.js' ? source(name).replace(inks, '') : source(name);
    assert.deepEqual(src.match(/#[0-9a-fA-F]{3,8}/g) ?? [], [], `Hardcoded color in widget/${name}`);
  }
});

test('the number of a callout meets WCAG AA (>= 4.5:1) on every ink', () => {
  const channels = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(CALLOUT_TEXT);
  assert.ok(channels, CALLOUT_TEXT);
  const text = `#${channels.slice(1).map((c) => Number(c).toString(16).padStart(2, '0')).join('')}`;
  assert.equal(Object.keys(INKS).length, 3);
  for (const [name, ink] of Object.entries(INKS)) assert.ok(contrast(text, ink) >= 4.5, `${name}: ${contrast(text, ink).toFixed(2)}`);
});

test('no widget module writes markup', () => {
  const modules = readdirSync(widgetDir).filter((name) => name.endsWith('.js'));
  for (const name of ['widget.js', 'app.js', 'dom.js', 'picker.js', 'style-editor.js', 'annotate.js', 'layout.js', 'triage.js', 'verify.js', 'context.js', 'capture.js', 'diff.js', 'prefs.js', 'redact.js', 'stack.js', 'mcp.js', 'flow.js', 'audit.js', 'audit-ui.js', 'report.js', ...APP_PARTS]) assert.ok(modules.includes(name), name);
  for (const name of modules) assert.doesNotMatch(source(name), /\.innerHTML|insertAdjacentHTML/, `widget/${name}`);
});
