// Captures and what is checked with them: screenshots, regions, picked elements, clips and flows, and the result of a turn.
import { MAX_AUDIT_GROUPS, buildAuditPrompt, buildNewIssuesPrompt, describeFindings, diffFingerprints, fingerprintAudit, runAudit, toAuditContext } from './audit.js';
import { applyRedactionsToImage, mapRedactions } from './annotate.js';
import { canShareScreen, crop, fit, grab, isSharing, record, share, toImage, toThumb } from './capture.js';
import {
  INTERNAL_FETCH, collect, componentName, focusedBox, getProblems, getReplaySnapshot, latestProblemId, onAction, onProblem, verifyElementPath, waitForPendingInspections,
} from './context.js';
import { h, plural } from './dom.js';
import {
  DEFAULT_REPLAY_WINDOW_MS, FLOW_SOFT_KEYFRAME_CAP, FLOW_SOFT_PRUNE_TARGET, MAX_FLOW_MS, buildRecordedFlow, buildReplayTimeline, errorEventSignature, flowChipName,
  mergeRecordedFlowBuffers, pruneKeyframes, replayChipName,
} from './flow.js';
import { deepElementAt, isOnScreen, pickElement } from './picker.js';
import { redactText } from './redact.js';
import { createAnimationPauser, createStyleOverrides } from './style-editor.js';
import { MAX_ATTACH_GROUPS, buildTriageContextEntry, buildTriagePrompt, createProblemStore, problemSignature, triageRefsOf } from './triage.js';
import {
  VERIFY_SETTLE_MS, VERIFY_THROTTLE_MS, baselineHashesOf, buildCheckFailurePrompt, buildVerifyErrorPrompt, canCompare,
  createSeenSignatureTracker, createVerifyStore, entryFromItem, extractVerifyMeta, failedChecksOf, healthOf, mergeVerify, openCompare,
  planElementScroll, resolveElementPath, restoreScrollPositions, resumedOutcome, scrollByOffset, scrollableAncestors, signatureHash,
  snapshotScrollPositions, translateAndClampRegion, updateVerifyBar, wasBoxClipped,
} from './verify.js';

const MAX_WATCH_TOKENS = 20;

const MAX_FLOW_ACTIONS = 400;
const MAX_FLOW_PROBLEMS = 200;
const FLOW_MIN_GAP_MS = 400; // between two frames that were not asked for
const FLOW_MAX_WAIT_MS = 1000; // a page where something happens all the time still gets its frames
const FRAME_PRIORITY = ['action', 'navigate', 'error', 'manual'];
export const FLOW_ACTIVE = 'Stop or discard the active flow recording first.';

export function createCapturesUi({
  BASE, root, host, main, fab, rec, log, clipBtn, input, companion,
  state, triage, MAX_DRAFTS, DRAFTS_FULL, load, keep, makeUuid,
  getHubNow, isConnected, post, getTokenValue, inOverlay, addDraft, reviewRedactions,
  captureScaleOf, updateSendBtn, flash, setOpen, rerenderCard, flowUi, onPendingFlowChange,
  getPrefs, isOverlayActive,
}) {
  const seenSignatures = createSeenSignatureTracker(); // what is not new in the next turn
  const verifyStore = createVerifyStore({
    onPruneImage: (entry) => {
      if (state.chat === entry.chatId) syncVerifyCard(entry.itemId);
    },
  });
  let pendingTurn = null; // sent, and its card has not arrived yet
  let activeWatch = null; // ends the live watch of the newest card
  let clip = null;
  let flowSession = null; // the flow being recorded, or saved after it was stopped
  let flowSessionSeq = 0;
  let pendingFlowDraft = null; // a stopped flow for which there was no room

  // ---------- capturing ----------
  let capturing = false;
  let activeMcpCapture = null;
  let userCaptureWaiting = 0;
  const mcpCaptureQueue = [];

  function pumpMcpCaptureQueue() {
    if (activeMcpCapture || userCaptureWaiting > 0 || !mcpCaptureQueue.length) return;
    while (mcpCaptureQueue.length) {
      const job = mcpCaptureQueue.shift();
      if (job.isCancelled?.() || (job.expiresAt != null && job.getHubNow() >= job.expiresAt)) {
        job.reject(new Error('MCP screenshot expired or was cancelled before capturing.'));
        continue;
      }
      activeMcpCapture = (async () => {
        try {
          job.resolve(await job.run());
        } catch (err) {
          job.reject(err);
        } finally {
          activeMcpCapture = null;
          pumpMcpCaptureQueue();
        }
      })();
      return;
    }
  }

  function enqueueMcpCapture(run, { expiresAt = null, getHubNow: hubNow = getHubNow, isCancelled = () => false } = {}) {
    return new Promise((resolve, reject) => {
      mcpCaptureQueue.push({ run, resolve, reject, expiresAt, getHubNow: hubNow, isCancelled });
      pumpMcpCaptureQueue();
    });
  }

  async function withUserCaptureSlot(run) {
    userCaptureWaiting++;
    try {
      if (activeMcpCapture) await activeMcpCapture.catch(() => {});
      return await run();
    } finally {
      userCaptureWaiting--;
      pumpMcpCaptureQueue();
    }
  }

  // Resolves with whether `run` went through without an error.
  async function attempt(run) {
    if (capturing) {
      flash('A capture is already in progress.');
      return false;
    }
    capturing = true;
    try {
      await run();
      return true;
    } catch (err) {
      flash(err?.message || String(err));
      return false;
    } finally {
      capturing = false;
    }
  }

  const hide = () => {
    if (companion) return () => {};
    host.style.visibility = 'hidden';
    return () => (host.style.visibility = '');
  };

  // In a page, declining to share falls back to drawing the page. The companion has no page to draw.
  let declined = false;
  async function prepare() {
    if (isSharing()) return;
    if (canShareScreen() && !declined) {
      try {
        return void (await share({ companion }));
      } catch (err) {
        if (companion) throw new Error('Nothing was shared, so there is nothing to capture.');
        if (err?.name === 'NotAllowedError') declined = true;
        else console.warn('ScreenSquire: screen sharing failed', err);
      }
    }
    if (companion) throw new Error('This browser cannot share the screen. Use Chrome on a computer.');
  }

  const contextFor = async (extra) => (companion ? { capturedAt: new Date().toISOString(), source: 'Shared window or screen' } : collect(extra));
  // The data of a capture, and what a later redaction needs to find its place in it. send() leaves the latter out.
  async function dataFor(extra, matchesPage) {
    const focused = companion ? null : focusedBox(); // now, as collect() also reads the focus first
    return { context: await contextFor(extra), matchesPage: matchesPage && !companion, focusedBox: focused };
  }

  async function shoot() {
    if (flowSession) return flash(FLOW_ACTIVE);
    await prepare();
    const { canvas, matchesPage } = await withUserCaptureSlot(() => grab({ hide }));
    addDraft({ kind: 'screenshot', name: 'Screen', images: [toImage(canvas)], thumb: toThumb(canvas), ...(await dataFor({}, matchesPage)) });
  }

  // What has just happened, from what was recorded all along. The picture is of now.
  async function shootReplay() {
    if (companion) return;
    if (flowSession) return flash(FLOW_ACTIVE);
    if (state.drafts.length >= MAX_DRAFTS) return flash(DRAFTS_FULL);
    const cutoffMs = Date.now(); // first: what happens during the capture is not part of it
    const hubClockOffsetMs = getHubNow() - cutoffMs;
    await prepare();
    const { canvas, matchesPage } = await withUserCaptureSlot(() => grab({ hide }));
    await waitForPendingInspections(300); // a response may still turn out to hold an error
    const replayRaw = getReplaySnapshot({ cutoffMs, hubClockOffsetMs });
    const replay = buildReplayTimeline({ ...replayRaw, nowMs: replayRaw.capturedAtMs, windowMs: DEFAULT_REPLAY_WINDOW_MS });
    const data = await dataFor({}, matchesPage);
    data.context.replay = replay;
    // The last two stay on the draft, for choosing another window. send() leaves them out.
    addDraft({
      kind: 'instant replay', name: replayChipName(replay), images: [toImage(canvas)], thumb: toThumb(canvas), ...data, replayRaw, replayWindowMs: DEFAULT_REPLAY_WINDOW_MS,
    });
  }

  // `groups` are copies of what the list showed, so they do not change while the screenshot is taken.
  // `prompt` words the request for the groups that fit; `onError` takes a failure instead of the message above the composer.
  async function attachTriage(groups, { prompt = buildTriagePrompt, onError = null } = {}) {
    if (!groups.length) return;
    if (flowSession) {
      flash(FLOW_ACTIVE);
      return;
    }
    if (state.drafts.length >= MAX_DRAFTS) {
      flash(DRAFTS_FULL); // before a screenshot is taken for nothing
      return;
    }
    const total = groups.length;
    const sent = groups.slice(0, MAX_ATTACH_GROUPS);
    const attach = async () => {
      await prepare();
      const { canvas, matchesPage } = await withUserCaptureSlot(() => grab({ hide }));
      const data = await dataFor({}, matchesPage);
      data.context.triageProblems = buildTriageContextEntry(sent);
      const added = addDraft({
        kind: 'error triage',
        name: sent.length > 1 ? `${sent.length} errors` : sent[0].kind === 'network' ? 'Failed req' : 'Error',
        images: [toImage(canvas)],
        thumb: toThumb(canvas),
        ...data,
        triageRefs: triageRefsOf(sent),
      });
      if (!added) return;
      if (!input.value.trim()) input.value = prompt(sent); // fixed wording: nothing from the page may pose as the user
      updateSendBtn();
      if (total > sent.length) flash(`${sent.length} of ${total} problems attached — ${total - sent.length} remaining.`);
      input.focus();
    };
    return attempt(onError ? () => attach().catch((err) => onError(err?.message || String(err))) : attach);
  }

  // The groups of an audit, with the same contract as attachTriage().
  async function attachAudit(groups, { prompt = buildAuditPrompt, onError = null } = {}) {
    if (!groups.length) return;
    if (flowSession) return void flash(FLOW_ACTIVE);
    if (state.drafts.length >= MAX_DRAFTS) return void flash(DRAFTS_FULL);
    const sent = groups.slice(0, MAX_AUDIT_GROUPS);
    const attach = async () => {
      await prepare();
      const { canvas, matchesPage } = await withUserCaptureSlot(() => grab({ hide }));
      const auditFindings = toAuditContext(sent); // now, so that the boxes fit the picture
      const data = await dataFor({}, matchesPage);
      data.context.auditFindings = auditFindings;
      if (!addDraft({ kind: 'page audit', name: 'Audit', images: [toImage(canvas)], thumb: toThumb(canvas), ...data })) return;
      if (!input.value.trim()) input.value = prompt(sent); // fixed wording, as with problems
      updateSendBtn();
      if (groups.length > sent.length) flash(`${sent.length} of ${groups.length} groups of issues attached.`);
      input.focus();
    };
    return attempt(onError ? () => attach().catch((err) => onError(err?.message || String(err))) : attach);
  }

  async function shootRegion() {
    if (flowSession) return flash(FLOW_ACTIVE);
    await prepare();
    const { canvas, matchesPage } = await withUserCaptureSlot(() => grab({ hide }));
    const area = await inOverlay(() => selectArea(canvas));
    if (!area) return;
    const part = crop(canvas, area);
    const k = innerWidth / canvas.width;
    const region = matchesPage ? Object.fromEntries(Object.entries(area).map(([n, v]) => [n, Math.round(v * k)])) : null;
    const verifyRegionContainers = region ? regionContainersAt(region) : undefined;
    addDraft({ kind: 'screenshot of a selected region', name: 'Region', images: [toImage(part)], thumb: toThumb(part), ...(await dataFor({ region }, matchesPage)), verifyRegionContainers });
  }

  const GONE = 'The selected element is no longer on the page.';
  const PICK_MARGIN = 16; // page shown around a picked element
  // Where an element is now, and the part of the viewport to capture for it. Null once it has left the page.
  function measureTarget(el) {
    if (!el.isConnected) return null;
    const r = el.getBoundingClientRect();
    const [vw, vh] = [innerWidth, innerHeight];
    const clamp = (v, max) => Math.min(Math.max(v, 0), max);
    const [x, y] = [clamp(r.left - PICK_MARGIN, vw), clamp(r.top - PICK_MARGIN, vh)];
    const rect = { x, y, width: clamp(r.right + PICK_MARGIN, vw) - x, height: clamp(r.bottom + PICK_MARGIN, vh) - y };
    return { rawBox: [r.x, r.y, r.width, r.height].map(Math.round), rect, vw, vh };
  }
  const targetProblem = (m) =>
    !m ? GONE : m.rect.width < 2 || m.rect.height < 2 ? 'The selected element is off-screen or too small to capture.' : null;

  // Until the page has been drawn, but not forever: a tab in the background draws no frames.
  const settleFrame = (maxWaitMs = 32) => Promise.race([new Promise((r) => requestAnimationFrame(() => r())), new Promise((r) => setTimeout(r, maxWaitMs))]);

  // Captures the page once and says where each element was in that very picture: { shot, final } or { error } for each.
  async function captureVisibleTargets(els, { forcePageOnly = false } = {}) {
    let pageOnly = forcePageOnly; // once true it stays true: a shared monitor never lines up with the page
    const tryGrab = async () => {
      let before = els.map(measureTarget);
      const nothing = () => before.every((m) => targetProblem(m));
      const problems = () => before.map((m) => ({ error: targetProblem(m) }));
      if (nothing()) return problems();
      let shot = await withUserCaptureSlot(() => grab({ hide, pageOnly }));
      if (!shot.matchesPage) {
        pageOnly = true;
        before = els.map(measureTarget);
        if (nothing()) return problems();
        shot = await withUserCaptureSlot(() => grab({ hide, pageOnly }));
      }
      return els.map((el, i) => {
        const was = before[i];
        const error = targetProblem(was);
        if (error) return { error };
        const final = measureTarget(el);
        if (!final) return { error: GONE };
        const stable = final.vw === was.vw && final.vh === was.vh && Object.keys(final.rect).every((k) => Math.abs(final.rect[k] - was.rect[k]) <= 2);
        return { shot, final, stable };
      });
    };
    const shifted = (list) => list.some((g) => !g.error && !g.stable);
    let got = await tryGrab();
    if (shifted(got)) got = await tryGrab();
    if (shifted(got) && !pageOnly) {
      pageOnly = true;
      got = await tryGrab();
    }
    return got.map((g) => (g.error || !g.stable ? { error: g.error ?? 'The page layout shifted while capturing that element. Try picking it again.' } : g));
  }
  const captureTarget = async (el, opts) => (await captureVisibleTargets([el], opts))[0];

  // The picture of an element and all that is known about it, from the same moment.
  async function elementShot(el, { shot, final }) {
    const { image, thumb } = cropOf({ shot, final });
    return { image, thumb, verifyTarget: makeVerifyTarget(el), data: await dataFor({ element: el, region: final.rect, box: final.rawBox }, true) };
  }
  function cropOf({ shot, final }) {
    const [kx, ky] = [shot.canvas.width / final.vw, shot.canvas.height / final.vh];
    const { x, y, width, height } = final.rect;
    const part = crop(shot.canvas, { x: x * kx, y: y * ky, width: width * kx, height: height * ky });
    return { image: toImage(part), thumb: toThumb(part) };
  }
  function draftOf(el, { image, thumb, verifyTarget, data }, { note = '', pinIndex = 0, pinTotal = 1 } = {}) {
    const name = componentName(el) ?? el.tagName.toLowerCase();
    if (note.trim()) data.context.pickedElement.note = note.trim().slice(0, 500);
    return {
      kind: 'picked element',
      name: pinTotal > 1 ? `#${pinIndex + 1} ${name}`.slice(0, 20) : name.slice(0, 18),
      images: [image],
      thumb,
      verifyTarget,
      ...data,
    };
  }
  const elementDraft = async (el, got, pin) => draftOf(el, await elementShot(el, got), pin);

  // Scrolls to an element, captures it and puts everything back. `use` makes the result of what was captured. `force` is for
  // an element that a pane hides although its place is inside the window.
  async function shootScrolledTo(el, use, { savedBox = null, force = false, forcePageOnly = false } = {}) {
    const plan = planElementScroll(el.getBoundingClientRect(), { vw: innerWidth, vh: innerHeight, savedBox });
    if (force && plan.mode === 'none') plan.mode = 'center';
    const scrollSnap = plan.mode === 'none' ? null : snapshotScrollPositions(el);
    try {
      if (plan.mode === 'center') el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      else if (plan.mode === 'offset') scrollByOffset(el, plan.deltaX, plan.deltaY);
      if (scrollSnap) await settleFrame();
      const got = await captureTarget(el, { forcePageOnly });
      return got.error ? got : await use(got);
    } finally {
      if (scrollSnap) restoreScrollPositions(scrollSnap);
    }
  }
  // Gives { draft } or { error }.
  const captureScrolledTo = (el, { pin, ...how } = {}) => shootScrolledTo(el, async (got) => ({ draft: await elementDraft(el, got, pin) }), how);

  const isInView = (el) => targetProblem(measureTarget(el)) === null && isOnScreen(el);
  const TOO_SMALL = 'The selected element is off-screen or too small to capture.';
  // Runs `use(el, got, i)` with the capture of each element: one picture for all in view, and one for each of the others.
  // Gives its results, or { error }, in the same order.
  async function shootAll(els, use, { forcePageOnly = false } = {}) {
    const results = [];
    const failed = (err) => ({ error: err?.message || String(err) });
    const visible = [];
    const offscreen = [];
    els.forEach((el, i) => {
      if (!el.isConnected) {
        results[i] = { error: GONE };
        return;
      }
      const { width, height } = el.getBoundingClientRect();
      if (isInView(el)) visible.push(i);
      else if (width >= 2 && height >= 2) offscreen.push(i);
      else results[i] = { error: TOO_SMALL };
    });
    if (visible.length) {
      const shots = await captureVisibleTargets(visible.map((i) => els[i]), { forcePageOnly }).catch((err) => visible.map(() => failed(err)));
      for (const [k, i] of visible.entries()) {
        results[i] = shots[k].error ? shots[k] : await Promise.resolve(shots[k]).then((got) => use(els[i], got, i)).catch(failed);
      }
    }
    for (const i of offscreen) results[i] = await shootScrolledTo(els[i], (got) => use(els[i], got, i), { force: true, forcePageOnly }).catch(failed);
    return results;
  }

  // `list`: [{ pin, meta: { note, pinIndex, pinTotal } }]. Returns { draft } or { error } for each, in the same order.
  const capturePins = (list, how) => shootAll(list.map(({ pin }) => pin.element), async (el, got, i) => ({ draft: await elementDraft(el, got, list[i].meta) }), how);
  // The pins with their changes still on the page: pin -> { previewImage, previewThumb }, without those that failed.
  async function capturePreviewCrops(styledPins) {
    const crops = await shootAll(styledPins.map((pin) => pin.element), (el, got) => {
      const { image, thumb } = cropOf(got);
      return { previewImage: image, previewThumb: thumb };
    }, { forcePageOnly: true });
    return new Map(styledPins.map((pin, i) => [pin, crops[i]]).filter(([, c]) => !c.error));
  }
  // Adds the changes to the draft of the original element.
  function withStyleEdits(draft, styleEdits, preview) {
    draft.context.pickedElement.styleEdits = styleEdits;
    return {
      ...draft, pageOnly: true, beforeThumb: draft.thumb,
      ...(preview && { images: [draft.images[0], preview.previewImage], thumb: preview.previewThumb }),
    };
  }

  // Inside our own host, which no drawing of the page includes.
  function showCapturingStatus() {
    const pill = h('div', { className: 'el-picker-status', role: 'status', textContent: 'Capturing…' });
    root.append(pill);
    return () => pill.remove();
  }

  // Confirmed pins become drafts: { draft } or { error } for each. The changes are taken off the page on the way.
  async function capturePicked(pins, overrides, snapshotsDone) {
    await snapshotsDone; // also those of pins that were removed: while one runs, no change is on the page
    for (const pin of pins) pin.styleEdits = overrides.getDeltas(pin.element);
    const styledPins = pins.filter((pin) => pin.styleEdits.length);
    const previews = styledPins.length && !overrides.isSuspended() ? await capturePreviewCrops(styledPins).catch(() => new Map()) : new Map();
    if (overrides.clearAll()) await settleFrame();

    const results = [];
    const rest = { plain: [], styled: [] };
    pins.forEach((pin, i) => {
      const meta = { note: pin.note, pinIndex: i, pinTotal: pins.length };
      const before = pin.styleEdits.length ? pin.getBeforeSnapshot() : null;
      if (before) results[i] = { draft: withStyleEdits(draftOf(pin.element, before, meta), pin.styleEdits, previews.get(pin)) };
      else rest[pin.styleEdits.length ? 'styled' : 'plain'].push({ pin, meta });
    });
    for (const [list, forcePageOnly] of [[rest.plain, false], [rest.styled, true]]) {
      if (!list.length) continue;
      const got = await capturePins(list, { forcePageOnly });
      list.forEach(({ pin, meta }, k) => {
        const { draft } = got[k];
        results[meta.pinIndex] = draft && pin.styleEdits.length ? { draft: withStyleEdits(draft, pin.styleEdits, previews.get(pin)) } : got[k];
      });
    }
    return results;
  }

  async function shootElement() {
    if (companion) return;
    if (flowSession) return flash(FLOW_ACTIVE);
    if (host.ownerDocument !== document) return flash('Element picker requires the in-page widget. Close the floating window to pick an element.');
    if (document.querySelector('dialog:modal')) return flash('A native modal dialog is open and sits above the element picker. Close the dialog to pick page elements, or use Region instead.');
    const remaining = MAX_DRAFTS - state.drafts.length;
    if (remaining <= 0) return flash(DRAFTS_FULL);
    await prepare(); // first, because the browser's sharing bar changes the size of the page
    const wasOpen = !main.hidden;
    main.hidden = fab.hidden = true;
    const pauser = createAnimationPauser();
    const overrides = createStyleOverrides();
    let snapshotQueue = Promise.resolve(); // one at a time
    let pendingSnapshots = 0;
    const busyListeners = new Set();
    const notifyBusy = () => busyListeners.forEach((fn) => fn());
    const unsubSuspend = overrides.onSuspendChange(notifyBusy);
    // The element as the app made it, before its styles are changed. Null when it cannot be captured now.
    const onBeforeFirstStyleEdit = (el, { isAlive = () => true } = {}) => {
      pendingSnapshots++;
      notifyBusy();
      const job = snapshotQueue.then(() => (!isAlive() ? null : overrides.withSuspended(async () => {
        if (!isAlive() || !isInView(el)) return null;
        const got = await captureTarget(el, { forcePageOnly: true });
        return got.error || !isAlive() ? null : elementShot(el, got);
      }))).catch(() => null).finally(() => {
        pendingSnapshots--;
        notifyBusy();
      });
      snapshotQueue = job;
      return job;
    };
    const giveBackPage = () => {
      overrides.clearAll();
      pauser.resume();
    };
    addEventListener('pagehide', giveBackPage);
    let hideStatus = null;
    let pins = null;
    let results = [];
    try {
      pins = await inOverlay(() => pickElement({
        root, maxPicks: remaining, pauser, overrides, onBeforeFirstStyleEdit,
        isSnapshotBusy: () => pendingSnapshots > 0 || overrides.isSuspended(),
        onSnapshotBusyChange: (fn) => {
          busyListeners.add(fn);
          return () => busyListeners.delete(fn);
        },
      }));
      if (pins) {
        hideStatus = showCapturingStatus();
        results = await capturePicked(pins, overrides, snapshotQueue);
      }
    } finally {
      hideStatus?.();
      unsubSuspend();
      removeEventListener('pagehide', giveBackPage);
      giveBackPage();
      main.hidden = !wasOpen;
      fab.hidden = wasOpen;
      if (wasOpen && !results.some((r) => r.draft)) input.focus();
    }
    if (!pins) return;
    const lost = []; // { note, styles, number, error }
    pins.forEach(({ note, styleEdits }, i) => {
      const { draft, error } = results[i];
      // An attachment from elsewhere may have taken the place in the meantime.
      if (draft && addDraft(draft)) return;
      lost.push({ note: note.trim(), styles: styleEdits.map(({ prop, old, next }) => `${prop}: ${old} -> ${next}`).join('; '), number: i + 1, error: error ?? DRAFTS_FULL });
    });
    if (!lost.length) return;
    const notes = lost.flatMap((p) => [
      p.note && `Note for uncaptured element #${p.number}: ${p.note}`,
      p.styles && `Style changes for uncaptured element #${p.number}: ${p.styles}`,
    ]).filter(Boolean);
    if (notes.length) {
      input.value = [input.value, ...notes].filter(Boolean).join('\n');
      updateSendBtn();
      if (main.hidden) setOpen(true);
    }
    if (pins.length === 1) return flash(`${lost[0].error}${notes.length ? ' Its note was kept in the message box.' : ''}`);
    const kept = !notes.length ? '.' : notes.length > 1 ? '; their notes were kept in the message box.' : '; its note was kept in the message box.';
    flash(`${lost.length} of ${pins.length} picked elements could not be captured${kept}`);
  }

  // ---------- checking a turn's result ----------
  // Never sent or saved: send() picks the fields that leave the page.
  const makeVerifyTarget = (el) => ({ elementRef: new WeakRef(el), ...verifyElementPath(el) });
  function regionContainersAt(rect) {
    const el = deepElementAt(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return el ? scrollableAncestors(el).map((node) => ({ ref: new WeakRef(node), left: node.scrollLeft, top: node.scrollTop })) : [];
  }

  // Changes the bar in place. The card itself is never rebuilt for it, so clicks, selections and open editors survive.
  function syncVerifyCard(itemId) {
    const wrap = log.querySelector(`.changes[data-item-id="${CSS.escape(itemId)}"] > .verify-wrap`);
    const v = verifyStore.get(`${state.chat}:${itemId}`);
    if (wrap && v) updateVerifyBar(wrap, v, { off: state.busy || !isConnected(), availableChecks: state.checks });
    return Boolean(wrap);
  }
  // The same for a card that may have had nothing to show until now.
  const showVerifyCard = (itemId) => syncVerifyCard(itemId) || rerenderCard(itemId);
  const focusVerifyButton = (itemId, action) =>
    log.querySelector(`.changes[data-item-id="${CSS.escape(itemId)}"] button[data-verify-action="${CSS.escape(action)}"]:not(:disabled)`)?.focus({ preventScroll: true });

  // ---------- accessibility and layout, before and after a turn ----------
  // Optional. What was there before is kept as hashes only, and survives the reload that an edit often causes.
  let baselineJob = null; // the audit from before the turn, while it runs
  let turnAudit = null; // the audit of the watched card: { entry, watchToken, isCancelled, isWaiting }
  const isPageBusy = () => isOverlayActive() || Boolean(flowSession); // a style preview or a mode of ours would change the result

  function cancelBaseline() {
    if (baselineJob) baselineJob.isCancelled = true;
    baselineJob = null;
  }
  async function takeBaseline(watchToken) {
    cancelBaseline();
    keep(sessionStorage, 'auditBaseline', null);
    if (companion || !watchToken || !getPrefs().auditAfterTurn || isPageBusy()) return;
    const job = { isCancelled: false };
    baselineJob = job;
    const isCancelled = () => job.isCancelled || isPageBusy();
    try {
      const before = await fingerprintAudit(await runAudit({ isCancelled }), { watchToken, isCancelled });
      if (before && !isCancelled()) keep(sessionStorage, 'auditBaseline', JSON.stringify(before.fingerprint));
    } catch {
      // without it, the card just says nothing about this
    } finally {
      if (baselineJob === job) baselineJob = null;
    }
  }
  function baselineFor(watchToken) {
    try {
      const saved = JSON.parse(load(sessionStorage, 'auditBaseline'));
      return watchToken && saved?.watchToken === watchToken && saved.keys && Array.isArray(saved.unsure) ? saved : null;
    } catch {
      return null;
    }
  }

  function stopTurnAudit() {
    if (!turnAudit) return;
    const { entry } = turnAudit;
    turnAudit.isCancelled = true;
    turnAudit = null;
    entry.audit = null;
    syncVerifyCard(entry.itemId);
  }
  function startTurnAudit(entry, watchToken) {
    stopTurnAudit();
    if (!getPrefs().auditAfterTurn || !baselineFor(watchToken)) return;
    turnAudit = { entry, watchToken, isCancelled: false, isWaiting: false };
    runTurnAudit(turnAudit);
  }
  async function runTurnAudit(job) {
    job.isWaiting = isPageBusy();
    if (job.isWaiting) return; // until onPageFree()
    const isCancelled = () => job.isCancelled || isPageBusy();
    try {
      const result = await runAudit({ isCancelled });
      const after = await fingerprintAudit(result, { isCancelled });
      const diff = after && diffFingerprints(baselineFor(job.watchToken), after.fingerprint);
      if (after && !diff) return;
      // The last ones of each kind: which of several alike is the new one cannot be told.
      const left = { ...diff?.newKeys };
      const isNew = (_, i) => left[after.hashes[i]] > 0 && Boolean(left[after.hashes[i]]--);
      const fresh = diff ? result.findings.map((f, i) => [f, i]).reverse().filter(([f, i]) => isNew(f, i)).reverse().map(([f]) => f) : [];
      const groups = diff && (await describeFindings(fresh, { isCancelled }));
      if (job.isCancelled) return;
      if (!groups) return void runTurnAudit(job); // an overlay was opened meanwhile
      job.entry.audit = { newCount: diff.newCount, fixedCount: diff.fixedCount, groups };
      syncVerifyCard(job.entry.itemId);
    } catch {
      // says nothing rather than something wrong
    }
  }
  // An overlay was closed, or the recording of a flow has ended.
  const onPageFree = () => turnAudit?.isWaiting && !isPageBusy() && runTurnAudit(turnAudit);

  function clearPendingTurn() {
    cancelBaseline();
    pendingTurn?.unsub?.();
    pendingTurn = null;
  }
  function stopActiveWatch({ finalize = true, interrupted = false } = {}) {
    activeWatch?.({ finalize, interrupted });
    activeWatch = null;
  }

  // ---------- whose card it is ----------
  // A tab may only report on the cards of its own messages: another one can show another page. The list survives a reload.
  let watchTokens = [];
  try {
    const saved = JSON.parse(load(sessionStorage, 'watchTokens') ?? '[]');
    if (Array.isArray(saved)) watchTokens = saved.filter((x) => typeof x === 'string');
  } catch {
    // starts empty
  }
  function newWatchToken() {
    const watchToken = makeUuid();
    watchTokens = [...watchTokens, watchToken].slice(-MAX_WATCH_TOKENS);
    keep(sessionStorage, 'watchTokens', JSON.stringify(watchTokens));
    return watchToken;
  }
  const ownsWatchToken = (watchToken) => Boolean(watchToken) && watchTokens.includes(watchToken);
  // For a message that is about to be sent. Null in the companion, which has no page to check.
  const verifyMetaFor = (drafts) => (companion ? null : extractVerifyMeta(drafts, seenSignatures, { watchToken: newWatchToken() }));

  // ---------- watching ----------
  // Counts from here on what goes wrong in the page. `isKnown` and `isAttached` say of a signature whether it is an old problem,
  // and whether it was in the message. `replayedSince`: errors of the server from before the page joined count from that time on.
  function countProblems({ chatId, watchToken, isKnown, isAttached, replayedSince }) {
    const turn = {
      chatId, watchToken, isAttached, replayedSince,
      sawEarlierReplay: false,
      newStore: createProblemStore({ maxGroups: 25 }),
      knownStore: createProblemStore({ maxGroups: 25 }),
      globalTotals: new Map(),
      onIngest: null,
      unsub: null,
    };
    turn.ingest = (problem, meta) => {
      if (problem.kind === 'server' && problem.replayed && problem.atMs < turn.replayedSince) {
        if (problem.atMs >= turn.startedAt) turn.sawEarlierReplay = true;
        return;
      }
      const sig = problemSignature(problem);
      if (!(isKnown(sig) ? turn.knownStore : turn.newStore).ingest(problem, meta)) return;
      const total = triage.totalCountFor(sig);
      if (total != null) turn.globalTotals.set(sig, total);
      turn.onIngest?.();
    };
    turn.unsub = onProblem(turn.ingest); // runs after the listener that feeds `triage`, so its totals include this problem
    return turn;
  }

  // `attached` holds the signatures of the problems in the message. `interrupted`: the hub started this turn by itself, perhaps
  // before the page had settled after the last one.
  function trackTurn(target, attached, { interrupted = false, watchToken = null } = {}) {
    clearPendingTurn();
    stopActiveWatch({ interrupted }); // a card that was still settling gets its result now
    const baseline = seenSignatures.snapshot();
    pendingTurn = Object.assign(
      countProblems({ chatId: state.chat, watchToken, isKnown: (sig) => baseline.has(sig), isAttached: (sig) => attached.has(sig), replayedSince: getHubNow() }),
      { startIndex: state.items.length, sawBusy: false, target },
    );
    takeBaseline(watchToken);
  }

  // Waits for the page to settle, then keeps the card's result up to date until the next message. Problems up to `arrivedId` came
  // before the card. `whenQuiet` says what it means that nothing is wrong: { status, send }, or null to leave the card as it is.
  function watchCard(entry, turn, { arrivedId, whenQuiet }) {
    let settled = false;
    let lastSent = null;
    let unsent = false; // there was no connection
    let throttleTimer = null;
    const publish = () => {
      const health = healthOf(entry);
      const { summaryProblems: _, ...facts } = health; // their wording can change with every occurrence
      const key = JSON.stringify(facts);
      if (key === lastSent || !turn.watchToken || state.chat !== entry.chatId) return;
      unsent = !post({ t: 'verifyUpdate', itemId: entry.itemId, watchToken: turn.watchToken, health });
      if (!unsent) lastSent = key;
    };
    const globalTotal = (g) => turn.globalTotals.get(g.signature) ?? g.totalCount;
    const stampGroups = (list, origin) => list.map((g) => ({
      ...g, origin, globalTotalCount: globalTotal(g), ...(g.suppressed && { suppressed: g.suppressed.map((s) => ({ ...s, totalCount: globalTotal(s) })) }),
    }));
    const syncEntry = (quiet) => {
      const fresh = stampGroups(turn.newStore.list(), 'new');
      const known = turn.knownStore.list().filter((g) => g.lastId > arrivedId); // those that stopped before are fixed
      const recurring = stampGroups(known.filter((g) => turn.isAttached(g.signature)), 'recurring');
      const outcome = fresh.length || recurring.length ? { status: 'errors', send: true } : quiet();
      if (outcome) {
        Object.assign(entry, {
          live: true,
          newProblems: fresh,
          recurringAttached: recurring,
          stillOccurringKnown: known.filter((g) => !turn.isAttached(g.signature)),
          allBeforeCard: fresh.length > 0 && fresh.every((g) => g.lastId <= arrivedId),
          status: outcome.status,
        });
        if (outcome.send) publish();
      }
      syncVerifyCard(entry.itemId);
    };
    // Once settled, quiet means that the card stays as it is.
    const stillQuiet = () => (entry.live ? { status: entry.status, send: false } : null);
    let settleTimer = setTimeout(() => {
      settleTimer = null;
      settled = true;
      syncEntry(whenQuiet);
      startTurnAudit(entry, turn.watchToken);
      turn.onIngest = () => {
        throttleTimer ??= setTimeout(() => {
          throttleTimer = null;
          syncEntry(stillQuiet);
        }, VERIFY_THROTTLE_MS);
      };
    }, VERIFY_SETTLE_MS);
    const stopWatch = ({ finalize = false, interrupted = false } = {}) => {
      const late = throttleTimer !== null; // counted, but not shown yet
      clearTimeout(settleTimer);
      clearTimeout(throttleTimer);
      settleTimer = throttleTimer = null;
      turn.onIngest = null;
      turn.unsub?.();
      if (activeWatch === stopWatch) activeWatch = null;
      if (turnAudit?.entry === entry) stopTurnAudit();
      if (!finalize || (settled && !late)) return;
      const quiet = settled ? stillQuiet : interrupted ? () => (entry.status === 'settling' ? { status: 'unchecked', send: false } : null) : whenQuiet;
      settled = true;
      syncEntry(quiet);
    };
    entry.cleanup = stopWatch;
    entry.resend = () => unsent && publish();
    activeWatch = stopWatch;
  }

  const entryKey = (itemId) => `${state.chat}:${itemId}`;

  // Ties the pending turn to its card and watches the page until the next message.
  function claimTurnChanges(item) {
    const turn = pendingTurn;
    pendingTurn = null;
    cancelBaseline(); // the page is an edited one by now
    const kept = item.verify?.target;
    if (turn.target && kept) Object.assign(turn.target, { beforeCaptureId: kept.beforeCaptureId, beforeImageFile: kept.beforeImageFile, annotated: kept.annotated });
    const entry = {
      chatId: turn.chatId, itemId: item.id, status: 'settling', newProblems: [], recurringAttached: [], stillOccurringKnown: [], allBeforeCard: false,
      target: turn.target, busy: false, error: null, cleanup: null, live: true,
    };
    mergeVerify(entry, item.verify);
    watchCard(entry, turn, { arrivedId: latestProblemId(), whenQuiet: () => ({ status: 'clean', send: true }) });
    verifyStore.set(`${turn.chatId}:${item.id}`, entry);
  }

  // Only the newest card, with nothing said since, and only by the tab that sent the message.
  function isWatchable(item) {
    const i = state.items.findLastIndex((x) => x.type === 'changes');
    return !companion && state.items[i]?.id === item.id && !state.items.slice(i + 1).some((x) => x.type === 'user')
      && Boolean(item.verify) && item.verify.healthStaleReason !== 'later-turn' && ownsWatchToken(item.verify.watchToken);
  }

  // Watches the page for a card whose turn this page has not followed: it was reloaded, or the card was edited. With `fromId`,
  // problems up to that one are left out.
  function resumeWatch(item, entry, { arrivedId, fromId = 0, wasEdited = false }) {
    stopActiveWatch({ finalize: false });
    cancelBaseline();
    const { watchToken, baselineHashes = [], attachedHashes = [], lastChangedAt, turnStartedAt, health } = item.verify;
    const attached = new Set(attachedHashes);
    const known = new Set([...baselineHashes, ...attachedHashes]);
    const turn = countProblems({
      chatId: state.chat, watchToken, isKnown: (sig) => known.has(signatureHash(sig)), isAttached: (sig) => attached.has(signatureHash(sig)),
      replayedSince: lastChangedAt ?? turnStartedAt ?? 0,
    });
    turn.startedAt = turnStartedAt ?? 0;
    for (const p of getProblems({ afterId: fromId })) turn.ingest(p);
    if (!health && !entry.live) entry.status = 'settling';
    watchCard(entry, turn, { arrivedId, whenQuiet: () => {
      const outcome = resumedOutcome(health, { wasEdited });
      // The server failed during the turn, before the last edit, and has not since.
      return outcome?.status === 'clean' && outcome.send && !wasEdited && turn.sawEarlierReplay ? { status: 'resolved', send: true } : outcome;
    } });
  }

  // Gives a card its entry from what the hub has kept, or brings the entry up to date.
  function hydrateCard(item, { arrivedId }) {
    const known = verifyStore.get(entryKey(item.id));
    if (known) {
      mergeVerify(known, item.verify);
      known.resend?.(); // it may not have reached the hub before
      return;
    }
    const entry = entryFromItem(state.chat, item, { companion, hasChecks: state.checks.length > 0 });
    if (!entry) return;
    verifyStore.set(entryKey(item.id), entry);
    if (isWatchable(item)) resumeWatch(item, entry, { arrivedId, wasEdited: ['edited', 'reverted'].includes(item.verify.healthStaleReason) });
  }

  // An edit or a revert from the newest card went through: its page is checked again.
  function resettle(itemId) {
    const item = state.items.find((x) => x.type === 'changes' && x.id === itemId);
    const entry = verifyStore.get(entryKey(itemId));
    if (!item || !entry || !isWatchable(item)) return;
    const arrivedId = latestProblemId();
    resumeWatch(item, entry, { arrivedId, fromId: arrivedId, wasEdited: true });
  }

  // Captures the target of an earlier message again: { draft, note } or { error }.
  async function shootTarget(target) {
    const inPage = host.ownerDocument === document;
    if (target.kind === 'picked element') {
      if (!inPage) return { error: 'Recapturing a picked element requires the in-page widget. Close the floating window first.' };
      return shootElementAgain(target);
    }
    if (target.kind === 'screenshot of a selected region') {
      if (!inPage) return { error: 'Recapturing a page region requires the in-page widget. Close the floating window first.' };
      return shootRegionAgain(target);
    }
    if (target.maskTyped) {
      // Without the typed text, as in the picture it is compared with. The mark stays on the draft, for the next comparison.
      const { canvas } = await withUserCaptureSlot(() => grab({ hide, pageOnly: true, maskTyped: true }));
      return { draft: { kind: 'screenshot', name: 'Screen', images: [toImage(canvas)], thumb: toThumb(canvas), ...(await dataFor({ includeProps: false }, true)), maskTyped: true }, note: null };
    }
    await prepare();
    const { canvas, matchesPage } = await grab({ hide });
    return { draft: { kind: 'screenshot', name: 'Screen', images: [toImage(canvas)], thumb: toThumb(canvas), ...(await dataFor({}, matchesPage)) }, note: null };
  }

  async function shootElementAgain(target) {
    const gone = { error: 'The original element is no longer on this page. Use Pick or Screen to capture a new target.' };
    const alive = target.elementRef?.deref();
    let el = alive?.isConnected ? alive : null;
    if (!el) {
      const found = resolveElementPath(target.selectorSteps, { doc: document, expectedTag: target.tag });
      if (found.reason === 'ambiguous') return { error: 'Multiple elements match the original target after the page updated. Use Pick to select it again.' };
      if (!found.el) return gone;
      el = found.el;
      target.elementRef = new WeakRef(el);
    }
    const pageOnly = target.pageOnly === true; // its Before was drawn from the page, and a shared screen looks a little different
    if (!pageOnly) await prepare(); // before scrolling, because the browser's sharing bar changes the size of the page
    if (!el.isConnected) return gone;
    const rawRect = el.getBoundingClientRect();
    if (rawRect.width < 2 || rawRect.height < 2) return { error: 'The original element is hidden or too small to capture.' };
    const { draft, error } = await captureScrolledTo(el, { savedBox: target.savedBox, forcePageOnly: pageOnly });
    if (error) return { error: error.includes('off-screen') ? 'The original element is off-screen or hidden. Scroll it into view and try again.' : error };
    if (pageOnly) draft.pageOnly = true; // for the next comparison
    const note = wasBoxClipped(target.savedBox, target.savedViewport) ? 'The element was only partly visible in the Before capture' : null;
    return { draft, note };
  }

  async function shootRegionAgain(target) {
    const outside = { error: 'The saved region is outside the current viewport. Scroll back to it or capture a new region.' };
    const measureRegion = () => {
      const nodes = (target.containers ?? []).map((c) => ({ ...c, node: c.ref.deref() }));
      const live = nodes.filter(({ node }) => node?.isConnected);
      const containerDeltas = live.map(({ node, left, top }) => ({ dx: left - node.scrollLeft, dy: top - node.scrollTop }));
      const rect = translateAndClampRegion(target, { scrollX: Math.round(scrollX), scrollY: Math.round(scrollY), vw: innerWidth, vh: innerHeight, containerDeltas });
      return { rect, containerMissing: live.length < nodes.length };
    };
    await prepare();
    if (!measureRegion().rect) return outside;
    let shot = await grab({ hide });
    if (!shot.matchesPage) shot = await grab({ hide, pageOnly: true });
    const { rect, containerMissing } = measureRegion();
    if (!rect) return outside;
    const [kx, ky] = [shot.canvas.width / innerWidth, shot.canvas.height / innerHeight];
    const part = crop(shot.canvas, { x: rect.x * kx, y: rect.y * ky, width: rect.width * kx, height: rect.height * ky });
    const { viewportWidth: vw, viewportHeight: vh } = target;
    const notes = [
      vw != null && vh != null && (vw !== innerWidth || vh !== innerHeight) ? `Viewport changed since capture (${vw}×${vh} → ${innerWidth}×${innerHeight})` : null,
      containerMissing ? 'Scrollable container changed since capture' : null,
    ].filter(Boolean);
    const verifyRegionContainers = regionContainersAt(rect);
    const draft = {
      kind: 'screenshot of a selected region', name: 'Region', images: [toImage(part)], thumb: toThumb(part), ...(await dataFor({ region: rect }, true)), verifyRegionContainers,
    };
    return { draft, note: notes.join(' · ') || null };
  }

  // Runs a card's action. `run` returns whether the focus should go back to the card's button, which loses it while disabled.
  async function runCardAction(item, v, action, run) {
    let restoreFocus = false;
    v.busy = true;
    v.error = null;
    syncVerifyCard(item.id);
    try {
      restoreFocus = await run();
    } catch (err) {
      v.error = err?.message || String(err);
      restoreFocus = true;
    } finally {
      v.busy = false;
      syncVerifyCard(item.id);
      if (restoreFocus) focusVerifyButton(item.id, action);
    }
  }
  // The image as the hub has saved it. This page no longer has its own copy.
  async function loadBeforeImage(target) {
    const url = new URL(`api/captures/${target.beforeCaptureId}/${target.beforeImageFile}`, BASE);
    const res = await fetch(url, { headers: { authorization: `Bearer ${getTokenValue()}` }, [INTERNAL_FETCH]: true });
    if (res.status === 404) {
      target.beforeCaptureId = null;
      throw new Error('The Before capture is no longer on disk (it may have been pruned). Use Recapture to take a fresh capture.');
    }
    if (!res.ok) throw new Error('The Before capture could not be loaded.');
    const blob = await res.blob();
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('The Before capture could not be read.'));
      reader.readAsDataURL(blob);
    });
  }

  // Only marks the card as busy inside attempt(): that refuses to run while another capture is going on.
  async function compareTarget(item, v) {
    if (v.busy || !canCompare(v.target)) return;
    const { name, redactions, annotated } = v.target;
    let { beforeImage } = v.target; // it may be dropped for newer cards in the meantime
    const fromDisk = !beforeImage;
    await attempt(() => runCardAction(item, v, 'compare', async () => {
      if (fromDisk) beforeImage = await loadBeforeImage(v.target);
      const { error, draft, note } = await shootTarget(v.target);
      if (error) throw new Error(error);
      if (host.ownerDocument === document && document.querySelector('dialog:modal')) {
        v.error = 'A native modal dialog opened over the page. Close the dialog, then compare again.';
        return false; // the page cannot take the focus now
      }
      const strokes = redactions?.length ? await mapRedactions(draft.images[0], redactions) : null;
      const afterImage = strokes ? await applyRedactionsToImage(draft.images[0], strokes, { captureScale: captureScaleOf(draft) }) : draft.images[0];
      const notes = [note, fromDisk && annotated && !redactions?.length && 'Before includes your annotations', strokes && 'Mapped redactions from Before (positions may have shifted — review in Annotate before attaching)'];
      const choice = await inOverlay(() => openCompare({ root, beforeImage, afterImage, label: name, note: notes.filter(Boolean).join(' · ') || null }));
      if (choice !== 'attach') return true;
      return !(strokes ? await reviewRedactions(draft, strokes) : addDraft(draft));
    }));
  }
  async function recaptureTarget(item, v) {
    if (v.busy || !v.target) return;
    if (state.drafts.length >= MAX_DRAFTS) return flash(DRAFTS_FULL);
    await attempt(() => runCardAction(item, v, 'recapture', async () => {
      const { error, draft } = await shootTarget(v.target);
      if (error) throw new Error(error);
      if (!v.target.redactions?.length) return !addDraft(draft);
      return !(await reviewRedactions(draft, await mapRedactions(draft.images[0], v.target.redactions)));
    }));
  }
  async function attachVerifyErrors(item, v) {
    const groups = [...v.newProblems, ...v.recurringAttached];
    if (v.busy || !groups.length) return;
    if (state.drafts.length >= MAX_DRAFTS) return flash(DRAFTS_FULL);
    await runCardAction(item, v, 'attach-errors', async () => {
      let failed = false;
      const ran = await attachTriage(groups, { prompt: buildVerifyErrorPrompt, onError: (text) => {
        v.error = text;
        failed = true;
      } });
      return failed || !ran;
    });
  }

  async function attachVerifyAudit(item, v) {
    const groups = v.audit?.groups ?? [];
    if (v.busy || !groups.length) return;
    if (state.drafts.length >= MAX_DRAFTS) return flash(DRAFTS_FULL);
    await runCardAction(item, v, 'attach-audit', async () => {
      let failed = false;
      const ran = await attachAudit(groups, { prompt: buildNewIssuesPrompt, onError: (text) => {
        v.error = text;
        failed = true;
      } });
      return failed || !ran;
    });
  }

  // ---------- the project's checks ----------
  function runChecks(item, v) {
    v.error = post({ t: 'runChecks', itemId: item.id }) ? null : 'Not connected to the ScreenSquire hub.';
    syncVerifyCard(item.id);
  }
  const cancelChecks = (item) => post({ t: 'cancelChecks', itemId: item.id });
  // Text only: there is nothing to see of a check.
  function attachCheckFailures(item, v) {
    const failed = failedChecksOf(v.checks);
    if (v.busy || !failed.length) return;
    const checkFailures = failed.map(({ id, label, status, exitCode, durationMs, summary, output }) => ({ id, label, status, exitCode, durationMs, summary, output }));
    const name = failed.length > 1 ? `${failed.length} checks` : 'Check failed';
    if (!addDraft({ kind: 'check failures', name, images: [], thumb: null, context: { capturedAt: new Date().toISOString(), checkFailures } })) return;
    if (!input.value.trim()) input.value = buildCheckFailurePrompt(failed); // fixed wording, as with problems
    updateSendBtn();
  }

  // Shows the frozen frame and resolves with a rectangle in its pixels, or null.
  function selectArea(canvas) {
    return new Promise((resolve) => {
      const win = host.ownerDocument.defaultView;
      const k = Math.min(win.innerWidth / canvas.width, win.innerHeight / canvas.height);
      const w = canvas.width * k;
      const hgt = canvas.height * k;
      const left = (win.innerWidth - w) / 2;
      const top = (win.innerHeight - hgt) / 2;
      canvas.style.cssText = `left:${left}px;top:${top}px;width:${w}px;height:${hgt}px`;
      const box = h('div', { className: 'box', hidden: true });
      let from = null;
      let rect = null;
      const at = (e) => ({ x: Math.min(Math.max(e.clientX - left, 0), w), y: Math.min(Math.max(e.clientY - top, 0), hgt) });
      const finish = (value) => {
        layer.remove();
        resolve(value);
      };
      const layer = h('div', {
        className: 'pick',
        tabIndex: -1,
        onkeydown: (e) => e.key === 'Escape' && finish(null),
        onpointerdown: (e) => {
          from = at(e);
          layer.setPointerCapture(e.pointerId);
        },
        onpointermove: (e) => {
          if (!from) return;
          const p = at(e);
          rect = { x: Math.min(p.x, from.x), y: Math.min(p.y, from.y), width: Math.abs(p.x - from.x), height: Math.abs(p.y - from.y) };
          box.hidden = false;
          box.style.cssText = `left:${left + rect.x}px;top:${top + rect.y}px;width:${rect.width}px;height:${rect.height}px`;
        },
        onpointerup: () => {
          if (!rect || rect.width < 5 || rect.height < 5) {
            from = rect = null;
            box.hidden = true;
            return;
          }
          finish({ x: rect.x / k, y: rect.y / k, width: rect.width / k, height: rect.height / k });
        },
      }, canvas, box, h('p', {}, 'Drag over the part to attach. ', h('button', {
        type: 'button', className: 'btn', textContent: 'Cancel', onpointerdown: (e) => e.stopPropagation(), onclick: () => finish(null),
      })));
      root.append(layer);
      layer.focus();
    });
  }

  // ---------- recording a flow ----------
  // The page step by step until the user stops it. The frames are drawn from the page, without a prompt for sharing the screen
  // and without anything that was typed. Everything is kept on `session`, so that one that was discarded cannot touch the next.
  const isCurrent = (session) => flowSession === session && !session.cancelled;
  const flowFrame = (canvas) => {
    const scaled = fit(canvas, 1280);
    return { image: scaled.toDataURL('image/jpeg', 0.8), thumb: toThumb(scaled) };
  };
  const grabFlowFrame = () => withUserCaptureSlot(() => grab({ hide, pageOnly: true, maskTyped: true }));

  function updateFlowUi(session) {
    if (!isCurrent(session)) return;
    const { stepCount, errorCount, keyframes, stopping, startedAtMs } = session;
    const total = Math.floor((Date.now() - startedAtMs) / 1000);
    const time = `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
    flowUi.status.textContent = stopping ? 'Saving…'
      : ['Flow', plural(stepCount, 'step'), plural(keyframes.length, 'frame'), errorCount > 0 && plural(errorCount, 'error'), time].filter(Boolean).join(' · ');
    flowUi.markBtn.disabled = flowUi.stopBtn.disabled = stopping;
    if (!session.inPage) flowUi.btn.lastChild.data = stopping ? 'Saving…' : 'Stop';
  }
  function endFlowInputs(session) {
    clearTimeout(session.debounceTimer);
    clearTimeout(session.limitTimer);
    clearInterval(session.tickTimer);
    session.unsubAction?.();
    session.unsubProblem?.();
  }
  function restoreFlowUi(session) {
    if (flowSession !== session) return;
    flowSession = null;
    queueMicrotask(onPageFree);
    flowUi.bar.hidden = true;
    flowUi.markBtn.disabled = flowUi.stopBtn.disabled = false;
    flowUi.btn.classList.remove('on');
    flowUi.btn.lastChild.data = 'Flow';
    if (!session.inPage) return;
    main.hidden = !session.wasOpen;
    fab.hidden = session.wasOpen;
  }

  const moreImportant = (a, b) => (a && FRAME_PRIORITY.indexOf(a.trigger) > FRAME_PRIORITY.indexOf(b.trigger) ? a : b);
  // One at a time, and it never rejects: an error of ours in the page's console would ask for yet another frame.
  function captureKeyframe(session, meta) {
    if (!isCurrent(session) || session.stopping) return;
    if (session.inFlight) {
      session.pendingTrigger = moreImportant(session.pendingTrigger, meta);
      return;
    }
    session.inFlight = (async () => {
      const ts = Date.now();
      const url = redactText(location.href);
      try {
        const { canvas } = await grabFlowFrame();
        if (!isCurrent(session)) return;
        session.keyframes.push({ ...meta, ts, url, ...flowFrame(canvas) });
        if (session.keyframes.length > FLOW_SOFT_KEYFRAME_CAP) {
          const { kept, droppedCount } = pruneKeyframes(session.keyframes, FLOW_SOFT_PRUNE_TARGET);
          session.keyframes = kept;
          session.droppedKeyframes += droppedCount;
        }
        updateFlowUi(session);
      } catch {
        if (meta.trigger === 'manual' && isCurrent(session)) flash('Could not capture keyframe.');
      } finally {
        session.inFlight = null;
        const next = session.pendingTrigger;
        session.pendingTrigger = null;
        if (next) captureKeyframe(session, next);
      }
    })();
  }
  // After `settleMs`, so that the page shows what the step has done. What comes in the meantime shares the frame.
  function scheduleKeyframe(session, meta, settleMs) {
    const now = Date.now();
    session.scheduled = moreImportant(session.scheduled, meta);
    session.scheduledSince ??= now;
    clearTimeout(session.debounceTimer);
    const wait = Math.max(Math.min(settleMs, session.scheduledSince + FLOW_MAX_WAIT_MS - now), session.lastAutoCaptureAt + FLOW_MIN_GAP_MS - now, 0);
    session.debounceTimer = setTimeout(() => {
      const next = session.scheduled;
      session.scheduled = session.scheduledSince = null;
      session.lastAutoCaptureAt = Date.now();
      captureKeyframe(session, next);
    }, wait);
  }

  // Returns at once, so that attempt() is free again while the flow is recorded.
  function startFlow() {
    if (companion || flowSession) return;
    if (pendingFlowDraft) return flash('A stopped flow recording is waiting to be attached. Click "Attach recorded flow" or "Discard" first.');
    if (clip) return flash('Stop the active clip before recording a flow.');
    if (state.drafts.length >= MAX_DRAFTS) return flash(DRAFTS_FULL);
    const startedAtMs = Date.now();
    const session = {
      id: ++flowSessionSeq, cancelled: false, stopping: false, inPage: host.ownerDocument === document, wasOpen: !main.hidden,
      startedAtMs, startUrl: redactText(location.href), hubClockOffsetMs: getHubNow() - startedAtMs,
      keyframes: [], droppedKeyframes: 0, stepCount: 0, errorCount: 0,
      recordedActions: [], recordedProblems: new Map(), seenErrorFrameSignatures: new Set(), // the recorder's own lists can be too short
      inFlight: null, pendingTrigger: null, scheduled: null, scheduledSince: null, debounceTimer: null, lastAutoCaptureAt: 0,
    };
    flowSession = session;
    session.unsubAction = onAction((entry) => {
      if (!isCurrent(session) || session.stopping || entry.by === 'agent') return;
      if (session.recordedActions.length < MAX_FLOW_ACTIONS) session.recordedActions.push(entry);
      session.stepCount++;
      updateFlowUi(session);
      const isVisit = entry.type === 'navigate';
      scheduleKeyframe(session, { trigger: isVisit ? 'navigate' : 'action', eventTs: entry.atMs, eventKind: 'action', label: entry.type }, isVisit ? 200 : 150);
    });
    session.unsubProblem = onProblem((entry, meta) => {
      if (!isCurrent(session) || session.stopping || entry.replayed) return;
      const problem = entry.kind === 'server' && Number.isFinite(entry.atMs) ? { ...entry, atMs: entry.atMs - session.hubClockOffsetMs } : entry;
      const { recordedProblems, seenErrorFrameSignatures } = session;
      if (recordedProblems.has(entry.id) || recordedProblems.size < MAX_FLOW_PROBLEMS) recordedProblems.set(entry.id, problem);
      if (meta?.updated) return; // more about one that was counted before
      session.errorCount++;
      updateFlowUi(session);
      const sig = errorEventSignature(problem);
      if (seenErrorFrameSignatures.has(sig)) return;
      seenErrorFrameSignatures.add(sig);
      scheduleKeyframe(session, { trigger: 'error', eventTs: problem.atMs, eventKind: entry.kind, label: entry.kind }, 150);
    });
    session.tickTimer = setInterval(() => updateFlowUi(session), 1000);
    session.limitTimer = setTimeout(() => stopFlow({ autoStopped: true }), MAX_FLOW_MS);
    if (session.inPage) {
      main.hidden = fab.hidden = true;
      flowUi.bar.hidden = false;
    } else flowUi.btn.classList.add('on'); // a floating window does not cover the page
    updateFlowUi(session);
    captureKeyframe(session, { trigger: 'start', label: 'start' });
  }
  const markFlowKeyframe = () => flowSession && captureKeyframe(flowSession, { trigger: 'manual', label: 'manual' });

  // The data of a stopped flow, or null when it was discarded in the meantime or there is no frame at all.
  async function flowDraftOf(session, stoppedAtMs) {
    await session.inFlight;
    if (!isCurrent(session)) return null;
    await waitForPendingInspections(300);
    if (!isCurrent(session)) return null;
    let stopCaptureFailed = false;
    try {
      const ts = Date.now();
      const { canvas } = await grabFlowFrame();
      if (!isCurrent(session)) return null;
      session.keyframes.push({ ts, trigger: 'stop', label: 'stop', url: redactText(location.href), ...flowFrame(canvas), isStopFrame: true });
    } catch {
      stopCaptureFailed = true; // what came before is still worth attaching
    }
    if (!isCurrent(session)) return null;
    if (!session.keyframes.length) throw new Error('Could not capture any keyframes for this flow.');

    const raw = mergeRecordedFlowBuffers(getReplaySnapshot({ cutoffMs: stoppedAtMs, hubClockOffsetMs: session.hubClockOffsetMs }), {
      recordedActions: session.recordedActions, recordedProblems: [...session.recordedProblems.values()],
    });
    const { flow, keptImages, keptThumbs, stopImageIndex } = buildRecordedFlow({
      ...raw, keyframes: session.keyframes, priorDroppedKeyframes: session.droppedKeyframes, startUrl: session.startUrl, endUrl: raw.url, startedAtMs: session.startedAtMs, stoppedAtMs,
    });
    const draft = { kind: 'recorded flow', name: flowChipName(flow), images: keptImages, thumb: keptThumbs.at(-1), keyframeThumbs: keptThumbs, stopImageIndex };
    try {
      Object.assign(draft, await dataFor({ includeProps: false }, stopImageIndex >= 0));
    } catch {
      Object.assign(draft, { context: { capturedAt: new Date().toISOString(), url: raw.url, title: raw.title }, matchesPage: false, focusedBox: null, stopImageIndex: -1 });
    }
    if (!isCurrent(session)) return null;
    draft.context.flow = flow;
    return { draft, stopCaptureFailed };
  }
  // Called directly and never through attempt(): stopping must work while another capture is going on.
  async function stopFlow({ autoStopped = false } = {}) {
    const session = flowSession;
    if (!session || session.stopping || session.cancelled) return;
    session.stopping = true;
    const stoppedAtMs = Date.now();
    session.hubClockOffsetMs = getHubNow() - stoppedAtMs;
    endFlowInputs(session);
    updateFlowUi(session);
    try {
      const saved = await flowDraftOf(session, stoppedAtMs);
      if (!saved) return;
      const { draft, stopCaptureFailed } = saved;
      restoreFlowUi(session);
      if (!addDraft(draft, { silentFull: true })) {
        setPendingFlow(draft);
        flash(`Attachments are full (${MAX_DRAFTS}/${MAX_DRAFTS}). Remove one and click "Attach recorded flow" so this recording is not lost.`);
        return;
      }
      const { keyframesDropped } = draft.context.flow;
      const notes = [
        autoStopped && 'The flow recording stopped by itself after 3 minutes.',
        stopCaptureFailed && 'The last keyframe could not be captured; the earlier ones are attached.',
        keyframesDropped > 0 && `${plural(keyframesDropped, 'keyframe')} left out to keep the most useful ${draft.images.length}.`,
      ].filter(Boolean);
      if (notes.length) flash(notes.join(' '));
    } catch (err) {
      if (!isCurrent(session)) return;
      restoreFlowUi(session);
      if (session.inPage) setOpen(session.wasOpen);
      flash(err?.message || 'Could not save the flow recording.');
    } finally {
      restoreFlowUi(session); // does nothing for one that has ended
    }
  }
  // Also while a stopped flow is being saved. `leaving` is for a page that goes away, whose chat is then left alone.
  function cancelFlow({ leaving = false } = {}) {
    const session = flowSession;
    if (!session) return;
    session.cancelled = true;
    endFlowInputs(session);
    restoreFlowUi(session);
    if (session.inPage && !leaving) setOpen(session.wasOpen);
  }

  function setPendingFlow(draft) {
    pendingFlowDraft = draft;
    onPendingFlowChange(draft);
  }
  const attachPendingFlow = () => pendingFlowDraft && addDraft(pendingFlowDraft) && setPendingFlow(null);
  const discardPendingFlow = () => setPendingFlow(null);

  async function toggleClip() {
    if (flowSession) return flash('Stop or discard the active flow recording before starting a clip.');
    if (clip) return clip.stop();
    await prepare();
    const wasOpen = !main.hidden;
    const done = () => {
      clip = null;
      rec.hidden = true;
      clipBtn.classList.remove('on');
      clipBtn.lastChild.data = 'Clip';
      if (!companion) setOpen(wasOpen);
    };
    clip = record({
      onEnd: async ({ since, ...shot }) => {
        done();
        addDraft({ kind: 'clip', name: `Clip, ${shot.images.length} frames`, ...shot, context: await contextFor({ since }) });
      },
    });
    if (companion) {
      clipBtn.classList.add('on');
      clipBtn.lastChild.data = 'Stop';
    } else {
      main.hidden = true;
      fab.hidden = true;
      rec.hidden = false;
    }
  }

  async function pasteImages(e) {
    const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'));
    if (!files.length) return;
    e.preventDefault();
    for (const file of files) {
      const bitmap = await createImageBitmap(file);
      const whole = document.createElement('canvas');
      whole.width = bitmap.width;
      whole.height = bitmap.height;
      whole.getContext('2d').drawImage(bitmap, 0, 0);
      addDraft({ kind: 'pasted image', name: 'Pasted', images: [toImage(whole)], thumb: toThumb(whole), context: await contextFor() });
    }
  }

  // ---------- what the hub says about the turn ----------
  // A card that has just come belongs to the pending turn of its chat, unless another tab has sent the message.
  function claimOrHydrateChanges(item) {
    const token = item.verify?.watchToken;
    if (pendingTurn?.chatId === state.chat && (!token || token === pendingTurn.watchToken)) claimTurnChanges(item);
    else hydrateCard(item, { arrivedId: latestProblemId() });
  }

  // All cards of the chat, oldest first, so that the store keeps the newest.
  function hydrateVerifyFromChat() {
    for (const item of state.items) if (item.type === 'changes') hydrateCard(item, { arrivedId: 0 });
  }

  // A known card has changed, by an edit or a revert.
  function syncFromItem(item) {
    const entry = verifyStore.get(entryKey(item.id));
    if (entry) mergeVerify(entry, item.verify, { fromChat: false });
  }

  // `change` alters the entry of a card in this chat, which gets one if it had nothing to show.
  function changeEntry(m, change) {
    const item = m.chatId === state.chat && state.items.find((x) => x.type === 'changes' && x.id === m.itemId);
    if (!item) return;
    if (m.verify) item.verify = m.verify;
    let entry = verifyStore.get(entryKey(item.id));
    if (!entry) {
      entry = entryFromItem(state.chat, item, { companion, hasChecks: true });
      verifyStore.set(entryKey(item.id), entry);
    }
    change(entry);
    showVerifyCard(item.id);
  }
  const applyVerifySynced = (m) => changeEntry(m, (entry) => mergeVerify(entry, m.verify, { fromChat: false }));
  const applyChecksUpdate = (m) => changeEntry(m, (entry) => (entry.checks = m.checks));

  // Connected again during a turn, whose card may have come in the meantime. A queued turn may have begun as well.
  function reconcilePendingTurnOnChat(m) {
    if (pendingTurn?.chatId !== m.id) return;
    const since = state.items.slice(pendingTurn.startIndex);
    const next = since.findIndex((x, i) => i > 0 && x.type === 'user');
    const card = since.slice(0, next < 0 ? undefined : next).find((x) => x.type === 'changes');
    if (m.busy && next < 0) pendingTurn.sawBusy = true;
    else if (card) claimTurnChanges(card);
    else clearPendingTurn();
  }

  function onStatus(busy) {
    if (pendingTurn?.chatId !== state.chat) return;
    if (busy) pendingTurn.sawBusy = true;
    else if (pendingTurn.sawBusy) clearPendingTurn(); // over, without edits. An idle status from before the turn does not count.
  }

  function onPageHide() {
    cancelFlow({ leaving: true });
    if (pendingFlowDraft) setPendingFlow(null);
    clearPendingTurn();
    stopActiveWatch({ finalize: false });
    verifyStore.clearAll();
  }

  return {
    enqueueMcpCapture, attempt, hide, contextFor,
    shoot, shootReplay, attachTriage, attachAudit, shootRegion, shootElement, toggleClip, stopClip: () => clip?.stop(), isClipping: () => Boolean(clip), pasteImages,
    startFlow, stopFlow, cancelFlow, markFlowKeyframe, isRecordingFlow: () => Boolean(flowSession),
    hasPendingFlow: () => Boolean(pendingFlowDraft), attachPendingFlow, discardPendingFlow,
    verifyStore, getVerifyEntry: (chatId, itemId) => verifyStore.get(`${chatId}:${itemId}`), syncVerifyCard,
    seedProblems: (list) => seenSignatures.seed(list), recordProblem: (p) => seenSignatures.record(p),
    clearPendingTurn, stopActiveWatch, trackTurn, claimOrHydrateChanges, hydrateVerifyFromChat, reconcilePendingTurnOnChat, onStatus,
    verifyMetaFor, baselineHashes: () => baselineHashesOf(seenSignatures), resettle, syncFromItem, applyVerifySynced, applyChecksUpdate,
    compareTarget, recaptureTarget, attachVerifyErrors, attachVerifyAudit, runChecks, cancelChecks, attachCheckFailures,
    onPageFree, onPageHide,
  };
}
