// The audit overlay: outlines what the audit has found on the page, and lists it with the source of each. Resolves with the
// groups the user wants fixed. It changes nothing in the page, and puts back what it has scrolled.
import { describeFindings, MAX_AUDIT_GROUPS, runAudit } from './audit.js';
import { formatSourceHint } from './context.js';
import { h, icon, plural } from './dom.js';
import { formatSourceLocation } from './stack.js';
import { restoreScrollPositions, scrollableAncestors } from './verify.js';

export const AUDIT_CSS = `
.audit{position:fixed;inset:0;z-index:2147483647;pointer-events:none;outline:0}
.audit-pill{position:fixed;left:50%;top:12px;transform:translateX(-50%);pointer-events:auto;display:flex;align-items:center;gap:10px;padding:6px 8px 6px 14px;border:1px solid var(--act);border-radius:8px;background:var(--bg);color:var(--text);font-size:13px}
.audit-mark{position:fixed;left:0;top:0;border:2px dashed var(--act);border-radius:3px}
.audit-mark.serious{border-color:var(--bad)}
.audit-mark.on b{left:-3px;top:-19px}
.audit-mark.on{border-style:solid;border-width:3px;background:color-mix(in srgb,var(--act) 16%,transparent)}
.audit-mark b{position:absolute;left:-2px;top:-18px;min-width:16px;padding:0 4px;background:var(--bg);color:var(--text);border:1px solid var(--line);border-radius:3px;font:600 11px/15px system-ui,sans-serif;text-align:center}
.audit-panel{position:fixed;top:12px;bottom:12px;width:min(380px,calc(100vw - 24px));pointer-events:auto;display:flex;flex-direction:column;background:var(--bg);color:var(--text);border:1px solid var(--line);border-radius:12px;box-shadow:0 0 0 1px var(--deep);font-size:13px;overflow:hidden}
.audit-panel.left{left:12px}.audit-panel.right{right:12px}
.audit-head{flex:none;display:flex;align-items:flex-start;gap:8px;padding:10px 10px 8px 12px;border-bottom:1px solid var(--line)}
.audit-head>div{flex:1;min-width:0}.audit-head h2{margin:0;font-size:14px;font-weight:600}
.audit-head p{margin:3px 0 0;color:var(--dim);font-size:12px}
.audit-list{flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;margin:0;padding:6px;list-style:none}
.audit-row{display:flex;gap:8px;padding:8px;border:1px solid transparent;border-radius:8px}
.audit-row.on{background:var(--soft);border-color:var(--line)}
.audit-row input{flex:none;width:16px;height:16px;margin:2px 0 0;accent-color:var(--act)}
.audit-row>div{flex:1;min-width:0}.audit-row p{margin:2px 0 0;overflow-wrap:anywhere}
.audit-title{font-weight:600}.audit-sev{color:var(--dim);font-size:12px}.audit-sev.serious{color:var(--bad);font-weight:600}
.audit-src{color:var(--dim);font:12px/1.4 ui-monospace,monospace}
.audit-row .btn{flex:none;align-self:flex-start}
.audit-foot{flex:none;display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:8px 10px;border-top:1px solid var(--line)}
.audit-foot p{flex:1 0 100%;margin:0;color:var(--bad)}
@media(max-width:640px){.audit-panel,.audit-panel.left,.audit-panel.right{left:8px;right:8px;top:auto;bottom:8px;width:auto;max-height:52dvh}}
`;

const MAX_ROWS = 100;
const MAX_MARKS = 200;
const KEYS = ['keydown', 'keyup', 'keypress'];
const POINTER = ['pointermove', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'contextmenu', 'wheel', 'touchstart', 'touchmove', 'touchend'];
const SEVERITY_WORD = { serious: 'Serious', moderate: 'Moderate', minor: 'Minor' };

function notesOf({ limitedBy, scanned, undetermined }) {
  const contrast = undetermined.contrast ?? 0;
  const others = Object.values(undetermined).reduce((sum, n) => sum + n, 0) - contrast;
  return [
    limitedBy === 'nodes' && `The page is large: only its first ${scanned} elements were checked.`,
    limitedBy === 'time' && 'The page is large: the audit stopped at its time limit, so there may be more.',
    contrast > 0 && `The contrast of ${plural(contrast, 'text')} could not be determined, for example over an image.`,
    others > 0 && `${plural(others, 'other check')} could not be decided.`,
  ].filter(Boolean);
}

// `draftProblem()` says why nothing can be attached now, or null. `resolveSource(source)` asks the hub, and gives null without an answer.
export function createAuditUi({ root, host, main, fab, input, inOverlay, flash, draftProblem, resolveSource }) {
  function show() {
    const shadow = root.getRootNode();
    let finish;
    const chosen = new Promise((resolve) => (finish = resolve));
    let isOver = false;
    let run = 0; // the newest audit; an older one must not show anything
    let groups = [];
    let rows = []; // { group, el, check, source, nextShown }
    let marks = []; // { ref, el, row, place }
    let activeRow = null;
    let frame = 0;
    let sourceWatch = null;

    // ---------- scroll positions: only what Show has moved goes back ----------
    let windowBefore = null;
    const panesBefore = new Map();
    function bringIntoView(el) {
      windowBefore ??= { winX: scrollX, winY: scrollY };
      const center = (r) => [r.left + r.width / 2, r.top + r.height / 2];
      for (const pane of scrollableAncestors(el)) {
        if (pane === el) continue;
        if (!panesBefore.has(pane)) panesBefore.set(pane, { left: pane.scrollLeft, top: pane.scrollTop });
        const [[x, y], [px, py]] = [center(el.getBoundingClientRect()), center(pane.getBoundingClientRect())];
        pane.scrollBy({ left: x - px, top: y - py, behavior: 'instant' });
      }
      const [x, y] = center(el.getBoundingClientRect());
      // Beside or above the list, not under it.
      const r = panel.getBoundingClientRect();
      const isSheet = r.width > innerWidth * 0.7;
      const [cx, cy] = isSheet ? [innerWidth / 2, r.top / 2] : [(panel.classList.contains('left') ? r.right + innerWidth : r.left) / 2, innerHeight / 2];
      scrollBy({ left: x - cx, top: y - cy, behavior: 'instant' });
    }
    function giveBackScroll() {
      if (!windowBefore) return;
      restoreScrollPositions({ ...windowBefore, containers: [...panesBefore].map(([pane, at]) => ({ ref: new WeakRef(pane), ...at })) });
    }

    // ---------- outlines ----------
    const marksBox = h('div', { 'aria-hidden': 'true' });
    function drawMarks() {
      frame = requestAnimationFrame(drawMarks);
      for (const mark of marks) {
        const el = mark.ref.deref();
        const r = el?.isConnected ? el.getBoundingClientRect() : null;
        const isSeen = r && (r.width || r.height) && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
        const place = isSeen ? `${r.left - 2},${r.top - 2},${r.width + 4},${r.height + 4}` : '';
        if (place === mark.place) continue;
        mark.place = place;
        mark.el.hidden = !isSeen;
        if (isSeen) Object.assign(mark.el.style, { transform: `translate(${r.left - 2}px,${r.top - 2}px)`, width: `${r.width + 4}px`, height: `${r.height + 4}px` });
      }
    }
    function setActive(row) {
      if (activeRow === row) return;
      activeRow?.el.classList.remove('on');
      activeRow = row;
      row?.el.classList.add('on');
      for (const mark of marks) mark.el.classList.toggle('on', mark.row === row);
    }

    // ---------- the list ----------
    const says = h('span', { role: 'status' });
    const cancelBtn = h('button', { type: 'button', className: 'btn', textContent: 'Cancel', onclick: () => end(null) });
    const pill = h('div', { className: 'audit-pill' }, says, cancelBtn);
    const heading = h('h2', { role: 'status' });
    const notes = h('div');
    const closeBtn = h('button', { type: 'button', className: 'ic', title: 'Close the audit (Esc)', 'aria-label': 'Close the audit', onclick: () => end(null) }, icon('close'));
    const list = h('ul', { className: 'audit-list', 'aria-label': 'Issues found' });
    const problem = h('p', { role: 'alert', hidden: true });
    const attachBtn = h('button', { type: 'button', className: 'btn main', onclick: () => attach() });
    const againBtn = h('button', { type: 'button', className: 'btn', textContent: 'Run again', onclick: () => start() });
    const panel = h('div', { className: 'audit-panel right', role: 'dialog', 'aria-label': 'Accessibility and layout audit', hidden: true },
      h('div', { className: 'audit-head' }, h('div', {}, heading, notes), closeBtn), list, h('div', { className: 'audit-foot' }, problem, attachBtn, againBtn));
    const layer = h('div', { className: 'audit', tabIndex: -1 }, marksBox, pill, panel);

    const ticked = () => rows.filter((row) => row.check.checked);
    function syncTicks() {
      const n = ticked().length;
      attachBtn.textContent = `Attach & fix (${n})`;
      attachBtn.disabled = n === 0;
      for (const { check } of rows) check.disabled = !check.checked && n >= MAX_AUDIT_GROUPS;
    }
    function attach() {
      const full = draftProblem();
      problem.hidden = !full;
      problem.textContent = full ?? '';
      if (!full) end(ticked().map((row) => row.group)); // otherwise it stays open, with everything as it is
    }
    function showNext(row) {
      setActive(row);
      const els = row.group.els.map((ref) => ref.deref()).filter((el) => el?.isConnected);
      if (!els.length) return void (row.shown.textContent = ' · no longer on the page');
      const at = row.nextShown++ % els.length;
      bringIntoView(els[at]);
      row.shown.textContent = els.length > 1 ? ` · showing ${at + 1} of ${els.length}` : '';
    }
    function rowOf(group, i) {
      const { severity, title, count, message, source } = group;
      const name = `${SEVERITY_WORD[severity]}: ${title}${count > 1 ? `, ${count} times` : ''}`;
      const row = { group, nextShown: 0, shown: h('span', { role: 'status' }) };
      row.check = h('input', { type: 'checkbox', 'aria-label': name, checked: severity !== 'minor' && i < MAX_AUDIT_GROUPS, onchange: syncTicks });
      row.source = h('p', { className: 'audit-src', textContent: formatSourceHint(source) || group.components?.[0] || '' });
      row.el = h('li', { className: 'audit-row', 'data-rule': group.rule, onfocusin: () => setActive(row), onpointerenter: () => setActive(row) },
        row.check,
        h('div', {},
          h('p', {}, h('span', { className: `audit-sev ${severity}`, textContent: `${i + 1}. ${SEVERITY_WORD[severity]}` })),
          h('p', { className: 'audit-title', textContent: `${title}${count > 1 ? ` ×${count}` : ''}` }),
          h('p', {}, message, row.shown),
          row.source),
        h('button', { type: 'button', className: 'btn', textContent: 'Show', 'aria-label': `Show on the page: ${title}`, onclick: () => showNext(row) }));
      return row;
    }

    // Asks for the sources of the rows in view, one at a time.
    function watchSources() {
      const waiting = new Set();
      let isAsking = false;
      const mine = run;
      const pump = async () => {
        if (isAsking) return;
        isAsking = true;
        while (waiting.size && !isOver && mine === run) {
          const [row] = waiting;
          waiting.delete(row);
          const source = await resolveSource(row.group.source).catch(() => null);
          if (source?.file) row.source.textContent = formatSourceLocation(source);
        }
        isAsking = false;
      };
      const byEl = new Map(rows.filter((row) => row.group.source).map((row) => [row.el, row]));
      sourceWatch = new IntersectionObserver((entries) => {
        for (const { target, isIntersecting } of entries) {
          const row = isIntersecting && byEl.get(target);
          if (!row) continue;
          sourceWatch.unobserve(target);
          waiting.add(row);
        }
        pump();
      }, { root: list });
      for (const el of byEl.keys()) sourceWatch.observe(el);
    }

    function clear() {
      cancelAnimationFrame(frame);
      sourceWatch?.disconnect();
      sourceWatch = null;
      activeRow = null;
      [groups, rows, marks] = [[], [], []];
      marksBox.replaceChildren();
      list.replaceChildren();
    }
    function drawResult(result) {
      const shown = groups.slice(0, MAX_ROWS);
      rows = shown.map(rowOf);
      list.replaceChildren(...rows.map((row) => row.el));
      const total = groups.reduce((sum, g) => sum + g.count, 0);
      heading.textContent = total ? `${plural(total, 'issue')} in ${plural(groups.length, 'group')}` : 'No issues found by these checks';
      const more = groups.length - shown.length;
      notes.replaceChildren(...[...notesOf(result), more > 0 && `The first ${MAX_ROWS} groups are listed.`].filter(Boolean).map((textContent) => h('p', { textContent })));
      marks = rows.flatMap((row, i) => row.group.els.map((ref) => ({ ref, row, place: null, el: h('div', { className: `audit-mark ${row.group.severity}`, hidden: true }, h('b', { textContent: String(i + 1) })) }))).slice(0, MAX_MARKS);
      marksBox.replaceChildren(...marks.map((mark) => mark.el));
      // Where it covers less of what was found.
      const centers = marks.map(({ ref }) => ref.deref()?.getBoundingClientRect()).filter((r) => r?.width).map((r) => r.left + r.width / 2);
      const onRight = centers.filter((x) => x > innerWidth / 2).length;
      panel.classList.toggle('left', onRight > centers.length / 2);
      panel.classList.toggle('right', onRight <= centers.length / 2);
      problem.hidden = true;
      attachBtn.hidden = !rows.length;
      syncTicks();
      drawMarks();
      watchSources();
    }

    async function audit() {
      const mine = ++run;
      const isCancelled = () => isOver || mine !== run;
      clear();
      panel.hidden = true;
      pill.hidden = false;
      says.textContent = 'Auditing…';
      cancelBtn.focus({ preventScroll: true });
      const result = await runAudit({ isCancelled });
      const found = result.cancelled ? null : await describeFindings(result.findings, { isCancelled });
      if (!found || isCancelled()) return;
      groups = found;
      pill.hidden = true;
      panel.hidden = false;
      drawResult(result);
      (rows[0]?.check ?? closeBtn).focus({ preventScroll: true });
    }

    function start() {
      audit().catch((err) => {
        flash(err?.message || String(err));
        end(null);
      });
    }

    // ---------- keys ----------
    const onKey = (e) => {
      const isOurs = e.composedPath().includes(layer);
      const isHandled = e.key === 'Escape' || e.key === 'Tab';
      if (!isOurs && !isHandled) return; // the page can be used meanwhile
      e.stopImmediatePropagation();
      if (!isHandled) return;
      e.preventDefault();
      if (e.type !== 'keydown') return;
      if (e.key === 'Escape') return end(null);
      const stops = [...layer.querySelectorAll('button, input')].filter((el) => !el.disabled && el.checkVisibility());
      const at = stops.indexOf(shadow.activeElement);
      const next = at < 0 ? (e.shiftKey ? stops.length - 1 : 0) : (at + (e.shiftKey ? -1 : 1) + stops.length) % stops.length;
      stops[next]?.focus();
    };
    const onLeave = () => end(null);

    function end(value) {
      if (isOver) return;
      isOver = true;
      clear();
      for (const type of KEYS) removeEventListener(type, onKey, true);
      removeEventListener('pagehide', onLeave);
      layer.remove();
      giveBackScroll();
      finish(value);
    }

    for (const type of KEYS) addEventListener(type, onKey, true);
    addEventListener('pagehide', onLeave);
    for (const el of [pill, panel]) for (const type of POINTER) el.addEventListener(type, (e) => e.stopPropagation(), { passive: true });
    root.append(layer);
    start();
    return chosen;
  }

  // Resolves with the groups to attach, or null.
  async function open() {
    if (host.ownerDocument !== document) return flash('The audit requires the in-page widget. Close the floating window to audit the page.') ?? null;
    if (document.querySelector('dialog:modal')) return flash('A native modal dialog is open and sits above the audit. Close the dialog to audit the page.') ?? null;
    const wasOpen = !main.hidden;
    let chosen = null;
    main.hidden = fab.hidden = true;
    try {
      chosen = await inOverlay(show);
    } finally {
      main.hidden = !wasOpen;
      fab.hidden = wasOpen;
      if (wasOpen && !chosen) input.focus();
    }
    return chosen;
  }

  return { open };
}
