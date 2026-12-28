// Lets the user point at an element of the page. A transparent shield takes every pointer event, so the app sees none.
import { componentName, elementSourceHint, selector } from './context.js';
import { h } from './dom.js';

export const PICKER_CSS = `
.el-picker-shield{position:fixed;inset:0;z-index:2147483647;pointer-events:auto;cursor:crosshair;background:transparent;touch-action:none;outline:0}
.el-picker-box{position:fixed;pointer-events:none;border:2px solid var(--act);background:color-mix(in srgb,var(--act) 14%,transparent);border-radius:3px}
.el-picker-badge{position:fixed;pointer-events:none;max-width:min(420px,calc(100vw - 8px));height:22px;padding:0 7px;border-radius:4px;border:1px solid var(--act);background:var(--bg);color:var(--text);font:12px/20px ui-monospace,monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.el-picker-badge b{color:var(--link);font-weight:600;margin-right:6px}
.el-picker-src{color:var(--dim);margin-right:6px}
.el-picker-bar{position:fixed;left:50%;top:12px;transform:translateX(-50%);pointer-events:auto;cursor:default;display:flex;align-items:center;gap:10px;width:max-content;max-width:calc(100vw - 16px);padding:6px 8px 6px 12px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--text);font-size:13px}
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

// Resolves with the chosen element, or null when cancelled.
export async function pickElement({ root }) {
  const shadow = root.getRootNode();
  let base = null; // what the pointer is over
  let current = null; // what is highlighted: `base` or one of its ancestors
  let trail = []; // the way back down
  let finish;
  const picked = new Promise((resolve) => (finish = resolve));

  const box = h('div', { className: 'el-picker-box', hidden: true });
  const badge = h('div', { className: 'el-picker-badge', hidden: true });
  const cancel = h('button', { type: 'button', className: 'btn', textContent: 'Cancel', onclick: () => finish(null) });
  const bar = h('div', { className: 'el-picker-bar' }, 'Click to capture · ↑ parent · ↓ child · Esc cancel', cancel);
  const shield = h('div', { className: 'el-picker-shield', tabIndex: -1, 'aria-label': 'Pick a page element' }, box, badge, bar);

  const draw = () => {
    if (current && !current.isConnected) {
      base = current = null;
      trail = [];
    }
    box.hidden = badge.hidden = !current;
    if (!current) return;
    const r = current.getBoundingClientRect();
    box.style.cssText = `left:${r.x}px;top:${r.y}px;width:${r.width}px;height:${r.height}px`;
    const left = Math.max(4, Math.min(r.x, innerWidth - badge.offsetWidth - 4));
    const top = r.top < 30 ? r.bottom + 4 : r.top - 26;
    badge.style.cssText = `left:${left}px;top:${Math.max(4, Math.min(top, innerHeight - 26))}px`;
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
  const aim = (e) => {
    const hit = deepElementAt(e.clientX, e.clientY);
    if (hit === base) return;
    base = hit;
    trail = [];
    highlight(hit);
  };

  // Settles on `click`, the last event of a press, so that no part of it can reach the app once the shield is gone.
  const onPointer = (e) => {
    e.stopPropagation();
    if (e.type === 'click' || e.type === 'contextmenu') e.preventDefault();
    if (e.type === 'pointermove') aim(e);
    else if (e.type === 'pointerdown' && e.isPrimary && e.button === 0 && (e.pointerType === 'touch' || !current)) aim(e);
    else if (e.type === 'click' && e.button === 0 && current) finish(current);
  };
  const onKey = (e) => {
    e.stopImmediatePropagation();
    if (e.ctrlKey || e.metaKey) return; // reload, zoom and the like stay with the browser
    e.preventDefault();
    if (e.type !== 'keydown') return;
    const onCancel = shadow.activeElement === cancel;
    if (e.key === 'Escape') finish(null);
    else if (e.key === 'Tab') (onCancel ? shield : cancel).focus({ preventScroll: true });
    else if (onCancel && (e.key === 'Enter' || e.key === ' ')) finish(null);
    else if (e.key === 'Enter') {
      if (current) finish(current);
    } else if (e.key === 'ArrowUp') {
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
    for (const type of POINTER) {
      shield.addEventListener(type, onPointer);
      bar.addEventListener(type, (e) => e.stopPropagation());
    }
    for (const type of KEYS) addEventListener(type, onKey, true);
    addEventListener('scroll', draw, true);
    addEventListener('resize', draw);
    root.append(shield);
    shield.focus({ preventScroll: true });
    return await picked;
  } finally {
    for (const type of KEYS) removeEventListener(type, onKey, true);
    removeEventListener('scroll', draw, true);
    removeEventListener('resize', draw);
    shield.remove();
  }
}
