// The accessibility and layout audit. It only reads the page, works in short slices, and would rather say nothing than something
// wrong: what cannot be proven is counted as not determined. Nothing in a message comes from the page.
import { componentNames, composedParent, extractElementSource, isTextControl, label, selector, verifyElementPath } from './context.js';
import { AUDIT_RULES, AUDIT_RULE_IDS, SEVERITIES } from './prefs.js';
import { redactText } from './redact.js';
import { parseCssColorToHex, parseCssColorToRgba } from './style-editor.js';
import { signatureHash } from './verify.js';

export { AUDIT_RULES, AUDIT_RULE_IDS, SEVERITIES };

export const MAX_AUDIT_GROUPS = 20; // in one message
export const MAX_FINGERPRINT_ENTRIES = 300;
const SLICE_MS = 12;
const MAX_INSTANCES = 5;
const MAX_ELS = 50; // to outline, for each group
const MAX_DESCRIBED_GROUPS = 100;
const MAX_CULPRITS = 5;
const MIN_TARGET = 24;
const OPAQUE = 0.999;
const FAR_AWAY = -999; // px: where pages put what nobody is to see

// ---------- working in slices ----------
// A message and not a timer, which a tab in the background gets once a second only.
const pause = () => new Promise((resolve) => {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => {
    port1.close();
    resolve();
  };
  port2.postMessage(0);
});

// Runs a generator that yields between its steps. `end`: 'done', 'time' or 'cancelled'.
async function inSlices(steps, { deadline = Infinity, isCancelled = () => false, onPause = () => {} } = {}) {
  let since = performance.now();
  for (;;) {
    const { done, value } = steps.next();
    if (done) return { end: isCancelled() ? 'cancelled' : 'done', value };
    const now = performance.now();
    if (now >= deadline) return { end: isCancelled() ? 'cancelled' : 'time' };
    if (now - since < SLICE_MS) continue;
    await pause();
    if (isCancelled()) return { end: 'cancelled' };
    onPause();
    since = performance.now();
  }
}

// ---------- contrast, pure ----------
const CLEAR = { r: 0, g: 0, b: 0, a: 0 };
const WHITE = { r: 255, g: 255, b: 255, a: 1 };

// `top` painted on `bottom`.
export function paintOver(top, bottom) {
  const a = top.a + bottom.a * (1 - top.a);
  if (!a) return CLEAR;
  const mix = (k) => (top[k] * top.a + bottom[k] * bottom.a * (1 - top.a)) / a;
  return { r: mix('r'), g: mix('g'), b: mix('b'), a };
}
const fade = (color, opacity) => ({ ...color, a: color.a * opacity });

// The text and what is behind it, after one more box around them: { background, opacity }.
export const addLayer = ({ text, background }, layer) => ({
  text: fade(paintOver(text, layer.background), layer.opacity),
  background: fade(paintOver(background, layer.background), layer.opacity),
});
// `layers` from the element outwards.
export function composeLayers(color, layers, canvas = WHITE) {
  const { text, background } = layers.reduce(addLayer, { text: color, background: CLEAR });
  return { text: paintOver(text, canvas), background: paintOver(background, canvas) };
}

const onScreen = ({ r, g, b }) => ({ r: Math.round(r), g: Math.round(g), b: Math.round(b) });
function luminance({ r, g, b }) {
  const [lr, lg, lb] = [r, g, b].map((v) => v / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
}
export function contrastRatio(a, b) {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
// Never rounded up to a limit that was missed.
export const truncateRatio = (ratio) => Math.floor(ratio * 100 + 1e-9) / 100;
export const requiredRatio = (fontSize, fontWeight) => (fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700) ? 3 : 4.5);

const hexOf = ({ r, g, b }) => parseCssColorToHex(`rgb(${r}, ${g}, ${b})`);

// ---------- target spacing, pure ----------
const isSmall = (t) => t.width < MIN_TARGET || t.height < MIN_TARGET;
function isCrowdedBy(small, other) {
  const [x, y] = [small.x + small.width / 2, small.y + small.height / 2];
  const dx = Math.max(other.x - x, 0, x - (other.x + other.width));
  const dy = Math.max(other.y - y, 0, y - (other.y + other.height));
  if (Math.hypot(dx, dy) < MIN_TARGET / 2) return true;
  return isSmall(other) && Math.hypot(other.x + other.width / 2 - x, other.y + other.height / 2 - y) < MIN_TARGET;
}
// Yields between its steps and returns the indexes of the small targets that are too close to another one. Sorted by their
// center, so that each is compared with its neighbors only. `isSame(a, b)`: one of them is inside the other.
export function* crowdedTargets(targets, isSame = () => false) {
  const center = (t) => t.y + t.height / 2;
  const order = targets.map((_, i) => i).sort((a, b) => center(targets[a]) - center(targets[b]));
  const reach = targets.reduce((max, t) => Math.max(max, t.height), 0) / 2 + MIN_TARGET;
  const found = [];
  for (const [at, i] of order.entries()) {
    const target = targets[i];
    if (!isSmall(target)) continue;
    let hit = false;
    for (const step of [-1, 1]) {
      for (let k = at + step, n = 0; !hit && k >= 0 && k < order.length; k += step) {
        const other = targets[order[k]];
        if (Math.abs(center(other) - center(target)) > reach) break;
        hit = isCrowdedBy(target, other) && !isSame(target, other);
        if (++n % 100 === 0) yield;
      }
    }
    if (hit) found.push(i);
    yield;
  }
  return found.sort((a, b) => a - b);
}

// ---------- what an element is ----------
const NATIVE_INTERACTIVE = 'a[href], area[href], button, input:not([type="hidden" i]), select, textarea, summary, option, iframe, embed, object, audio[controls], video[controls]';
const NAMED_BY_CONTENT = new Set(['button', 'link', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'checkbox', 'radio', 'switch']);
const FIELD_ROLES = new Set(['checkbox', 'radio', 'switch', 'combobox', 'textbox', 'searchbox', 'slider', 'spinbutton']);
const CONTROL_ROLES = new Set(['button', 'link', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option']);
const INTERACTIVE_ROLES = new Set([...FIELD_ROLES, ...CONTROL_ROLES, 'treeitem', 'gridcell']);
const FOCUS_MANAGED_ROLES = new Set(['tab', 'option', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'radio', 'treeitem', 'gridcell', 'row']);
const INTERACTIVE_DESCENDANT = [NATIVE_INTERACTIVE, '[tabindex]:not([tabindex^="-"])', ...[...INTERACTIVE_ROLES].map((r) => `[role="${r}"]`)].join(', ');
const INPUT_BUTTONS = new Set(['button', 'submit', 'reset', 'image']);
const TEXT_INPUTS = new Set(['', 'text', 'search', 'url', 'tel', 'email', 'password', 'number', 'date', 'datetime-local', 'month', 'time', 'week']);

const roleOf = (el) => (el.getAttribute('role') ?? '').trim().toLowerCase().split(/\s+/)[0];
const typeOf = (el) => (el.getAttribute('type') ?? '').trim().toLowerCase();
const hasText = (value) => typeof value === 'string' && value.trim() !== '';
const isPresentational = (role) => role === 'none' || role === 'presentation';
const isCustom = (el) => el.localName.includes('-');
const isSvg = (el) => el.localName === 'svg';
const isInEditor = (el) => el.parentElement?.isContentEditable === true; // what the user has written
function hasFocusStop(el) {
  const value = el.getAttribute('tabindex');
  return value !== null && Number.parseInt(value, 10) >= 0;
}

// Which of the three rules about names an element falls under, or null. They never overlap.
function nameRuleOf(el) {
  const role = roleOf(el);
  const tag = el.localName;
  if (isPresentational(role)) return null;
  if (tag === 'input') {
    const type = typeOf(el);
    return type === 'hidden' ? null : INPUT_BUTTONS.has(type) ? 'accessible-name' : 'form-label';
  }
  if (tag === 'select' || tag === 'textarea') return 'form-label';
  if (tag === 'button' || tag === 'summary' || ((tag === 'a' || tag === 'area') && el.hasAttribute('href'))) return 'accessible-name';
  if (tag === 'img' || (isSvg(el) && role === 'img')) return 'image-alt';
  return FIELD_ROLES.has(role) ? 'form-label' : CONTROL_ROLES.has(role) ? 'accessible-name' : null;
}

// ---------- accessible names ----------
// Whether there is one. No text is kept, and what was typed is never read.
const svgTitle = (svg) => [...svg.children].some((c) => c.localName === 'title' && hasText(c.textContent));

// What a style sheet writes counts as well, unless it is the glyph of an icon font.
function hasGeneratedText(el) {
  return ['::before', '::after'].some((pseudo) => {
    const { content } = getComputedStyle(el, pseudo);
    return /^"|^'|"$/.test(content) && hasText(content.replace(/["'\\/\s]|[\u{E000}-\u{F8FF}\u{F0000}-\u{10FFFD}]/gu, ''));
  });
}
// `isHiddenToo`: the content of an element that aria-labelledby names, which counts even if it is not displayed.
function contentNames(el, { isHiddenToo = false } = {}) {
  const nodes = el.localName === 'slot' && el.assignedNodes().length ? el.assignedNodes() : [...(el.shadowRoot?.childNodes ?? []), ...el.childNodes];
  for (const node of nodes) {
    if (node.nodeType === 3) {
      if (hasText(node.data)) return true;
      continue;
    }
    if (!(node instanceof Element) || node.matches('script, style, template, noscript')) continue;
    if (!isHiddenToo && (node.getAttribute('aria-hidden') === 'true' || (node.localName !== 'slot' && !isShown(node)))) continue;
    if (hasText(node.getAttribute('aria-label')) || hasText(node.getAttribute('title'))) return true;
    if (!isHiddenToo && labelledByNames(node)) return true;
    if (isTextControl(node)) continue;
    if (node.localName === 'img') {
      if (hasText(node.getAttribute('alt'))) return true;
      continue;
    }
    if (isSvg(node)) {
      if (svgTitle(node) || [...node.querySelectorAll('text')].some((t) => hasText(t.textContent))) return true;
      continue;
    }
    if (isCustom(node) && !node.shadowRoot) return true; // it can have a name that cannot be seen from here
    if (contentNames(node, { isHiddenToo }) || (!isHiddenToo && hasGeneratedText(node))) return true;
  }
  return false;
}
// An element without a box of its own shows its children.
const isShown = (el) => getComputedStyle(el).display === 'contents' || el.checkVisibility({ visibilityProperty: true });

// A reference is followed once, as in the specification, so it cannot go in circles.
function labelledByNames(el) {
  const ids = (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean);
  const tree = el.getRootNode();
  return ids.map((id) => tree.getElementById?.(id)).some((ref) => {
    if (!ref) return false;
    if (hasText(ref.getAttribute('aria-label')) || hasText(ref.getAttribute('title'))) return true;
    if (isTextControl(ref)) return hasNativeLabel(ref);
    if (ref.localName === 'img') return hasText(ref.getAttribute('alt'));
    return isSvg(ref) ? svgTitle(ref) : contentNames(ref, { isHiddenToo: true });
  });
}
const hasNativeLabel = (el) => [...(el.labels ?? [])].some((lbl) => hasText(lbl.getAttribute('aria-label')) || contentNames(lbl, { isHiddenToo: true }));

export function hasAccessibleName(el) {
  if (labelledByNames(el) || hasText(el.getAttribute('aria-label')) || hasNativeLabel(el)) return true;
  const tag = el.localName;
  if (tag === 'input') {
    const type = typeOf(el);
    if (type === 'image' && hasText(el.getAttribute('alt'))) return true;
    if (type === 'button' && hasText(el.getAttribute('value'))) return true;
    if ((type === 'submit' || type === 'reset') && (!el.hasAttribute('value') || hasText(el.getAttribute('value')))) return true;
  } else if (tag === 'area' || tag === 'img') {
    if (hasText(el.getAttribute('alt'))) return true;
  } else if (isSvg(el)) {
    if (svgTitle(el)) return true;
  } else if (['button', 'a', 'summary'].includes(tag) || NAMED_BY_CONTENT.has(roleOf(el))) {
    if (contentNames(el) || hasGeneratedText(el)) return true;
  }
  return hasText(el.getAttribute('title')) || hasText(el.getAttribute('placeholder')) || hasText(el.getAttribute('aria-placeholder'));
}

// ---------- click handlers ----------
const isFunction = (v) => typeof v === 'function' || (Array.isArray(v) && v.some((f) => typeof f === 'function'));
const EMPTY_FUNCTION = /^(?:function\s*[\w$]*\s*\(\)|\(\)\s*=>)\s*\{\s*\}$/;
const JUST_STOPS = /^[^{]*(?:=>|\{)\s*\{?\s*[\w$]+\.stopPropagation\(\)\s*;?\s*\}?$/; // keeps clicks from what is around it
const symbolValue = (el, name) => el[Object.getOwnPropertySymbols(el).find((s) => s.description === name)];

// Only what can be proven. A listener from addEventListener() cannot be seen.
function hasClickHandler(el) {
  const keys = Object.keys(el);
  const does = (fn) => isFunction(fn) && !(typeof fn === 'function' && JUST_STOPS.test(Function.prototype.toString.call(fn)));
  const reactProps = keys.find((k) => k.startsWith('__reactProps$'));
  if (reactProps && does(el[reactProps]?.onClick)) return true;
  const vue = el._vei?.onClick ?? symbolValue(el, '_vei')?.onClick;
  if (isFunction(vue)) return true;
  if (isFunction(el.__click) || isFunction(symbolValue(el, 'events')?.click)) return true; // Svelte 5
  if (el.hasAttribute('onclick')) return true;
  // React puts an empty function there, for Safari, also on elements that have no handler.
  const isReacts = keys.some((k) => k.startsWith('__react') || k.startsWith('_reactListening'));
  return !isReacts && does(el.onclick) && !EMPTY_FUNCTION.test(Function.prototype.toString.call(el.onclick));
}

// ---------- the audit ----------
const TARGETS = `${NATIVE_INTERACTIVE}, ${[...INTERACTIVE_ROLES].map((r) => `[role="${r}"]`).join(', ')}`;
const CLIPS = new Set(['hidden', 'clip', 'auto', 'scroll', 'overlay']);
const MISSING = {
  both: 'has a click handler, but no role and no keyboard focus',
  role: 'has a click handler, but no role',
  focus: 'has a click handler, but cannot get keyboard focus',
};

function createRun(root, rules) {
  const wants = new Set(rules);
  const findings = [];
  const unsure = [];
  const nodes = []; // in tree order
  const nameless = new Set(); // controls already reported, so an image in them is not
  const styles = new Map();
  const unseen = new Map(); // element -> whether it, or something around it, is hidden from assistive technology
  const offPage = new Map(); // element -> whether it, or something around it, is visually hidden
  const paints = new Map();
  const animated = new Set();
  const overlays = new Map(); // element -> children that can lie over its text
  const proseBlocks = new Map();

  const styleOf = (el) => {
    let cs = styles.get(el);
    if (!cs) styles.set(el, (cs = getComputedStyle(el)));
    return cs;
  };
  const report = (rule, el, message, facts = {}, { related, severity = AUDIT_RULES[rule].severity } = {}) => {
    findings.push({ rule, severity, message, el, ...(related?.length && { related }), facts });
  };
  const notDetermined = (rule, el) => unsure.push({ rule, el });
  // Exotic elements can throw at anything, which must never reach the app's console.
  const guarded = (rule, el, check) => {
    if (!wants.has(rule)) return;
    try {
      check();
    } catch {
      notDetermined(rule, el);
    }
  };
  // Of an element and all around it, remembered for each.
  const inherited = (known, el, own) => {
    const chain = [];
    let value = false;
    for (let n = el; n; n = composedParent(n)) {
      if (known.has(n)) {
        value = known.get(n);
        break;
      }
      chain.push(n);
    }
    for (const n of chain.reverse()) known.set(n, (value ||= own(n, el)));
    return value;
  };

  // ---------- who can see it ----------
  const isExposed = (el) => !inherited(unseen, el, (n) => n.getAttribute('aria-hidden') === 'true' || n.hasAttribute('inert') || n.hasAttribute('hidden'));
  const isDisplayed = (el) => el.checkVisibility({ visibilityProperty: true });
  const clipsSelf = (cs) => cs.overflowX !== 'visible' || cs.overflowY !== 'visible';
  const isVisuallyHidden = (el) => inherited(offPage, el, (n) => {
    const cs = styleOf(n);
    if (cs.display === 'contents') return false;
    if (/^inset\((?:50|100)%/.test(cs.clipPath) || (cs.position !== 'static' && /^rect\(0(?:px)?[, ]+0(?:px)?[, ]+0(?:px)?[, ]+0(?:px)?\)|^rect\(1px[, ]+1px[, ]+1px[, ]+1px\)/.test(cs.clip))) return true;
    if (['absolute', 'fixed'].includes(cs.position) && (parseFloat(cs.left) <= FAR_AWAY || parseFloat(cs.top) <= FAR_AWAY)) return true;
    if (parseFloat(cs.textIndent) <= FAR_AWAY) return true;
    if (!clipsSelf(cs)) return false;
    const r = n.getBoundingClientRect();
    return r.width <= 1 && r.height <= 1;
  });
  const isRendered = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && !(r.width <= 1 && r.height <= 1) && el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && !isVisuallyHidden(el);
  };
  const isDisabled = (el) => {
    for (let n = el; n; n = composedParent(n)) {
      if (n.matches(':disabled') || n.getAttribute('aria-disabled') === 'true') return true;
      if (n.localName === 'label' && n.control?.matches(':disabled')) return true;
    }
    return false;
  };

  // ---------- contrast ----------
  const noteAnimations = (tree) => {
    for (const animation of tree.getAnimations?.() ?? []) if (animation.playState === 'running' && animation.effect?.target) animated.add(animation.effect.target);
  };
  const isBodyOnCanvas = () => {
    const cs = styleOf(document.documentElement);
    return cs.backgroundImage === 'none' && parseCssColorToRgba(cs.backgroundColor)?.a === 0;
  };
  // What one box adds to the picture. The background of <body> is that of the whole canvas if <html> has none.
  const paintOf = (el) => {
    let paint = paints.get(el);
    if (paint) return paint;
    const cs = styleOf(el);
    const isRoot = el === document.documentElement;
    const givesAway = el === document.body && isBodyOnCanvas();
    const from = isRoot && document.body && isBodyOnCanvas() ? styleOf(document.body) : cs;
    const pseudo = ['::before', '::after'].map((name) => getComputedStyle(el, name)).filter((p) => !['none', 'normal', ''].includes(p.content) && p.display !== 'none');
    const unusual = (value, plain = 'none') => Boolean(value) && value !== plain;
    paint = {
      isBox: cs.display !== 'contents',
      isWhole: isRoot || givesAway,
      background: givesAway ? CLEAR : parseCssColorToRgba(from.backgroundColor),
      hasImage: !givesAway && from.backgroundImage !== 'none',
      opacity: Number(cs.opacity),
      hasEffect: unusual(cs.mixBlendMode, 'normal') || unusual(cs.filter) || unusual(cs.backdropFilter) || unusual(cs.maskImage) || /\btext\b/.test(cs.backgroundClip || cs.webkitBackgroundClip || ''),
      isPositioned: ['absolute', 'fixed', 'sticky'].includes(cs.position),
      hasPositionedPseudo: pseudo.some((p) => ['absolute', 'fixed'].includes(p.position)),
      clips: clipsSelf(cs),
    };
    paints.set(el, paint);
    return paint;
  };
  const isFloating = (el) => ['absolute', 'fixed'].includes(styleOf(el).position);
  // What can lie between the text and the box it is in: positioned children, also one level down, and everything in a grid,
  // whose cells can share a place.
  const overlaysOf = (el) => {
    let list = overlays.get(el);
    if (list) return list;
    const isGrid = /grid$/.test(styleOf(el).display);
    const own = (parent) => [...parent.children].filter((c) => c.dataset?.screensquire === undefined && !['SCRIPT', 'STYLE', 'TEMPLATE'].includes(c.tagName));
    list = [...own(el), ...(el.shadowRoot ? own(el.shadowRoot) : [])].flatMap((c) => (isGrid || isFloating(c) ? [c] : own(c).filter(isFloating)));
    overlays.set(el, list);
    return list;
  };
  const overlap = (a, b) => a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1;
  const holds = (outer, inner) => inner.left >= outer.left - 1 && inner.right <= outer.right + 1 && inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1;
  // Whether something that is not around the text lies in the same place.
  const isOverlaid = (el, chain, rect) => overlaysOf(el).some((c) => {
    if (chain.has(c)) return false;
    const r = c.getBoundingClientRect();
    return r.width > 1 && r.height > 1 && overlap(r, rect) && c.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  });

  const ownTextNodes = (el) => [...el.childNodes].filter((n) => n.nodeType === 3 && hasText(n.data));
  const textRect = (el) => {
    const texts = ownTextNodes(el);
    if (!texts.length) return el.getBoundingClientRect();
    const range = document.createRange();
    const rects = texts.map((n) => {
      range.selectNodeContents(n);
      return range.getBoundingClientRect();
    }).filter((r) => r.width || r.height);
    if (!rects.length) return el.getBoundingClientRect();
    return { left: Math.min(...rects.map((r) => r.left)), top: Math.min(...rects.map((r) => r.top)), right: Math.max(...rects.map((r) => r.right)), bottom: Math.max(...rects.map((r) => r.bottom)) };
  };

  // { text, background } as they are on the screen, or null when that cannot be known.
  function colorsOf(el) {
    const cs = styleOf(el);
    const color = parseCssColorToRgba(cs.webkitTextFillColor || cs.color);
    if (!color?.a) return null; // drawn in another way
    const rect = textRect(el);
    const chain = new Set();
    let layers = { text: color, background: CLEAR };
    for (let n = el; n; n = composedParent(n)) {
      const paint = paintOf(n);
      if (animated.has(n) || (paint.isBox && paint.hasEffect)) return null;
      const isCovered = layers.background.a >= OPAQUE;
      if (!isCovered && isOverlaid(n, chain, rect)) return null;
      chain.add(n);
      if (!paint.isBox) continue;
      if (!isCovered) {
        if (paint.hasImage || paint.hasPositionedPseudo || !paint.background) return null;
        // Text that sticks out of a box does not have its color behind it.
        if (n !== el && paint.background.a && !paint.isWhole && !paint.clips && !holds(n.getBoundingClientRect(), rect)) return null;
      }
      layers = addLayer(layers, { background: paint.background ?? CLEAR, opacity: paint.opacity });
      if (paint.isPositioned && layers.background.a < OPAQUE) return null;
    }
    if (layers.background.a < OPAQUE) {
      const scheme = styleOf(document.documentElement).colorScheme;
      const wanted = document.querySelector('meta[name="color-scheme"]')?.content ?? '';
      if (/dark/.test(scheme) || (/dark/i.test(wanted) && !/light/.test(scheme))) return null; // the canvas may not be white
    }
    return { text: onScreen(paintOver(layers.text, WHITE)), background: onScreen(paintOver(layers.background, WHITE)) };
  }
  function checkContrast(el) {
    const isField = el.localName === 'textarea' || (el.localName === 'input' && TEXT_INPUTS.has(typeOf(el)));
    const isButton = el.localName === 'input' && ['button', 'submit', 'reset'].includes(typeOf(el));
    if (!isField && !isButton && (el.localName === 'option' || !ownTextNodes(el).length)) return;
    if (!isRendered(el) || isDisabled(el)) return;
    const cs = styleOf(el);
    const size = parseFloat(cs.fontSize);
    if (size < 1) return;
    const colors = colorsOf(el);
    if (!colors) return notDetermined('contrast', el);
    const ratio = contrastRatio(colors.text, colors.background);
    const required = requiredRatio(size, Number(cs.fontWeight));
    if (ratio >= required) return;
    const shown = truncateRatio(ratio);
    report('contrast', el, `contrast ${shown}:1, needs ${required}:1`, { ratio: shown, required, fg: hexOf(colors.text), bg: hexOf(colors.background) });
  }

  // ---------- names and handlers ----------
  const isInNameless = (el) => {
    for (let n = composedParent(el); n; n = composedParent(n)) if (nameless.has(n)) return true;
    return false;
  };
  function checkName(el) {
    const rule = nameRuleOf(el);
    if (!rule || isInEditor(el) || (isCustom(el) && !roleOf(el))) return;
    guarded(rule, el, () => {
      if (!isDisplayed(el) || !isExposed(el)) return;
      if (rule === 'image-alt') {
        if ((el.localName === 'img' && el.hasAttribute('alt')) || hasAccessibleName(el) || isInNameless(el)) return;
        return report(rule, el, isSvg(el) ? 'it has no title or label' : 'it has no alt attribute (an empty one marks decoration)');
      }
      if (hasAccessibleName(el)) return;
      nameless.add(el);
      report(rule, el, rule === 'form-label' ? 'it has no label, title or placeholder' : 'it has no text, label or title');
    });
  }
  const isInteractive = (el) => el.matches(NATIVE_INTERACTIVE) || el.localName === 'label' || el.isContentEditable === true || (INTERACTIVE_ROLES.has(roleOf(el)) && hasFocusStop(el));
  function checkClickable(el) {
    if (['label', 'html', 'body'].includes(el.localName) || !hasClickHandler(el)) return;
    const role = roleOf(el);
    if (isPresentational(role)) return;
    const noRole = !role || role === 'generic';
    const noFocus = !hasFocusStop(el) && !FOCUS_MANAGED_ROLES.has(role);
    if (!noRole && !noFocus) return;
    if (!isRendered(el) || !isExposed(el) || el.matches(NATIVE_INTERACTIVE) || el.isContentEditable === true) return;
    for (let n = composedParent(el); n; n = composedParent(n)) if (isInteractive(n)) return;
    if (el.querySelector(INTERACTIVE_DESCENDANT) || el.shadowRoot?.querySelector(INTERACTIVE_DESCENDANT)) return;
    const r = el.getBoundingClientRect();
    const isLayer = !el.children.length && !hasText(el.textContent) && r.left <= 0 && r.top <= 0 && r.right >= document.documentElement.clientWidth && r.bottom >= innerHeight;
    if (isLayer) return;
    report('clickable', el, MISSING[noRole && noFocus ? 'both' : noRole ? 'role' : 'focus']);
  }

  // ---------- layout of one element ----------
  function checkClipped(el) {
    if (el.matches('input, select, textarea, button, option') || !ownTextNodes(el).length) return;
    const cs = styleOf(el);
    const cuts = (overflow) => overflow === 'hidden' || overflow === 'clip';
    if (!cuts(cs.overflowX) && !cuts(cs.overflowY)) return;
    if ((cs.textOverflow && cs.textOverflow !== 'clip') || !['none', ''].includes(cs.webkitLineClamp ?? 'none') || animated.has(el)) return;
    const line = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2;
    const isWide = cuts(cs.overflowX) && el.scrollWidth - el.clientWidth > 2;
    const isTall = cuts(cs.overflowY) && el.scrollHeight - el.clientHeight >= line / 2;
    if ((!isWide && !isTall) || !isRendered(el)) return;
    // By the text itself: what is too large can also be decoration.
    const [box, text] = [el.getBoundingClientRect(), textRect(el)];
    const across = isWide ? Math.max(text.right - box.right, box.left - text.left) : 0;
    const down = isTall ? Math.max(text.bottom - box.bottom, box.top - text.top) : 0;
    if (across <= 2 && down < line / 2) return;
    const overflowPx = Math.round(Math.max(across > 2 ? across : 0, down >= line / 2 ? down : 0));
    report('clipped-text', el, `${overflowPx} px of it are cut off`, { overflowPx });
  }

  // ---------- rules across elements ----------
  function* duplicateIds() {
    const trees = new Map(); // tree -> id -> elements
    for (const el of nodes) {
      const id = el.getAttribute('id');
      if (!id) continue;
      const tree = el.getRootNode();
      if (!trees.has(tree)) trees.set(tree, new Map());
      const ids = trees.get(tree);
      if (ids.has(id)) ids.get(id).push(el);
      else ids.set(id, [el]);
      yield;
    }
    for (const [tree, ids] of trees) {
      for (const [id, els] of ids) {
        yield;
        if (els.length < 2) continue;
        guarded('duplicate-id', els[1], () => {
          const q = CSS.escape(id);
          const words = ['aria-labelledby', 'aria-describedby', 'aria-controls', 'aria-owns', 'headers'].map((name) => `[${name}~="${q}"]`);
          const isReferenced = tree.querySelector([`[for="${q}"]`, `[list="${q}"]`, `[href="\\#${q}"]`, ...words].join(', ')) !== null;
          report('duplicate-id', els[1], `${els.length} elements have the same id`, { duplicates: els.length }, { related: [els[0], ...els.slice(2)], severity: isReferenced ? 'moderate' : 'minor' });
        });
      }
    }
  }
  function headingLevel(el) {
    const role = roleOf(el);
    const native = /^h([1-6])$/.exec(el.localName)?.[1];
    if (role ? role !== 'heading' : !native) return null;
    const given = Number.parseInt(el.getAttribute('aria-level') ?? '', 10);
    return given > 0 ? given : Number(native ?? 2);
  }
  function* headingOrder() {
    let before = null;
    for (const el of nodes) {
      yield;
      guarded('heading-order', el, () => {
        const level = headingLevel(el);
        if (!level || !isDisplayed(el) || !isExposed(el)) return;
        if (before && level > before.level + 1) report('heading-order', el, `level ${level} follows level ${before.level}`, { level, previousLevel: before.level }, { related: [before.el] });
        before = { el, level };
      });
    }
  }
  function* pageOverflow() {
    const html = document.documentElement;
    const keeps = (el) => el && ['hidden', 'clip'].includes(styleOf(el).overflowX);
    if (html.scrollWidth <= html.clientWidth + 1 || keeps(html) || keeps(document.body)) return;
    const isRtl = styleOf(html).direction === 'rtl';
    // By the document and not the window, so it does not matter how far the page is scrolled.
    const excess = (el) => {
      const [doc, r] = [html.getBoundingClientRect(), el.getBoundingClientRect()];
      return (isRtl ? doc.right - r.left : r.right - doc.left) - html.clientWidth;
    };
    const isPage = (el) => el === html || el === document.body;
    const isHeld = (el) => {
      for (let n = el; n && !isPage(n); n = composedParent(n)) {
        const cs = styleOf(n);
        if (cs.position === 'fixed' || (n !== el && CLIPS.has(cs.overflowX))) return true;
      }
      return false;
    };
    const culprits = [];
    for (const el of nodes) {
      yield;
      guarded('page-overflow', el, () => {
        const overflowPx = Math.round(excess(el));
        if (isPage(el) || excess(el) <= 1 || !isRendered(el) || isHeld(el)) return;
        const parent = composedParent(el);
        if (parent && !isPage(parent) && styleOf(parent).display !== 'contents' && excess(parent) > 1) return;
        culprits.push({ el, overflowPx });
      });
    }
    if (!culprits.length) notDetermined('page-overflow', html); // it scrolls, but not because of an element
    for (const { el, overflowPx } of culprits.sort((a, b) => b.overflowPx - a.overflowPx).slice(0, MAX_CULPRITS)) {
      report('page-overflow', el, `sticks out by ${overflowPx} px`, { overflowPx });
    }
  }
  const isInline = (el) => /^(?:inline|contents)/.test(styleOf(el).display);
  // Whether the block around a link has text that is not in a link. In a row of links without any, each is a target.
  function isInProse(link) {
    if (styleOf(link).display !== 'inline') return false;
    let block = composedParent(link);
    while (block && isInline(block)) block = composedParent(block);
    if (!block) return false;
    if (!proseBlocks.has(block)) {
      const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      let found = false;
      while (!found && walker.nextNode()) {
        const { data, parentElement } = walker.currentNode;
        found = hasText(data) && !parentElement?.closest('a[href], script, style, template, noscript');
      }
      proseBlocks.set(block, found);
    }
    return proseBlocks.get(block);
  }
  const isNativeCheck = (el) => el.localName === 'input' && ['checkbox', 'radio'].includes(typeOf(el)) && styleOf(el).appearance !== 'none';
  function* targetSize() {
    const targets = [];
    for (const el of nodes) {
      yield;
      guarded('target-size', el, () => {
        if (!el.matches(TARGETS) || el.localName === 'option' || !isRendered(el) || !isExposed(el) || isDisabled(el)) return;
        const rects = [el, ...(el.labels ?? [])].map((n) => n.getBoundingClientRect()).filter((r, i) => !i || (r.width && r.height));
        const [left, top] = [Math.min(...rects.map((r) => r.left)), Math.min(...rects.map((r) => r.top))];
        const [right, bottom] = [Math.max(...rects.map((r) => r.right)), Math.max(...rects.map((r) => r.bottom))];
        targets.push({ el, x: left + scrollX, y: top + scrollY, width: right - left, height: bottom - top });
      });
    }
    const isNested = (a, b) => a.el.contains(b.el) || b.el.contains(a.el) || [...(a.el.labels ?? [])].some((l) => l.contains(b.el)) || [...(b.el.labels ?? [])].some((l) => l.contains(a.el));
    for (const i of yield* crowdedTargets(targets, isNested)) {
      yield;
      const { el, width: w, height: hgt } = targets[i];
      guarded('target-size', el, () => {
        if (isNativeCheck(el) || (el.matches('a[href], [role="link"]') && isInProse(el))) return;
        const [width, height] = [w, hgt].map((v) => Math.floor(v * 10) / 10);
        report('target-size', el, `${width}×${height} px, needs 24×24 px or more space around it`, { width, height });
      });
    }
  }

  // ---------- the walk ----------
  function* walk(maxNodes) {
    noteAnimations(document);
    const skipped = new Set(['script', 'style', 'template', 'noscript', 'head']);
    const childrenOf = (el) => [...(el.shadowRoot?.children ?? []), ...el.children];
    const stack = root === document.body ? childrenOf(root).reverse() : [root];
    while (stack.length) {
      const el = stack.pop();
      if (!(el instanceof Element) || el.dataset?.screensquire !== undefined || skipped.has(el.localName)) continue;
      if (nodes.length >= maxNodes) return true;
      nodes.push(el);
      if (el.shadowRoot) noteAnimations(el.shadowRoot);
      guarded('clickable', el, () => checkClickable(el));
      if (!isSvg(el)) {
        guarded('contrast', el, () => checkContrast(el));
        guarded('clipped-text', el, () => checkClipped(el));
        const children = childrenOf(el);
        for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
      }
      try {
        checkName(el);
      } catch {
        // `matches` and the like of an exotic element
      }
      yield;
    }
    return false;
  }
  function* acrossElements() {
    if (wants.has('duplicate-id')) yield* duplicateIds();
    if (wants.has('heading-order')) yield* headingOrder();
    if (wants.has('page-overflow') && root === document.body) yield* pageOverflow();
    if (wants.has('target-size')) yield* targetSize();
  }
  return { walk, acrossElements, findings, unsure, nodes };
}

// -> { findings, scanned, scanLimited, limitedBy: 'nodes' | 'time' | null, undetermined: { rule: n }, unsure: [{ rule, el }], dropped }
// A finding: { rule, severity, message, el, related?, facts }, with elements that must not leave the page. With `cancelled`
// there are none, and the result must not be shown.
export async function runAudit({ root = document.body, rules = AUDIT_RULE_IDS, maxNodes = 5000, budgetMs = 3000, isCancelled = () => false } = {}) {
  const run = createRun(root, rules);
  const how = { deadline: performance.now() + budgetMs, isCancelled };
  let limitedBy = null;
  let { end, value: isCut } = await inSlices(run.walk(maxNodes), how);
  if (end === 'done') {
    if (isCut) limitedBy = 'nodes';
    ({ end } = await inSlices(run.acrossElements(), how));
  }
  if (end === 'time') limitedBy = 'time';
  const scan = { scanned: run.nodes.length, scanLimited: limitedBy !== null, limitedBy };
  if (end === 'cancelled') return { findings: [], ...scan, undetermined: {}, unsure: [], dropped: 0, cancelled: true };
  const findings = run.findings.filter((f) => f.el.isConnected);
  const unsure = run.unsure.filter((u) => u.el.isConnected);
  const undetermined = {};
  for (const { rule } of unsure) undetermined[rule] = (undetermined[rule] ?? 0) + 1;
  return { findings, ...scan, undetermined, unsure, dropped: run.findings.length - findings.length };
}

// ---------- groups ----------
// A row with one bad class, forty times, is one problem.
const WORSE = {
  contrast: (a, b) => a.ratio < b.ratio,
  'page-overflow': (a, b) => a.overflowPx > b.overflowPx,
  'clipped-text': (a, b) => a.overflowPx > b.overflowPx,
  'target-size': (a, b) => Math.min(a.width, a.height) < Math.min(b.width, b.height),
  'heading-order': (a, b) => a.level - a.previousLevel > b.level - b.previousLevel,
};
const shapeOf = (el) => selector(el, { nth: false });

function keyOf({ rule, el, facts }, source, treeNumber) {
  if (rule === 'duplicate-id') return [rule, treeNumber(el.getRootNode()), el.getAttribute('id')].join('\0');
  const place = source?.line ? [source.file, source.line, source.column ?? ''] : [source?.file ?? '', el.localName, shapeOf(el)];
  return [rule, ...place, ...(rule === 'contrast' ? [facts.fg, facts.bg, facts.required] : [])].join('\0');
}

const MAX_SELECTOR = 240;
function readableSelector(el, rule) {
  const text = redactText(selector(el));
  const id = rule === 'duplicate-id' ? el.getAttribute('id') : null;
  if (!id || text.split(' > ').at(-1) === redactText(`#${CSS.escape(id)}`)) return text.length > MAX_SELECTOR && id ? text.slice(-MAX_SELECTOR) : text.slice(0, MAX_SELECTOR);
  // Cut at the front, so the id, which is what this is about, stays.
  return (text + redactText(`[id="${id.replace(/["\\]/g, '\\$&').replace(/\s+/g, ' ')}"]`)).slice(-MAX_SELECTOR);
}
function describeInstance(el, rule) {
  const { selectorSteps } = verifyElementPath(el);
  const isSecret = selectorSteps?.some((step) => redactText(step) !== step); // a changed selector finds nothing
  return { selector: readableSelector(el, rule), selectorSteps: isSecret ? null : selectorSteps, tag: el.localName, text: redactText(label(el)).slice(0, 120) };
}

function* groupSteps(findings, maxInstances) {
  const trees = new Map();
  const treeNumber = (tree) => trees.get(tree) ?? trees.set(tree, trees.size).get(tree);
  const groups = new Map();
  for (const finding of findings) {
    yield;
    const { rule, severity, message, el, related = [], facts } = finding;
    const source = extractElementSource(el); // with the frames that the hub needs for React 19
    const key = keyOf(finding, source, treeNumber);
    const group = groups.get(key);
    const shown = rule === 'duplicate-id' ? [related[0], el, ...related.slice(1)].filter(Boolean) : [el];
    if (!group) {
      const { title, wcag } = AUDIT_RULES[rule];
      groups.set(key, { rule, severity, title, message, wcag, count: 1, facts, ...(source && { source }), elements: shown.slice(0, MAX_ELS) });
      continue;
    }
    group.count++;
    if (group.elements.length < MAX_ELS) group.elements.push(...shown);
    if (WORSE[rule]?.(facts, group.facts)) Object.assign(group, { facts, message });
  }
  const sorted = [...groups.values()].sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || b.count - a.count); // else as in the document
  const out = [];
  for (const [i, { elements, ...group }] of sorted.entries()) {
    const names = i < MAX_DESCRIBED_GROUPS ? componentNames(elements[0]) : [];
    const instances = [];
    for (const el of i < MAX_DESCRIBED_GROUPS ? elements.slice(0, maxInstances) : []) {
      yield;
      instances.push(describeInstance(el, group.rule));
    }
    out.push({ ...group, ...(names.length && { components: names }), instances, els: elements.map((el) => new WeakRef(el)) });
  }
  return out;
}
// The groups of some findings, worst first: { rule, severity, title, message, wcag, count, facts, source?, components?, instances, els }.
// `els` are weak references for highlighting and measuring; the first of them belong to `instances`. Null when cancelled.
export async function describeFindings(findings, { maxInstances = MAX_INSTANCES, isCancelled = () => false } = {}) {
  const { end, value } = await inSlices(groupSteps(findings, maxInstances), { isCancelled });
  return end === 'done' ? value : null;
}

// The only way out of the page: plain data, with each box as it is at this moment, or null for an element that is gone.
export function toAuditContext(groups) {
  return groups.map(({ els, instances, ...group }) => structuredClone({
    ...group,
    instances: instances.map((instance, i) => {
      const el = els[i]?.deref();
      const r = el?.isConnected ? el.getBoundingClientRect() : null;
      return { ...instance, box: r && [r.x, r.y, r.width, r.height].map(Math.round) };
    }),
  }));
}

// ---------- wording ----------
// Goes into the message box as the user's own words, so it never holds text from the page.
export function buildAuditPrompt(groups) {
  const n = groups.length;
  if (!n) return '';
  return n === 1 ? 'Fix the accessibility or layout issue in the attached audit data.' : `Fix the ${n} accessibility and layout issues in the attached audit data.`;
}
export function buildNewIssuesPrompt(groups) {
  const n = groups.length;
  if (!n) return '';
  return n === 1 ? 'Fix the accessibility or layout issue that is new since the last edit, in the attached audit data.'
    : `Fix the ${n} accessibility and layout issues that are new since the last edit, in the attached audit data.`;
}

// ---------- before and after a turn ----------
// Hashes, numbers and the color scheme only: it is kept in sessionStorage, where no text of the page belongs.
// `items`: [{ rule, tag, shape, place }], with the component or file they are in, or null.
export function buildFingerprint(items, unsureItems, { watchToken = null, route = '', width = 0, scheme = 'light', limited = false } = {}) {
  const keys = {};
  for (const { rule, tag, shape, place } of items) {
    const hash = signatureHash([rule, tag, shape].join('|'));
    // Without a place, every plain element of a tag would pass for every other.
    keys[hash] ??= { rule, moveHash: place ? signatureHash([rule, tag, place].join('|')) : null, n: 0 };
    keys[hash].n++;
  }
  const unsure = [...new Set(unsureItems.map(({ rule, tag, shape }) => signatureHash([rule, tag, shape].join('|'))))];
  const isLimited = limited || Object.keys(keys).length + unsure.length > MAX_FINGERPRINT_ENTRIES;
  // A list that was cut would make up differences.
  return { watchToken, route: signatureHash(route), width, scheme, limited: isLimited, keys: isLimited ? {} : keys, unsure: isLimited ? [] : unsure };
}

function* identitySteps(findings, unsure) {
  const identify = ({ rule, el }) => ({ rule, tag: el.localName, shape: shapeOf(el), place: componentNames(el, 1)[0] ?? extractElementSource(el)?.file ?? null });
  const items = [];
  const unsureItems = [];
  for (const [from, to] of [[findings, items], [unsure, unsureItems]]) {
    for (const x of from) {
      yield;
      to.push(identify(x));
    }
  }
  return { items, unsureItems };
}
// The fingerprint of an audit, and the hash of each finding in the same order. Null when cancelled.
export async function fingerprintAudit(result, { watchToken = null, isCancelled = () => false } = {}) {
  const limited = result.scanLimited || result.dropped > 0;
  const { end, value } = await inSlices(identitySteps(limited ? [] : result.findings, limited ? [] : result.unsure), { isCancelled });
  if (result.cancelled || end !== 'done') return null;
  const fingerprint = buildFingerprint(value.items, value.unsureItems, {
    watchToken, limited, route: location.pathname + location.search + location.hash, width: innerWidth, scheme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
  });
  return { fingerprint, hashes: value.items.map(({ rule, tag, shape }) => signatureHash([rule, tag, shape].join('|'))) };
}

// What is new and what is fixed: { newCount, fixedCount, newKeys: { hash: n } }, or null when the two cannot be compared.
export function diffFingerprints(before, after) {
  if (!before || !after || before.limited || after.limited) return null;
  if (['route', 'width', 'scheme'].some((key) => before[key] !== after[key])) return null;
  const more = (from, to) => Object.entries(to.keys).map(([hash, { moveHash, n }]) => ({ hash, moveHash, n: n - (from.keys[hash]?.n ?? 0) })).filter((x) => x.n > 0);
  const fresh = more(before, after);
  const fixed = more(after, before);
  // What has only moved in the markup is neither.
  for (const a of fresh) {
    for (const b of fixed) {
      if (!a.moveHash || a.moveHash !== b.moveHash) continue;
      const moved = Math.min(a.n, b.n);
      a.n -= moved;
      b.n -= moved;
    }
  }
  // An animation that has ended is no regression.
  const known = (list, unsure) => list.filter((x) => x.n > 0 && !unsure.includes(x.hash));
  const isNew = known(fresh, before.unsure);
  const sum = (list) => list.reduce((total, x) => total + x.n, 0);
  return { newCount: sum(isNew), fixedCount: sum(known(fixed, after.unsure)), newKeys: Object.fromEntries(isNew.map((x) => [x.hash, x.n])) };
}
