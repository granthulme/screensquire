import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scrubRedactedContext } from '../widget/redact.js';
import {
  EDITABLE_PROPS, MAX_STYLE_EDITS, STYLE_GROUPS, buildOverrideCss, buildOverrideSelector, computeStyleDeltas, cssColorsEqual, formatColorWithAlpha,
  parseCssColorToHex, parseCssColorToRgba, sanitizeStyleEdits, stepLength, validateStyleValue,
} from '../widget/style-editor.js';

const accepts = (prop, ...values) => {
  for (const value of values) assert.deepEqual(validateStyleValue(prop, value), { ok: true, value }, `${prop}: ${value}`);
};
const rejects = (prop, ...values) => {
  for (const value of values) assert.equal(validateStyleValue(prop, value).ok, false, `${prop}: ${JSON.stringify(value)}`);
};

test('every property has what the editor needs, and its own trial values are valid', () => {
  assert.deepEqual(STYLE_GROUPS.map((g) => g.id), ['spacing', 'size', 'color', 'type', 'border', 'flex']);
  assert.equal(new Set(EDITABLE_PROPS.map((p) => p.prop)).size, EDITABLE_PROPS.length);
  assert.ok(EDITABLE_PROPS.length <= MAX_STYLE_EDITS);
  for (const def of EDITABLE_PROPS) {
    assert.ok(def.probeProp && def.label && def.group && def.kind, def.prop);
    assert.notEqual(def.sentinels[0], def.sentinels[1]);
    accepts(def.prop, ...def.sentinels, ...(def.options ?? []));
  }
});

test('lengths, sizes, keywords and variables are accepted', () => {
  accepts('padding', '0', '8px', '8px 16px', '1px 2px 3px 4px', '.5rem', '1.25em', '10%', 'var(--space-2)');
  accepts('margin', 'auto', '0 auto', '-4px', '-.25em 0');
  accepts('gap', 'normal', '4px 8px');
  accepts('width', 'auto', 'fit-content', '50vw', '100dvw');
  accepts('max-width', 'none', '40ch');
  accepts('line-height', 'normal', '1.5', '.9', '20', '24px', '150%');
  accepts('letter-spacing', 'normal', '-.25em', '0');
  accepts('border-width', 'thin', '1px 2px', 'thin 0 medium thick');
  accepts('opacity', '0', '.5', '1', '0.37', 'var(--o)');
  accepts('font-weight', '100', 'bold');
  accepts('justify-content', 'space-between');
  assert.deepEqual(validateStyleValue('padding', '  8px   16px '), { ok: true, value: '8px 16px' });
});

test('colors are accepted in the notations of CSS Color 4', () => {
  accepts('color', '#abc', '#abcd', '#aabbcc', '#AABBCCDD', 'transparent', 'currentcolor', 'rgb(1, 2, 3)', 'rgba(1, 2, 3, .5)', 'rgb(1 2 3 / 50%)', 'hsl(120deg 50% 50%)',
    'hsla(120, 50%, 50%, 0.5)', 'oklch(0.7 0.15 200)', 'oklab(70% -0.1 0.1 / none)', 'lch(50% 30 20)', 'lab(50 -20 30)', 'hwb(0.5turn 10% 20%)', 'color(display-p3 1 0.5 0)', 'color(srgb 1 0 0 / 0.5)');
  accepts('border-color', '#abc', '#abc rgb(1, 2, 3)', 'rgb(1 2 3) transparent #aabbcc oklch(0.7 0.1 20)');
  rejects('border-color', '#abc #abc #abc #abc #abc', '#abc red', '');
});

test('anything else is rejected', () => {
  rejects('padding', '', ' ', '8', '.', '8.px', '.px', '-1px', '1px 2px 3px 4px 5px', 'auto', '8pt', '1px;color:red', '8px}', '{', '8px/**/', '8px*/', '1px\n2px', '1px\t2px', '\u00008px', 'var(--a, 1px)', 'var(--a) 1px',
    'calc(1px + 2px)', 'url(x)', 'expression(alert(1))', '</style>', '8px!important', '@import', '8px\\', '"8px"', `var(--${'a'.repeat(65)})`);
  rejects('color', '#12345', '#1234567', '#12', '#ggg', 'red', 'rgb(1, 2)', 'rgb(1, 2, 3, 4, 5)', 'rgb(1 2 3 / 1 / 1)', 'rgb(a, b, c)', 'rgb(var(--x))', 'oklch(0.7, 0.1, 20)', 'color(evil 1 0 0)', 'color(1 0 0)', 'url(#abc)', 'image-set(x)');
  rejects('opacity', '1.1', '-0.1', '50%', '.', '1e3');
  rejects('line-height', '21', '-1', 'auto');
  rejects('border-width', '10%', '-1px');
  rejects('font-weight', '450', 'Bold', 'var(--w)');
  rejects('letter-spacing', '1px 2px');
  rejects('position', 'fixed');
  rejects('constructor', 'x');
  for (const value of [null, undefined, 8, {}, ['8px']]) assert.equal(validateStyleValue('padding', value).ok, false);
  rejects('grid-template', '1px');
  assert.equal(validateStyleValue('padding', `${'1px '.repeat(40)}`).ok, false);
});

test('the browser has the last word where there is one', (t) => {
  t.after(() => delete globalThis.CSS);
  const asked = [];
  globalThis.CSS = { supports: (prop, value) => asked.push([prop, value]) && value !== '9px' };
  assert.equal(validateStyleValue('padding', '8px').ok, true);
  assert.deepEqual(validateStyleValue('padding', '9px'), { ok: false, error: 'Invalid CSS value for padding' });
  assert.equal(validateStyleValue('padding', '9px', { checkSupports: false }).ok, true);
  assert.deepEqual(asked, [['padding', '8px'], ['padding', '9px']]);
});

test('a length is stepped at the caret', () => {
  const step = (value, direction, options, caret = value.length) => stepLength(value, caret, direction, options)?.value ?? null;
  const shift = true;
  assert.deepEqual(['8px', '8%', '50vw'].map((v) => [step(v, 1), step(v, -1), step(v, 1, { shift })]), [['9px', '7px', '18px'], ['9%', '7%', '18%'], ['51vw', '49vw', '60vw']]);
  assert.deepEqual(['1rem', '1.1em', '.5rem'].map((v) => [step(v, 1), step(v, 1, { shift })]), [['1.1rem', '2rem'], ['1.2em', '2.1em'], ['0.6rem', '1.5rem']]);
  assert.equal(step('0.3rem', -1), '0.2rem', 'no rounding noise');
  assert.equal(step('8', 1), '9px');
  assert.equal(step('0', 1), '1px');
  assert.equal(step('1.5', 1, { defaultUnit: '' }), '1.6');
  assert.equal(step('24px', 1, { defaultUnit: '' }), '25px');

  assert.deepEqual(stepLength('8px 16px', 1, 1), { value: '9px 16px', caret: 3 });
  assert.deepEqual(stepLength('8px 16px', 5, 1, { shift }), { value: '8px 26px', caret: 8 });
  assert.equal(step('8px  16px', 1, {}, 4), '9px  16px', 'the one before the space');
  assert.equal(step('  8px', 1, {}, 0), '  9px');
  assert.deepEqual(stepLength('99px', 99, 1), { value: '100px', caret: 5 });

  assert.equal(step('0px', -1), '0px');
  assert.equal(step('5px', -1, { shift }), '0px');
  assert.equal(step('5px', -1, { shift, allowNegative: true }), '-5px');
  assert.equal(step('-.5em', 1, { allowNegative: true }), '-0.4em');
  for (const value of ['auto', 'normal', 'none', 'thin', 'var(--space)', '', '  ', '8pt']) assert.equal(stepLength(value, 0, 1), null, value);
  assert.equal(step('8px auto', 1, {}, 6), null);
});

const near = (text, expected, slack = 1) => {
  const c = parseCssColorToRgba(text);
  assert.ok(c, text);
  assert.ok(['r', 'g', 'b'].every((k, i) => Math.abs(c[k] - expected[i]) <= slack) && Math.abs(c.a - (expected[3] ?? 1)) <= 0.005, `${text}: ${JSON.stringify(c)}`);
};
test('colors are read in every notation there is a formula for', () => {
  near('#1a2b3c', [26, 43, 60]);
  near('#fff', [255, 255, 255]);
  near('#ff000080', [255, 0, 0, 0.5]);
  near('#f008', [255, 0, 0, 0.533]);
  near('rgb(1, 2, 3)', [1, 2, 3]);
  near('rgba(1, 2, 3, 0.4)', [1, 2, 3, 0.4]);
  near('rgb(100% 50% 0% / 25%)', [255, 127.5, 0, 0.25]);
  near('hsl(120, 100%, 25%)', [0, 127.5, 0]);
  near('hsla(-120deg 100% 50% / .5)', [0, 0, 255, 0.5]);
  near('hsl(0.5turn 100% 50%)', [0, 255, 255]);
  near('transparent', [0, 0, 0, 0]);
  near('oklch(0.623 0.214 259.815)', [43, 127, 255], 2); // blue-500 of Tailwind v4
  near('oklch(63.7% 0.237 25.331)', [251, 44, 54], 2); // red-500
  near('oklab(1 0 0)', [255, 255, 255]);
  near('oklab(0 0 0 / 0.5)', [0, 0, 0, 0.5]);
  for (const text of ['currentcolor', 'var(--x)', 'nope', '', '#12345', 'rgb(1, 2, 3) rgb(1, 2, 3)', null]) assert.equal(parseCssColorToRgba(text), null, String(text));
});

test('colors are compared, turned into hex and keep their transparency', () => {
  const hex = (digits) => `#${digits}`;
  assert.equal(parseCssColorToHex('rgb(1, 2, 255)'), hex('0102ff'));
  assert.equal(parseCssColorToHex('rgba(1, 2, 255, 0.5)'), hex('0102ff'));
  for (const text of ['transparent', 'rgba(1, 2, 3, 0)', 'nope', 'rgb(1, 2, 3) rgb(4, 5, 6)']) assert.equal(parseCssColorToHex(text), null, text);

  assert.equal(cssColorsEqual('#ff0000', 'rgb(255 0 0)'), true);
  assert.equal(cssColorsEqual('hsl(0 100% 50%)', '#F00'), true);
  assert.equal(cssColorsEqual('oklch(0.62796 0.25768 29.2339)', 'rgb(255, 0, 0)'), true);
  assert.equal(cssColorsEqual('rgb(1, 2, 3)', 'rgb(1, 2, 5)'), false);
  assert.equal(cssColorsEqual('rgba(1, 2, 3, 0.5)', 'rgb(1, 2, 3)'), false);
  assert.equal(cssColorsEqual('currentColor', ' currentcolor'), true);
  assert.equal(cssColorsEqual('currentcolor', '#000'), false);

  assert.equal(formatColorWithAlpha(hex('0a141e'), 'rgba(1, 2, 3, 0.25)'), 'rgba(10, 20, 30, 0.25)');
  assert.equal(formatColorWithAlpha(hex('0a141e'), 'oklch(0.5 0.1 20 / 33.333%)'), 'rgba(10, 20, 30, 0.333)');
  for (const old of ['rgb(1, 2, 3)', 'transparent', 'currentcolor', 'nope']) assert.equal(formatColorWithAlpha(hex('0a141e'), old), hex('0a141e'), old);
});

test('only real changes count, in the order of the catalog', () => {
  const baseline = { padding: '8px', color: 'rgb(255, 0, 0)', opacity: '0.5', display: 'block', 'max-width': '' };
  assert.deepEqual(computeStyleDeltas(baseline, { display: 'flex', opacity: '.5', color: '#ff0000', 'max-width': '10px', padding: '12px', position: 'fixed' }), [
    { prop: 'padding', old: '8px', next: '12px' }, { prop: 'max-width', old: '(unset)', next: '10px' }, { prop: 'display', old: 'block', next: 'flex' },
  ]);
  assert.deepEqual(computeStyleDeltas(baseline, { padding: '8px' }), []);
});

test('changes that come from a page are checked again', () => {
  const good = { prop: 'padding', old: '8px', next: '12px' };
  assert.deepEqual(sanitizeStyleEdits([
    { ...good, evil: 1 }, null, 5, {}, { ...good, prop: 'position' }, { ...good, next: '1px;x' }, { ...good, old: 5 }, { ...good, old: '\n' },
    { ...good, old: `a\u0000\nb${'x'.repeat(200)}` },
  ]), [good, { ...good, old: `a b${'x'.repeat(97)}` }]);
  assert.equal(sanitizeStyleEdits(Array(40).fill(good)).length, MAX_STYLE_EDITS);
  for (const raw of [undefined, null, 'x', { length: 1, 0: good }]) assert.deepEqual(sanitizeStyleEdits(raw), []);
});

test('the stylesheet of the changes outweighs the app and holds nothing unchecked', () => {
  const selector = '[data-ss-se="3"]'.repeat(6);
  assert.equal(buildOverrideSelector('3'), selector);
  const css = buildOverrideCss([
    { id: '3', overrides: new Map([['padding', '8px'], ['color', '#abc'], ['position', 'fixed'], ['margin', '1px}*{x:y']]) },
    { id: '4', overrides: [['margin', 'nope']] }, { id: '1"]', overrides: [['margin', '1px']] },
  ]);
  assert.equal(css, `${selector}{padding:8px!important;color:#abc!important}`);
});

test('redacting a word that is also a CSS value leaves the style changes alone', () => {
  const styleEdits = [{ prop: 'font-weight', old: '400', next: 'bold' }, { prop: 'justify-content', old: 'normal', next: 'center' }];
  const context = {
    title: 'center and bold', viewport: { width: 1000, height: 700, scale: 1 }, region: { x: 0, y: 0, width: 200, height: 100 },
    pickedElement: { selector: '#x', text: 'center', box: [10, 10, 100, 40], styles: { justifyContent: 'center' }, styleEdits },
    elements: [{ selector: 'b', text: 'bold', box: [10, 10, 50, 20] }],
  };
  const out = scrubRedactedContext(context, [[0, 0, 200, 100]], { imageWidth: 200, imageHeight: 100, matchesPage: true });
  assert.equal(out.title, '[redacted] and [redacted]');
  assert.deepEqual(out.pickedElement.styleEdits, styleEdits);
});
