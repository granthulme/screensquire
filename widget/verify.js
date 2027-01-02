// Checks in the running app what a turn's edits did: the status bar on a `changes` card, finding the captured target again,
// and comparing it before and after. The hub keeps a small summary with the card (`item.verify`), so a reload does not lose it.
import { h, icon, plural } from './dom.js';
import { attachedSignatures, problemSignature } from './triage.js';

export const VERIFY_SETTLE_MS = 800;
export const VERIFY_THROTTLE_MS = 100;
export const MAX_VERIFY_ENTRIES = 30;
export const MAX_VERIFY_IMAGES = 5; // full-size images kept in the tab of the user's app
export const MAX_SEEN_SIGNATURES = 500;
export const MAX_BASELINE_HASHES = 200; // as in the hub
const MAX_ATTACHED_HASHES = 10;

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
      beforeThumb: (isRedacted ? null : draft.baseThumb ?? draft.beforeThumb) ?? draft.thumb ?? null,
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
        ...(draft.pageOnly === true && { pageOnly: true }), // drawn from the page, so what it is compared with must be as well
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
    // Only the frame of the stop shows the page as it was when the message was sent. Its typed text is masked, so a later
    // capture for comparing it must be masked as well.
    const lastIndex = (draft.images?.length ?? 0) - 1;
    if (kind === 'recorded flow' && lastIndex >= 0 && draft.stopImageIndex === lastIndex) {
      return { kind: 'screenshot', ...before, beforeImage: (isRedacted ? null : draft.baseImage) ?? draft.images[lastIndex], beforeImageIndex: lastIndex, maskTyped: true };
    }
    if (['screenshot', 'error triage', 'page audit', 'instant replay'].includes(kind) && before.beforeImage) {
      return { kind: 'screenshot', ...before, ...(draft.maskTyped === true && { maskTyped: true }) };
    }
  }
  return null;
}

// ---------- what the hub keeps ----------
// Stands for a signature without holding any text of the page: two 32-bit FNV-1a hashes, one of them read backwards.
export function signatureHash(sig) {
  const s = String(sig);
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let i = 0; i < s.length; i++) {
    a = Math.imul(a ^ s.charCodeAt(i), 0x01000193);
    b = Math.imul(b ^ s.charCodeAt(s.length - 1 - i), 0x01000193);
  }
  return [a, b].map((n) => (n >>> 0).toString(16).padStart(8, '0')).join('');
}
export const baselineHashesOf = (seenSignatures) => [...seenSignatures.snapshot()].slice(-MAX_BASELINE_HASHES).map(signatureHash);

const TARGET_FIELDS = ['kind', 'selectorSteps', 'tag', 'savedBox', 'savedViewport', 'region', 'scrollX', 'scrollY', 'viewportWidth', 'viewportHeight', 'redactions', 'beforeImageIndex', 'maskTyped', 'pageOnly'];
// What goes with a message so that its card can be checked after a reload. No images: the hub has those of the message.
export function extractVerifyMeta(drafts, seenSignatures, { companion = false, watchToken = null } = {}) {
  if (companion) return null;
  const captureIndex = drafts.findLastIndex((d) => pickPrimaryTarget([d]));
  const found = captureIndex < 0 ? null : pickPrimaryTarget([drafts[captureIndex]]);
  const target = found && {
    captureIndex,
    name: String(found.name ?? '').trim().slice(0, 40),
    annotated: Boolean(drafts[captureIndex].annotations?.some((s) => s.tool !== 'redact')),
    ...Object.fromEntries(TARGET_FIELDS.filter((key) => found[key] != null).map((key) => [key, found[key]])),
  };
  const attached = attachedSignatures(drafts.flatMap((d) => d.triageRefs ?? [])).map((sig) => signatureHash(sig));
  return { target, watchToken, baselineHashes: baselineHashesOf(seenSignatures), attachedHashes: [...new Set(attached)].slice(0, MAX_ATTACHED_HASHES) };
}

export const canCompare = (target) => Boolean(target?.beforeImage || (target?.beforeCaptureId && target?.beforeImageFile));

// An entry for the store from what the hub has kept, or null when the card has nothing to show.
export function entryFromItem(chatId, item, { companion = false, hasChecks = false } = {}) {
  const { verify } = item;
  const target = !companion && verify?.target ? { ...verify.target, elementRef: null, beforeImage: null, beforeThumb: null } : null;
  if (!target && !verify?.health && !verify?.checks && !hasChecks && (companion || !verify?.watchToken)) return null;
  const entry = {
    chatId, itemId: item.id, status: 'idle', newProblems: [], recurringAttached: [], stillOccurringKnown: [], allBeforeCard: false,
    target, busy: false, error: null, cleanup: null, live: false,
  };
  mergeVerify(entry, verify);
  return entry;
}

// Takes over what the hub says. A page that has watched the card itself knows more about its problems than that summary.
export function mergeVerify(entry, verify, { fromChat = true } = {}) {
  if (!verify) return;
  const { healthStale, healthStaleReason, checks, checksStale, checksStaleReason, health } = verify;
  Object.assign(entry, { healthStale, healthStaleReason, checksStale, checksStaleReason });
  if (fromChat || entry.checks?.status !== 'running') entry.checks = checks ?? null; // the kept ones are older than a run under way
  if (entry.live) return;
  entry.hasBaseline = verify.hasBaseline;
  entry.health = health ?? null;
  if (health) Object.assign(entry, { status: health.status, allBeforeCard: health.allBeforeCard });
}

// What it means that a page was watched again, after a reload or an edit, and nothing went wrong: the new status, and whether
// the hub should hear of it. Null: what was known before still stands.
export function resumedOutcome(health, { wasEdited = false } = {}) {
  if (wasEdited) return { status: 'clean', send: true };
  if (health?.status === 'errors') return health.allBeforeCard && !health.recurringCount ? { status: 'resolved', send: true } : null;
  return { status: 'clean', send: !health || health.status === 'unchecked' };
}

export const healthOf = (entry) => ({
  status: entry.status,
  newCount: Math.min(100, entry.newProblems.length),
  recurringCount: Math.min(100, entry.recurringAttached.length),
  knownCount: Math.min(100, entry.stillOccurringKnown.length),
  allBeforeCard: entry.allBeforeCard,
  hasBaseline: entry.hasBaseline !== false,
  summaryProblems: [...entry.newProblems, ...entry.recurringAttached].slice(0, 10).map((g) => String(g.summary ?? '').slice(0, 200)),
});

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

export function buildCheckFailurePrompt(failedResults) {
  const n = failedResults.length;
  if (!n) return '';
  return n === 1 ? 'Fix the failing project check in the attached check output.' : `Fix the ${n} failing project checks in the attached check output.`;
}

const STALE_WORD = { edited: 'edited', reverted: 'reverted', 'later-turn': 'superseded' };
const isFailedCheck = (r) => ['failed', 'timeout', 'error'].includes(r.status);
export const failedChecksOf = (checks) => (checks?.results ?? []).filter(isFailedCheck);
const CHECK_SIGN = { passed: '✓', failed: '✕', timeout: '✕', error: '✕', running: '…' };
const CHECK_NOTE = { timeout: 'timed out', error: 'did not run', cancelled: 'cancelled' };

function checksState(entry, availableChecks, off) {
  const { checks } = entry;
  const running = checks?.status === 'running';
  const done = new Map((checks?.results ?? []).map((r) => [r.id, r]));
  const list = [...availableChecks.map((c) => done.get(c.id) ?? { id: c.id, label: c.label, status: 'pending' }), ...[...done.values()].filter((r) => !availableChecks.some((c) => c.id === r.id))];
  return {
    showChecks: availableChecks.length > 0 || Boolean(checks),
    showRun: availableChecks.length > 0,
    checksRunning: running,
    runDisabled: Boolean(off),
    showAttachChecks: !running && failedChecksOf(checks).length > 0,
    checksStaleText: checks && !running && entry.checksStale ? `Checks outdated — files ${STALE_WORD[entry.checksStaleReason] ?? 'edited'}` : '',
    pills: list.map((r) => ({
      id: r.id,
      tone: r.status === 'passed' ? 'ok' : isFailedCheck(r) ? 'bad' : '',
      text: [CHECK_SIGN[r.status] ?? '○', r.label, CHECK_NOTE[r.status] ?? (r.durationMs != null ? `${(r.durationMs / 1000).toFixed(1)}s` : null)].filter(Boolean).join(' '),
    })),
    outputs: list.filter((r) => isFailedCheck(r) && (r.output || r.summary)).map((r) => ({ id: r.id, label: r.label, text: r.output || r.summary })),
  };
}

// The line about accessibility and layout. Apart from the runtime health, so that neither hides the other.
function auditState({ audit, busy }) {
  if (!audit) return { auditTone: '', auditText: '', showAttachAudit: false, attachAuditDisabled: false };
  const { newCount, fixedCount, groups } = audit;
  const text = newCount ? `${newCount} new accessibility or layout ${newCount === 1 ? 'issue' : 'issues'}` : 'No new accessibility or layout issues';
  return {
    auditTone: newCount ? 'bad' : 'ok', auditText: fixedCount ? `${text} · ${fixedCount} fixed` : text,
    showAttachAudit: newCount > 0 && groups.length > 0, attachAuditDisabled: Boolean(busy),
  };
}

// What the bar shows. `off` means the agent is working or the hub is gone. After a reload the numbers come from the summary the
// hub has kept (`entry.health`), as the problems themselves are gone.
export function computeVerifyBarState(entry, { off = false, availableChecks = [] } = {}) {
  const kept = !entry.live && entry.health ? entry.health : null;
  const n = kept ? kept.newCount : entry.newProblems.length;
  const r = kept ? kept.recurringCount : entry.recurringAttached.length;
  const k = kept ? kept.knownCount : entry.stillOccurringKnown.length;
  const settling = entry.status === 'settling';
  const idle = entry.status === 'idle';
  const resolved = entry.status === 'resolved';
  let text;
  const unchecked = entry.status === 'unchecked'; // the next turn began before the page had settled
  if (settling) text = 'Checking page…';
  else if (idle) text = 'Ready to verify';
  else if (resolved) text = 'Errors during the turn, not seen since reload';
  else if (entry.hasBaseline === false && n) text = `${plural(n, 'runtime problem')} observed after this turn`;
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
  const quiet = unchecked || idle || resolved;
  const stale = Boolean(entry.healthStale) && !settling && !idle;
  if (stale) text += ` (outdated — files ${STALE_WORD[entry.healthStaleReason] ?? 'edited'})`;
  return {
    tone: settling ? 'settling' : quiet ? 'dim' : n || r ? 'bad' : stale ? 'dim' : 'ok',
    text,
    title: kept?.summaryProblems?.join('\n') ?? '',
    showAttach: !settling && !quiet && Boolean(entry.newProblems.length || entry.recurringAttached.length),
    showCompare: canCompare(entry.target),
    showRecapture: Boolean(entry.target),
    attachDisabled: Boolean(entry.busy),
    targetDisabled: Boolean(off || entry.busy),
    errorText: entry.error ?? '',
    ...auditState(entry),
    ...checksState(entry, availableChecks, off),
  };
}

// ---------- store ----------
// `${chatId}:${itemId}` -> what is known about that card:
// { chatId, itemId, status: 'idle' | 'settling' | 'clean' | 'errors' | 'resolved' | 'unchecked', newProblems, recurringAttached,
//   audit: { newCount, fixedCount, groups } of the newest card, if it was checked,
//   stillOccurringKnown, allBeforeCard, target, busy, error, cleanup, live: whether this page has watched the card itself,
//   and from the hub: health, hasBaseline, healthStale, healthStaleReason, checks, checksStale, checksStaleReason }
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
:is(.verify-status,.verify-audit-status){display:inline-flex;align-items:center;gap:5px;flex:1 1 auto;min-width:0;color:var(--dim)}
.verify-ico{display:inline-flex;flex:none}:is(.verify-status,.verify-audit-status) svg{width:14px;height:14px}
:is(.verify-status,.verify-audit-status).ok{color:var(--add)}:is(.verify-status,.verify-audit-status).bad{color:var(--bad);font-weight:600}
.verify-audit{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:6px 9px;border-bottom:1px solid var(--line);background:var(--bg);font-size:12px}
.verify-actions{display:flex;align-items:center;gap:4px;flex-wrap:wrap}
.verify-actions .btn{padding:2px 7px;font-size:11.5px;display:inline-flex;align-items:center;gap:4px}.verify-actions .btn svg{width:14px;height:14px}
.verify-checks{display:flex;flex-direction:column;gap:6px;padding:6px 9px;border-bottom:1px solid var(--line);background:var(--bg);font-size:12px}
.verify-checks-head{display:flex;flex-wrap:wrap;align-items:center;gap:6px}.verify-checks-head .verify-actions{margin-left:auto}
.verify-pill{padding:1px 8px;border:1px solid var(--line);border-radius:999px;color:var(--dim);font-size:11.5px;overflow-wrap:anywhere}
.verify-pill.ok{color:var(--add)}.verify-pill.bad{color:var(--bad);font-weight:600}
.verify-checks-stale{color:var(--dim);font-style:italic}
.verify-out summary{cursor:pointer;color:var(--dim)}
.verify-out pre{margin:4px 0 0;max-height:220px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;background:var(--deep);color:var(--text);border:1px solid var(--line);border-radius:6px;padding:6px 8px;font:11.5px/1.45 ui-monospace,monospace}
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

export function createVerifyBar(entry, { onAttachErrors, onAttachAudit, onCompare, onRecapture, onRunChecks, onCancelChecks, onAttachChecks }, { off = false, availableChecks = [] } = {}) {
  const action = (name, id, label, title, run) => h('button', { type: 'button', className: 'btn', title, 'data-verify-action': id, onclick: run }, icon(name), label);
  const ico = h('span', { className: 'verify-ico' });
  const text = h('span');
  const status = h('div', { className: 'verify-status', role: 'status' }, ico, text);
  const attach = action('alert', 'attach-errors', 'Attach errors', 'Attach a screenshot and these problems to your message', onAttachErrors);
  const compare = action('compare', 'compare', 'Compare', 'Capture the same target again and compare it with before', onCompare);
  const recapture = action('recapture', 'recapture', 'Recapture', 'Attach a new capture of the same target', onRecapture);
  const error = h('div', { className: 'changes-err', role: 'alert', hidden: true });
  const auditIco = h('span', { className: 'verify-ico' });
  const auditText = h('span');
  const auditStatus = h('div', { className: 'verify-audit-status', role: 'status' }, auditIco, auditText);
  const attachAudit = action('audit', 'attach-audit', 'Attach new issues', 'Attach a screenshot and the new issues to your message', onAttachAudit);
  const audit = h('div', { className: 'verify-audit', hidden: true }, auditStatus, h('div', { className: 'verify-actions' }, attachAudit));
  const wrap = h('div', { className: 'verify-wrap' },
    h('div', { className: 'verify-bar' }, status, h('div', { className: 'verify-actions' }, attach, compare, recapture)), audit, error);
  const run = action('play', 'run-checks', 'Run checks', 'Run the checks of this project', () => (views.get(wrap).shown.checksRunning ? onCancelChecks : onRunChecks)());
  const attachChecks = action('alert', 'attach-checks', 'Attach failures', 'Attach the output of the failed checks to your message', onAttachChecks);
  const pills = h('span', { className: 'verify-checks-head', role: 'status' });
  const stale = h('span', { className: 'verify-checks-stale', hidden: true });
  const outputs = h('div', { className: 'verify-outs' });
  const checks = h('div', { className: 'verify-checks', role: 'group', 'aria-label': 'Project checks', hidden: true },
    h('div', { className: 'verify-checks-head' }, pills, stale, h('div', { className: 'verify-actions' }, attachChecks, run)), outputs);
  wrap.append(checks);
  views.set(wrap, { ico, text, status, attach, compare, recapture, error, audit, auditIco, auditText, auditStatus, attachAudit, run, attachChecks, pills, stale, outputs, checks, outputEls: new Map(), shown: {} });
  updateVerifyBar(wrap, entry, { off, availableChecks });
  return wrap;
}

// Rows stay as long as their check has output, so one that was opened stays open.
function renderOutputs({ outputs, outputEls }, list) {
  for (const [id, { row }] of outputEls) {
    if (list.some((o) => o.id === id)) continue;
    row.remove();
    outputEls.delete(id);
  }
  for (const { id, label, text } of list) {
    let el = outputEls.get(id);
    if (!el) {
      const pre = h('pre', { tabIndex: 0 });
      el = { pre, row: h('details', { className: 'verify-out' }, h('summary', { textContent: `${label} output` }), pre) };
      outputEls.set(id, el);
      outputs.append(el.row);
    }
    if (el.pre.textContent !== text) el.pre.textContent = text;
  }
}

// Touches only what differs from the screen, so a repeating error neither disturbs clicks nor is announced again.
export function updateVerifyBar(wrapEl, entry, { off = false, availableChecks = [] } = {}) {
  const view = views.get(wrapEl);
  if (!view) return;
  const next = computeVerifyBarState(entry, { off, availableChecks });
  const changed = (key) => JSON.stringify(next[key]) !== JSON.stringify(view.shown[key]);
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
  when('auditTone', (tone) => {
    view.auditStatus.className = `verify-audit-status ${tone}`;
    view.auditIco.replaceChildren(...(TONE_ICON[tone] ? [icon(TONE_ICON[tone])] : []));
  });
  when('auditText', (text) => {
    view.audit.hidden = !text;
    view.auditText.textContent = text;
  });
  when('showAttachAudit', (show) => (view.attachAudit.hidden = !show));
  when('attachAuditDisabled', (disabled) => (view.attachAudit.disabled = disabled));
  when('errorText', (text) => {
    view.error.textContent = text;
    view.error.hidden = !text;
  });
  when('title', (title) => (view.status.title = title));
  when('showChecks', (show) => (view.checks.hidden = !show));
  when('showRun', (show) => (view.run.hidden = !show));
  when('checksRunning', (running) => {
    view.run.lastChild.data = running ? 'Cancel checks' : 'Run checks';
    view.run.firstChild.replaceWith(icon(running ? 'stop' : 'play'));
    view.run.title = running ? 'Stop the checks' : 'Run the checks of this project';
  });
  when('runDisabled', (disabled) => (view.run.disabled = disabled));
  when('showAttachChecks', (show) => (view.attachChecks.hidden = !show));
  when('attachDisabled', (disabled) => (view.attachChecks.disabled = disabled));
  when('checksStaleText', (text) => {
    view.stale.textContent = text;
    view.stale.hidden = !text;
  });
  if (changed('pills')) view.pills.replaceChildren(...next.pills.map((p) => h('span', { className: `verify-pill ${p.tone}`, 'data-check': p.id, textContent: p.text })));
  if (changed('outputs')) renderOutputs(view, next.outputs);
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
