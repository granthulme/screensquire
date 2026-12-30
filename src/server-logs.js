// What went wrong in the app's server: from the stderr of the dev server that `screensquire proxy` has started, or sent to
// POST /api/log. Each error is matched with the failed request it most likely belongs to.
import { normalizeText, parseStackLine } from '../widget/stack.js';
import { redactLogText, stripAnsi } from './log-redact.js';

export const MAX_LOG_BODY_BYTES = 64 * 1024;
export const MAX_SERVER_ERRORS = 50;
export const CORRELATION_WINDOW_MS = 3000;
const MAX_RECENT_5XX = 20;
const FLUSH_MS = 120; // a stack trace comes in several writes
const MAX_STDERR_CHARS = 8192;
const MAX_STACK_CHARS = 4000;
const MAX_STACK_LINES = 40; // as many as the source resolver reads
const MAX_DETAIL_CHARS = 2000;
const MAX_SUMMARY_CHARS = 200;
const MAX_PATH_CHARS = 240;
const RECENT_MS = 5 * 60_000;

// ---------- finding errors in stderr ----------
const PYTHON_START = /^Traceback \(most recent call last\):/;
const PYTHON_CHAIN = /^(?:During handling of the above exception|The above exception was the direct cause)/;
const GO_START = /^(?:\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d )?(?:panic: |fatal error: |http: panic serving )/;
const GO_LINE = /^(?:\s|goroutine \d|created by |\[signal |panic: |[\w./*()[\]·{}-]+\(.*\)$)/;
const MARKED = /^\s?[⨯✖✘]\s+\S/; // Next.js
const NAMED = /^\s?(?:Uncaught |unhandledRejection: |uncaughtException: |\[)?(?:[A-Z][\w.]*)?(?:Error|Exception)(?: \[[^\]]+\])?(?::|\]|$| \{)/;
const JS_FRAME = /^\s+at \S/;
const CODE_FRAME = /^\s*>?\s*\d*\s*\|/; // the excerpt Next.js adds
const NO_ERROR = /^Trace\b|Warning\b/; // console.trace() and warnings have a stack too

// The errors in some output, each with all its lines: [{ start, lines }]. Everything else, such as banners, is left out.
export function splitErrors(lines) {
  const blocks = [];
  let block = null; // { kind, start, lines, frames }
  const open = (kind, start, first = []) => blocks.push((block = { kind, start, lines: first, frames: 0 }));
  const isStart = (l) => MARKED.test(l) || NAMED.test(l) || PYTHON_START.test(l) || GO_START.test(l);
  // A message can have several lines before the first frame.
  const framesFollow = (i) => {
    for (const l of lines.slice(i + 1, i + 10)) {
      if (JS_FRAME.test(l)) return true;
      if (!l.trim() || isStart(l)) return false;
    }
    return false;
  };
  lines.forEach((line, i) => {
    if (block?.kind === 'python') {
      const next = lines.slice(i).find((l) => l.trim()) ?? '';
      const chained = PYTHON_CHAIN.test(next) || (block.chained && PYTHON_START.test(next));
      if (!block.ended || chained) {
        block.lines.push(line);
        if (PYTHON_CHAIN.test(line)) block.chained = true;
        else if (PYTHON_START.test(line)) block.chained = block.ended = false;
        else if (/^\S/.test(line)) block.ended = true;
        return;
      }
    } else if (block?.kind === 'go') {
      if (GO_LINE.test(line) || (!line.trim() && /^(?:goroutine \d|\[signal )/.test(lines[i + 1] ?? ''))) return void block.lines.push(line);
    } else if (block) {
      const goesOn = JS_FRAME.test(line) || CODE_FRAME.test(line) || (/^\s+\S/.test(line) && !MARKED.test(line) && !NAMED.test(line)) || /^[}\]]/.test(line) || /^digest:/.test(line);
      if (goesOn || (!block.frames && line.trim() && !isStart(line) && framesFollow(i))) {
        block.lines.push(line);
        if (JS_FRAME.test(line)) block.frames++;
        return;
      }
    }
    const before = block?.kind === 'js' && block.lines.length === 1 && block.start === i - 1 ? block : null;
    block = null;
    if (PYTHON_START.test(line)) {
      if (before) blocks.pop(); // `ERROR: Exception in ASGI application` only announces it
      open('python', before?.start ?? i, before ? [...before.lines, line] : [line]);
    } else if (GO_START.test(line)) open('go', i, [line]);
    else if (isStart(line) && !NO_ERROR.test(line)) open('js', i, [line]);
    else if (JS_FRAME.test(line) && lines[i - 1]?.trim() && !NO_ERROR.test(lines[i - 1])) {
      open('js', i - 1, [lines[i - 1], line]);
      block.frames = 1;
    }
  });
  return blocks.map(({ start, lines: own }) => ({ start, lines: own }));
}

// The line that names the error, the same however it was reported.
function headlineOf(text) {
  const lines = text.split('\n').filter((l) => l.trim());
  const python = lines.findLastIndex((l) => PYTHON_START.test(l));
  let line;
  if (python >= 0) line = lines.slice(python + 1).find((l) => /^\S/.test(l)) ?? lines[python];
  else line = lines.find((l) => GO_START.test(l) || NAMED.test(l) || MARKED.test(l)) ?? lines[0] ?? '';
  return line.trim().replace(/^[⨯✖✘]\s+/, '').replace(/^\[(.+)\](?: \{)?$/, '$1').replace(/ \{$/, '').replace(/\s+/g, ' ');
}

// Cuts whole lines. In a Python traceback those at the end say most.
function capLines(text, maxChars, maxLines = Infinity) {
  let lines = text.split('\n');
  const fromEnd = lines.some((l) => PYTHON_START.test(l));
  if (fromEnd) lines.reverse();
  lines = lines.slice(0, maxLines);
  let size = 0;
  const kept = lines.filter((l) => size >= 0 && (size += l.length + 1) <= maxChars + 1 ? true : ((size = NaN), false));
  if (!kept.length) return lines[0].slice(0, maxChars);
  if (fromEnd) kept.reverse();
  return kept.join('\n');
}

// ---------- store ----------
const isText = (v) => typeof v === 'string' && v.trim() !== '';
const requestKey = ({ method, path, status }) => `${method} ${path} ${status}`;

export function createServerLogStore({ hubInstanceId, sourceResolver, onError = null }) {
  const errors = []; // oldest first
  const recent5xx = []; // { method, path, status, at }
  let seq = 0;
  let stderrBuffer = '';
  let stderrSecrets = [];
  let flushTimer = null;
  let closed = false;
  const push = (list, item, max) => {
    list.push(item);
    if (list.length > max) list.shift();
  };
  const tell = (entry, updated) => {
    try {
      onError?.({ ...entry }, { updated });
    } catch {
      // whoever listens must not stop the dev server
    }
  };
  const cleanRequest = ({ method, path, status }) => {
    let pathname = String(path ?? '');
    if (URL.canParse(pathname)) pathname = new URL(pathname).pathname;
    return { method: String(method ?? 'GET').toUpperCase().slice(0, 16), path: redactLogText(pathname.split(/[?#]/)[0]).slice(0, MAX_PATH_CHARS), status };
  };

  // The failed request at about that time. With several to choose from, the closest is only a guess.
  function requestAt(at) {
    const near = recent5xx.filter((r) => Math.abs(r.at - at) <= CORRELATION_WINDOW_MS);
    if (!near.length) return null;
    const { method, path, status } = near.reduce((a, b) => (Math.abs(b.at - at) < Math.abs(a.at - at) ? b : a));
    return { method, path, status, tentative: new Set(near.map(requestKey)).size > 1 };
  }

  function noteHttp5xx({ method, path, status, at = Date.now() }) {
    if (closed) return;
    push(recent5xx, { ...cleanRequest({ method, path, status }), at }, MAX_RECENT_5XX);
    for (const entry of errors) {
      if (Math.abs(entry.atMs - at) > CORRELATION_WINDOW_MS || (entry.correlated && !entry.correlated.tentative)) continue;
      const found = requestAt(entry.atMs);
      if (!found || JSON.stringify(found) === JSON.stringify(entry.correlated)) continue;
      entry.correlated = found;
      tell(entry, true);
    }
  }

  // { message, stack, level, method, url, status, source } -> the stored error, or null when it says nothing.
  function ingest(raw, { now = Date.now(), extraSecretValues = [] } = {}) {
    if (closed || !(isText(raw?.message) || isText(raw?.stack))) return null;
    const redact = (text) => redactLogText(stripAnsi(text).replace(/\r\n?/g, '\n'), { extraSecretValues });
    const sanitize = (text) => sourceResolver.sanitizeText(text);
    const message = isText(raw.message) ? redact(raw.message).trim() : '';
    let text = isText(raw.stack) ? redact(raw.stack).trim() : message;
    if (!text) return null; // it held only colors
    // Firefox-like stacks leave the message out.
    if (message && parseStackLine(text.split('\n', 1)[0])) text = `${message}\n${text}`;
    const summary = sanitize(headlineOf(text)).slice(0, MAX_SUMMARY_CHARS);
    const { mapped, primary } = sourceResolver.resolveStack(capLines(text, MAX_STACK_CHARS - 1, MAX_STACK_LINES), { trustLocalLines: true });
    const isExplicit = Number.isInteger(raw.status) && raw.status >= 500 && raw.status <= 599 && isText(raw.url);
    const entry = {
      serverId: ++seq,
      hubInstanceId,
      at: new Date(now).toISOString(),
      atMs: now,
      level: raw.level === 'warn' ? 'warn' : 'error',
      summary,
      detail: capLines(sanitize(text), MAX_DETAIL_CHARS),
      mappedDetail: mapped ?? null,
      source: primary ?? null,
      correlated: isExplicit ? { ...cleanRequest({ method: raw.method, path: raw.url, status: raw.status }), tentative: false } : requestAt(now),
      origin: raw.source === 'stderr' ? 'stderr' : 'api',
    };
    push(errors, entry, MAX_SERVER_ERRORS);
    tell(entry, false);
    return entry;
  }

  // ---------- stderr ----------
  // With `keepOpen`, an error at the very end stays in the buffer, as the rest of it may still come.
  function flush(text, { keepOpen = false } = {}) {
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    const found = splitErrors(lines.map(stripAnsi));
    const last = found.at(-1);
    const isOpen = keepOpen && last && last.start > 0 && lines.slice(last.start + last.lines.length).every((l) => !l.trim());
    if (isOpen) found.pop();
    for (const { lines: own } of found) ingest({ stack: own.join('\n'), source: 'stderr' }, { extraSecretValues: stderrSecrets });
    return isOpen ? lines.slice(last.start).join('\n') : '';
  }

  // Never cuts a line in two, or half a secret would no longer be recognised.
  function ingestStderr(chunk, { extraSecretValues = [] } = {}) {
    if (closed) return;
    stderrSecrets = extraSecretValues;
    stderrBuffer += String(chunk);
    if (stderrBuffer.length >= MAX_STDERR_CHARS) {
      const end = stderrBuffer.lastIndexOf('\n') + 1;
      let partial = stderrBuffer.slice(end);
      if (partial.length >= MAX_STDERR_CHARS) partial = '[overlong stderr line omitted]\n';
      stderrBuffer = flush(stderrBuffer.slice(0, end), { keepOpen: true }) + partial;
    }
    clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
      const text = stderrBuffer;
      stderrBuffer = '';
      flush(text);
    }, FLUSH_MS);
    flushTimer.unref?.();
  }

  // ---------- reading ----------
  const since = (maxAgeMs) => errors.filter((e) => e.atMs >= Date.now() - maxAgeMs);
  return {
    ingest,
    ingestStderr,
    noteHttp5xx,
    // Only for this very hub: after a restart the numbers start again.
    getById: (givenHubInstanceId, id) => {
      const found = givenHubInstanceId === hubInstanceId && errors.find((e) => e.serverId === id);
      return found ? { ...found } : null;
    },
    recent: ({ maxAgeMs = RECENT_MS, limit = 20 } = {}) => since(maxAgeMs).slice(-limit).map((e) => ({ ...e })),
    // One entry for each kind of error. Those last seen before `resolvedBeforeMs`, the latest change to a file, come last.
    groupedRecent({ maxAgeMs = RECENT_MS, resolvedBeforeMs = 0, limit = 20 } = {}) {
      const groups = new Map();
      for (const e of since(maxAgeMs)) {
        const key = normalizeText(e.summary);
        const { summary, detail, mappedDetail, source, correlated, level } = e;
        groups.set(key, { summary, detail, mappedDetail, source, correlated, level, count: (groups.get(key)?.count ?? 0) + 1, latestAt: e.at, latestAtMs: e.atMs });
      }
      return [...groups.values()]
        .map((g) => ({ ...g, ...(resolvedBeforeMs > 0 && g.latestAtMs < resolvedBeforeMs && { mayBeResolved: true }) }))
        .sort((a, b) => Boolean(a.mayBeResolved) - Boolean(b.mayBeResolved) || b.latestAtMs - a.latestAtMs)
        .slice(0, limit);
    },
    close() {
      closed = true;
      clearTimeout(flushTimer);
      stderrBuffer = '';
    },
  };
}
