// Live style changes on a picked element, and the pause of the page's animations. The page's own styles are never written to:
// a preview is a stylesheet of ours, scoped by a temporary attribute. The first part is pure and shared with the hub.
import { h, icon } from './dom.js';
import { restoreScrollPositions, snapshotScrollPositions } from './verify.js';

// ---------- the properties ----------
export const MAX_STYLE_EDITS = 25;
const MAX_VALUE_LENGTH = 100;
const PX = ['13px', '19px'];
const WIDE = ['113px', '119px']; // for sizes, so that the element does not collapse
const COLORS = ['rgb(1, 2, 3)', 'rgb(4, 5, 6)'];

// `probeProp` is the longhand that is read back, `sentinels` are two values to try there, see probeImportantOverride().
const length = (prop, label, kind, more) => ({ prop, probeProp: prop, label, kind, allowNegative: false, defaultUnit: 'px', sentinels: PX, ...more });
const color = (prop, label, more) => ({ prop, probeProp: prop, label, kind: 'color', sentinels: COLORS, ...more });
const choice = (prop, label, options, sentinels) => ({ prop, probeProp: prop, label, kind: 'enum', options, sentinels });

export const STYLE_GROUPS = [
  { id: 'spacing', label: 'Spacing', props: [
    length('padding', 'Padding', 'length-shorthand', { probeProp: 'padding-top' }),
    length('margin', 'Margin', 'length-shorthand-signed', { probeProp: 'margin-top', allowNegative: true }),
    length('gap', 'Gap', 'length-pair', { probeProp: 'row-gap' }),
  ] },
  { id: 'size', label: 'Size', props: [
    length('width', 'Width', 'size', { sentinels: WIDE }),
    length('height', 'Height', 'size', { sentinels: WIDE }),
    length('min-width', 'Min width', 'size'),
    length('max-width', 'Max width', 'size-none', { sentinels: WIDE }),
  ] },
  { id: 'color', label: 'Color', props: [
    color('color', 'Text'),
    color('background-color', 'Background'),
    color('border-color', 'Border', { probeProp: 'border-top-color', kind: 'color-multi' }),
    { prop: 'opacity', probeProp: 'opacity', label: 'Opacity', kind: 'opacity', sentinels: ['0.37', '0.63'] },
  ] },
  { id: 'type', label: 'Typography', props: [
    length('font-size', 'Font size', 'length'),
    choice('font-weight', 'Font weight', ['100', '200', '300', '400', '500', '600', '700', '800', '900', 'normal', 'bold'], ['400', '700']),
    length('line-height', 'Line height', 'line-height', { defaultUnit: '', sentinels: ['17px', '23px'] }),
    choice('text-align', 'Text align', ['left', 'center', 'right', 'justify', 'start', 'end'], ['left', 'right']),
    length('letter-spacing', 'Letter spacing', 'length-signed-normal', { allowNegative: true, sentinels: ['1px', '3px'] }),
  ] },
  { id: 'border', label: 'Radius & Border', props: [
    length('border-radius', 'Radius', 'length-shorthand', { probeProp: 'border-top-left-radius', sentinels: ['5px', '9px'] }),
    length('border-width', 'Border width', 'border-width', { probeProp: 'border-top-width', sentinels: ['2px', '4px'] }),
  ] },
  { id: 'flex', label: 'Flex & Layout', props: [
    choice('display', 'Display', ['block', 'inline', 'inline-block', 'flex', 'inline-flex', 'grid', 'inline-grid', 'none', 'contents'], ['block', 'flex']),
    choice('flex-direction', 'Direction', ['row', 'row-reverse', 'column', 'column-reverse'], ['row', 'column']),
    choice('justify-content', 'Justify', ['flex-start', 'flex-end', 'center', 'space-between', 'space-around', 'space-evenly', 'start', 'end', 'stretch'], ['flex-start', 'flex-end']),
    choice('align-items', 'Align', ['stretch', 'flex-start', 'flex-end', 'center', 'baseline', 'start', 'end'], ['flex-start', 'flex-end']),
    choice('flex-wrap', 'Wrap', ['nowrap', 'wrap', 'wrap-reverse'], ['nowrap', 'wrap']),
  ] },
].map((group) => ({ ...group, props: group.props.map((def) => ({ ...def, group: group.id })) }));
export const EDITABLE_PROPS = STYLE_GROUPS.flatMap((group) => group.props);
export const EDITABLE_PROP_MAP = new Map(EDITABLE_PROPS.map((p) => [p.prop, p]));

// ---------- checking a value ----------
const NUM = '(?:\\d+(?:\\.\\d+)?|\\.\\d+)';
const UNITS = 'px|rem|em|%|vw|vh|vmin|vmax|ch|ex|dvw|dvh';
const POSITIVE = `(?:0|\\+?${NUM}(?:${UNITS}))`;
const SIGNED = `(?:0|[+-]?${NUM}(?:${UNITS}))`;
const SIZES = 'fit-content|min-content|max-content';
const whole = (pattern) => new RegExp(`^(?:${pattern})$`);
const upTo = (n, token) => whole(`(?:${token})(?: (?:${token})){0,${n - 1}}`);
const PATTERNS = {
  length: whole(POSITIVE),
  'length-signed-normal': whole(`normal|0|[+-]?${NUM}(?:px|rem|em|%|vw|vh|ch|ex)`),
  'length-shorthand': upTo(4, POSITIVE),
  'length-shorthand-signed': upTo(4, `auto|${SIGNED}`),
  'length-pair': upTo(2, `normal|${POSITIVE}`),
  'border-width': upTo(4, `thin|medium|thick|0|\\+?${NUM}(?:${UNITS.replace('%|', '')})`),
  size: whole(`auto|${SIZES}|${POSITIVE}`),
  'size-none': whole(`none|${SIZES}|${POSITIVE}`),
  'line-height': whole(`normal|${NUM}(?:px|rem|em|%)?`),
  opacity: whole(NUM),
};
const CONTROL = /[\x00-\x1f\x7f]/;
const UNSAFE = /[;{}@<>\\"'`]|\/\*|\*\/|url\s*\(|image-set\s*\(|expression\s*\(/i;
const VARIABLE = /^var\(--[A-Za-z0-9_-]{1,64}\)$/;
const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const COLOR_FUNCTION = /^(rgba?|hsla?|hwb|oklch|oklab|lch|lab|color)\(([^()]*)\)$/i;
const COLOR_SPACE = /^(?:srgb|srgb-linear|display-p3|a98-rgb|prophoto-rgb|rec2020|xyz|xyz-d50|xyz-d65)$/i;
const COLOR_PART = new RegExp(`^(?:none|[+-]?${NUM}(?:e[+-]?\\d+)?(?:%|deg|rad|grad|turn)?)$`, 'i');

// The parts of `rgb(…)` and the like: { name, space, parts: three of them, alpha: text or null }, or null.
function colorFunction(text) {
  const m = COLOR_FUNCTION.exec(text);
  if (!m) return null;
  const name = m[1].toLowerCase();
  let parts;
  let alpha = null;
  if (m[2].includes(',')) {
    if (!/^(?:rgb|hsl)/.test(name)) return null;
    parts = m[2].split(',').map((s) => s.trim());
    if (parts.length === 4) alpha = parts.pop();
  } else {
    const sides = m[2].split('/').map((s) => s.trim());
    if (sides.length > 2) return null;
    parts = sides[0].split(/\s+/);
    alpha = sides[1] ?? null;
  }
  const space = name === 'color' ? parts.shift() ?? '' : null;
  if (space !== null && !COLOR_SPACE.test(space)) return null;
  if (parts.length !== 3 || ![...parts, ...(alpha === null ? [] : [alpha])].every((p) => COLOR_PART.test(p))) return null;
  return { name, space, parts, alpha };
}
const isColor = (text) => HEX.test(text) || /^(?:transparent|currentcolor)$/i.test(text) || colorFunction(text) !== null;
// At the spaces outside of parentheses.
const splitColors = (text) => text.match(/[^\s()]+(?:\([^()]*\))?|\S/g) ?? [];

function matchesKind(def, value) {
  if (def.kind === 'enum') return def.options.includes(value);
  if (VARIABLE.test(value)) return true;
  if (def.kind === 'color') return isColor(value);
  if (def.kind === 'color-multi') {
    const colors = splitColors(value);
    return colors.length >= 1 && colors.length <= 4 && colors.every(isColor);
  }
  if (!PATTERNS[def.kind].test(value)) return false;
  if (def.kind === 'opacity') return Number(value) <= 1;
  return def.kind !== 'line-height' || !/^[\d.]+$/.test(value) || Number(value) <= 20;
}

export function validateStyleValue(prop, raw, { checkSupports = true } = {}) {
  const def = EDITABLE_PROP_MAP.get(prop);
  if (!def || typeof raw !== 'string') return { ok: false, error: 'This property cannot be changed here' };
  const error = `Invalid CSS value for ${prop}`;
  if (CONTROL.test(raw)) return { ok: false, error }; // before the spaces are collapsed, which would hide a line break
  const value = raw.trim().replace(/\s+/g, ' ');
  if (!value || value.length > MAX_VALUE_LENGTH || UNSAFE.test(value) || !matchesKind(def, value)) return { ok: false, error };
  if (checkSupports && typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && !CSS.supports(prop, value)) return { ok: false, error };
  return { ok: true, value };
}

// ---------- stepping a length ----------
const STEPPABLE = new RegExp(`^([+-]?${NUM})(${UNITS})?$`);
const FINE_UNITS = ['rem', 'em', 'ch', 'ex', ''];
// Changes the number at the caret: { value, caret }, or null when there is none.
export function stepLength(value, caret, direction, { shift = false, allowNegative = false, defaultUnit = 'px' } = {}) {
  const spans = [...value.matchAll(/\S+/g)].map((m) => ({ text: m[0], start: m.index, end: m.index + m[0].length }));
  const at = Math.min(Math.max(caret, 0), value.length);
  const span = spans.findLast((s) => s.start <= at) ?? spans[0]; // in the space between two, the one before
  const match = span && STEPPABLE.exec(span.text);
  if (!match) return null;
  const unit = match[2] ?? defaultUnit;
  const step = FINE_UNITS.includes(unit) ? (shift ? 1 : 0.1) : shift ? 10 : 1;
  const next = Number((Number(match[1]) + direction * step).toFixed(4));
  const text = `${allowNegative ? next : Math.max(0, next)}${unit}`;
  return { value: value.slice(0, span.start) + text + value.slice(span.end), caret: span.start + text.length };
}

// ---------- colors ----------
const clamp = (v, min, max) => Math.min(Math.max(v, min), max);
// A number, or a percentage of `full`.
const amount = (text, full = 1) => (/^none$/i.test(text) ? 0 : text.endsWith('%') ? (parseFloat(text) / 100) * full : parseFloat(text));
const TURN = { deg: 360, grad: 400, rad: 2 * Math.PI, turn: 1 };
const degrees = (text) => (/^none$/i.test(text) ? 0 : (parseFloat(text) / TURN[/[a-z]+$/i.exec(text)?.[0].toLowerCase() ?? 'deg']) * 360);

function hslToRgb(hue, saturation, lightness) {
  const [s, l] = [clamp(saturation, 0, 1), clamp(lightness, 0, 1)];
  const channel = (n) => {
    const k = (((n + hue / 30) % 12) + 12) % 12;
    return 255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
  };
  return [channel(0), channel(8), channel(4)];
}
// As in CSS Color 4: Oklab, linear sRGB, sRGB.
function oklabToRgb(L, a, b) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((c) => 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055));
}

function parsePureColor(text) {
  if (/^transparent$/i.test(text)) return { r: 0, g: 0, b: 0, a: 0 };
  if (HEX.test(text)) {
    const digits = text.slice(1);
    const pairs = digits.length <= 4 ? [...digits].map((c) => c + c) : digits.match(/../g);
    const [r, g, b, a = 255] = pairs.map((p) => parseInt(p, 16));
    return { r, g, b, a: a / 255 };
  }
  const fn = colorFunction(text);
  if (!fn) return null;
  const [x, y, z] = fn.parts;
  let rgb;
  if (fn.name.startsWith('rgb')) rgb = fn.parts.map((p) => amount(p, 255));
  else if (fn.name.startsWith('hsl')) rgb = hslToRgb(degrees(x), ...[y, z].map((p) => (p.endsWith('%') ? amount(p) : amount(p) / 100)));
  else if (fn.name === 'oklab') rgb = oklabToRgb(amount(x), amount(y, 0.4), amount(z, 0.4));
  else if (fn.name === 'oklch') {
    const [chroma, hue] = [amount(y, 0.4), (degrees(z) * Math.PI) / 180];
    rgb = oklabToRgb(amount(x), chroma * Math.cos(hue), chroma * Math.sin(hue));
  } else return null;
  const [r, g, b] = rgb.map((c) => clamp(c, 0, 255));
  return { r, g, b, a: fn.alpha === null ? 1 : clamp(amount(fn.alpha), 0, 1) };
}

let pixel = null; // the context of a 1×1 canvas
// The browser knows the other color spaces. Only for a color that stands for itself, unlike `currentcolor`.
function parseWithCanvas(text) {
  if (typeof document === 'undefined' || !colorFunction(text) || !CSS.supports('color', text)) return null;
  if (!pixel) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    pixel = canvas.getContext('2d', { willReadFrequently: true });
  }
  if (!pixel) return null;
  pixel.clearRect(0, 0, 1, 1);
  pixel.fillStyle = text;
  pixel.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = pixel.getImageData(0, 0, 1, 1).data;
  return { r, g, b, a: a / 255 };
}

// { r, g, b } from 0 to 255 and { a } from 0 to 1, or null.
export function parseCssColorToRgba(str) {
  if (typeof str !== 'string') return null;
  const text = str.trim();
  return parsePureColor(text) ?? parseWithCanvas(text);
}

// For <input type="color">, which knows no other notation and no transparency.
export function parseCssColorToHex(str) {
  const c = parseCssColorToRgba(str);
  if (!c || c.a === 0) return null;
  return ['#', ...[c.r, c.g, c.b].map((n) => Math.round(n).toString(16).padStart(2, '0'))].join('');
}

// The color chosen in <input type="color">, as see-through as the one it replaces.
export function formatColorWithAlpha(hexColor, existingCssColor) {
  const alpha = parseCssColorToRgba(existingCssColor)?.a;
  const next = parseCssColorToRgba(hexColor);
  if (!next || !(alpha > 0 && alpha < 0.999)) return hexColor;
  return `rgba(${next.r}, ${next.g}, ${next.b}, ${Number(alpha.toFixed(3))})`;
}

export function cssColorsEqual(a, b) {
  const [x, y] = [parseCssColorToRgba(a), parseCssColorToRgba(b)];
  if (!x || !y) return String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
  return ['r', 'g', 'b'].every((k) => Math.abs(x[k] - y[k]) <= 1) && Math.abs(x.a - y.a) <= 0.005;
}

// ---------- the changes ----------
function isSameValue(def, a, b) {
  if (a === b) return true;
  if (def.kind.startsWith('color')) return cssColorsEqual(a, b);
  return def.kind === 'opacity' && Math.abs(Number(a) - Number(b)) < 1e-4;
}

// Both are plain objects by property. Only what differs, in the order of the catalog.
export function computeStyleDeltas(baseline, overrides) {
  return EDITABLE_PROPS
    .filter((def) => overrides[def.prop] != null && !isSameValue(def, baseline[def.prop], overrides[def.prop]))
    .map(({ prop }) => ({ prop, old: baseline[prop] || '(unset)', next: overrides[prop] }))
    .slice(0, MAX_STYLE_EDITS);
}

// The hub cannot trust what a page sends as such changes.
export function sanitizeStyleEdits(rawEdits) {
  if (!Array.isArray(rawEdits)) return [];
  const clean = [];
  for (const edit of rawEdits) {
    if (clean.length >= MAX_STYLE_EDITS) break;
    if (typeof edit?.old !== 'string') continue;
    const { ok, value } = validateStyleValue(edit.prop, edit.next, { checkSupports: false });
    const old = edit.old.replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim().slice(0, MAX_VALUE_LENGTH);
    if (ok && old) clean.push({ prop: edit.prop, old, next: value });
  }
  return clean;
}

// ---------- stylesheets of our own ----------
export const STYLE_ATTRIBUTE = 'data-ss-se';
// Six times the same attribute, to win over `!important` rules of the app as well.
export const buildOverrideSelector = (id) => `[${STYLE_ATTRIBUTE}="${id}"]`.repeat(6);
// `entries`: [{ id, overrides: [[prop, value], …] or a Map }]
export function buildOverrideCss(entries) {
  return entries.filter(({ id }) => /^\d+$/.test(id)).map(({ id, overrides }) => {
    const rules = [...overrides].map(([prop, raw]) => ({ prop, ...validateStyleValue(prop, raw) })).filter((r) => r.ok);
    return rules.length ? `${buildOverrideSelector(id)}{${rules.map((r) => `${r.prop}:${r.value}!important`).join(';')}}` : '';
  }).filter(Boolean).join('\n');
}

const everywhere = (declarations) => `:not([data-screensquire]),:not([data-screensquire])::before,:not([data-screensquire])::after{${declarations}}`;
// Without `transition-property: none`, which would end a transition that is held by the pause and make it jump to its end.
const NO_TRANSITIONS = 'transition-duration:0s!important;transition-delay:0s!important';
const TRANSITION_SUPPRESS_CSS = everywhere(NO_TRANSITIONS);
const PAUSE_CSS = everywhere(`animation-play-state:paused!important;${NO_TRANSITIONS}`);

// Adds a stylesheet to a document or shadow root. `marker` is for the <style> element of browsers that cannot share sheets.
function addSheet(root, css, marker) {
  let sheet = null;
  let style = null;
  const attach = () => {
    if (sheet && !root.adoptedStyleSheets.includes(sheet)) root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet]; // the app may set its own list
    else if (style && !style.isConnected) (root.head ?? root).append(style);
  };
  try {
    sheet = new CSSStyleSheet();
    attach();
  } catch {
    sheet = null;
    style = h('style', { [marker]: '' });
    attach();
  }
  const write = (text) => {
    attach();
    if (sheet) sheet.replaceSync(text);
    else style.textContent = text;
  };
  write(css);
  return {
    write,
    remove() {
      if (sheet) root.adoptedStyleSheets = root.adoptedStyleSheets.filter((s) => s !== sheet);
      else style.remove();
    },
  };
}
const rootOf = (el) => (el.isConnected ? el.getRootNode() : document);

// Holds the style changes of one pick. They are gone for good after clearAll().
export function createStyleOverrides() {
  const records = new Map(); // element -> { id, root, baseline, overrides: Map, overriddenProps: Set }
  const sheets = new Map(); // root -> our sheet there
  const suspendListeners = new Set();
  let nextId = 1;
  let suspendDepth = 0;
  let suspendScrolls = null;
  let disposed = false;

  const hasActiveOverrides = () => [...records.values()].some((r) => r.overrides.size > 0);
  const notifySuspend = () => suspendListeners.forEach((fn) => fn());

  // The changes `fn` makes to styles take effect at once, on elements with transitions too.
  function withTransitionsSuppressed(extraRoots, fn, { flushLayout = true } = {}) {
    const roots = new Set([document, ...sheets.keys(), ...extraRoots]);
    const tracked = [...records.keys()];
    const added = [];
    try {
      for (const root of roots) added.push(addSheet(root, TRANSITION_SUPPRESS_CSS, 'data-screensquire-notrans'));
      return fn();
    } finally {
      // While the sheets are still there, or the transitions would start after all.
      void getComputedStyle(document.documentElement).opacity;
      for (const el of tracked) if (el.isConnected) void getComputedStyle(el).opacity;
      if (flushLayout) {
        void document.documentElement.offsetHeight;
        for (const root of roots) void root.host?.offsetHeight;
      }
      for (const sheet of added) sheet.remove();
    }
  }

  function writeSheets() {
    for (const [root, sheet] of sheets) {
      sheet.write(suspendDepth > 0 || disposed ? '' : buildOverrideCss([...records.values()].filter((r) => r.root === root)));
    }
  }
  const applySheets = (extraRoots = []) => withTransitionsSuppressed(extraRoots, writeSheets);

  // Taking a height away can shorten the page or a pane, which then scrolls. Returns what puts all of them back.
  function snapshotTrackedScrolls(extraEl = null) {
    const els = [...(extraEl ? [extraEl] : []), ...[...records].filter(([, r]) => r.overrides.size).map(([el]) => el)].filter((el) => el.isConnected);
    const containers = new Map();
    for (const el of els) for (const c of snapshotScrollPositions(el).containers) if (!containers.has(c.ref.deref())) containers.set(c.ref.deref(), c);
    const snap = { winX: scrollX, winY: scrollY, containers: [...containers.values()] };
    return () => restoreScrollPositions(snap);
  }

  function readBaseline(el) {
    const computed = getComputedStyle(el);
    return Object.fromEntries(EDITABLE_PROPS.map(({ prop }) => [prop, computed.getPropertyValue(prop).trim()]));
  }
  // The styles the app gives an element, without any change of ours, also none on its parents.
  function captureBaseline(el) {
    const known = records.get(el);
    if (known) return known.baseline;
    if (disposed) return readBaseline(el);
    const root = rootOf(el);
    const restoreScrolls = hasActiveOverrides() ? snapshotTrackedScrolls(el) : null;
    let baseline;
    suspendDepth++; // over again before anyone could see it, so nobody is told
    try {
      applySheets([root]);
      baseline = readBaseline(el);
    } finally {
      suspendDepth--;
      applySheets([root]);
      restoreScrolls?.();
    }
    records.set(el, { id: String(nextId++), root, baseline, overrides: new Map(), overriddenProps: new Set() });
    return baseline;
  }

  const getDeltas = (el) => {
    const record = records.get(el);
    return record ? computeStyleDeltas(record.baseline, Object.fromEntries(record.overrides)) : [];
  };

  function drop(el, record, prop) {
    record.overrides.delete(prop);
    record.overriddenProps.delete(prop);
    if (!record.overrides.size) el.removeAttribute(STYLE_ATTRIBUTE);
  }

  function set(el, prop, rawValue) {
    if (disposed) return { ok: false, error: 'Style session ended.' };
    const { ok, value, error } = validateStyleValue(prop, rawValue);
    if (!ok) return { ok, error };
    captureBaseline(el);
    const record = records.get(el);
    record.root = rootOf(el);
    if (isSameValue(EDITABLE_PROP_MAP.get(prop), record.baseline[prop], value)) drop(el, record, prop);
    else {
      el.setAttribute(STYLE_ATTRIBUTE, record.id);
      record.overrides.set(prop, value);
    }
    if (!sheets.has(record.root)) sheets.set(record.root, addSheet(record.root, '', 'data-screensquire-style'));
    applySheets();
    return { ok: true, value, deltas: getDeltas(el) };
  }

  // Whether an `!important` of the app wins over the change: then two different values both have no effect. Reads computed
  // values only. A layout in between could shorten the page and scroll it.
  function probeImportantOverride(el, prop) {
    if (disposed || suspendDepth > 0 || !el?.isConnected) return false;
    const record = records.get(el);
    const def = EDITABLE_PROP_MAP.get(prop);
    if (!record || !def || !record.overrides.has(prop)) {
      record?.overriddenProps.delete(prop);
      return false;
    }
    const hasTypedOm = typeof el.computedStyleMap === 'function';
    if (!hasTypedOm && ['width', 'height', 'border-width'].includes(prop)) { // getComputedStyle() gives the size on the page
      record.overriddenProps.delete(prop);
      return false;
    }
    const read = () => (hasTypedOm ? el.computedStyleMap().get(def.probeProp)?.toString() ?? '' : getComputedStyle(el).getPropertyValue(def.probeProp).trim());
    const [first, second] = withTransitionsSuppressed([record.root], () => {
      const real = record.overrides.get(prop);
      try {
        return def.sentinels.map((sentinel) => {
          record.overrides.set(prop, sentinel);
          writeSheets();
          return read();
        });
      } finally {
        record.overrides.set(prop, real);
        writeSheets();
      }
    }, { flushLayout: false });
    const overridden = Boolean(first) && first === second;
    record.overriddenProps[overridden ? 'add' : 'delete'](prop);
    return overridden;
  }

  function resetProp(el, prop) {
    const record = records.get(el);
    if (!record?.overrides.has(prop)) return;
    drop(el, record, prop);
    applySheets();
  }
  function resetElement(el) {
    const record = records.get(el);
    if (!record?.overrides.size) return;
    for (const prop of [...record.overrides.keys()]) drop(el, record, prop);
    applySheets();
  }

  // Runs `fn` while the page looks as the app made it.
  async function withSuspended(fn) {
    if (disposed) return await fn();
    if (++suspendDepth === 1) {
      suspendScrolls = hasActiveOverrides() ? snapshotTrackedScrolls() : null;
      applySheets();
      notifySuspend();
    }
    try {
      return await fn();
    } finally {
      suspendDepth = Math.max(0, suspendDepth - 1);
      if (suspendDepth === 0) {
        if (!disposed) {
          applySheets();
          suspendScrolls?.();
          suspendScrolls = null;
        }
        notifySuspend();
      }
    }
  }

  function clearAll() {
    if (disposed) return false;
    disposed = true;
    const hadSheets = sheets.size > 0;
    // An ordinary pick has changed nothing, so there is nothing to compute again.
    if (hadSheets) withTransitionsSuppressed([], () => {
      for (const el of records.keys()) el.removeAttribute(STYLE_ATTRIBUTE);
      for (const sheet of sheets.values()) sheet.remove();
    });
    records.clear();
    sheets.clear();
    suspendScrolls = null;
    notifySuspend();
    return hadSheets;
  }

  return {
    captureBaseline, set, resetProp, resetElement, probeImportantOverride, getDeltas, withSuspended, clearAll,
    getOverride: (el, prop) => records.get(el)?.overrides.get(prop) ?? null,
    isOverridden: (el, prop) => records.get(el)?.overriddenProps.has(prop) ?? false,
    isSuspended: () => suspendDepth > 0,
    onSuspendChange(listener) {
      suspendListeners.add(listener);
      return () => suspendListeners.delete(listener);
    },
  };
}

// ---------- pausing the page ----------
const MAX_PAUSE_NODES = 20_000;

function isWidgetNode(node) {
  for (let n = node; n; ) {
    if (n.matches?.('[data-screensquire]')) return true;
    n = n.parentElement ?? n.getRootNode?.().host ?? null;
  }
  return false;
}

function discoverOpenShadowRoots(maxNodes = MAX_PAUSE_NODES) {
  const found = [];
  const todo = document.body ? [document.body] : [];
  for (let seen = 0; todo.length && seen < maxNodes; seen++) {
    const el = todo.pop();
    if (el.localName === 'svg' || el.hasAttribute('data-screensquire')) continue;
    if (el.shadowRoot) {
      found.push(el.shadowRoot);
      todo.push(...el.shadowRoot.children);
    }
    todo.push(...el.children);
  }
  return found;
}

// Freezes CSS animations, transitions and Web Animations of the page, and later goes on with those that it has stopped.
export function createAnimationPauser() {
  let paused = false;
  let pauseSheets = [];
  const pausedAnims = new Set();

  function pause() {
    if (paused) return;
    paused = true;
    for (const root of [document, ...discoverOpenShadowRoots()]) {
      pauseSheets.push(addSheet(root, PAUSE_CSS, 'data-screensquire-pause'));
      let anims = [];
      try {
        anims = root.getAnimations?.() ?? []; // that of the document leaves out shadow roots
      } catch {
        // the sheet still stops those made with CSS
      }
      for (const anim of anims) {
        if (pausedAnims.has(anim) || anim.playState !== 'running' || isWidgetNode(anim.effect?.target)) continue;
        try {
          anim.pause();
          pausedAnims.add(anim);
        } catch {
          // an inactive or incompatible timeline cannot be paused
        }
      }
    }
  }
  function resume() {
    if (!paused) return;
    paused = false;
    for (const sheet of pauseSheets) sheet.remove();
    for (const anim of pausedAnims) {
      if (anim.playState !== 'paused' || (anim.effect?.target && !anim.effect.target.isConnected)) continue;
      try {
        anim.play();
      } catch {
        // its timeline is gone
      }
    }
    pauseSheets = [];
    pausedAnims.clear();
  }
  return { pause, resume, toggle: () => (paused ? resume() : pause()), isPaused: () => paused };
}

// ---------- the panel ----------
export const STYLE_EDITOR_CSS = `
.ss-style-panel{position:fixed;top:56px;z-index:2147483647;width:min(304px,calc(100vw - 16px));max-height:calc(100dvh - 72px);display:flex;flex-direction:column;pointer-events:auto;cursor:default;overflow:hidden;overscroll-behavior:contain;background:var(--bg);border:1px solid var(--act);border-radius:10px;color:var(--text);font-size:13px}
.ss-style-head{flex:none;display:flex;align-items:center;gap:6px;min-width:0;padding:7px 8px 7px 10px;border-bottom:1px solid var(--line);background:var(--deep)}
.ss-style-head b{flex:none;width:18px;height:18px;display:grid;place-items:center;border-radius:50%;background:var(--act);color:var(--onact);font:600 11px/1 system-ui,sans-serif}
.ss-style-what{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dim);font:12px ui-monospace,monospace}
.ss-style-head .btn{flex:none;padding:2px 8px;font-size:12px}
.ss-style-panel .ic{width:24px;height:24px;color:var(--dim)}.ss-style-panel .ic svg{width:14px;height:14px}
.ss-style-status{flex:none;padding:5px 10px;border-bottom:1px solid var(--line);background:var(--soft);color:var(--text);font-size:12px}
.ss-style-body{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;touch-action:pan-y;padding:6px 10px}
.ss-style-group{border-bottom:1px solid var(--line)}.ss-style-group:last-child{border-bottom:0}
.ss-style-group>summary{padding:6px 0;cursor:pointer;font-weight:600;font-size:12.5px;user-select:none}
.ss-style-count{margin-left:6px;padding:0 6px;border-radius:999px;background:var(--act);color:var(--onact);font-size:11px;font-weight:600}
.ss-style-row{display:grid;grid-template-columns:86px minmax(0,1fr) 24px;align-items:center;gap:2px 6px;padding-bottom:6px}
.ss-style-label{color:var(--dim);font-size:12px}.ss-style-row.changed .ss-style-label{color:var(--link);font-weight:600}
.ss-style-controls{display:flex;align-items:center;gap:6px;min-width:0}
.ss-style-controls input:not([type=color]):not([type=range]){flex:1 1 60px;width:100%;min-width:0;height:28px;padding:3px 7px;border:1px solid var(--line);border-radius:6px;background:var(--soft);color:var(--text);font-size:16px}
.ss-style-controls input[type=color]{flex:none;width:28px;height:28px;padding:2px;border:1px solid var(--line);border-radius:6px;background:var(--soft);cursor:pointer}
.ss-style-controls input[type=range]{flex:1 1 60px;min-width:0;accent-color:var(--act)}
.ss-style-controls select{height:28px}
.ss-style-controls :disabled{opacity:.5;cursor:default}
.ss-style-warn{grid-column:1/-1;color:var(--bad);font-size:11.5px;overflow-wrap:anywhere}
@media(min-width:481px){.ss-style-controls input:not([type=color]):not([type=range]){font-size:12.5px}}
@media(max-width:640px){.ss-style-panel{top:auto;bottom:8px;max-height:min(50dvh,calc(100dvh - 120px))}}
`;

const PROBE_IDLE_MS = 180;
const OVERRIDDEN = 'Overridden by an !important rule in the app';
const GONE = 'Target element left the page';

// One panel for all pins of a pick; the pin it is open for is up to the picker. `onStyleChange` hears of every change.
export function createStyleEditorPanel({ onStyleChange = () => {}, onClose = () => {} } = {}) {
  let session = null; // { element, overrides, baseline, rows: prop -> its controls, groups: [{ props, count }] }
  let busy = false;
  let parked = null; // the control that had the focus before all were disabled
  let rafId = null;
  let probeTimer = null;
  const pendingEdits = new Map(); // prop -> value, applied once per frame
  const touched = new Set(); // to be probed once the input rests

  const badge = h('b');
  const what = h('span', { className: 'ss-style-what' });
  const resetBtn = h('button', { type: 'button', className: 'btn', textContent: 'Reset', title: 'Undo all style changes on this element', onclick: () => {
    discardPending();
    session.overrides.resetElement(session.element);
    refresh();
    onStyleChange();
  } });
  const closeBtn = h('button', { type: 'button', className: 'ic', title: 'Close (Esc)', 'aria-label': 'Close style editor', onclick: () => onClose() }, icon('close'));
  const status = h('div', { className: 'ss-style-status', role: 'status', hidden: true });
  const body = h('div', { className: 'ss-style-body' });
  const el = h('div', { className: 'ss-style-panel', role: 'group', 'aria-label': 'Style editor', hidden: true }, h('div', { className: 'ss-style-head' }, badge, what, resetBtn, closeBtn), status, body);
  const active = () => el.getRootNode().activeElement ?? null;
  const focus = (target) => target?.focus({ preventScroll: true });

  // ---------- applying ----------
  function discardPending() {
    cancelAnimationFrame(rafId);
    clearTimeout(probeTimer);
    rafId = probeTimer = null;
    pendingEdits.clear();
    touched.clear();
  }
  function applyPending() {
    cancelAnimationFrame(rafId);
    rafId = null;
    if (!session || !pendingEdits.size) return;
    const { element, overrides, baseline, rows } = session;
    for (const [prop, value] of pendingEdits) {
      let error = '';
      // Back to what the app has, which need not be a value that can be entered here.
      if (!value.trim() || value.trim() === baseline[prop]) overrides.resetProp(element, prop);
      else error = overrides.set(element, prop, value).error ?? '';
      const row = rows.get(prop);
      row.error = error;
      row.warn.textContent = error || (overrides.isOverridden(element, prop) ? OVERRIDDEN : '');
    }
    pendingEdits.clear();
    markChanged();
    onStyleChange();
  }
  function probeTouched() {
    clearTimeout(probeTimer);
    probeTimer = null;
    if (!session) return;
    for (const prop of touched) {
      const row = session.rows.get(prop);
      const overridden = session.overrides.probeImportantOverride(session.element, prop);
      if (!row.error) row.warn.textContent = overridden ? OVERRIDDEN : '';
    }
    touched.clear();
  }
  function flushPending() {
    clearTimeout(probeTimer);
    probeTimer = null;
    applyPending();
  }
  function queue(prop, value) {
    pendingEdits.set(prop, value);
    touched.add(prop);
    rafId ??= requestAnimationFrame(applyPending);
    clearTimeout(probeTimer);
    probeTimer = setTimeout(() => {
      applyPending();
      probeTouched();
    }, PROBE_IDLE_MS);
  }
  const commit = (prop) => {
    if (!session) return;
    touched.add(prop);
    flushPending();
    probeTouched();
    if (!session.rows.get(prop).error) showValue(prop);
  };

  // ---------- drawing ----------
  const valueOf = (prop) => session.overrides.getOverride(session.element, prop) ?? session.baseline[prop];
  function showValue(prop) {
    const row = session.rows.get(prop);
    const value = valueOf(prop);
    row.input.value = value;
    row.sync(value);
  }
  function markChanged() {
    const changed = new Set(session.overrides.getDeltas(session.element).map((d) => d.prop));
    for (const [prop, { row, reset }] of session.rows) {
      row.classList.toggle('changed', changed.has(prop));
      if (!changed.has(prop) && active() === reset) focus(session.rows.get(prop).input);
      reset.style.visibility = changed.has(prop) ? '' : 'hidden';
    }
    for (const { props, count } of session.groups) {
      const n = props.filter((p) => changed.has(p.prop)).length;
      count.textContent = String(n);
      count.hidden = !n;
    }
  }
  function refresh() {
    if (!session) return;
    for (const [prop, row] of session.rows) {
      showValue(prop);
      row.error = '';
      row.warn.textContent = session.overrides.isOverridden(session.element, prop) ? OVERRIDDEN : '';
    }
    markChanged();
    sync();
  }
  // Whether the controls can be used, and why not.
  function sync(message = 'Capturing original…') {
    if (!session) return;
    const gone = !session.element.isConnected;
    const off = busy || gone;
    const text = gone ? GONE : busy ? message : '';
    if (status.textContent !== text) status.textContent = text;
    status.hidden = !text;
    if (resetBtn.disabled === off) return;
    const focused = active();
    // Disabling a control takes its focus away, and with it the keys meant for this panel.
    if (off && focused && focused !== closeBtn && el.contains(focused)) {
      parked = focused;
      focus(closeBtn);
    }
    for (const control of [resetBtn, ...body.querySelectorAll('input,select,button')]) control.disabled = off;
    if (off || !parked) return;
    if (focused === closeBtn) focus(parked);
    parked = null;
  }
  function setBusy(isBusy, message) {
    const ended = busy && !isBusy;
    busy = isBusy;
    if (!ended) return sync(message);
    applyPending();
    refresh();
  }

  function buildRow(def) {
    const { prop, label } = def;
    const props = { 'aria-label': label, 'data-ss-prop': prop, onchange: () => commit(prop) };
    let input;
    let extra = null;
    let syncExtra = () => {};
    const edit = (value) => {
      syncExtra(value);
      queue(prop, value);
    };
    if (def.kind === 'enum') {
      const own = session.baseline[prop]; // can be one that is not offered, such as `list-item`
      input = h('select', { ...props, oninput: () => edit(input.value) }, ...[...(def.options.includes(own) ? [] : [own]), ...def.options].map((o) => h('option', { value: o, textContent: o })));
    } else {
      input = h('input', { type: 'text', autocomplete: 'off', spellcheck: false, ...props, oninput: () => edit(input.value) });
      const other = (type, more, read) => h('input', { type, ...more, 'data-ss-extra': prop, 'aria-label': `${label} ${type === 'color' ? 'swatch' : 'slider'}`, onchange: () => commit(prop), oninput: () => {
        input.value = read();
        queue(prop, input.value);
      } });
      if (def.kind.startsWith('color')) {
        extra = other('color', {}, () => formatColorWithAlpha(extra.value, valueOf(prop)));
        syncExtra = (value) => {
          const hex = parseCssColorToHex(value);
          if (hex) extra.value = hex;
        };
      } else if (def.kind === 'opacity') {
        extra = other('range', { min: '0', max: '1', step: '0.01' }, () => extra.value);
        syncExtra = (value) => validateStyleValue(prop, value).ok && (extra.value = value);
      }
    }
    const reset = h('button', { type: 'button', className: 'ic', title: `Reset ${label.toLowerCase()}`, 'aria-label': `Reset ${label.toLowerCase()}`, onclick: () => {
      pendingEdits.delete(prop);
      touched.delete(prop);
      session.overrides.resetProp(session.element, prop);
      refresh();
      onStyleChange();
    } }, icon('undo'));
    const warn = h('span', { className: 'ss-style-warn', role: 'status' });
    const row = h('div', { className: 'ss-style-row' }, h('span', { className: 'ss-style-label', textContent: label }), h('div', { className: 'ss-style-controls' }, extra, input), reset, warn);
    session.rows.set(prop, { row, input, reset, warn, error: '', sync: (value) => syncExtra(value), edit });
    return row;
  }

  // ---------- for the picker ----------
  function open({ number, element, label, overrides }) {
    close();
    session = { element, overrides, baseline: overrides.captureBaseline(element), rows: new Map(), groups: [] };
    busy = false;
    parked = null;
    resetBtn.disabled = false;
    badge.textContent = String(number);
    what.textContent = what.title = label;
    body.replaceChildren(...STYLE_GROUPS.map(({ label: name, props }) => {
      const count = h('span', { className: 'ss-style-count', hidden: true });
      session.groups.push({ props, count });
      return h('details', { className: 'ss-style-group', open: true }, h('summary', {}, name, count), ...props.map(buildRow));
    }));
    // On the side away from the element, and only decided here: it must not move while sizes are changed.
    const r = element.getBoundingClientRect();
    const side = r.left + r.width / 2 > innerWidth / 2 ? 'left' : 'right';
    el.style.left = side === 'left' ? '12px' : 'auto';
    el.style.right = side === 'right' ? '12px' : 'auto';
    el.hidden = false;
    refresh();
    body.scrollTop = 0;
    focus(matchMedia('(pointer:coarse)').matches ? closeBtn : session.rows.get(EDITABLE_PROPS[0].prop).input);
  }
  function close({ discard = false } = {}) {
    if (!session) return;
    if (discard) discardPending();
    else flushPending();
    discardPending(); // what is still to be probed
    session = null;
    el.hidden = true;
    body.replaceChildren();
  }

  const isStepped = (def) => def.defaultUnit !== undefined;
  // The picker takes all keys first and passes on those that are pressed in here.
  function handleKey(e) {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    const input = active();
    const def = input?.localName === 'input' && EDITABLE_PROP_MAP.get(input.dataset.ssProp);
    if (!def || !isStepped(def)) return;
    const { allowNegative, defaultUnit } = def;
    const res = stepLength(input.value, input.selectionStart ?? input.value.length, e.key === 'ArrowUp' ? 1 : -1, { shift: e.shiftKey, allowNegative, defaultUnit });
    if (!res) return;
    e.preventDefault();
    input.value = res.value;
    input.setSelectionRange(res.caret, res.caret);
    session.rows.get(def.prop).edit(res.value);
  }

  const isShown = (control) => {
    const group = control.closest('details');
    return !group || group.open || control.localName === 'summary';
  };
  const focusables = () => (session ? [...el.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),summary')].filter((c) => isShown(c) && c.style.visibility !== 'hidden') : []);

  return { el, open, close, sync, setBusy, flushPending, handleKey, focusables, isOpen: () => session !== null };
}
