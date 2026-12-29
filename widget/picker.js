// Lets the user point at one or more elements of the page. A transparent shield takes every pointer event, so the app sees none.
import { componentName, elementSourceHint, selector } from './context.js';
import { h } from './dom.js';
import { scrollableAncestors } from './verify.js';

export const PICKER_CSS = `
.el-picker-shield{position:fixed;inset:0;z-index:2147483647;pointer-events:auto;cursor:crosshair;background:transparent;touch-action:none;outline:0}
.el-picker-box{position:fixed;pointer-events:none;border:2px solid var(--act);background:color-mix(in srgb,var(--act) 14%,transparent);border-radius:3px}
.el-picker-badge{position:fixed;pointer-events:none;max-width:min(420px,calc(100vw - 8px));height:22px;padding:0 7px;border-radius:4px;border:1px solid var(--act);background:var(--bg);color:var(--text);font:12px/20px ui-monospace,monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.el-picker-badge b{color:var(--link);font-weight:600;margin-right:6px}
.el-picker-src{color:var(--dim);margin-right:6px}
.el-picker-bar{position:fixed;left:50%;top:12px;transform:translateX(-50%);pointer-events:auto;cursor:default;display:flex;align-items:center;gap:10px;width:max-content;max-width:calc(100vw - 16px);padding:6px 8px 6px 12px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--text);font-size:13px}
.el-picker-bar .btn,.el-picker-note .btn{flex:none}
.el-picker-pin{position:fixed;width:22px;height:22px;display:grid;place-items:center;border-radius:50%;border:2px solid var(--bg);box-shadow:0 0 0 1px var(--act);background:var(--act);color:var(--onact);font:600 11px/1 system-ui,sans-serif;pointer-events:auto;cursor:pointer;user-select:none}
.el-picker-note{position:fixed;pointer-events:auto;cursor:default;display:flex;flex-direction:column;gap:6px;width:min(280px,calc(100vw - 16px));padding:8px;border:1px solid var(--act);border-radius:8px;background:var(--bg);color:var(--text);font-size:13px}
.el-picker-note>div{display:flex;align-items:center;gap:6px;min-width:0}
.el-picker-note b{flex:none;width:18px;height:18px;display:grid;place-items:center;border-radius:50%;background:var(--act);color:var(--onact);font:600 11px/1 system-ui,sans-serif}
.el-picker-what{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dim);font:12px ui-monospace,monospace}
.el-picker-note input{flex:1;min-width:0;padding:5px 8px;border:1px solid var(--line);border-radius:6px;background:var(--soft);color:var(--text);font-size:16px}
.el-picker-note input::placeholder{color:var(--dim)}
@media(min-width:481px){.el-picker-note input{font-size:13px}}
`;

const POINTER = ['pointermove', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'contextmenu'];
const KEYS = ['keydown', 'keyup', 'keypress'];

const hasSize = (el) => {
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
};

// The topmost page element at a viewport point, looking inside open shadow roots.
export function deepElementAt(x, y) {
  let hit = document.elementsFromPoint(x, y).find((el) =>
    !el.closest('[data-screensquire]') && el !== document.documentElement && el !== document.body && hasSize(el));
  while (typeof hit?.shadowRoot?.elementsFromPoint === 'function') {
    const tree = hit.shadowRoot;
    // Chromium also lists the host and what is behind it.
    const inner = tree.elementsFromPoint(x, y).find((el) => el.getRootNode() === tree && hasSize(el));
    if (!inner) break;
    hit = inner;
  }
  return hit ?? null;
}

function parentOf(el) {
  const tree = el.getRootNode();
  const up = el.parentElement ?? (tree instanceof ShadowRoot ? tree.host : null);
  return up === document.body || up === document.documentElement ? null : up;
}

// Whether any part of an element can be seen: inside the window and every pane around it.
export function isOnScreen(el) {
  if (!el.isConnected) return false;
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height) return false;
  let [left, top, right, bottom] = [Math.max(r.left, 0), Math.max(r.top, 0), Math.min(r.right, innerWidth), Math.min(r.bottom, innerHeight)];
  for (const pane of scrollableAncestors(el)) {
    if (pane === el) continue;
    const p = pane.getBoundingClientRect();
    [left, top, right, bottom] = [Math.max(left, p.left), Math.max(top, p.top), Math.min(right, p.right), Math.min(bottom, p.bottom)];
  }
  return right > left && bottom > top;
}

const LINE_PX = 16;
// The innermost pane at `el` that a wheel turn would scroll, or null for the page itself.
function paneFor(el, dx, dy) {
  const scrolls = (overflow) => overflow !== 'hidden' && overflow !== 'clip';
  return scrollableAncestors(el).find((n) => {
    const { overflowX, overflowY } = getComputedStyle(n);
    const canScrollX = dx && scrolls(overflowX) && (dx < 0 ? n.scrollLeft > 0 : n.scrollLeft + n.clientWidth < n.scrollWidth - 1);
    const canScrollY = dy && scrolls(overflowY) && (dy < 0 ? n.scrollTop > 0 : n.scrollTop + n.clientHeight < n.scrollHeight - 1);
    return canScrollX || canScrollY;
  }) ?? null;
}

const HINT = 'Click elements to pick · ↑ parent · ↓ child · Esc cancel';
const MAX_NOTE = 500;

// Resolves with every pin in order, as { element, note }, or null when cancelled. An element can have left the page since.
export async function pickElement({ root, maxPicks = 10 }) {
  const limit = Math.max(1, maxPicks);
  const shadow = root.getRootNode();
  const pins = []; // { element, note, markerEl }
  let activePinIndex = -1; // whose note is open
  let base = null; // what the pointer is over
  let current = null; // what is highlighted: `base` or one of its ancestors
  let trail = []; // the way back down
  let lastPointer = null; // { x, y }
  let message = null; // shown in the bar for a moment
  let messageTimer = null;
  let finish;
  const picked = new Promise((resolve) => (finish = resolve));

  const button = (text, run, className = 'btn') => h('button', { type: 'button', className, textContent: text, onclick: run });
  const box = h('div', { className: 'el-picker-box', hidden: true });
  const badge = h('div', { className: 'el-picker-badge', hidden: true });
  const says = h('span', { role: 'status' });
  const undoBtn = button('Undo', () => removePin(pins.length - 1));
  const addBtn = button('Add', () => confirm(), 'btn main');
  const cancelBtn = button('Cancel', () => finish(null));
  const bar = h('div', { className: 'el-picker-bar' }, says, undoBtn, addBtn, cancelBtn);
  const noteNumber = h('b');
  const noteWhat = h('span', { className: 'el-picker-what' });
  const noteInput = h('input', { type: 'text', maxlength: MAX_NOTE, placeholder: 'Optional note… (Enter to add)', 'aria-label': 'Note for this element', autocomplete: 'off' });
  const removeBtn = button('Remove', () => removePin(activePinIndex));
  const note = h('div', { className: 'el-picker-note', hidden: true }, h('div', {}, noteNumber, noteWhat), h('div', {}, noteInput, removeBtn));
  const shield = h('div', { className: 'el-picker-shield', tabIndex: -1, 'aria-label': 'Pick page elements' }, box, badge, note, bar);
  const toShield = () => shield.focus({ preventScroll: true });

  const drawPins = () => {
    const clamp = (v, max) => Math.max(2, Math.min(v, max));
    pins.forEach(({ element, markerEl }, i) => {
      markerEl.textContent = String(i + 1);
      markerEl.hidden = !isOnScreen(element);
      if (markerEl.hidden) return; // an open note stays where it was, so what is typed is not lost
      const r = element.getBoundingClientRect();
      const [left, top] = [clamp(r.left - 11, innerWidth - 24), clamp(r.top - 11, innerHeight - 24)];
      markerEl.style.cssText = `left:${left}px;top:${top}px`;
      if (i !== activePinIndex) return;
      // Over the element rather than on it, if there is room.
      const height = note.offsetHeight;
      const noteTop = r.top - height - 16 >= 0 ? r.top - height - 16 : r.bottom + 8;
      note.style.cssText = `left:${clamp(left + 28, innerWidth - note.offsetWidth - 4)}px;top:${clamp(noteTop, innerHeight - height - 4)}px`;
    });
  };
  const draw = () => {
    if (current && !current.isConnected) {
      base = current = null;
      trail = [];
    }
    box.hidden = badge.hidden = !current;
    if (current) {
      const r = current.getBoundingClientRect();
      box.style.cssText = `left:${r.x}px;top:${r.y}px;width:${r.width}px;height:${r.height}px`;
      const left = Math.max(4, Math.min(r.x, innerWidth - badge.offsetWidth - 4));
      const top = r.top < 30 ? r.bottom + 4 : r.top - 26;
      badge.style.cssText = `left:${left}px;top:${Math.max(4, Math.min(top, innerHeight - 26))}px`;
    }
    drawPins();
  };
  const drawBar = () => {
    const n = pins.length;
    says.textContent = message ?? (!n ? HINT : n >= limit ? `Limit reached (${limit}) · Press Enter or click Add` : `${n} selected · Click more or press Enter`);
    const focused = shadow.activeElement;
    undoBtn.hidden = addBtn.hidden = !n;
    addBtn.textContent = `Add (${n})`;
    if (!n && (focused === undoBtn || focused === addBtn)) toShield();
  };
  const say = (text) => {
    message = text;
    clearTimeout(messageTimer);
    messageTimer = setTimeout(() => {
      message = null;
      drawBar();
    }, 1800);
    drawBar();
  };
  const highlight = (el) => {
    current = el;
    if (el) {
      const name = componentName(el);
      const src = elementSourceHint(el);
      badge.replaceChildren(
        ...(name ? [h('b', { textContent: name })] : []),
        ...(src ? [h('span', { className: 'el-picker-src', textContent: src })] : []),
        selector(el),
      );
    }
    draw();
  };
  const aimAt = (x, y) => {
    const hit = deepElementAt(x, y);
    if (hit === base) return draw();
    base = hit;
    trail = [];
    highlight(hit);
  };

  // ---------- pins and their notes ----------
  const closeNote = ({ save }) => {
    if (activePinIndex < 0) return;
    if (save) pins[activePinIndex].note = noteInput.value.slice(0, MAX_NOTE);
    activePinIndex = -1;
    note.hidden = true;
  };
  const openNote = (index) => {
    closeNote({ save: true });
    activePinIndex = index;
    const { element, note: text } = pins[index];
    noteNumber.textContent = String(index + 1);
    const name = componentName(element);
    noteWhat.textContent = noteWhat.title = `${name ? `${name} ` : ''}${selector(element)}`;
    noteInput.value = text;
    note.hidden = false;
    drawPins();
    if (!matchMedia('(pointer:coarse)').matches) noteInput.focus({ preventScroll: true }); // no keyboard popping up on a phone
  };
  const addPin = (element, { withNote = true } = {}) => {
    closeNote({ save: true });
    const known = pins.findIndex((p) => p.element === element);
    if (known >= 0) {
      if (withNote) openNote(known);
      return;
    }
    if (pins.length >= limit) return say(`Only ${limit} can be added · Press Enter or click Add`);
    const pin = { element, note: '', markerEl: h('div', { className: 'el-picker-pin', title: 'Edit note or remove' }) };
    pin.markerEl.addEventListener('click', (e) => e.button === 0 && openNote(pins.indexOf(pin)));
    isolate(pin.markerEl);
    pins.push(pin);
    note.before(pin.markerEl);
    drawBar();
    drawPins();
    if (withNote) openNote(pins.length - 1);
  };
  const removePin = (index) => {
    if (!pins[index]) return;
    closeNote({ save: index !== activePinIndex });
    pins.splice(index, 1)[0].markerEl.remove();
    drawBar();
    drawPins();
    toShield();
  };
  const confirm = () => {
    closeNote({ save: true });
    finish(pins.length ? pins.map(({ element, note: text }) => ({ element, note: text })) : null);
  };

  // ---------- input ----------
  const isolate = (el) => {
    for (const type of POINTER) el.addEventListener(type, (e) => e.stopPropagation());
  };
  // Pins on `click`, the last event of a press, so that no part of it can reach the app once the shield is gone.
  const onPointer = (e) => {
    e.stopPropagation();
    if (e.type === 'click' || e.type === 'contextmenu') e.preventDefault();
    if (e.type === 'pointermove' || e.type === 'pointerdown') lastPointer = { x: e.clientX, y: e.clientY };
    if (e.type === 'pointermove') aimAt(e.clientX, e.clientY);
    else if (e.type === 'pointerdown' && e.isPrimary && e.button === 0 && (e.pointerType === 'touch' || !current)) aimAt(e.clientX, e.clientY);
    else if (e.type === 'click' && e.button === 0 && current) addPin(current);
  };
  const onWheel = (e) => {
    e.stopPropagation();
    if (e.ctrlKey || e.metaKey) return; // zoom stays with the browser
    e.preventDefault();
    const unit = (page) => (e.deltaMode === WheelEvent.DOM_DELTA_LINE ? LINE_PX : e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? page : 1);
    const [left, top] = [e.deltaX * unit(innerWidth), e.deltaY * unit(innerHeight)];
    const hit = deepElementAt(e.clientX, e.clientY);
    ((hit && paneFor(hit, left, top)) ?? window).scrollBy({ left, top, behavior: 'instant' });
    lastPointer = { x: e.clientX, y: e.clientY };
    aimAt(e.clientX, e.clientY);
  };
  // What is under a resting pointer changes when the page scrolls.
  const onScroll = () => (lastPointer ? aimAt(lastPointer.x, lastPointer.y) : draw());

  const onNoteKey = (e) => {
    if (e.isComposing || e.keyCode === 229) return; // choosing a word in an input method
    if (e.key === 'Enter') {
      e.preventDefault();
      if (e.repeat) return; // still held from adding the pin
      if (!e.shiftKey) return confirm();
      closeNote({ save: true });
      toShield();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeNote({ save: false });
      toShield();
    } else if (e.key === 'Tab') moveFocus(e);
  };
  const moveFocus = (e) => {
    e.preventDefault();
    const stops = [shield, ...(note.hidden ? [] : [noteInput, removeBtn]), ...[undoBtn, addBtn, cancelBtn].filter((b) => !b.hidden)];
    const at = Math.max(0, stops.indexOf(shadow.activeElement));
    stops[(at + (e.shiftKey ? -1 : 1) + stops.length) % stops.length].focus({ preventScroll: true });
  };
  const onKey = (e) => {
    e.stopImmediatePropagation();
    const focused = shadow.activeElement;
    if (focused === noteInput) {
      if (e.type === 'keydown' && !e.ctrlKey && !e.metaKey) onNoteKey(e);
      return;
    }
    if (e.ctrlKey || e.metaKey) return; // reload, zoom and the like stay with the browser
    e.preventDefault();
    if (e.type !== 'keydown') return;
    const onButton = [undoBtn, addBtn, cancelBtn, removeBtn].includes(focused);
    if (e.key === 'Escape') {
      if (focused !== removeBtn) return finish(null);
      closeNote({ save: false });
      toShield();
    } else if (e.key === 'Tab') moveFocus(e);
    else if (onButton && (e.key === 'Enter' || e.key === ' ')) {
      if (!e.repeat) focused.click();
    } else if (e.key === 'Enter') {
      if (e.repeat) return;
      if (e.shiftKey) {
        if (current) addPin(current, { withNote: false });
      } else if (pins.length) confirm();
      else if (current) addPin(current);
    } else if (e.key === 'Backspace' || e.key === 'Delete') removePin(pins.length - 1);
    else if (e.key === 'ArrowUp') {
      const up = current && parentOf(current);
      if (!up) return;
      trail.push(current);
      highlight(up);
    } else if (e.key === 'ArrowDown') {
      let down = trail.pop();
      while (down && !down.isConnected) down = trail.pop();
      if (down) highlight(down);
    }
  };

  try {
    for (const type of POINTER) shield.addEventListener(type, onPointer);
    isolate(bar);
    isolate(note);
    shield.addEventListener('wheel', onWheel, { passive: false });
    for (const type of KEYS) addEventListener(type, onKey, true);
    addEventListener('scroll', onScroll, true);
    addEventListener('resize', onScroll);
    drawBar();
    root.append(shield);
    toShield();
    return await picked;
  } finally {
    for (const type of KEYS) removeEventListener(type, onKey, true);
    removeEventListener('scroll', onScroll, true);
    removeEventListener('resize', onScroll);
    clearTimeout(messageTimer);
    shield.remove();
  }
}
