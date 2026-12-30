// Instant Replay: puts what context.js has recorded into one timeline, after the fact. Pure, without any DOM.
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

function selectEvents({ actions, network, logs, problems }, nowMs, windowMs) {
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + 1000;
  const inWindow = (ts) => ts >= windowStartMs && ts <= windowEndMs; // false for NaN
  const events = [];
  for (const x of actions) {
    const ts = timeOf(x);
    if (inWindow(ts)) events.push({ kind: 'action', ts, ...present(x, 'type', 'target', 'by', 'locator', 'source') });
  }
  for (const x of network) {
    const startMs = timeOf(x);
    const event = Number.isFinite(startMs) && networkEvent(x, { startMs, nowMs, windowStartMs, windowEndMs });
    if (event) events.push(event);
  }
  const shownLogs = [];
  for (const x of logs) {
    const ts = timeOf(x);
    if ((x.level !== 'error' && x.level !== 'warn') || !inWindow(ts)) continue;
    shownLogs.push({ kind: 'console', ts, ...present(x, 'level', 'text', 'source', 'mappedText') });
  }
  events.push(...shownLogs);
  for (const x of problems) {
    const ts = timeOf(x);
    if (!inWindow(ts)) continue;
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
  const timeline = kept.map((event, i) => {
    const out = { ...event, offsetMs: Math.max(0, event.ts - firstTs) };
    if (event.kind === 'action') return out;
    const triggerMs = event.kind === 'network' ? event.startedAtMs : event.ts;
    const j = kept.findLastIndex((a, at) => at < i && a.kind === 'action' && a.ts <= triggerMs && triggerMs - a.ts <= ACTION_LINK_WINDOW_MS);
    return j < 0 ? out : { ...out, afterActionIndex: j };
  });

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

// ---------- wording ----------
export const replayChipName = (replay) => `Replay ${REPLAY_WINDOW_LABELS[replay?.effectiveWindowMs] ?? '5m'}`;
export function formatReplaySummary(replay) {
  const { counts, durationMs } = replay ?? {};
  if (!counts?.total) return 'No recent actions or errors recorded yet';
  const failed = counts.failedRequests - counts.apiErrors;
  const bad = [failed > 0 && `${failed} failed`, counts.apiErrors > 0 && plural(counts.apiErrors, 'API error')].filter(Boolean).join(', ');
  return [
    counts.actions > 0 && plural(counts.actions, 'action'),
    counts.requests > 0 && `${plural(counts.requests, 'request')}${bad && ` (${bad})`}`,
    counts.consoleErrors > 0 && plural(counts.consoleErrors, 'console error'),
    counts.serverErrors > 0 && plural(counts.serverErrors, 'server error'),
    durationMs > 0 && `${Math.max(1, Math.round(durationMs / 1000))}s`,
  ].filter(Boolean).join(' · ') || plural(counts.total, 'event');
}

// Both go into the composer as the user's own words, so they never hold text from the page.
export function buildReplayFixPrompt(replay) {
  const { apiErrors = 0, failedRequests = 0, consoleErrors = 0, serverErrors = 0, actions = 0 } = replay?.counts ?? {};
  const failed = failedRequests - apiErrors;
  const seen = [
    apiErrors > 0 && `${plural(apiErrors, 'API error')} in responses with a success status`,
    failed > 0 && plural(failed, 'failed request'),
    consoleErrors > 0 && plural(consoleErrors, 'console error'),
    serverErrors > 0 && plural(serverErrors, 'server error'),
  ].filter(Boolean);
  if (seen.length) return `Find and fix the cause of the issue in the attached instant replay. Its timeline shows ${seen.join(', ')}. Follow it from the user action that set it off to the failure.`;
  return `Find and fix the issue in the attached instant replay. Its timeline shows ${actions > 0 ? 'what I did just before' : 'what happened just before'}, and no errors were recorded.`;
}

export function buildRegressionTestPrompt(replay, { hasChecks = false } = {}) {
  const failed = (replay?.counts?.failedRequests ?? 0) + (replay?.counts?.consoleErrors ?? 0) + (replay?.counts?.serverErrors ?? 0) > 0;
  return [
    'Write a focused regression test for the user flow in the attached instant replay.',
    "First look at the project's test setup (package.json and the existing Playwright, Cypress, Vitest or node:test files) and follow its framework and conventions.",
    'Repeat the recorded actions with the stable locators in the timeline: data-testid, withinTestId, ARIA role and name, fieldName, and selectorSteps as the last resort.',
    `Assert the expected API and UI behavior${failed ? ', so that the test fails on the errors in the timeline and passes once they are fixed' : ''}.`,
    'Typed values were not recorded: use safe fixtures or placeholders, and never hardcode a secret for a field marked sensitive.',
    'Keep the test deterministic, and mock or seed external dependencies where appropriate.',
    hasChecks && "I can run the project's configured checks on the resulting changes card to verify it right away.",
  ].filter(Boolean).join(' ');
}
