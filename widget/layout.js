// Size and position of the in-page chat panel: resizing, docking, and keeping it inside the window.
import { h } from './dom.js';
import { DEFAULT_PREFS, PANEL_BOUNDS, clampInt } from './prefs.js';

const HISTORY = 270; // width of the chat list beside the chat
const STEP = 20;
const KEY_IDLE_MS = 200;

// Goes last in the style sheet: some rules only win over the widget's own by order.
export const LAYOUT_CSS = `
/* With room beside the chat the box grows away from its edge, and the chat stays put. */
.root:not(.full) .panel:not(.hist-overlay) .hist{position:static;width:0;transition:width .18s ease-out,visibility .18s}
.root:not(.full) .panel:not(.hist-overlay) .hist.open{width:270px;transition:width .18s ease-out}
.root:not(.full) .panel:not(.hist-overlay) .hist>div{width:270px;border-right:1px solid var(--line)}
.root:not(.full) .panel:not(.hist-overlay) .hist header .ic{display:none}
.root:not(.full)[data-side=left] .panel:not(.hist-overlay) .panel-body{flex-direction:row-reverse}
.root:not(.full)[data-side=left] .panel:not(.hist-overlay) .hist{justify-content:flex-start}
.root:not(.full)[data-side=left] .panel:not(.hist-overlay) .hist>div{border-right:0;border-left:1px solid var(--line)}
.root:not(.full)[data-side=left] .panel:not(.hist-overlay) .side svg{transform:scaleX(-1)}
.root:not(.full)[data-dock=dock-right] .panel{top:0;bottom:0;right:0;left:auto;height:100dvh;--radius:0px;border-radius:0;border-top:0;border-bottom:0;border-right:0}
.root:not(.full)[data-dock=dock-left] .panel{top:0;bottom:0;left:0;right:auto;height:100dvh;--radius:0px;border-radius:0;border-top:0;border-bottom:0;border-left:0}
.root:not(.full)[data-dock^=dock-] .panel-body{border-radius:0}
.root:not(.full)[data-narrow][data-dock^=dock-] .panel{border:0}
/* The strips cover the 1px border and 7px outside it, never the panel's content. */
.ss-resize-x,.ss-resize-y,.ss-resize-xy{position:absolute;z-index:4;touch-action:none;user-select:none;outline:0}
.ss-resize-x{top:0;bottom:0;width:8px;cursor:ew-resize}
.ss-resize-y{left:0;right:0;height:8px;cursor:ns-resize}
.ss-resize-xy{width:14px;height:14px;z-index:5}
[data-side=right] .ss-resize-x{left:-8px}[data-side=left] .ss-resize-x{right:-8px}
[data-y=bottom] .ss-resize-y{top:-8px}[data-y=top] .ss-resize-y{bottom:-8px}
[data-side=right] .ss-resize-xy{left:-10px}[data-side=left] .ss-resize-xy{right:-10px}
[data-y=bottom] .ss-resize-xy{top:-10px}[data-y=top] .ss-resize-xy{bottom:-10px}
:is([data-side=right][data-y=bottom],[data-side=left][data-y=top]) .ss-resize-xy{cursor:nwse-resize}
:is([data-side=left][data-y=bottom],[data-side=right][data-y=top]) .ss-resize-xy{cursor:nesw-resize}
:is(.ss-resize-x,.ss-resize-y)::after{content:"";position:absolute;background:var(--act);opacity:0;pointer-events:none}
.ss-resize-x::after{top:var(--radius);bottom:var(--radius);width:2px}
.ss-resize-y::after{left:var(--radius);right:var(--radius);height:2px}
[data-side=right] .ss-resize-x::after{right:0}[data-side=left] .ss-resize-x::after{left:0}
[data-y=bottom] .ss-resize-y::after{bottom:0}[data-y=top] .ss-resize-y::after{top:0}
:is(.ss-resize-x,.ss-resize-y):hover::after,.panel.resizing :is(.ss-resize-x,.ss-resize-y)::after{opacity:1}
:is(.ss-resize-x,.ss-resize-y):focus-visible::after{opacity:1;background:var(--link)}
.panel.resizing,.panel.resizing .hist{transition:none!important}
.root.full :is(.ss-resize-x,.ss-resize-y,.ss-resize-xy),.root:not(.full)[data-narrow] :is(.ss-resize-x,.ss-resize-y,.ss-resize-xy){display:none}
`;

// The room there is, without a classic scrollbar. The height is the window's own, because a page
// without a doctype reports the height of the whole document as clientHeight.
export function viewport(el) {
  const doc = el?.ownerDocument ?? document;
  const win = doc.defaultView ?? window;
  const cw = doc.documentElement?.clientWidth;
  return {
    vw: cw > 0 && cw <= win.innerWidth ? cw : win.innerWidth,
    vh: win.innerHeight,
  };
}

const isDocked = (panelPrefs) => panelPrefs.mode === 'dock-left' || panelPrefs.mode === 'dock-right';

// What the saved size comes to in this window. The only place that clamps to the viewport.
export function effectiveDimensions(panelPrefs, { vw, vh }) {
  const narrow = vw <= 480;
  const gap = narrow ? 8 : 16;
  const docked = isDocked(panelPrefs);
  let maxW;
  let maxH;
  if (docked) {
    maxW = narrow ? vw : Math.max(280, Math.min(PANEL_BOUNDS.maxWidth, vw - 48));
    maxH = vh;
  } else {
    maxW = Math.max(240, vw - 2 * gap);
    maxH = Math.max(240, narrow ? Math.min(Math.floor((vh * 7) / 10), vh - 2 * gap) : vh - 2 * gap);
    maxH = Math.min(PANEL_BOUNDS.maxHeight, maxH);
  }
  maxW = Math.min(PANEL_BOUNDS.maxWidth, maxW);
  const width = Math.round(Math.min(docked ? panelPrefs.dockWidth : panelPrefs.width, maxW));
  return {
    width,
    height: Math.round(docked ? vh : Math.min(panelPrefs.height, maxH)),
    minW: Math.min(PANEL_BOUNDS.minWidth, maxW),
    minH: docked ? vh : Math.min(PANEL_BOUNDS.minHeight, maxH),
    maxW,
    maxH,
    gap,
    borderX: docked ? (narrow ? 0 : 1) : 2,
    histOverlay: vw < 692 || width + HISTORY + (docked ? 48 : 2 * gap) > vw,
    narrow,
    docked,
  };
}

// Takes over only the axes that really changed on screen, so a size the window has no room for stays saved.
export function applyAxisResize(panelPrefs, { axis, startEff, width, height }) {
  const docked = isDocked(panelPrefs);
  const nextW = clampInt(width, startEff.minW, startEff.maxW, startEff.width);
  const nextH = clampInt(height, startEff.minH, startEff.maxH, startEff.height);
  const xChanged = (axis === 'x' || axis === 'xy') && startEff.maxW > startEff.minW && nextW !== startEff.width;
  const yChanged = !docked && (axis === 'y' || axis === 'xy') && startEff.maxH > startEff.minH && nextH !== startEff.height;
  if (!xChanged && !yChanged) return { panel: panelPrefs, changed: false };
  const next = { ...panelPrefs };
  if (xChanged) next[docked ? 'dockWidth' : 'width'] = clampInt(nextW, PANEL_BOUNDS.minWidth, PANEL_BOUNDS.maxWidth);
  if (yChanged) next.height = clampInt(nextH, PANEL_BOUNDS.minHeight, PANEL_BOUNDS.maxHeight);
  return { panel: next, changed: true };
}

export function resetAxisSize(panelPrefs, axis) {
  const { width, height, dockWidth } = DEFAULT_PREFS.panel;
  if (axis === 'x') return { ...panelPrefs, ...(isDocked(panelPrefs) ? { dockWidth } : { width }) };
  if (axis === 'y') return { ...panelPrefs, height };
  return { ...panelPrefs, width, height };
}

// Adds the resize handles to the panel and keeps its size, side and history layout up to date.
export function attachPanelLayout({ root, panel, getPanelPrefs, onCommit, onLayout }) {
  let drag = null; // set while a handle is held
  let kbTimer = 0;
  let activePreview = null; // shown but not saved yet

  function apply(panelPrefs) {
    const { mode } = panelPrefs;
    const eff = effectiveDimensions(panelPrefs, viewport(panel));
    const side = mode === 'dock-left' ? 'left' : mode === 'dock-right' ? 'right' : (root.dataset.x || 'right');
    root.dataset.dock = mode;
    root.dataset.side = side;
    if (eff.narrow) root.dataset.narrow = '';
    else delete root.dataset.narrow;
    root.style.setProperty('--w', `${eff.width}px`);
    root.style.setProperty('--h', `${eff.height}px`);
    root.style.setProperty('--bx', `${eff.borderX}px`);
    root.style.setProperty('--gap', `${eff.gap}px`);
    panel.classList.toggle('hist-overlay', eff.histOverlay);
    handleY.hidden = eff.docked;
    handleXY.hidden = eff.docked;
    for (const [handle, min, max, now] of [[handleX, eff.minW, eff.maxW, eff.width], [handleY, eff.minH, eff.maxH, eff.height]]) {
      handle.setAttribute('aria-valuemin', min);
      handle.setAttribute('aria-valuemax', max);
      handle.setAttribute('aria-valuenow', now);
    }
    onLayout?.({ histOverlay: eff.histOverlay, effective: eff, mode, side, panelPrefs });
  }
  // Preferences that arrive during a resize must not move the panel under the user's hand.
  const sync = () => apply(activePreview ?? getPanelPrefs());

  function commitKeyboard() {
    if (!kbTimer) return;
    clearTimeout(kbTimer);
    kbTimer = 0;
    const committed = activePreview;
    activePreview = null;
    onCommit(committed);
  }

  // Which way each axis grows: away from the edge the panel is attached to.
  const growX = () => (root.dataset.side === 'left' ? 1 : -1);
  const growY = () => (root.dataset.y === 'top' ? 1 : -1);

  function startDrag(e, axis) {
    if (e.button !== 0 || drag) return;
    commitKeyboard();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    e.preventDefault();
    panel.classList.add('resizing');
    const base = getPanelPrefs();
    activePreview = base;
    drag = {
      handle, axis, base, pointerId: e.pointerId, changed: false,
      x: e.clientX, y: e.clientY, dirX: growX(), dirY: growY(),
      startEff: effectiveDimensions(base, viewport(panel)),
    };
  }
  function moveDrag(e) {
    if (e.pointerId !== drag?.pointerId) return;
    const { axis, base, startEff } = drag;
    const res = applyAxisResize(base, {
      axis,
      startEff,
      width: startEff.width + drag.dirX * (e.clientX - drag.x),
      height: startEff.height + drag.dirY * (e.clientY - drag.y),
    });
    activePreview = res.panel;
    drag.changed = res.changed;
    apply(activePreview);
  }
  function endDrag(e, keep) {
    if (e.pointerId !== drag?.pointerId) return;
    const { handle, pointerId, changed } = drag;
    const committed = activePreview;
    drag = null; // first, because releasing the pointer reports it as lost
    activePreview = null;
    if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
    panel.classList.remove('resizing');
    if (keep && changed) onCommit(committed);
    else sync();
  }

  function reset(axis) {
    const next = resetAxisSize(activePreview ?? getPanelPrefs(), axis);
    clearTimeout(kbTimer);
    kbTimer = 0;
    activePreview = null;
    apply(next);
    onCommit(next);
  }

  const KEYS = { x: { ArrowLeft: -1, ArrowRight: 1 }, y: { ArrowUp: -1, ArrowDown: 1 } };
  function onKeydown(e, axis) {
    const dir = KEYS[axis][e.key];
    if ((!dir && e.key !== 'Home') || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    if (drag) return;
    const base = activePreview ?? getPanelPrefs();
    let next;
    if (dir) {
      const startEff = effectiveDimensions(base, viewport(panel));
      const delta = dir * (axis === 'x' ? growX() : growY()) * (e.shiftKey ? 2 * STEP : STEP);
      const res = applyAxisResize(base, { axis, startEff, width: startEff.width + delta, height: startEff.height + delta });
      if (!res.changed) return;
      next = res.panel;
    } else {
      next = resetAxisSize(base, axis);
      if (Object.keys(next).every((k) => next[k] === base[k])) return;
    }
    activePreview = next;
    clearTimeout(kbTimer);
    kbTimer = setTimeout(commitKeyboard, KEY_IDLE_MS);
    apply(next);
  }

  const makeHandle = (axis, props) => h('div', {
    className: `ss-resize-${axis}`,
    ...props,
    onpointerdown: (e) => startDrag(e, axis),
    onpointermove: moveDrag,
    onpointerup: (e) => endDrag(e, true),
    onpointercancel: (e) => endDrag(e, false),
    onlostpointercapture: (e) => endDrag(e, false),
    ondblclick: () => reset(axis),
  });
  const separator = (axis, orientation, label) => makeHandle(axis, {
    role: 'separator',
    'aria-orientation': orientation,
    'aria-label': label,
    tabIndex: 0,
    onkeydown: (e) => onKeydown(e, axis),
    onkeyup: (e) => (KEYS[axis][e.key] || e.key === 'Home') && commitKeyboard(),
    onblur: commitKeyboard,
  });
  const handleX = separator('x', 'vertical', 'Resize panel width');
  const handleY = separator('y', 'horizontal', 'Resize panel height');
  const handleXY = makeHandle('xy', { 'aria-hidden': 'true' });
  panel.append(handleX, handleY, handleXY);

  return {
    sync,
    destroy() {
      clearTimeout(kbTimer);
      kbTimer = 0;
      drag = null;
      activePreview = null;
      panel.classList.remove('resizing');
      for (const handle of [handleX, handleY, handleXY]) handle.remove(); // their listeners go with them
    },
  };
}
