// Checks in the running app what a turn's edits did: the status bar on a `changes` card, finding the captured target again,
// and comparing it before and after. Everything here lives in memory only.
import { h, icon, plural } from './dom.js';
import { problemSignature } from './triage.js';

export const VERIFY_SETTLE_MS = 800;
export const VERIFY_THROTTLE_MS = 100;
export const MAX_VERIFY_ENTRIES = 30;
export const MAX_VERIFY_IMAGES = 5; // full-size images kept in the tab of the user's app
export const MAX_SEEN_SIGNATURES = 500;

// ---------- problems seen in this session ----------
export function createSeenSignatureTracker({ maxSignatures = MAX_SEEN_SIGNATURES } = {}) {
  const seen = new Set(); // oldest first
  const record = (problem) => {
    const sig = problemSignature(problem);
    seen.delete(sig);
    seen.add(sig);
    if (seen.size > maxSignatures) seen.delete(seen.values().next().value);
  };
  return {
    record,
    seed: (list) => list.forEach(record),
    snapshot: () => new Set(seen),
    has: (sig) => seen.has(sig),
    size: () => seen.size,
  };
}

// ---------- the target of a turn ----------
// The redactions of a draft as fractions of its image, for putting them on a later capture.
function relativeRedactions({ annotations = [], imageSize }) {
  return annotations.filter((s) => s.tool === 'redact').map(({ style, points: [[x1, y1], [x2, y2]] }) => ({
    style,
    x: Math.min(x1, x2) / imageSize.width,
    y: Math.min(y1, y2) / imageSize.height,
    width: Math.abs(x2 - x1) / imageSize.width,
    height: Math.abs(y2 - y1) / imageSize.height,
  }));
}

// Describes the last attachment that shows the page, or null. `baseImage` is the capture without drawings; what the user has
// redacted is never kept.
export function pickPrimaryTarget(drafts) {
  for (const draft of [...drafts].reverse()) {
    const { kind, name, context, verifyTarget } = draft;
    const isRedacted = context?.annotations?.tools?.redact > 0;
    const before = {
      name,
      beforeImage: (isRedacted ? null : draft.baseImage) ?? draft.images?.[0] ?? null,
      beforeThumb: (isRedacted ? null : draft.baseThumb) ?? draft.thumb ?? null,
      ...(isRedacted && { redactions: relativeRedactions(draft) }),
    };
    const view = context?.viewport;
    if (kind === 'picked element' && (verifyTarget?.elementRef || verifyTarget?.selectorSteps?.length)) {
      return {
        kind,
        ...before,
        elementRef: verifyTarget.elementRef ?? null,
        selectorSteps: verifyTarget.selectorSteps ? [...verifyTarget.selectorSteps] : null,
        tag: verifyTarget.tag ?? null,
        savedBox: context?.pickedElement?.box ? [...context.pickedElement.box] : null,
        savedViewport: view ? { width: view.width, height: view.height } : null,
      };
    }
    if (kind === 'screenshot of a selected region' && context?.region) {
      return {
        kind,
        ...before,
        region: { ...context.region },
        scrollX: view?.scrollX ?? 0,
        scrollY: view?.scrollY ?? 0,
        viewportWidth: view?.width ?? null,
        viewportHeight: view?.height ?? null,
        containers: (draft.verifyRegionContainers ?? []).map((c) => ({ ...c })),
      };
    }
    if ((kind === 'screenshot' || kind === 'error triage') && before.beforeImage) return { kind: 'screenshot', ...before };
  }
  return null;
}

// Follows the selectors of verifyElementPath(). Anything but a single match is no match, so a wrong element is never captured.
export function resolveElementPath(steps, { doc = document, expectedTag = null } = {}) {
  const fail = (reason) => ({ el: null, reason });
  if (!Array.isArray(steps) || !steps.length) return fail('not-found');
  let root = doc;
  let el = null;
  for (const [i, step] of steps.entries()) {
    let matches;
    try {
      matches = root.querySelectorAll(step);
    } catch {
      return fail('invalid');
    }
    if (!matches.length) return fail('not-found');
    if (matches.length > 1) return fail('ambiguous');
    el = matches[0];
    if (el.closest?.('[data-screensquire]')) return fail('not-found');
    if (i === steps.length - 1) break;
    root = el.shadowRoot;
    if (!root) return fail('not-found');
  }
  if (!el.isConnected) return fail('not-found');
  if (expectedTag && el.tagName?.toLowerCase() !== expectedTag.toLowerCase()) return fail('mismatch');
  return { el, reason: null };
}

// ---------- scrolling ----------
// How to scroll so that the element shows the same part as in the first capture. `rawRect` has no margin around it.
export function planElementScroll(rawRect, { vw, vh, savedBox = null }) {
  const fitsX = rawRect.width <= vw;
  const fitsY = rawRect.height <= vh;
  const insideX = rawRect.left >= 0 && rawRect.right <= vw;
  const insideY = rawRect.top >= 0 && rawRect.bottom <= vh;
  if (fitsX && fitsY) return { mode: insideX && insideY ? 'none' : 'center' };
  // Where the element's edge should be on one axis, or null to leave that axis alone.
  const want = (fits, inside, saved, room, size) => (!fits ? saved ?? 0 : inside ? null : Math.round((room - size) / 2));
  const wantX = want(fitsX, insideX, savedBox?.[0], vw, rawRect.width);
  const wantY = want(fitsY, insideY, savedBox?.[1], vh, rawRect.height);
  const deltaX = wantX == null ? 0 : Math.round(rawRect.left - wantX);
  const deltaY = wantY == null ? 0 : Math.round(rawRect.top - wantY);
  if (Math.abs(deltaX) <= 2 && Math.abs(deltaY) <= 2) return { mode: 'none' };
  return { mode: 'offset', deltaX, deltaY };
}

// Whether an element that fits the window was cut off by its edge.
export function wasBoxClipped(savedBox, savedViewport) {
  if (!savedBox || !savedViewport) return false;
  const [x, y, w, hgt] = savedBox;
  const { width: vw, height: vh } = savedViewport;
  return w <= vw && hgt <= vh && (x < 0 || y < 0 || x + w > vw || y + hgt > vh);
}

const SCROLLS = ['auto', 'scroll', 'overlay'];
// Innermost first, across open shadow roots, and without the page itself. `startEl` counts when it scrolls.
export function scrollableAncestors(startEl) {
  const found = [];
  for (let n = startEl; n && n !== document.documentElement && n !== document.body; ) {
    const { overflowX, overflowY } = getComputedStyle(n);
    if ((SCROLLS.includes(overflowX) || SCROLLS.includes(overflowY)) && (n.scrollHeight > n.clientHeight || n.scrollWidth > n.clientWidth)) found.push(n);
    const tree = n.getRootNode();
    n = n.parentElement ?? (tree instanceof ShadowRoot ? tree.host : null);
  }
  return found;
}

export const snapshotScrollPositions = (el, win = window) => ({
  winX: win.scrollX,
  winY: win.scrollY,
  containers: scrollableAncestors(el).map((node) => ({ ref: new WeakRef(node), left: node.scrollLeft, top: node.scrollTop })),
});

// Moves the element by scrolling what is around it; the window takes what the panes have no room for.
export function scrollByOffset(el, deltaX, deltaY, win = window) {
  let [remX, remY] = [deltaX, deltaY];
  for (const node of scrollableAncestors(el)) {
    if (node === el) continue; // scrolls its content, not itself
    const { scrollLeft, scrollTop } = node;
    node.scrollBy({ left: remX, top: remY, behavior: 'instant' });
    remX -= node.scrollLeft - scrollLeft;
    remY -= node.scrollTop - scrollTop;
  }
  if (remX || remY) win.scrollBy({ left: remX, top: remY, behavior: 'instant' });
}

export function restoreScrollPositions(snap, win = window) {
  for (const { ref, left, top } of snap.containers) {
    const node = ref.deref();
    if (!node?.isConnected) continue;
    if (node.scrollTo) node.scrollTo({ left, top, behavior: 'instant' });
    else Object.assign(node, { scrollLeft: left, scrollTop: top });
  }
  win.scrollTo({ left: snap.winX, top: snap.winY, behavior: 'instant' });
}

export function clampRegionToViewport(region, vw, vh) {
  const clamp = (v, max) => Math.min(Math.max(v, 0), max);
  const [x, y] = [clamp(region.x, vw), clamp(region.y, vh)];
  const width = clamp(region.x + region.width, vw) - x;
  const height = clamp(region.y + region.height, vh) - y;
  return width >= 2 && height >= 2 ? { x, y, width, height } : null;
}

// Where the captured region is now, or null once it has left the window.
export function translateAndClampRegion(target, { scrollX = 0, scrollY = 0, vw, vh, containerDeltas = [] }) {
  const dx = (target.scrollX ?? 0) - scrollX + containerDeltas.reduce((s, d) => s + (d.dx ?? 0), 0);
  const dy = (target.scrollY ?? 0) - scrollY + containerDeltas.reduce((s, d) => s + (d.dy ?? 0), 0);
  const { region } = target;
  return clampRegionToViewport({ ...region, x: region.x + dx, y: region.y + dy }, vw, vh);
}

// ---------- wording ----------
// Goes into the composer as the user's own words, so it never holds text from the page.
export function buildVerifyErrorPrompt(sent) {
  const n = sent.length;
  if (!n) return '';
  const allNetwork = sent.every((g) => g.kind === 'network');
  const recurring = sent.filter((g) => g.origin === 'recurring').length;
  if (!recurring) {
    if (n === 1) return `Fix the new ${allNetwork ? 'failed request' : 'runtime problem'} observed during this turn in the attached triage data.`;
    return `Fix the ${n} new ${allNetwork ? 'failed requests' : 'runtime problems'} observed during this turn in the attached triage data.`;
  }
  if (recurring === n) {
    if (n === 1) return `The attached ${allNetwork ? 'failed request' : 'runtime problem'} is still occurring after the last edit — fix it using the attached triage data.`;
    return `The ${n} attached runtime problems are still occurring after the last edit — fix them using the attached triage data.`;
  }
  return `Fix the ${n} runtime problems in the attached triage data: ${n - recurring} new during this turn and ${recurring} still occurring after the last edit.`;
}

// What the bar shows. `off` means the agent is working or the hub is gone.
export function computeVerifyBarState(entry, { off = false } = {}) {
  const n = entry.newProblems.length;
  const r = entry.recurringAttached.length;
  const k = entry.stillOccurringKnown.length;
  const settling = entry.status === 'settling';
  let text;
  const unchecked = entry.status === 'unchecked'; // the next turn began before the page had settled
  if (settling) text = 'Checking page…';
  else if (unchecked) text = `Not checked (next turn started${k ? ` · ${plural(k, 'earlier problem')} still occurring` : ''})`;
  else if (n) {
    text = `${plural(n, 'new runtime problem')} during this turn`;
    if (r) text += ` · ${plural(r, 'attached problem')} still occurring`;
    else if (entry.allBeforeCard) text += ' (last seen before turn finished — may already be resolved)';
    if (k) text += ` · ${plural(k, 'earlier problem')} still occurring`;
  } else if (r) {
    text = `${r === 1 ? 'The attached problem is' : `${r} attached problems are`} still occurring`;
    if (k) text += ` · ${plural(k, 'other earlier problem')} still occurring`;
  } else text = k ? `No new runtime errors (${plural(k, 'earlier problem')} still occurring)` : 'No new runtime errors';
  return {
    tone: settling ? 'settling' : unchecked ? 'dim' : n || r ? 'bad' : 'ok',
    text,
    showAttach: !settling && !unchecked && Boolean(n || r),
    showCompare: Boolean(entry.target?.beforeImage),
    showRecapture: Boolean(entry.target),
    attachDisabled: Boolean(entry.busy),
    targetDisabled: Boolean(off || entry.busy),
    errorText: entry.error ?? '',
  };
}

// ---------- store ----------
// `${chatId}:${itemId}` -> what is known about that card:
// { chatId, itemId, status: 'settling' | 'clean' | 'errors' | 'unchecked', newProblems, recurringAttached, stillOccurringKnown, allBeforeCard,
//   target, busy, error, cleanup }
export function createVerifyStore({ maxEntries = MAX_VERIFY_ENTRIES, maxImages = MAX_VERIFY_IMAGES, onPruneImage = null } = {}) {
  const entries = new Map(); // oldest first
  const remove = (key) => {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    entry.cleanup?.({ finalize: false });
  };
  return {
    set(key, entry) {
      remove(key);
      entries.set(key, entry);
      while (entries.size > maxEntries) remove(entries.keys().next().value);
      let images = 0;
      for (const e of [...entries.values()].reverse()) {
        if (!e.target?.beforeImage || ++images <= maxImages) continue;
        e.target.beforeImage = e.target.beforeThumb = null;
        onPruneImage?.(e);
      }
    },
    get: (key) => entries.get(key),
    delete: remove,
    clearAll: () => [...entries.keys()].forEach(remove),
    size: () => entries.size,
  };
}

// ---------- bar on the card ----------
export const VERIFY_CSS = `
.verify-wrap{display:block}
.verify-bar{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:6px 9px;border-bottom:1px solid var(--line);background:var(--bg);font-size:12px}
.verify-status{display:inline-flex;align-items:center;gap:5px;flex:1 1 auto;min-width:0;color:var(--dim)}
.verify-ico{display:inline-flex;flex:none}.verify-status svg{width:14px;height:14px}
.verify-status.ok{color:var(--add)}.verify-status.bad{color:var(--bad);font-weight:600}
.verify-actions{display:flex;align-items:center;gap:4px;flex-wrap:wrap}
.verify-actions .btn{padding:2px 7px;font-size:11.5px;display:inline-flex;align-items:center;gap:4px}.verify-actions .btn svg{width:14px;height:14px}
.compare{position:fixed;inset:0;z-index:2147483647;display:flex;flex-direction:column;background:var(--deep);color:var(--text);outline:0}
.compare-bar{flex:none;display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:8px;padding:8px;background:var(--bg);border-bottom:1px solid var(--line)}
.compare-meta{font-size:12px;color:var(--dim)}
.compare-stage{flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:12px}
.compare-side{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;width:100%;height:100%;align-items:center}
.compare-pane{display:flex;flex-direction:column;align-items:center;gap:6px;min-width:0}
.compare-pane img{display:block;max-width:100%;max-height:calc(100dvh - 130px);object-fit:contain;border:1px solid var(--line);border-radius:6px}
.compare-badge{padding:1px 8px;border:1px solid var(--line);border-radius:999px;background:var(--bg);color:var(--text);font-size:11px}
@media(max-width:640px){.compare-side{grid-template-columns:1fr}}
.compare-slider{display:flex;flex-direction:column;align-items:center;gap:10px}
.compare-frame{position:relative;box-sizing:content-box;background:var(--soft);border:1px solid var(--line);border-radius:6px;overflow:hidden;cursor:ew-resize;touch-action:none;user-select:none}
.compare-frame img{position:absolute;left:0;top:0;max-width:none;max-height:none;display:block;pointer-events:none}
.compare-after-clip{position:absolute;inset:0;clip-path:inset(0 0 0 var(--split,50%))}
.compare-divider{position:absolute;top:0;bottom:0;left:var(--split,50%);width:2px;background:var(--act);pointer-events:none}
.compare-frame .compare-badge{position:absolute;top:6px;left:6px;pointer-events:none}.compare-frame .compare-badge.after{left:auto;right:6px}
.compare-slider input{width:min(420px,calc(100vw - 32px));accent-color:var(--act)}
`;

const TONE_ICON = { ok: 'check', bad: 'alert' };
const views = new WeakMap(); // .verify-wrap -> { its nodes, `shown`: the state on screen }

export function createVerifyBar(entry, { onAttachErrors, onCompare, onRecapture }, { off = false } = {}) {
  const action = (name, id, label, title, run) => h('button', { type: 'button', className: 'btn', title, 'data-verify-action': id, onclick: run }, icon(name), label);
  const ico = h('span', { className: 'verify-ico' });
  const text = h('span');
  const status = h('div', { className: 'verify-status', role: 'status' }, ico, text);
  const attach = action('alert', 'attach-errors', 'Attach errors', 'Attach a screenshot and these problems to your message', onAttachErrors);
  const compare = action('compare', 'compare', 'Compare', 'Capture the same target again and compare it with before', onCompare);
  const recapture = action('recapture', 'recapture', 'Recapture', 'Attach a new capture of the same target', onRecapture);
  const error = h('div', { className: 'changes-err', role: 'alert', hidden: true });
  const wrap = h('div', { className: 'verify-wrap' },
    h('div', { className: 'verify-bar' }, status, h('div', { className: 'verify-actions' }, attach, compare, recapture)), error);
  views.set(wrap, { ico, text, status, attach, compare, recapture, error, shown: {} });
  updateVerifyBar(wrap, entry, { off });
  return wrap;
}

// Touches only what differs from the screen, so a repeating error neither disturbs clicks nor is announced again.
export function updateVerifyBar(wrapEl, entry, { off = false } = {}) {
  const view = views.get(wrapEl);
  if (!view) return;
  const next = computeVerifyBarState(entry, { off });
  const { shown } = view;
  const when = (key, apply) => next[key] !== shown[key] && apply(next[key]);
  when('tone', (tone) => {
    view.status.className = `verify-status ${tone}`;
    view.ico.replaceChildren(...(TONE_ICON[tone] ? [icon(TONE_ICON[tone])] : []));
    view.ico.hidden = !TONE_ICON[tone];
  });
  when('text', (text) => (view.text.textContent = text));
  when('showAttach', (show) => (view.attach.hidden = !show));
  when('showCompare', (show) => (view.compare.hidden = !show));
  when('showRecapture', (show) => (view.recapture.hidden = !show));
  when('attachDisabled', (disabled) => (view.attach.disabled = disabled));
  when('targetDisabled', (disabled) => (view.compare.disabled = view.recapture.disabled = disabled));
  when('errorText', (text) => {
    view.error.textContent = text;
    view.error.hidden = !text;
  });
  view.shown = next;
}

// ---------- before and after ----------
async function loadImage(src) {
  const img = new Image();
  img.src = src;
  await img.decode().catch(() => {}); // shown as a broken image
  return img;
}

// Resolves with 'attach' when the new capture is wanted, otherwise null.
export async function openCompare({ root, beforeImage, afterImage, label, note = null }) {
  const [before, after] = await Promise.all([beforeImage, afterImage].map(loadImage));
  // Read only now: the floating window may have closed while the images loaded.
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const shadow = root.getRootNode();
  const [bw, bh, aw, ah] = [before.naturalWidth, before.naturalHeight, after.naturalWidth, after.naturalHeight];
  let finish;
  const finished = new Promise((resolve) => (finish = resolve));

  const badge = (text, className = '') => h('span', { className: `compare-badge ${className}`, textContent: text });
  const pane = (text, img) => h('div', { className: 'compare-pane' }, badge(text), img);
  before.alt = `Before: ${label}`;
  after.alt = `After: ${label}`;
  const side = h('div', { className: 'compare-side' }, pane('Before', before), pane('After', after));

  const sliderBefore = h('img', { className: 'compare-img-before', src: beforeImage, alt: '', draggable: false });
  const sliderAfter = h('img', { className: 'compare-img-after', src: afterImage, alt: '', draggable: false });
  const frame = h('div', { className: 'compare-frame' }, sliderBefore, h('div', { className: 'compare-after-clip' }, sliderAfter),
    h('div', { className: 'compare-divider' }), badge('Before'), badge('After', 'after'));
  const range = h('input', { type: 'range', min: '0', max: '100', value: '50', 'aria-label': 'Before and after split', oninput: () => frame.style.setProperty('--split', `${range.value}%`) });
  const slider = h('div', { className: 'compare-slider', hidden: true }, frame, range);
  let dragId = null;
  const dragTo = (e) => {
    const box = frame.getBoundingClientRect();
    range.value = String(Math.round((100 * (e.clientX - box.left)) / Math.max(1, box.width)));
    frame.style.setProperty('--split', `${range.value}%`);
  };
  frame.addEventListener('pointerdown', (e) => {
    if (dragId !== null || e.button !== 0) return;
    dragId = e.pointerId;
    frame.setPointerCapture(e.pointerId);
    dragTo(e);
  });
  frame.addEventListener('pointermove', (e) => e.pointerId === dragId && dragTo(e));
  for (const type of ['pointerup', 'pointercancel']) frame.addEventListener(type, (e) => e.pointerId === dragId && (dragId = null));

  // Both images get the same scale, so a change in size stays visible.
  const layout = () => {
    if (slider.hidden) return;
    const [maxW, maxH] = [Math.max(bw, aw, 1), Math.max(bh, ah, 1)];
    const k = Math.min(Math.max(1, win.innerWidth - 32) / maxW, Math.max(1, win.innerHeight - bar.offsetHeight - 84) / maxH);
    const size = (el, w, hgt) => Object.assign(el.style, { width: `${w}px`, height: `${hgt}px` });
    size(frame, Math.round(maxW * k), Math.round(maxH * k));
    size(sliderBefore, bw * k, bh * k);
    size(sliderAfter, aw * k, ah * k);
  };
  const modes = [['Side by side', side], ['Slider', slider]].map(([text, view]) => ({
    view,
    button: h('button', { type: 'button', textContent: text, 'aria-pressed': String(view === side), onclick: () => {
      for (const m of modes) {
        m.view.hidden = m.view !== view;
        m.button.setAttribute('aria-pressed', String(m.view === view));
      }
      layout();
    } }),
  }));
  const meta = [bw !== aw || bh !== ah ? `Before ${bw}×${bh} → After ${aw}×${ah}` : null, note].filter(Boolean).join(' · ');
  const bar = h('div', { className: 'compare-bar' },
    h('div', { className: 'seg', role: 'group', 'aria-label': 'Compare mode' }, ...modes.map((m) => m.button)),
    meta ? h('span', { className: 'compare-meta', textContent: meta }) : null,
    h('button', { type: 'button', className: 'btn main', textContent: 'Attach after', title: 'Attach the new capture to your message', onclick: () => finish('attach') }),
    h('button', { type: 'button', className: 'btn', textContent: 'Close', title: 'Close (Esc)', onclick: () => finish(null) }));
  const layer = h('div', { className: 'compare', role: 'dialog', 'aria-modal': 'true', 'aria-label': `Before and after: ${label}`, tabIndex: -1 },
    bar, h('div', { className: 'compare-stage' }, side, slider));

  const onKey = (e) => {
    if (e.key !== 'Escape' && e.key !== 'Tab') return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.key === 'Escape') return finish(null);
    // Tab stays inside.
    const stops = [...bar.querySelectorAll('button:not(:disabled)'), ...(slider.hidden ? [] : [range])];
    const i = stops.indexOf(shadow.activeElement);
    stops[i < 0 ? (e.shiftKey ? stops.length - 1 : 0) : (i + (e.shiftKey ? -1 : 1) + stops.length) % stops.length].focus();
  };
  const onPageHide = () => finish(null);

  try {
    win.addEventListener('keydown', onKey, true);
    win.addEventListener('resize', layout);
    win.addEventListener('pagehide', onPageHide);
    root.append(layer);
    layer.focus({ preventScroll: true });
    return await finished;
  } finally {
    win.removeEventListener('keydown', onKey, true);
    win.removeEventListener('resize', layout);
    win.removeEventListener('pagehide', onPageHide);
    layer.remove();
  }
}
