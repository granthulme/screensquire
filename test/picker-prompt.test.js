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

test('the note on a picked element is part of the summary, on one line and cut to size', () => {
  const picked = (more) => summarise({ pickedElement: { selector: '#pay', text: 'Pay', ...more } });
  assert.equal(picked({ note: '  Make it\n\nblue ' }), 'Picked element:\n- Selector: #pay\n- User note: "Make it blue"\n- Text: "Pay"');
  assert.match(picked({ note: 'x', source: { file: 'src/App.tsx' } }), /- Source: src\/App\.tsx\n- User note: "x"\n/);
  assert.match(picked({ note: 'a'.repeat(400) }), /- User note: "a{300}…"\n/);
  for (const note of ['', '  ', undefined, 5, {}]) assert.doesNotMatch(picked({ note }), /User note/);
});

test('sources and mapped stacks are part of the summary', () => {
  const source = { file: 'src/components/PayButton.tsx', line: 48, column: 9, framework: 'react' };
  const picked = (more) => summarise({ pickedElement: { selector: '#pay', text: 'Pay', ...more } });
  assert.equal(picked({ source, components: ['PayButton'] }), 'Picked element:\n- Selector: #pay\n- Components: PayButton\n- Source: src/components/PayButton.tsx:48:9 (react)\n- Text: "Pay"');
  assert.match(picked({ source: { file: 'src/App.tsx', framework: 'react' } }), /- Selector: #pay\n- Source: src\/App\.tsx \(react\)\n/);
  assert.match(summarise({ elements: [{ selector: 'p', text: 'Total', components: ['Cart'], source }] }), /- p "Total" in Cart \(src\/components\/PayButton\.tsx:48:9\)$/);

  const message = ['Error: Hydration failed', 'a'.repeat(200), `${'b'.repeat(200)} end`];
  const libs = Array.from({ length: 6 }, (_, i) => `    at lib${i} (node_modules/react/index.js:${i + 1}:1)`);
  const ours = [1, 2, 3].map((n) => `    at C${n} (src/C${n}.tsx:${n}:5)`);
  const mapped = [...message, ...libs, ...ours].join('\n');
  const flat = `${message.join(' ').slice(0, 300)}…`;
  const frames = ours.map((l) => l.trim());
  assert.equal(
    summarise({ triageProblems: [{ kind: 'exception', summary: 'Error: Hydration failed', detail: 'raw', mappedDetail: mapped, source }] }),
    ['Triaged runtime problems (1):', '- [exception] Error: Hydration failed', '  Source: src/components/PayButton.tsx:48:9', `  Detail: ${flat}`, '  Stack:', ...frames.map((f) => `    ${f}`)].join('\n'),
  );
  assert.equal(
    summarise({ console: [{ level: 'error', text: 'raw', mappedText: mapped, source }, { level: 'warn', text: 'plain' }] }),
    ['Recent console problems:', `- error: [src/components/PayButton.tsx:48:9] ${flat}`, ...frames.map((f) => `  ${f}`), '- warn: plain'].join('\n'),
  );
  const onlyLibs = summarise({ triageProblems: [{ kind: 'exception', summary: 'x', mappedDetail: libs.join('\n') }] });
  assert.equal(onlyLibs.match(/node_modules/g).length, 5);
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
    for (const file of ['dom.js', 'picker.js', 'annotate.js', 'stack.js']) {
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
