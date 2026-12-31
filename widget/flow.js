// Puts what context.js has recorded into one timeline: after the fact (Instant Replay), or for a flow recorded on purpose, whose
// keyframes are placed in it. Pure, without any DOM.
import { buildRedactedContext, redactText } from './redact.js';

export const REPLAY_WINDOWS = [15_000, 60_000, 180_000];
export const REPLAY_WINDOW_LABELS = { 15_000: '15s', 60_000: '60s', 180_000: '3m' };
export const DEFAULT_REPLAY_WINDOW_MS = 60_000;
export const FALLBACK_WINDOW_MS = 300_000; // when hardly anything happened in the default window
export const MAX_REPLAY_EVENTS = 60;
export const ACTION_LINK_WINDOW_MS = 2500;
const MIN_EVENTS = 3; // fewer than this and the fallback is tried
const FALLBACK_EVENTS = 20;
const DUPLICATE_MS = 50;
export const STATIC_ASSET_RE = /\.(?:png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf|eot|css|map|mp4|webm|wasm)(?:[?#]|$)/i;
const VITE_INTERNAL_RE = /\/@vite\/|\/@fs\/|\/node_modules\/\.vite\//;

const ORDER = { action: 0, network: 1, console: 2, server: 3, exception: 3, rejection: 3 }; // cause before effect
const timeOf = (x) => x?.atMs ?? Date.parse(x?.at);
const present = (item, ...keys) => Object.fromEntries(keys.filter((key) => item[key] != null).map((key) => [key, item[key]]));
const isFailed = (x) => Boolean(x.error || x.status >= 400 || x.apiError);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function networkEvent(entry, { startMs, nowMs, windowStartMs, windowEndMs }) {
  const pending = entry.endedAtMs == null && entry.status == null && !entry.error;
  const endMs = pending ? nowMs : entry.endedAtMs ?? (Number.isFinite(entry.ms) ? startMs + entry.ms : startMs);
  if (endMs < windowStartMs || startMs > windowEndMs) return null;
  const failed = isFailed(entry);
  const url = String(entry.url ?? '');
  if (!failed && !pending && (STATIC_ASSET_RE.test(url) || VITE_INTERNAL_RE.test(url))) return null;
  return {
    kind: 'network',
    ts: !failed && startMs >= windowStartMs ? startMs : endMs, // a failure shows when the request ends
    startedAtMs: startMs,
    endedAtMs: pending ? null : endMs,
    ...present(entry, 'ms', 'method', 'url', 'status', 'error', 'operationName', 'apiError', 'request', 'response'),
    ...(pending && { pending: true, elapsedMs: Math.max(0, nowMs - startMs) }),
    ...(startMs < windowStartMs && { startedBeforeWindow: true }),
  };
}

function selectEventsInRange({ actions, network, logs, problems }, { rangeStartMs, rangeEndMs, nowMs }) {
  const inRange = (ts) => ts >= rangeStartMs && ts <= rangeEndMs; // false for NaN
  const events = [];
  for (const x of actions) {
    const ts = timeOf(x);
    if (inRange(ts)) events.push({ kind: 'action', ts, ...present(x, 'type', 'target', 'by', 'locator', 'source') });
  }
  for (const x of network) {
    const startMs = timeOf(x);
    const event = Number.isFinite(startMs) && networkEvent(x, { startMs, nowMs, windowStartMs: rangeStartMs, windowEndMs: rangeEndMs });
    if (event) events.push(event);
  }
  const shownLogs = [];
  for (const x of logs) {
    const ts = timeOf(x);
    if ((x.level !== 'error' && x.level !== 'warn') || !inRange(ts)) continue;
    shownLogs.push({ kind: 'console', ts, ...present(x, 'level', 'text', 'source', 'mappedText') });
  }
  events.push(...shownLogs);
  for (const x of problems) {
    const ts = timeOf(x);
    if (!inRange(ts)) continue;
    if (x.kind === 'server') events.push({ kind: 'server', ts, ...present(x, 'summary', 'detail', 'hubInstanceId', 'serverId', 'correlated') });
    else if (x.kind === 'exception' || x.kind === 'rejection') {
      // The recorder also logs these; the text of a problem is cut shorter.
      const detail = String(x.detail ?? x.summary ?? '');
      const logged = shownLogs.some((l) => l.level === 'error' && Math.abs(l.ts - ts) <= DUPLICATE_MS && String(l.text ?? '').startsWith(detail));
      if (!logged) events.push({ kind: x.kind, ts, ...present(x, 'summary', 'detail') });
    }
  }
  return events.sort((a, b) => a.ts - b.ts || ORDER[a.kind] - ORDER[b.kind]);
}
const selectEvents = (buffers, nowMs, windowMs) => selectEventsInRange(buffers, { rangeStartMs: nowMs - windowMs, rangeEndMs: nowMs + 1000, nowMs });

function countsOf(timeline) {
  const count = (match) => timeline.filter(match).length;
  return {
    actions: count((e) => e.kind === 'action'),
    requests: count((e) => e.kind === 'network'),
    failedRequests: count((e) => e.kind === 'network' && isFailed(e)), // API errors included
    apiErrors: count((e) => e.kind === 'network' && Boolean(e.apiError)),
    consoleErrors: count((e) => (e.kind === 'console' && e.level === 'error') || e.kind === 'exception' || e.kind === 'rejection'),
    serverErrors: count((e) => e.kind === 'server'),
    total: timeline.length,
  };
}

// Gives each event its time since `baseMs`, and what followed an action the index of that action.
function toTimeline(events, baseMs) {
  return events.map((event, i) => {
    const out = { ...event, offsetMs: Math.max(0, event.ts - baseMs) };
    if (event.kind === 'action') return out;
    const triggerMs = event.kind === 'network' ? event.startedAtMs : event.ts;
    const j = events.findLastIndex((a, at) => at < i && a.kind === 'action' && a.ts <= triggerMs && triggerMs - a.ts <= ACTION_LINK_WINDOW_MS);
    return j < 0 ? out : { ...out, afterActionIndex: j };
  });
}

// All times are those of the page's clock. `nowMs` is the moment the user pressed Replay.
export function buildReplayTimeline({
  actions = [], network = [], console: logs = [], problems = [], url = null, nowMs = Date.now(),
  windowMs = DEFAULT_REPLAY_WINDOW_MS, maxEvents = MAX_REPLAY_EVENTS, allowFallback = true,
} = {}) {
  const buffers = { actions, network, logs, problems };
  let events = selectEvents(buffers, nowMs, windowMs);
  let effectiveWindowMs = windowMs;
  let limit = maxEvents;
  if (allowFallback && events.length < MIN_EVENTS && windowMs < FALLBACK_WINDOW_MS) {
    const wider = selectEvents(buffers, nowMs, FALLBACK_WINDOW_MS);
    if (wider.length > events.length) {
      events = wider;
      effectiveWindowMs = FALLBACK_WINDOW_MS;
      limit = Math.min(FALLBACK_EVENTS, maxEvents);
    }
  }
  const kept = events.slice(Math.max(0, events.length - limit));
  const firstTs = kept[0]?.ts ?? nowMs;
  const timeline = toTimeline(kept, firstTs);

  const endUrl = typeof url === 'string' && url ? redactText(url) : null;
  const visits = actions.filter((a) => a.type === 'navigate' && Number.isFinite(timeOf(a)));
  const before = visits.findLast((a) => timeOf(a) <= firstTs);
  const startUrl = typeof before?.target === 'string' ? redactText(before.target) : visits.some((a) => timeOf(a) > firstTs) ? null : endUrl;
  return {
    windowMs,
    effectiveWindowMs,
    fallbackUsed: effectiveWindowMs !== windowMs,
    durationMs: timeline.length > 1 ? Math.max(0, timeline.at(-1).ts - timeline[0].ts) : 0,
    ...(startUrl && { startUrl }),
    ...(endUrl && { endUrl }),
    counts: countsOf(timeline),
    truncated: events.length > kept.length,
    timeline,
  };
}

// What changes on a draft when another window is chosen. Redactions are applied again, always from the original data.
export function resliceReplayContext(draft, windowMs) {
  const replay = buildReplayTimeline({ ...draft.replayRaw, nowMs: draft.replayRaw.capturedAtMs, windowMs, allowFallback: false });
  if (!draft.baseContext) return { baseContext: undefined, context: { ...draft.context, replay }, replayWindowMs: windowMs };
  const baseContext = { ...draft.baseContext, replay };
  return { baseContext, context: buildRedactedContext(baseContext, draft), replayWindowMs: windowMs };
}

// ---------- a flow recorded on purpose ----------
export const MAX_FLOW_EVENTS = 80;
export const MAX_FLOW_KEYFRAMES = 10; // the hub saves at most 12 images of a capture
export const FLOW_SOFT_KEYFRAME_CAP = 30; // with more than this while recording, some are dropped
export const FLOW_SOFT_PRUNE_TARGET = 20;
export const MAX_FLOW_MS = 180_000;
const EVICTED_REQUEST_MS = 2000;
const EVICTED_LOG_MS = 250;
const FRAME_MATCH_MS = 1000;
const FRAME_SLACK_MS = 50;
const OPENING_ACTIONS = 10; // kept when not even all actions fit

const firstLine = (text) => (String(text).split('\n').find((l) => l.trim()) ?? '').replace(/\s+/g, ' ').trim();

// The same for every repeat of one error.
export function errorEventSignature(ev) {
  if (ev.kind === 'network') return `network|${ev.method ?? 'GET'}|${ev.url ?? ''}|${ev.status ?? ''}|${ev.apiError?.kind ?? ev.apiErrorKind ?? ''}|${ev.error ?? ''}`;
  return `${ev.kind}|${ev.level ?? ''}|${firstLine(ev.summary ?? ev.text ?? ev.detail ?? '')}`;
}

function mergeBy(keyOf, factsOf, ...lists) {
  const found = new Map();
  for (const item of lists.flat()) {
    const key = keyOf(item);
    if (!found.has(key) || factsOf(item) > factsOf(found.get(key))) found.set(key, item);
  }
  return [...found.values()];
}
// Puts back what the recorder's own lists, which are short, have dropped during a long recording.
export function mergeRecordedFlowBuffers(snapshot, { recordedActions = [], recordedProblems = [] } = {}) {
  const { actions = [], network = [], console: logs = [], problems = [] } = snapshot;
  const allActions = mergeBy((a) => `${timeOf(a)}|${a.type}|${a.target}`, (a) => Number(Boolean(a.locator)) + Number(Boolean(a.source)), actions, recordedActions);
  const allProblems = mergeBy((p) => p.id, (p) => String(p.detail ?? '').length + Number(Boolean(p.correlated)), problems, recordedProblems);
  const lostRequests = [];
  const lostLogs = [];
  for (const p of allProblems) {
    const ts = timeOf(p);
    if (p.kind === 'network') {
      const isKept = network.some((x) => (x.method ?? 'GET') === (p.method ?? 'GET') && x.url === p.url && (x.status ?? null) === (p.status ?? null)
        && Boolean(x.apiError) === Boolean(p.apiError) && Math.abs((x.endedAtMs ?? timeOf(x)) - ts) <= EVICTED_REQUEST_MS);
      if (isKept) continue;
      lostRequests.push({
        at: p.at,
        atMs: ts,
        endedAtMs: ts,
        method: p.method ?? 'GET',
        url: p.url,
        status: p.status ?? null,
        ...(p.error && { error: p.error }),
        ...(p.operationName && { operationName: p.operationName }),
        ...(p.apiError && { apiError: { kind: p.apiErrorKind ?? 'envelope', message: p.summary } }),
        ...(p.detail && { response: p.detail }),
      });
    } else if (p.kind === 'console' || p.kind === 'resource') {
      const text = p.detail ?? p.summary;
      const start = String(text ?? '').slice(0, 120);
      const isKept = logs.some((x) => x.level === 'error' && Math.abs(timeOf(x) - ts) <= EVICTED_LOG_MS && String(x.text ?? '').startsWith(start));
      if (!isKept) lostLogs.push({ at: p.at, atMs: ts, level: 'error', text });
    }
  }
  return { ...snapshot, actions: allActions, network: [...network, ...lostRequests], console: [...logs, ...lostLogs], problems: allProblems };
}

function evenly(list, n) {
  if (n >= list.length) return list;
  if (n <= 0) return [];
  if (n === 1) return [list[list.length >> 1]];
  return Array.from({ length: n }, (_, i) => list[Math.round((i * (list.length - 1)) / (n - 1))]);
}

// The first and the last frame always stay. Then come those the user marked, then errors, but never without some of the steps.
export function pruneKeyframes(frames, maxFrames = MAX_FLOW_KEYFRAMES) {
  const numbered = (list) => list.map((frame, imageIndex) => ({ ...frame, imageIndex }));
  if (frames.length <= maxFrames) return { kept: numbered(frames), droppedCount: 0 };
  const inner = frames.map((_, i) => i).slice(1, -1);
  const manual = inner.filter((i) => frames[i].trigger === 'manual');
  const errors = inner.filter((i) => frames[i].trigger === 'error');
  const steps = inner.filter((i) => !['manual', 'error'].includes(frames[i].trigger));
  const budget = Math.max(0, maxFrames - 2);
  const keptManual = evenly(manual, budget);
  const left = budget - keptManual.length;
  const stepReserve = Math.min(steps.length, 2, Math.floor(left / 2));
  const keptErrors = evenly(errors, left - stepReserve);
  const keptSteps = evenly(steps, left - keptErrors.length);
  const kept = [0, ...keptManual, ...keptErrors, ...keptSteps, frames.length - 1].sort((a, b) => a - b);
  return { kept: numbered(kept.map((i) => frames[i])), droppedCount: frames.length - kept.length };
}

export const isErrorEvent = (ev) =>
  ['server', 'exception', 'rejection'].includes(ev.kind) || (ev.kind === 'console' && ev.level === 'error') || (ev.kind === 'network' && isFailed(ev));

// Of an error that keeps coming back, the first and the last time say enough. The last one is given the count, so `events` must
// be the caller's own objects: they stay the same ones, which is how a keyframe finds its event again.
export function collapseRepeatedErrors(events, { protectedEvents = new Set() } = {}) {
  const groups = new Map();
  for (const ev of events) {
    if (!isErrorEvent(ev)) continue;
    const sig = errorEventSignature(ev);
    if (groups.has(sig)) groups.get(sig).push(ev);
    else groups.set(sig, [ev]);
  }
  const dropped = new Set();
  for (const group of groups.values()) {
    if (group.length <= 2) continue;
    group.at(-1).repeatCount = Math.max(group.length, ...group.map((ev) => ev.repeatCount ?? 0)); // may have been collapsed before
    for (const ev of group.slice(1, -1)) if (!protectedEvents.has(ev)) dropped.add(ev);
  }
  return events.filter((ev) => !dropped.has(ev));
}

// What the user did comes before failing polls, as nothing can be reproduced without the steps. `errorReserve` is how many places
// are held for errors, by default a quarter of them.
export function trimFlowEvents(events, maxEvents = MAX_FLOW_EVENTS, { protectedEvents = new Set(), errorReserve = null } = {}) {
  if (events.length <= maxEvents) return { kept: events, truncated: false };
  const collapsed = collapseRepeatedErrors(events, { protectedEvents });
  if (collapsed.length <= maxEvents) return { kept: collapsed, truncated: collapsed.length < events.length };
  const kept = new Set(collapsed.filter((ev) => protectedEvents.has(ev)).slice(0, maxEvents));
  const tiers = { actions: [], errors: [], pending: [], routine: [] };
  for (const ev of collapsed) {
    if (kept.has(ev)) continue;
    tiers[ev.kind === 'action' ? 'actions' : isErrorEvent(ev) ? 'errors' : ev.kind === 'network' && ev.pending ? 'pending' : 'routine'].push(ev);
  }
  const { actions, errors, pending, routine } = tiers;
  const room = maxEvents - kept.size;
  const actionBudget = Math.min(actions.length, room - Math.min(errors.length, room, errorReserve ?? Math.floor(room / 4)));
  const opening = actions.length > actionBudget ? Math.min(OPENING_ACTIONS, actionBudget) : actionBudget;
  const addLatest = (list, n = maxEvents - kept.size) => list.slice(Math.max(0, list.length - n)).forEach((ev) => kept.add(ev));
  for (const ev of actions.slice(0, opening)) kept.add(ev);
  addLatest(actions.slice(opening), actionBudget - opening);
  addLatest(errors);
  addLatest(pending);
  addLatest(routine);
  return { kept: collapsed.filter((ev) => kept.has(ev)), truncated: true };
}

// The event a keyframe was taken for, or else the last one before it.
function eventOfFrame(frame, events) {
  if (Number.isFinite(frame.eventTs)) {
    // The console list also has uncaught errors and files that failed to load, and then stands for them.
    const isLogged = ['resource', 'exception', 'rejection'].includes(frame.eventKind);
    const isKind = (ev) => (frame.eventKind === 'action' ? ev.kind === 'action' : isErrorEvent(ev) && (ev.kind === frame.eventKind || (isLogged && ev.kind === 'console')));
    const distance = (ev) => Math.abs(ev.ts - frame.eventTs);
    const near = events.filter((ev) => isKind(ev) && distance(ev) <= FRAME_MATCH_MS);
    if (near.length) return near.reduce((best, ev) => (distance(ev) < distance(best) ? ev : best));
  }
  return events.findLast((ev) => ev.ts <= frame.ts + FRAME_SLACK_MS) ?? null;
}

// All times are those of the page's clock. `keyframes` are { ts, trigger, image, thumb, url?, eventTs?, eventKind?, label?,
// isStopFrame? } in the order they were taken.
export function buildRecordedFlow({
  actions = [], network = [], console: logs = [], problems = [], keyframes = [], priorDroppedKeyframes = 0,
  startUrl = null, endUrl = null, startedAtMs, stoppedAtMs = Date.now(), maxEvents = MAX_FLOW_EVENTS, maxKeyframes = MAX_FLOW_KEYFRAMES,
} = {}) {
  const startMs = Number.isFinite(startedAtMs) ? startedAtMs : stoppedAtMs;
  const endMs = Math.max(startMs, Number.isFinite(stoppedAtMs) ? stoppedAtMs : startMs);
  const events = selectEventsInRange({ actions, network, logs, problems }, { rangeStartMs: startMs, rangeEndMs: endMs + 1000, nowMs: endMs });

  // The frames first, so that the events they show are not trimmed away.
  const { kept: frames, droppedCount } = pruneKeyframes(keyframes, maxKeyframes);
  const totalDropped = Math.max(0, priorDroppedKeyframes) + droppedCount;
  const eventOf = new Map(frames.filter((f) => f.trigger !== 'start').map((f) => [f, eventOfFrame(f, events)]));
  const { kept, truncated } = trimFlowEvents(events, maxEvents, { protectedEvents: new Set([...eventOf.values()].filter(Boolean)) });
  const timeline = toTimeline(kept, startMs);

  const clean = (url) => (typeof url === 'string' && url ? redactText(url) : null);
  const keyframesMeta = frames.map((frame) => {
    const ts = Number.isFinite(frame.ts) ? frame.ts : startMs;
    const url = clean(frame.url);
    const event = eventOf.get(frame);
    const eventIndex = event ? kept.indexOf(event) : -1;
    if (eventIndex >= 0) timeline[eventIndex].keyframeIndex = frame.imageIndex; // the latest frame of an event wins
    return {
      imageIndex: frame.imageIndex, offsetMs: Math.max(0, ts - startMs), ts, trigger: frame.trigger,
      ...(url && { url }), ...(eventIndex >= 0 && { eventIndex }), ...(frame.label && { label: frame.label }),
    };
  });
  const [cleanStartUrl, cleanEndUrl] = [clean(startUrl), clean(endUrl)];
  const flow = {
    mode: 'recorded',
    startedAtMs: startMs,
    stoppedAtMs: endMs,
    durationMs: endMs - startMs,
    ...(cleanStartUrl && { startUrl: cleanStartUrl }),
    ...(cleanEndUrl && { endUrl: cleanEndUrl }),
    counts: { ...countsOf(timeline), keyframes: keyframesMeta.length },
    truncated,
    ...(totalDropped > 0 && { keyframesDropped: totalDropped }),
    keyframes: keyframesMeta,
    timeline,
  };
  return { flow, keptImages: frames.map((f) => f.image), keptThumbs: frames.map((f) => f.thumb), stopImageIndex: frames.findIndex((f) => f.isStopFrame === true) };
}

function withoutKeyframe(flow, removeIndex) {
  if (!flow) return flow;
  const keyframes = (flow.keyframes ?? []).filter((_, i) => i !== removeIndex).map((kf, imageIndex) => ({ ...kf, imageIndex }));
  const timeline = (flow.timeline ?? []).map((ev) => {
    if (!Number.isInteger(ev?.keyframeIndex) || ev.keyframeIndex < removeIndex) return ev;
    const { keyframeIndex, ...rest } = ev;
    return keyframeIndex === removeIndex ? rest : { ...rest, keyframeIndex: keyframeIndex - 1 };
  });
  return { ...flow, counts: { ...flow.counts, keyframes: keyframes.length }, keyframes, timeline };
}

// What changes on a draft when one of its frames is taken out, or null if it cannot be. The elements in the context are those of
// the moment of the stop: once its frame is gone, they cannot tell what a redaction covers.
export function removeFlowKeyframe(draft, removeIndex) {
  if (!Number.isInteger(removeIndex) || removeIndex < 0 || removeIndex >= draft.images.length || draft.images.length <= 1) return null;
  const without = (list) => list?.filter((_, i) => i !== removeIndex);
  const images = without(draft.images);
  const keyframeThumbs = without(draft.keyframeThumbs);
  const previousStop = Number.isInteger(draft.stopImageIndex) ? draft.stopImageIndex : -1;
  const stopImageIndex = removeIndex === previousStop ? -1 : removeIndex < previousStop ? previousStop - 1 : previousStop;
  const matchesPage = draft.matchesPage === true && stopImageIndex >= 0 && (images.length > 1 || stopImageIndex === 0);
  const strip = (context) => ({ ...context, flow: withoutKeyframe(context?.flow, removeIndex) });
  const baseContext = draft.baseContext && strip(draft.baseContext);
  const context = baseContext ? buildRedactedContext(baseContext, { ...draft, matchesPage }) : strip(draft.context);
  return {
    images,
    thumb: keyframeThumbs?.at(-1) ?? images.at(-1),
    keyframeThumbs,
    name: flowChipName((baseContext ?? context).flow),
    stopImageIndex,
    matchesPage,
    context,
    ...(baseContext && { baseContext }),
  };
}

// ---------- wording ----------
export const replayChipName = (replay) => `Replay ${REPLAY_WINDOW_LABELS[replay?.effectiveWindowMs] ?? '5m'}`;
export const flowChipName = (flow) => `Flow · ${flow?.counts?.actions > 0 ? plural(flow.counts.actions, 'step') : plural(flow?.counts?.keyframes ?? 0, 'frame')}`;

function summaryOf({ counts, durationMs }) {
  const failed = counts.failedRequests - counts.apiErrors;
  const bad = [failed > 0 && `${failed} failed`, counts.apiErrors > 0 && plural(counts.apiErrors, 'API error')].filter(Boolean).join(', ');
  return [
    counts.actions > 0 && plural(counts.actions, 'action'),
    counts.keyframes > 0 && plural(counts.keyframes, 'keyframe'),
    counts.requests > 0 && `${plural(counts.requests, 'request')}${bad && ` (${bad})`}`,
    counts.consoleErrors > 0 && plural(counts.consoleErrors, 'console error'),
    counts.serverErrors > 0 && plural(counts.serverErrors, 'server error'),
    durationMs > 0 && `${Math.max(1, Math.round(durationMs / 1000))}s`,
  ].filter(Boolean).join(' · ') || plural(counts.total, 'event');
}
export const formatReplaySummary = (replay) => (replay?.counts?.total ? summaryOf(replay) : 'No recent actions or errors recorded yet');
export const formatFlowSummary = (flow) => (flow?.counts?.total || flow?.counts?.keyframes > 1 ? summaryOf(flow) : 'Recorded flow · no actions or errors recorded');

// All of these go into the composer as the user's own words, so they never hold text from the page.
function errorsSeen({ apiErrors = 0, failedRequests = 0, consoleErrors = 0, serverErrors = 0 } = {}) {
  const failed = failedRequests - apiErrors;
  return [
    apiErrors > 0 && `${plural(apiErrors, 'API error')} in responses with a success status`,
    failed > 0 && plural(failed, 'failed request'),
    consoleErrors > 0 && plural(consoleErrors, 'console error'),
    serverErrors > 0 && plural(serverErrors, 'server error'),
  ].filter(Boolean);
}
export function buildReplayFixPrompt(replay) {
  const seen = errorsSeen(replay?.counts);
  if (seen.length) return `Find and fix the cause of the issue in the attached instant replay. Its timeline shows ${seen.join(', ')}. Follow it from the user action that set it off to the failure.`;
  return `Find and fix the issue in the attached instant replay. Its timeline shows ${replay?.counts?.actions > 0 ? 'what I did just before' : 'what happened just before'}, and no errors were recorded.`;
}
const FRAMES_MASKED = 'Typed and editable text is masked in these keyframes for privacy, so a blank input does not mean the field was empty.';
export function buildFlowFixPrompt(flow) {
  const seen = errorsSeen(flow?.counts);
  const start = seen.length
    ? `Find and fix the cause of the issue in the attached recorded flow. Its keyframes show the page step by step, and its timeline shows ${seen.join(', ')}. Follow it from the user action that set it off to the failure.`
    : 'Find and fix the issue in the attached recorded flow. Its keyframes show the page step by step, its timeline shows what happened in between, and no errors were recorded.';
  return `${start} ${FRAMES_MASKED}`;
}

function regressionTestPrompt(recording, { hasChecks, start, values }) {
  return [
    start,
    "First look at the project's test setup (package.json and the existing Playwright, Cypress, Vitest or node:test files) and follow its framework and conventions.",
    'Repeat the recorded actions with the stable locators in the timeline: data-testid, withinTestId, ARIA role and name, fieldName, and selectorSteps as the last resort.',
    `Assert the expected API and UI behavior${errorsSeen(recording?.counts).length ? ', so that the test fails on the errors in the timeline and passes once they are fixed' : ''}.`,
    values,
    'Keep the test deterministic, and mock or seed external dependencies where appropriate.',
    hasChecks && "I can run the project's configured checks on the resulting changes card to verify it right away.",
  ].filter(Boolean).join(' ');
}
const SAFE_VALUES = 'use safe fixtures or placeholders, and never hardcode a secret for a field marked sensitive.';
export const buildRegressionTestPrompt = (replay, { hasChecks = false } = {}) => regressionTestPrompt(replay, {
  hasChecks,
  start: 'Write a focused regression test for the user flow in the attached instant replay.',
  values: `Typed values were not recorded: ${SAFE_VALUES}`,
});
export const buildFlowRegressionTestPrompt = (flow, { hasChecks = false } = {}) => regressionTestPrompt(flow, {
  hasChecks,
  start: 'Write a focused regression test for the user flow in the attached recorded flow. Its keyframes show the page step by step.',
  values: `${FRAMES_MASKED} Typed values were not recorded: ${SAFE_VALUES}`,
});

export function buildMcpReplayPrompt(flowOrReplay, { isRecordedFlow = false, hasChecks = false } = {}) {
  const seen = errorsSeen(flowOrReplay?.counts);
  return [
    `Reproduce the attached ${isRecordedFlow ? 'recorded flow' : 'instant replay'} live in the connected browser tab, with the replay_flow tool of screensquire-live (or with interact_element and navigate_page if it is not available).`,
    'Take the steps from the timeline, and their selectorSteps to find the elements.',
    `Typed and editable text was not recorded and is masked in ${isRecordedFlow ? 'the keyframes and in ' : ''}replay screenshots, so a blank field does not mean it was empty. Use safe placeholder values for text inputs.`,
    'Stop and ask me before you enter any value into a field marked sensitive.',
    `Look at newProblems and the final screenshot to confirm the failure${seen.length ? `: the timeline shows ${seen.join(', ')}` : ''}.`,
    `Then fix the root cause, and run replay_flow again${hasChecks ? " and the project's configured checks" : ''} to verify the fix.`,
  ].join(' ');
}
