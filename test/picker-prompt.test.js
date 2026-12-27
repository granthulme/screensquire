import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { startHub } from '../src/hub.js';
import { summarise } from '../src/prompt.js';
import { DEFAULT_PREFS, cleanPrefs } from '../widget/prefs.js';

test('a picked element is described ahead of the other elements', () => {
  const text = summarise({
    pickedElement: {
      selector: '#cart > button', tag: 'button', text: 'Pay now', box: [10, 20, 120, 48], components: ['PayButton', 'Cart'],
      attributes: {}, styles: { display: 'flex', color: 'rgb(1, 2, 3)', fontFamily: 'Inter' },
    },
    elements: [{ selector: 'p', text: 'Total' }],
  });
  assert.match(text, /Picked element:\n- Selector: #cart > button\n- Components: PayButton < Cart\n- Text: "Pay now"\n- Box \[x, y, width, height\]: \[10,20,120,48\]\n- Styles: display: flex; color: rgb\(1, 2, 3\)\n/);
  assert.ok(text.indexOf('Picked element:') < text.indexOf('Elements shown'));

  const bare = summarise({ pickedElement: { selector: 'iframe', tag: 'iframe', text: '', box: [0, 0, 1, 1], attributes: {}, styles: {} } });
  assert.doesNotMatch(bare, /Components|Text|Styles|undefined/);
  assert.doesNotMatch(summarise({ elements: [] }), /Picked element/);
});

test('annotations are announced as marks of the user, and only while there are any', () => {
  const said = (tools) => summarise({ annotations: { count: Object.values(tools).reduce((a, b) => a + b, 0), tools } });
  assert.equal(said({ box: 1, arrow: 1 }), 'Annotations: The user drew 1 box and 1 arrow on this image to point things out; these marks are not part of the app.');
  assert.equal(said({ box: 1 }), 'Annotations: The user drew 1 box on this image to point things out; this mark is not part of the app.');
  assert.match(said({ box: 2 }), /drew 2 boxes on/);
  assert.match(said({ pen: 1 }), /drew 1 freehand stroke on/);
  assert.match(said({ pen: 3, arrow: 2, box: 1 }), /drew 1 box, 2 arrows and 3 freehand strokes on/);
  assert.equal(summarise({}), '');
  assert.equal(summarise({ annotations: { count: 0, tools: {} } }), '');
});

test('the pick shortcut never takes over a combination that is already in use', () => {
  const combo = 'Alt+Shift+KeyE';
  assert.equal(DEFAULT_PREFS.keys.pick, combo);
  assert.equal(cleanPrefs(null).keys.pick, combo);
  assert.equal(cleanPrefs({ keys: { screen: 'F8' } }).keys.pick, combo);
  assert.equal(cleanPrefs({ keys: { pick: '' } }).keys.pick, '');
  const { keys } = cleanPrefs({ keys: { clip: combo } });
  assert.equal(keys.clip, combo);
  assert.equal(keys.pick, '');
  assert.deepEqual(cleanPrefs({ keys }).keys, keys);
});

test('the hub serves the picker and annotation modules', async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'screensquire-'));
  const hub = await startHub({ config: loadConfig(cwd, { port: 0 }), token: 'secret', prefsFile: path.join(cwd, 'preferences.json'), dictationFile: path.join(cwd, 'dictation.json') });
  try {
    for (const file of ['dom.js', 'picker.js', 'annotate.js']) {
      const res = await fetch(`${hub.url}/${file}`);
      assert.equal(res.status, 200, file);
      assert.match(res.headers.get('content-type'), /^text\/javascript/);
      assert.match(await res.text(), /export /);
    }
  } finally {
    await hub.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});
