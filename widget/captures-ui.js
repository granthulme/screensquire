// Captures and what is checked with them: screenshots, regions, picked elements and clips, and the result of a turn.
import { applyRedactionsToImage, mapRedactions } from './annotate.js';
import { canShareScreen, crop, grab, isSharing, record, share, toImage, toThumb } from './capture.js';
import {
  INTERNAL_FETCH, collect, componentName, focusedBox, getProblems, getReplaySnapshot, latestProblemId, onProblem, verifyElementPath, waitForPendingInspections,
} from './context.js';
import { h } from './dom.js';
import { DEFAULT_REPLAY_WINDOW_MS, buildReplayTimeline, replayChipName } from './flow.js';
import { deepElementAt, isOnScreen, pickElement } from './picker.js';
import { MAX_ATTACH_GROUPS, buildTriageContextEntry, buildTriagePrompt, createProblemStore, problemSignature, triageRefsOf } from './triage.js';
import {
  VERIFY_SETTLE_MS, VERIFY_THROTTLE_MS, baselineHashesOf, buildCheckFailurePrompt, buildVerifyErrorPrompt, canCompare,
  createSeenSignatureTracker, createVerifyStore, entryFromItem, extractVerifyMeta, failedChecksOf, healthOf, mergeVerify, openCompare,
  planElementScroll, resolveElementPath, restoreScrollPositions, resumedOutcome, scrollByOffset, scrollableAncestors, signatureHash,
  snapshotScrollPositions, translateAndClampRegion, updateVerifyBar, wasBoxClipped,
} from './verify.js';

const MAX_WATCH_TOKENS = 20;

export function createCapturesUi({
  BASE, root, host, main, fab, rec, log, clipBtn, input, companion,
  state, triage, MAX_DRAFTS, DRAFTS_FULL, load, keep, makeUuid,
  getHubNow, isConnected, post, getTokenValue, inOverlay, addDraft, reviewRedactions,
  captureScaleOf, updateSendBtn, flash, setOpen, rerenderCard,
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
    await prepare();
    const { canvas, matchesPage } = await withUserCaptureSlot(() => grab({ hide }));
    addDraft({ kind: 'screenshot', name: 'Screen', images: [toImage(canvas)], thumb: toThumb(canvas), ...(await dataFor({}, matchesPage)) });
  }

  // What has just happened, from what was recorded all along. The picture is of now.
  async function shootReplay() {
    if (companion) return;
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

  async function shootRegion() {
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

  // Captures the page once and says where each element was in that very picture: { shot, final } or { error } for each.
  async function captureVisibleTargets(els) {
    let pageOnly = false; // once true it stays true: a shared monitor never lines up with the page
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
  const captureTarget = async (el) => (await captureVisibleTargets([el]))[0];

  async function elementDraft(el, { shot, final }, { note = '', pinIndex = 0, pinTotal = 1 } = {}) {
    const [kx, ky] = [shot.canvas.width / final.vw, shot.canvas.height / final.vh];
    const { x, y, width, height } = final.rect;
    const part = crop(shot.canvas, { x: x * kx, y: y * ky, width: width * kx, height: height * ky });
    const name = componentName(el) ?? el.tagName.toLowerCase();
    const data = await dataFor({ element: el, region: final.rect, box: final.rawBox }, true);
    if (note.trim()) data.context.pickedElement.note = note.trim().slice(0, 500);
    return {
      kind: 'picked element',
      name: pinTotal > 1 ? `#${pinIndex + 1} ${name}`.slice(0, 20) : name.slice(0, 18),
      images: [toImage(part)],
      thumb: toThumb(part),
      verifyTarget: makeVerifyTarget(el),
      ...data,
    };
  }

  // Scrolls to an element, captures it and puts everything back: { draft } or { error }. `force` is for one that a pane hides
  // although its place is inside the window.
  async function captureScrolledTo(el, { savedBox = null, force = false, pin } = {}) {
    const plan = planElementScroll(el.getBoundingClientRect(), { vw: innerWidth, vh: innerHeight, savedBox });
    if (force && plan.mode === 'none') plan.mode = 'center';
    const scrollSnap = plan.mode === 'none' ? null : snapshotScrollPositions(el);
    try {
      if (plan.mode === 'center') el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      else if (plan.mode === 'offset') scrollByOffset(el, plan.deltaX, plan.deltaY);
      if (scrollSnap) await new Promise((r) => requestAnimationFrame(r));
      const got = await captureTarget(el);
      return got.error ? got : { draft: await elementDraft(el, got, pin) };
    } finally {
      if (scrollSnap) restoreScrollPositions(scrollSnap);
    }
  }

  // Returns { draft } or { error } for each pin, in the same order.
  async function capturePins(pins) {
    const results = [];
    const failed = (err) => ({ error: err?.message || String(err) });
    const metaOf = (i) => ({ note: pins[i].note, pinIndex: i, pinTotal: pins.length });
    const visible = [];
    const offscreen = [];
    pins.forEach(({ element: el }, i) => {
      if (!el.isConnected) {
        results[i] = { error: GONE };
        return;
      }
      const { width, height } = el.getBoundingClientRect();
      if (targetProblem(measureTarget(el)) === null && isOnScreen(el)) visible.push(i);
      else if (width >= 2 && height >= 2) offscreen.push(i);
      else results[i] = { error: 'The selected element is off-screen or too small to capture.' };
    });
    if (visible.length) {
      const shots = await captureVisibleTargets(visible.map((i) => pins[i].element)).catch((err) => visible.map(() => failed(err)));
      for (const [k, i] of visible.entries()) {
        results[i] = shots[k].error ? shots[k] : await elementDraft(pins[i].element, shots[k], metaOf(i)).then((draft) => ({ draft }), failed);
      }
    }
    for (const i of offscreen) results[i] = await captureScrolledTo(pins[i].element, { force: true, pin: metaOf(i) }).catch(failed);
    return results;
  }

  async function shootElement() {
    if (companion) return;
    if (host.ownerDocument !== document) return flash('Element picker requires the in-page widget. Close the floating window to pick an element.');
    if (document.querySelector('dialog:modal')) return flash('A native modal dialog is open and sits above the element picker. Close the dialog to pick page elements, or use Region instead.');
    const remaining = MAX_DRAFTS - state.drafts.length;
    if (remaining <= 0) return flash(DRAFTS_FULL);
    await prepare(); // first, because the browser's sharing bar changes the size of the page
    const wasOpen = !main.hidden;
    main.hidden = fab.hidden = true;
    let pins = null;
    let results = [];
    try {
      pins = await inOverlay(() => pickElement({ root, maxPicks: remaining }));
      if (pins) results = await capturePins(pins);
    } finally {
      main.hidden = !wasOpen;
      fab.hidden = wasOpen;
      if (wasOpen && !results.some((r) => r.draft)) input.focus();
    }
    if (!pins) return;
    const lost = []; // { note, number, error }
    pins.forEach(({ note }, i) => {
      const { draft, error } = results[i];
      // An attachment from elsewhere may have taken the place in the meantime.
      if (!draft || !addDraft(draft)) lost.push({ note: note.trim(), number: i + 1, error: error ?? DRAFTS_FULL });
    });
    if (!lost.length) return;
    const notes = lost.filter((p) => p.note).map((p) => `Note for uncaptured element #${p.number}: ${p.note}`);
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

  function clearPendingTurn() {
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
    await prepare(); // before scrolling, because the browser's sharing bar changes the size of the page
    if (!el.isConnected) return gone;
    const rawRect = el.getBoundingClientRect();
    if (rawRect.width < 2 || rawRect.height < 2) return { error: 'The original element is hidden or too small to capture.' };
    const { draft, error } = await captureScrolledTo(el, { savedBox: target.savedBox });
    if (error) return { error: error.includes('off-screen') ? 'The original element is off-screen or hidden. Scroll it into view and try again.' : error };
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

  async function toggleClip() {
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
    clearPendingTurn();
    stopActiveWatch({ finalize: false });
    verifyStore.clearAll();
  }

  return {
    enqueueMcpCapture, attempt, hide, contextFor,
    shoot, shootReplay, attachTriage, shootRegion, shootElement, toggleClip, stopClip: () => clip?.stop(), isClipping: () => Boolean(clip), pasteImages,
    verifyStore, getVerifyEntry: (chatId, itemId) => verifyStore.get(`${chatId}:${itemId}`), syncVerifyCard,
    seedProblems: (list) => seenSignatures.seed(list), recordProblem: (p) => seenSignatures.record(p),
    clearPendingTurn, stopActiveWatch, trackTurn, claimOrHydrateChanges, hydrateVerifyFromChat, reconcilePendingTurnOnChat, onStatus,
    verifyMetaFor, baselineHashes: () => baselineHashesOf(seenSignatures), resettle, syncFromItem, applyVerifySynced, applyChecksUpdate,
    compareTarget, recaptureTarget, attachVerifyErrors, runChecks, cancelChecks, attachCheckFailures,
    onPageHide,
  };
}
