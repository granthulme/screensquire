// The floating button: where it rests, its label, and the popovers that say what the closed chat wants.
import { h, plural } from './dom.js';
import { keyLabels } from './prefs.js';
import { canCompare } from './verify.js';

export function createFabController({
  root, shadow, fab, main, log, host, companion, MAC, state,
  getPrefs, load, keep, button, post,
  isModalActive, getActiveProblems, pendingPermission,
  setOpen, onPlace, getVerifyEntry, onCompareCard,
}) {
  let attention = null; // what the closed chat wants, in the button's label
  let toast = null; // { kind: 'ask' | 'done', id, el, shown, onShow, measure, dispose } beside the button
  let dismissedAsk = null; // the approval whose popover was hidden

  function updateFabLabel() {
    const activeProblems = getActiveProblems();
    const label = `Open ScreenSquire${attention ? ` — ${attention}` : ''}${activeProblems > 0 ? ` (${plural(activeProblems, 'runtime problem')})` : ''}`;
    const combo = getPrefs().keys.chat;
    fab.setAttribute('aria-label', label);
    fab.title = combo ? `${label} (${keyLabels(combo, MAC).join(MAC ? '' : '+')})` : label;
  }

  // ---------- moving the button ----------
  // It rests against an edge: `side`, and how far along that edge from 0 to 1. The chat opens from the same corner.
  const SIZE = 56;
  const MARGIN = 16;
  let spot = { side: 'right', at: 1 };
  let dragged = false; // the click that ends a drag must not open the chat
  try {
    const saved = JSON.parse(load(localStorage, 'spot'));
    if (['left', 'right', 'top', 'bottom'].includes(saved?.side) && saved.at >= 0 && saved.at <= 1) spot = saved;
  } catch {
    // keep the default
  }
  function place(next) {
    if (next) {
      spot = next;
      keep(localStorage, 'spot', JSON.stringify(spot));
    }
    const { side, at } = spot;
    const upright = side === 'left' || side === 'right';
    const along = `calc(${MARGIN}px + (100${upright ? 'dvh' : 'vw'} - ${SIZE + 2 * MARGIN}px) * ${at})`;
    fab.style.cssText = `${side}:${MARGIN}px;${upright ? 'top' : 'left'}:${along}`;
    root.dataset.x = upright ? side : at < 0.5 ? 'left' : 'right';
    root.dataset.y = upright ? (at < 0.5 ? 'top' : 'bottom') : side;
    onPlace();
    syncFabToast();
  }
  const share01 = (px, total) => Math.min(1, Math.max(0, (px - MARGIN) / Math.max(1, total - SIZE - 2 * MARGIN)));

  fab.addEventListener('pointerdown', (e) => {
    dragged = false;
    if (e.button) return;
    fab.setPointerCapture(e.pointerId); // from the start, or a fast drag outruns the button
    const box = fab.getBoundingClientRect();
    const [dx, dy] = [e.clientX - box.x, e.clientY - box.y];
    const move = (m) => {
      if (!dragged && Math.hypot(m.clientX - e.clientX, m.clientY - e.clientY) < 5) return;
      dragged = true;
      fab.classList.add('drag');
      fab.style.cssText = `left:${Math.min(innerWidth - SIZE, Math.max(0, m.clientX - dx))}px;top:${Math.min(innerHeight - SIZE, Math.max(0, m.clientY - dy))}px`;
      syncFabToast();
    };
    const end = () => {
      fab.removeEventListener('pointermove', move);
      fab.removeEventListener('pointerup', end);
      fab.removeEventListener('pointercancel', end);
      fab.classList.remove('drag');
      if (!dragged) return;
      const { x, y } = fab.getBoundingClientRect();
      const gaps = { left: x, right: innerWidth - SIZE - x, top: y, bottom: innerHeight - SIZE - y };
      const side = Object.keys(gaps).reduce((a, b) => (gaps[b] < gaps[a] ? b : a));
      place({ side, at: side === 'left' || side === 'right' ? share01(y, innerHeight) : share01(x, innerWidth) });
    };
    fab.addEventListener('pointermove', move);
    fab.addEventListener('pointerup', end);
    fab.addEventListener('pointercancel', end);
  });
  fab.addEventListener('keydown', (e) => {
    dragged = false;
    const to = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'top', ArrowDown: 'bottom' }[e.key];
    if (!to || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    const upright = (side) => side === 'left' || side === 'right';
    if (upright(to) !== upright(spot.side)) place({ ...spot, at: Math.min(1, Math.max(0, spot.at + (to === 'left' || to === 'top' ? -0.1 : 0.1))) });
    else place({ ...spot, side: to });
  });

  // ---------- what the closed chat wants ----------
  const isMinimized = () => !companion && host.ownerDocument === document && main.hidden;
  const lastTurnItems = () => state.items.slice(state.items.findLastIndex((x) => x.type === 'user') + 1);

  function closeToast() {
    toast?.dispose?.();
    toast?.el.remove();
    toast = null;
  }
  function openToast(next) {
    closeToast();
    toast = { shown: false, ...next };
    toast.el.hidden = true;
    root.append(toast.el);
    syncFabToast();
  }
  // Beside the button, on the side with room, and inside the window.
  function syncFabToast() {
    if (!toast) return;
    const visible = isMinimized() && !isModalActive();
    toast.el.hidden = !visible;
    if (visible && !toast.shown) toast.onShow?.();
    toast.shown = visible;
    if (!visible) return;
    const box = fab.getBoundingClientRect();
    const toRight = fab.classList.contains('drag') ? box.x + box.width / 2 < innerWidth / 2 : root.dataset.x === 'left';
    const room = (toRight ? innerWidth - box.right : box.left) - 20;
    toast.el.style.cssText = `width:${Math.max(160, Math.min(300, room))}px`;
    toast.measure?.();
    const { offsetWidth: w, offsetHeight: hgt } = toast.el;
    const clamp = (v, max) => Math.max(8, Math.min(v, max));
    toast.el.style.left = `${clamp(toRight ? box.right + 12 : box.left - 12 - w, innerWidth - w - 8)}px`;
    toast.el.style.top = `${clamp(box.y + (box.height - hgt) / 2, innerHeight - hgt - 8)}px`;
  }

  function syncAttention() {
    const ask = isMinimized() ? pendingPermission() : null;
    fab.classList.toggle('attn', Boolean(ask));
    if (ask) attention = 'Approval needed';
    else if (attention === 'Approval needed' || state.busy) attention = null;
    if (!isMinimized() || (toast?.kind === 'ask' && toast.id !== ask?.id)) closeToast();
    if (ask && toast?.id !== ask.id && dismissedAsk !== ask.id) showApprovalToast(ask);
    updateFabLabel();
  }

  const toastHead = (text, label, close) => h('div', { className: 'fab-toast-head' }, h('strong', { textContent: text }), button('close', label, close, 'ic'));
  const toastBtn = (text, onclick, className = 'btn') => h('button', { type: 'button', className, textContent: text, onclick });

  // Allows only what can be read in full right here. Nothing gets the focus, so no key press meant for the app answers it.
  function showApprovalToast(item) {
    const detail = item.detail ?? '';
    const isReject = (o) => /^reject/.test(o.kind ?? '');
    let shownAt = Infinity;
    let complex = null;
    const open = () => {
      setOpen(true);
      log.children[state.items.findIndex((x) => x.type === 'permission' && x.id === item.id)]?.scrollIntoView({ block: 'center' });
    };
    const pre = detail ? h('pre', { className: 'fab-toast-detail', tabIndex: 0, 'aria-label': 'Full request', textContent: detail }) : null;
    const note = h('p', { textContent: 'Open chat to review full command before allowing' });
    const row = h('div', { className: 'row' });
    const answerBtn = (o) => toastBtn(o.name, () => {
      if (!isReject(o) && performance.now() - shownAt < 350) return; // a click that was meant for the app
      post({ t: 'answer', id: item.id, option: o.id });
    }, o.kind === 'allow_once' ? 'btn main' : 'btn');
    const measure = () => {
      const now = complex || /[\r\n\u2028\u2029]/.test(detail) || detail.length > 160 || Boolean(pre && pre.scrollHeight > pre.clientHeight);
      if (now === complex) return;
      complex = now;
      note.hidden = !complex;
      row.replaceChildren(...item.options.filter((o) => !complex || isReject(o)).map(answerBtn), toastBtn('Open', open, complex ? 'btn main' : 'btn'));
    };
    const hideIt = () => {
      dismissedAsk = item.id;
      closeToast();
    };
    openToast({
      kind: 'ask', id: item.id, measure,
      onShow: () => (shownAt = performance.now()),
      el: h('div', { className: 'fab-toast ask-toast', role: 'alertdialog', 'aria-label': 'Approval needed', onkeydown: (e) => e.key === 'Escape' && hideIt() },
        toastHead('Approval needed', 'Hide', hideIt), h('p', { textContent: item.title }), pre, note, row),
    });
  }

  // Says first how the turn ended: a crash or a stop is never hidden behind the files it changed.
  function showTurnCompletionToast(turnItems) {
    const card = turnItems.find((x) => x.type === 'changes');
    const failed = turnItems.some((x) => x.type === 'error');
    const stopped = turnItems.some((x) => x.type === 'notice' && x.text.startsWith('Stopped:'));
    const nextStarting = state.queue.length > 0 && !state.queuePaused;
    const headline = [
      failed ? 'Turn failed' : stopped ? 'Turn stopped' : card ? 'Done' : 'Reply ready',
      card && `${plural(card.files.length, 'file')} changed`,
      nextStarting && 'next message starting',
    ].filter(Boolean).join(' · ');
    const before = () => (card ? getVerifyEntry(state.chat, card.id) : null);
    let timer = 0;
    const wait = () => {
      clearTimeout(timer);
      timer = setTimeout(closeToast, 8000);
    };
    const el = h('div', {
      className: 'fab-toast', role: 'status',
      onpointerenter: () => clearTimeout(timer),
      onfocusin: () => clearTimeout(timer),
      onpointerleave: () => el.contains(shadow.activeElement) || wait(),
      onfocusout: (e) => el.contains(e.relatedTarget) || el.matches(':hover') || wait(),
      onkeydown: (e) => e.key === 'Escape' && closeToast(),
    },
    toastHead(headline, 'Dismiss', closeToast),
    h('div', { className: 'row' },
      toastBtn('Open', () => setOpen(true), 'btn main'),
      !nextStarting && canCompare(before()?.target) ? toastBtn('Compare', () => {
        const v = before();
        setOpen(true);
        if (v) onCompareCard(card, v);
      }) : null));
    attention = 'Turn finished';
    updateFabLabel();
    openToast({ kind: 'done', id: null, el, onShow: wait, dispose: () => clearTimeout(timer) });
  }

  // The chat is open: what it wanted has been seen.
  function clearOnOpen() {
    dismissedAsk = null;
    attention = null;
  }

  return {
    place, isDragged: () => dragged, isMinimized, lastTurnItems, updateFabLabel, syncFabToast, syncAttention, closeToast,
    showApprovalToast, showTurnCompletionToast, clearOnOpen,
  };
}
