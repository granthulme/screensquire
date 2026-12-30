// Groups the live runtime problems of widget/context.js and shows them: a badge on the button and a list above the composer.
import { copyControl, h, icon } from './dom.js';
import { formatSourceLocation, normalizeText, normalizedPathname } from './stack.js';

export const MAX_ATTACH_GROUPS = 10;
export const MAX_STORED_GROUPS = 50;
const MAX_RESOLVED = 50;
const MAX_SERVER_KEYS = 100;

// ---------- signatures ----------
const stripQueryAndHash = (s) => String(s ?? '').split(/[?#]/)[0];

// The origin stays as it is: two ports are two servers, not two numbers.
function normalizeUrlForSignature(rawUrl) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawUrl)) {
    try {
      const u = new URL(rawUrl);
      return `${u.origin}${normalizeText(u.pathname, 140)}`;
    } catch {
      // treated as a path
    }
  }
  return normalizeText(stripQueryAndHash(rawUrl), 140);
}

export function problemSignature(p) {
  if (p.kind === 'network') {
    const base = `network:${p.method ?? 'GET'}:${p.status ?? p.error ?? 'ERR'}:${normalizeUrlForSignature(p.url)}`;
    return p.apiErrorKey ? `${base}:${p.apiErrorKey}` : base; // GraphQL and JSON-RPC have one URL for everything
  }
  if (p.kind === 'resource') return `resource:${normalizeUrlForSignature(p.url ?? p.summary)}`;
  return `${p.kind}:${normalizeText(p.summary)}`; // of a server error too: its request may only become known later
}
export const serverKey = (hubInstanceId, serverId) => `${hubInstanceId}:${serverId}`; // each start of the hub counts from 1 again

// Whether this failed request is the one the server error belongs to. A guess is not enough to hide it.
const explains = ({ correlated }, { kind, method, url, status }) =>
  kind === 'network' && correlated && !correlated.tentative && (method ?? 'GET') === correlated.method && status === correlated.status &&
  normalizedPathname(url, globalThis.location?.href) === normalizedPathname(correlated.path);

// ---------- store ----------
// Counts problems per signature as they arrive, so a tight loop neither pushes out other problems nor stops counting.
export function createProblemStore({ maxGroups = MAX_STORED_GROUPS } = {}) {
  const groups = new Map(); // signature -> group; `ackedCount` of its `totalCount` were dismissed or sent
  const dismissedBySig = new Map(); // signature -> last dismissed id
  let dismissedAllUpTo = 0;

  // The group came back after `upToId`: only the new occurrences still count.
  function acknowledge(group, upToId, ackTotal) {
    if (ackTotal != null) group.ackedCount = Math.min(group.totalCount - 1, Math.max(group.ackedCount, ackTotal));
    group.firstId = Math.max(group.firstId, upToId + 1);
  }
  const copyOf = (g) => ({ ...g, count: g.totalCount - g.ackedCount, ...(g.serverKeys && { serverKeys: new Set(g.serverKeys) }) });
  // The failed requests that this server error stands for: [{ signature, lastId, totalCount }].
  const suppressedBy = (group) => (group?.correlated ? [...groups.values()].filter((g) => explains(group, g)).map(({ signature, lastId, totalCount }) => ({ signature, lastId, totalCount })) : []);

  const store = {
    // Says whether anything changed.
    ingest(problem, { updated = false } = {}) {
      const sig = problemSignature(problem);
      if (problem.id <= dismissedAllUpTo || problem.id <= (dismissedBySig.get(sig) ?? 0)) return false;
      const existing = groups.get(sig);
      if (updated) {
        if (existing?.lastId !== problem.id) return false;
        Object.assign(existing, { summary: problem.summary, detail: problem.detail, latestAt: problem.at, ...(problem.kind === 'server' && { correlated: problem.correlated }) });
        return true;
      }
      const isServer = problem.kind === 'server';
      const facts = {
        summary: problem.summary,
        detail: problem.detail,
        lastId: problem.id,
        latestAt: problem.at,
        ...(problem.method && { method: problem.method }),
        ...(problem.url && { url: problem.url }),
        ...(problem.status != null && { status: problem.status }),
        ...(problem.error && { error: problem.error }),
        ...(problem.apiError && { apiError: true }),
        ...(problem.apiErrorKind && { apiErrorKind: problem.apiErrorKind }),
        ...(problem.operationName && { operationName: problem.operationName }),
        ...(isServer && {
          correlated: problem.correlated ?? null,
          hubInstanceId: problem.hubInstanceId,
          serverId: problem.serverId,
          source: problem.source ?? null,
          mappedDetail: problem.mappedDetail ?? null,
          serverKeys: new Set([...(existing?.serverKeys ?? []), serverKey(problem.hubInstanceId, problem.serverId)].slice(-MAX_SERVER_KEYS)),
        }),
      };
      if (existing) {
        if (problem.id <= existing.lastId) return false; // seen before
        Object.assign(existing, facts);
        existing.totalCount += 1;
        return true;
      }
      groups.set(sig, { signature: sig, kind: problem.kind, totalCount: 1, ackedCount: 0, firstId: problem.id, ...facts });
      if (groups.size > maxGroups) groups.delete([...groups.values()].reduce((a, b) => (b.lastId < a.lastId ? b : a)).signature);
      return true;
    },
    seed(list) {
      for (const p of [...list].sort((a, b) => a.id - b.id)) store.ingest(p);
    },
    // `ackTotal` is the group's total when it was shown or attached, `suppressed` the requests it stood for then.
    dismissSignature(sig, upToId, ackTotal = null, suppressed = suppressedBy(groups.get(sig))) {
      for (const s of suppressed) store.dismissSignature(s.signature, s.lastId, s.totalCount, []);
      const upTo = Math.max(dismissedBySig.get(sig) ?? 0, upToId);
      dismissedBySig.set(sig, upTo);
      const existing = groups.get(sig);
      if (!existing) return;
      if (existing.lastId <= upTo) groups.delete(sig);
      else acknowledge(existing, upToId, ackTotal);
    },
    // `renderedBySig` holds what was on screen: signature -> { totalCount }.
    dismissAll(upToId, renderedBySig = null) {
      dismissedAllUpTo = Math.max(dismissedAllUpTo, upToId);
      for (const [sig, existing] of groups) {
        if (existing.lastId <= dismissedAllUpTo) groups.delete(sig);
        else if (renderedBySig?.has(sig)) acknowledge(existing, upToId, renderedBySig.get(sig).totalCount);
      }
    },
    markSent(refs) {
      for (const { signature, lastId, totalCount, count, suppressed } of refs) store.dismissSignature(signature, lastId, totalCount ?? count ?? null, suppressed ?? []);
    },
    // A copy, or null.
    get: (signature) => {
      const g = groups.get(signature);
      return g ? copyOf(g) : null;
    },
    // Copies, latest first. A failed request that a server error stands for is only in there with `withSuppressed`.
    list({ withSuppressed = false } = {}) {
      const all = [...groups.values()].map(copyOf).sort((a, b) => b.lastId - a.lastId);
      if (withSuppressed) return all;
      const hidden = new Set();
      for (const g of all) {
        if (!g.correlated) continue;
        g.suppressed = suppressedBy(g);
        for (const s of g.suppressed) hidden.add(s.signature);
      }
      return all.filter((g) => !hidden.has(g.signature));
    },
    size: () => store.list().length,
  };
  return store;
}

export function groupProblems(list, { dismissedAllUpTo = 0, dismissedBySig = new Map(), maxGroups = MAX_STORED_GROUPS } = {}) {
  const store = createProblemStore({ maxGroups });
  store.dismissAll(dismissedAllUpTo);
  for (const [sig, upToId] of dismissedBySig) store.dismissSignature(sig, upToId);
  store.seed(list);
  return store.list();
}

// ---------- what is attached ----------
// Goes into the composer as the user's own words, so it never holds text from the page.
export function buildTriagePrompt(groups) {
  const n = groups.length;
  if (!n) return '';
  const all = (kind) => groups.every((g) => g.kind === kind);
  const [one, many] = all('network') ? ['failed request', 'failed requests'] : all('server') ? ['server error', 'server errors'] : ['runtime error', 'runtime problems'];
  return n === 1 ? `Fix the ${one} in the attached triage data.` : `Fix the ${n} ${many} in the attached triage data.`;
}

export const buildTriageContextEntry = (groups) =>
  groups.slice(0, MAX_ATTACH_GROUPS).map(({ kind, summary, detail, count, latestAt, method, url, status, error, apiError, apiErrorKind, operationName, correlated, serverId, hubInstanceId }) => ({
    kind, summary, detail, count, latestAt, ...(method && { method }), ...(url && { url }), ...(status != null && { status }), ...(error && { error }),
    ...(apiError && { apiError: true }), ...(apiErrorKind && { apiErrorKind }), ...(operationName && { operationName }),
    ...(correlated && { correlated }), ...(serverId != null && hubInstanceId && { serverId, hubInstanceId }), // the hub looks the error up by these
  }));

// What a draft remembers of its problems until it is sent. A card counts from the start of its turn, the list from the start of
// the session.
export const triageRefsOf = (groups) => groups.map(({ signature, lastId, count, totalCount, globalTotalCount, serverKeys, suppressed }) => ({
  signature, lastId, count, totalCount: globalTotalCount ?? totalCount, ...(serverKeys && { serverKeys }), ...(suppressed?.length && { suppressed }),
}));
// With the requests that server errors stand for: if one fails again, the problem is not fixed. They come last.
export const attachedSignatures = (refs) => [...new Set([...refs.map((r) => r.signature), ...refs.flatMap((r) => (r.suppressed ?? []).map((s) => s.signature))])];

export const formatBadgeCount = (n) => (n <= 0 ? '' : n > 99 ? '99+' : String(n));

// ---------- badge and list ----------
export const TRIAGE_CSS = `
.fab-badge{position:absolute;top:-5px;right:-5px;min-width:20px;height:20px;padding:0 5px;border-radius:999px;background:var(--bad);color:var(--onbad);border:2px solid var(--bg);font:600 11px/16px system-ui,sans-serif;display:grid;place-items:center;pointer-events:none;z-index:1}
.triage{flex:0 1 auto;min-height:37px;display:flex;flex-direction:column;border-top:1px solid var(--line);background:var(--soft);font-size:12.5px} /* the list gives way in a low panel, so Send stays in view */
.triage-bar{flex:none;display:flex;align-items:center;gap:6px;padding:5px 8px}
.triage-toggle{flex:1;min-width:0;display:flex;align-items:center;gap:6px;padding:3px 4px;text-align:left;color:var(--bad);font-weight:600}
.triage-toggle span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.triage-toggle svg{width:16px;height:16px;flex:none}
.triage-chev{transition:transform .15s ease}.triage-toggle[aria-expanded=true] .triage-chev{transform:rotate(180deg)}
@media(prefers-reduced-motion:reduce){.triage-chev{transition:none}}
.triage .btn{flex:none;padding:3px 8px;font-size:12px}
.triage .ic{width:24px;height:24px;color:var(--dim)}.triage .ic svg{width:14px;height:14px}.triage .ic:hover{color:var(--text)}
.triage button:not(.main):hover:not(:disabled){background:var(--line)}
.triage-list{max-height:180px;overflow:auto;border-top:1px solid var(--line);background:var(--deep);overscroll-behavior:contain}
.triage-row{border-bottom:1px solid var(--line);padding:6px 8px;display:flex;flex-direction:column;gap:4px}.triage-row:last-child{border-bottom:0}
.triage-row-head{display:flex;align-items:center;gap:6px;min-width:0}
.triage-kind{flex:none;padding:0 6px;border:1px solid var(--line);border-radius:999px;color:var(--dim);font-size:11px}
.triage-summary{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:12px ui-monospace,monospace}
.triage-corr{align-self:flex-start;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:0 6px;border:1px solid var(--line);border-radius:999px;color:var(--dim);font:11px/16px ui-monospace,monospace}
.triage-count{color:var(--bad);font:600 11px ui-monospace,monospace;flex:none}
.triage-detail summary{cursor:pointer;color:var(--dim);font-size:12px}
.triage-detail pre{margin:4px 0 0;max-height:140px;overflow-wrap:anywhere}
.triage-detail-bar{display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:4px}
.triage-loc{display:flex;align-items:center;gap:4px;min-width:0;font:11.5px ui-monospace,monospace;color:var(--link)}
.triage-loc span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.triage-loc .triage-copy-msg{color:var(--dim);font:11px system-ui,sans-serif;flex:none}
.triage-detail-bar>.btn{margin-left:auto}
`;

const setText = (el, text) => el.textContent !== text && (el.textContent = text);

// onAttach(groups) gets copies of the groups as shown. onChange(count) runs when the number of shown groups changes.
// onDismissEmpty() takes the focus once the last problem is gone. onResolveStack(signature, detail) asks the hub for the
// original locations: { ok, mapped, primary }. They are only shown; what is attached is resolved by the hub itself.
// onServerHandled({ keys, upToId }) names the server errors that were dismissed or sent: by serverKey(), or all up to an id.
export function createTriage({ onAttach, onChange, isEnabled, onDismissEmpty, onResolveStack = null, onServerHandled = null }) {
  const store = createProblemStore();
  const rowEls = new Map(); // signature -> { row, ..., group }
  let timer = null;
  let expanded = false;
  let attaching = false;
  let shownCount = 0;
  // What is on screen. Actions apply to this only: a problem that arrived since then has not been seen.
  let renderedGroups = [];
  let lastRenderedMaxId = 0;
  let lastRenderedBySig = new Map();
  const resolvedStacks = new Map(); // stackKey() -> { mapped, primary }, only for answers that arrived
  const inFlightBySig = new Map(); // signature -> { pendingDetail }: an error loop asks for one text at a time
  let destroyed = false;

  const badge = h('span', { className: 'fab-badge', 'aria-hidden': 'true', hidden: true });
  const label = h('span');
  const chevron = icon('chevron');
  chevron.classList.add('triage-chev');
  const toggle = h('button', { type: 'button', className: 'triage-toggle', 'aria-expanded': 'false', onclick: () => {
    expanded = !expanded;
    sync();
  } }, icon('alert'), label, chevron);
  const attachBtn = h('button', { type: 'button', className: 'btn main', textContent: 'Attach & fix', title: 'Attach a screenshot and these problems to your message', onclick: () => runAttach(renderedGroups) });
  const dismissAllBtn = h('button', { type: 'button', className: 'ic', title: 'Dismiss all', 'aria-label': 'Dismiss all', onclick: dismissAll }, icon('close'));
  const list = h('div', { className: 'triage-list', hidden: true });
  const strip = h('section', { className: 'triage', 'aria-label': 'Runtime problems', hidden: true },
    h('div', { className: 'triage-bar' }, toggle, attachBtn, dismissAllBtn), list);
  const focused = () => strip.getRootNode().activeElement ?? null;

  function push(problem, meta) {
    // Runs inside the app's own error handling, so it only counts. A timer, unlike an animation frame, also runs in hidden tabs.
    if (store.ingest(problem, meta)) timer ??= setTimeout(flush, 100);
  }
  function sync() {
    clearTimeout(timer);
    flush();
  }

  function flush() {
    timer = null;
    renderedGroups = store.list();
    lastRenderedMaxId = renderedGroups.reduce((m, g) => Math.max(m, g.lastId), 0);
    lastRenderedBySig = new Map(renderedGroups.map((g) => [g.signature, { lastId: g.lastId, totalCount: g.totalCount }]));
    const count = getActiveCount();
    badge.hidden = strip.hidden = count === 0;
    setText(badge, formatBadgeCount(count));
    setText(label, `${count} runtime problem${count === 1 ? '' : 's'}`);
    toggle.setAttribute('aria-expanded', String(expanded));
    list.hidden = !expanded;
    if (expanded) renderRows();
    updateDisabled();
    if (count !== shownCount) {
      shownCount = count;
      onChange?.(count);
    }
  }

  function createRow(signature) {
    const kindEl = h('span', { className: 'triage-kind' });
    const summaryEl = h('span', { className: 'triage-summary' });
    const countEl = h('span', { className: 'triage-count' });
    const corrEl = h('span', { className: 'triage-corr', hidden: true });
    const preEl = h('pre', { tabIndex: 0 });
    const pathEl = h('span');
    const copy = copyControl(pathEl, 'triage-copy-msg');
    const locEl = h('div', { className: 'triage-loc', hidden: true }, pathEl, copy.button, copy.message);
    const rawBtn = h('button', { type: 'button', className: 'btn', hidden: true, onclick: () => {
      entry.showRaw = !entry.showRaw;
      renderDetail(entry);
    } });
    const barEl = h('div', { className: 'triage-detail-bar', hidden: true }, locEl, rawBtn);
    const detailEl = h('details', { className: 'triage-detail', ontoggle: () => resolveRow(entry) }, h('summary', { textContent: 'Details' }), barEl, preEl);
    const fixBtn = h('button', { type: 'button', className: 'btn', textContent: 'Fix', onclick: () => runAttach([entry.group]) });
    const dismissBtn = h('button', { type: 'button', className: 'ic', title: 'Dismiss', onclick: () => dismissSignature(signature) }, icon('close'));
    const row = h('div', { className: 'triage-row' },
      h('div', { className: 'triage-row-head' }, kindEl, summaryEl, countEl, fixBtn, dismissBtn), corrEl, detailEl);
    const entry = { row, kindEl, summaryEl, countEl, corrEl, detailEl, barEl, locEl, pathEl, rawBtn, preEl, fixBtn, dismissBtn, showRaw: false, group: null };
    return entry;
  }

  const stackKey = ({ signature, detail }) => `${signature}\n${detail}`;
  function renderDetail({ group, showRaw, barEl, locEl, pathEl, rawBtn, preEl }) {
    // A server error came from the hub with its locations.
    const { mapped, primary } = group.kind === 'server' ? { mapped: group.mappedDetail, primary: group.source } : resolvedStacks.get(stackKey(group)) ?? {};
    setText(preEl, (!showRaw && mapped) || (group.detail ?? ''));
    setText(pathEl, formatSourceLocation(primary));
    pathEl.title = pathEl.textContent;
    setText(rawBtn, showRaw ? 'Show mapped' : 'Show raw');
    locEl.hidden = !primary?.file;
    rawBtn.hidden = !mapped;
    barEl.hidden = locEl.hidden && rawBtn.hidden;
  }
  // Asks for the locations of an open row, once per text. A failed request is not remembered, so it is tried again.
  async function resolveRow({ detailEl, group }) {
    if (!onResolveStack || !detailEl.open || detailEl.hidden || !group?.detail || ['network', 'resource', 'server'].includes(group.kind)) return;
    if (resolvedStacks.has(stackKey(group))) return;
    const { signature, detail } = group;
    const running = inFlightBySig.get(signature);
    if (running) {
      running.pendingDetail = detail;
      return;
    }
    const request = { pendingDetail: null };
    inFlightBySig.set(signature, request);
    const res = await Promise.resolve(onResolveStack(signature, detail)).catch(() => null);
    if (destroyed) return;
    inFlightBySig.delete(signature);
    if (!res?.ok) return;
    resolvedStacks.set(stackKey(group), { mapped: res.mapped ?? null, primary: res.primary ?? null });
    if (resolvedStacks.size > MAX_RESOLVED) resolvedStacks.delete(resolvedStacks.keys().next().value);
    const entry = rowEls.get(signature);
    if (!entry) return;
    renderDetail(entry);
    if (request.pendingDetail === entry.group.detail) resolveRow(entry);
  }

  // Changes rows in place, so that focus, scroll position and open details survive while an error keeps coming.
  function renderRows() {
    for (const [sig, { row }] of rowEls) {
      if (lastRenderedBySig.has(sig)) continue;
      row.remove();
      rowEls.delete(sig);
    }
    const rows = renderedGroups.map((group) => {
      let entry = rowEls.get(group.signature);
      if (!entry) rowEls.set(group.signature, (entry = createRow(group.signature)));
      entry.group = group;
      setText(entry.kindEl, group.kind);
      setText(entry.summaryEl, group.summary);
      entry.summaryEl.title = group.summary;
      setText(entry.countEl, group.count > 1 ? `×${group.count}` : '');
      const { correlated } = group;
      entry.corrEl.hidden = !correlated;
      setText(entry.corrEl, correlated ? `${correlated.tentative ? 'possible: ' : ''}${correlated.method} ${correlated.path} → ${correlated.status}` : '');
      entry.corrEl.title = entry.corrEl.textContent;
      entry.detailEl.hidden = !group.detail || group.detail === group.summary;
      renderDetail(entry);
      resolveRow(entry);
      entry.fixBtn.setAttribute('aria-label', `Fix: ${group.summary}`);
      entry.dismissBtn.setAttribute('aria-label', `Dismiss: ${group.summary}`);
      return entry.row;
    });
    // A node that moves loses the focus, so the others are placed around the focused row.
    const at = Math.max(0, rows.findIndex((row) => row.contains(focused())));
    if (rows[at] && rows[at].parentNode !== list) list.append(rows[at]);
    for (let i = at - 1; i >= 0; i--) if (rows[i].nextSibling !== rows[i + 1]) rows[i + 1].before(rows[i]);
    for (let i = at + 1; i < rows.length; i++) if (rows[i].previousSibling !== rows[i - 1]) rows[i - 1].after(rows[i]);
  }

  function updateDisabled() {
    attachBtn.disabled = attaching;
    for (const { fixBtn } of rowEls.values()) fixBtn.disabled = attaching;
  }
  async function runAttach(groups) {
    if (attaching) return;
    attaching = true;
    updateDisabled();
    try {
      await onAttach(groups);
    } finally {
      attaching = false;
      updateDisabled();
    }
  }

  function dismissSignature(signature) {
    const rendered = lastRenderedBySig.get(signature);
    if (!rendered) return;
    const hadFocus = rowEls.get(signature)?.row.contains(focused());
    const at = renderedGroups.findIndex((g) => g.signature === signature);
    const next = renderedGroups[at + 1]?.signature;
    const { suppressed = [], serverKeys } = renderedGroups[at];
    store.dismissSignature(signature, rendered.lastId, rendered.totalCount, suppressed);
    if (serverKeys) onServerHandled?.({ keys: [...serverKeys] });
    sync();
    if (!hadFocus || lastRenderedBySig.has(signature)) return;
    if (!getActiveCount()) onDismissEmpty?.();
    else (rowEls.get(next)?.dismissBtn ?? toggle).focus();
  }
  function dismissAll() {
    const hadFocus = strip.contains(focused());
    store.dismissAll(lastRenderedMaxId, lastRenderedBySig);
    onServerHandled?.({ upToId: lastRenderedMaxId });
    sync();
    if (!hadFocus) return;
    if (!getActiveCount()) onDismissEmpty?.();
    else if (!strip.contains(focused())) toggle.focus();
  }

  function getActiveCount() {
    return isEnabled() ? store.size() : 0;
  }

  return {
    strip,
    badge,
    push,
    seed: (problems) => store.seed(problems),
    sync,
    dismissAll,
    dismissSignature,
    markSent: (refs) => {
      if (!refs.length) return;
      store.markSent(refs);
      const keys = refs.flatMap((r) => [...(r.serverKeys ?? [])]);
      if (keys.length) onServerHandled?.({ keys });
      sync();
    },
    getActiveCount,
    list: (options) => store.list(options),
    totalCountFor: (signature) => store.get(signature)?.totalCount ?? null,
    destroy: () => {
      clearTimeout(timer);
      timer = null;
      destroyed = true;
      rowEls.clear();
      resolvedStacks.clear();
      inFlightBySig.clear();
    },
  };
}
