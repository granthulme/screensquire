// Records what the app does and describes what is on screen. Everything returned here is already redacted.
import { REDACTED, SECRET_KEY, redactText, toPlain } from './redact.js';
import { normalizeText, parseStackFrames } from './stack.js';

export { parseStackFrames };

const logs = [];
const requests = [];
const actions = [];
const MAX_ACTIONS = 80;
const push = (list, item, max) => {
  list.push(item);
  if (list.length > max) list.shift();
};
const now = () => new Date().toISOString();
const inWidget = (e) => e.composedPath?.().some((n) => n.dataset?.screensquire !== undefined);

// ---------- live problems ----------
// Facts only; grouping them is up to widget/triage.js.
let problemSeq = 0;
// The latest 100, for getProblems(). Older ones are lost in a burst, on purpose. Whoever needs exact counts subscribes with
// onProblem(), as the triage list does.
const problems = [];
const problemListeners = new Set();
let notifying = false; // a listener that logs an error must not call itself

export const IGNORED_WINDOW_ERROR = /^ResizeObserver loop/i; // harmless, but browsers report it as an error
export const INTERNAL_FETCH = Symbol.for('screensquire.internalFetch'); // marks requests of our own libraries, in `init`

export function onProblem(listener) {
  problemListeners.add(listener);
  return () => problemListeners.delete(listener);
}
export const getProblems = ({ afterId = 0 } = {}) => problems.filter((p) => p.id > afterId).map((p) => ({ ...p }));
export const latestProblemId = () => problemSeq;

function notify(entry, meta) {
  if (notifying) return;
  notifying = true;
  for (const listener of problemListeners) {
    try {
      listener({ ...entry }, meta);
    } catch {
      // must never break the app
    }
  }
  notifying = false;
}

// ---------- what the user does ----------
const actionListeners = new Set();
let notifyingActions = false;
// Every click, change, submit and navigation as it is recorded, for a flow recording that outlasts the list above.
export function onAction(listener) {
  actionListeners.add(listener);
  return () => actionListeners.delete(listener);
}
function pushAction(entry) {
  push(actions, entry, MAX_ACTIONS);
  if (notifyingActions) return;
  notifyingActions = true;
  try {
    for (const listener of actionListeners) {
      try {
        listener({ ...entry });
      } catch {
        // must never break the app
      }
    }
  } finally {
    notifyingActions = false;
  }
}

// Every string in `fields` is already redacted.
function emitProblem(fields) {
  const entry = { id: ++problemSeq, ...fields, at: fields.at ?? now(), atMs: fields.atMs ?? Date.now() };
  push(problems, entry, 100);
  notify(entry, {});
  return entry;
}

// A problem the page was told of: an error of its server. Keeps the time given with it. With `updated`, changes the problem
// `existingId`, whose summary stays. Returns the problem, or undefined if that one is no longer kept.
export function emitExternalProblem(fields, { updated = false, existingId = null } = {}) {
  if (!updated) {
    const { at = now(), atMs = null, hubInstanceId = null, serverId = null, correlated = null } = fields;
    return emitProblem({ ...fields, at, atMs, hubInstanceId, serverId, correlated });
  }
  const entry = problems.find((p) => p.id === existingId);
  if (!entry) return undefined;
  Object.assign(entry, { detail: fields.detail, correlated: fields.correlated ?? null });
  notify(entry, { updated: true });
  return entry;
}

// Firefox and Safari leave `Name: message` out of the stack.
export function errorText(err) {
  const name = err?.name ? String(err.name) : 'Error';
  const msg = err?.message ? String(err.message) : '';
  const header = msg ? `${name}: ${msg}` : name;
  const stack = typeof err?.stack === 'string' ? err.stack.trim() : '';
  if (!stack) return redactText(header);
  const firstLine = stack.split('\n', 1)[0].trim();
  const hasHeader = firstLine === header || (Boolean(msg) && firstLine.includes(name) && firstLine.includes(msg));
  return redactText(hasHeader ? stack : `${header}\n${stack}`);
}
const firstLine = (text, max = 160) => (text.split('\n').find((l) => l.trim()) ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const isAbortError = (err) => err?.name === 'AbortError'; // not TimeoutError, which is a real failure

function isOwnRequest(rawUrl, ignorePrefix) {
  let resolved = String(rawUrl);
  try {
    resolved = new URL(resolved, location.href).href;
  } catch {
    // not a URL: compared as it is
  }
  return resolved.includes('/__screensquire/') || Boolean(ignorePrefix && resolved.startsWith(ignorePrefix));
}

// Astro's dev toolbar takes its source attributes off the page once it has read them, so they are kept here. An observer of
// just these two attributes costs other apps nothing.
const ASTRO_FILE = 'data-astro-source-file';
const ASTRO_LOC = 'data-astro-source-loc';
const astroMeta = new WeakMap(); // element -> { file, loc }
function keepAstroSources() {
  if (typeof MutationObserver !== 'function' || typeof document === 'undefined') return;
  new MutationObserver((records) => {
    for (const { target, attributeName, oldValue } of records) {
      if (oldValue === null || !(target instanceof Element) || target.hasAttribute(attributeName)) continue;
      astroMeta.set(target, { ...astroMeta.get(target), [attributeName === ASTRO_FILE ? 'file' : 'loc']: oldValue });
    }
  }).observe(document, { subtree: true, attributes: true, attributeFilter: [ASTRO_FILE, ASTRO_LOC], attributeOldValue: true });
}

let recording = false;
const navigationListeners = new Set();
let agentActionDepth = 0;
let agentNavUntil = 0;
let lastUrl = typeof location !== 'undefined' ? location.href : '';
let lastTitle = typeof document !== 'undefined' ? document.title : '';

export function onNavigation(listener) {
  navigationListeners.add(listener);
  return () => navigationListeners.delete(listener);
}

function checkNavigation({ by = null } = {}) {
  if (typeof location === 'undefined') return;
  const urlChanged = location.href !== lastUrl;
  const titleChanged = typeof document !== 'undefined' && document.title !== lastTitle;
  if (!urlChanged && !titleChanged) return;
  lastUrl = location.href;
  if (typeof document !== 'undefined') lastTitle = document.title;
  const redactedUrl = redactText(lastUrl);
  if (urlChanged) pushAction({ at: now(), atMs: Date.now(), type: 'navigate', target: redactedUrl, ...(by && { by }) });
  for (const listener of navigationListeners) {
    try {
      listener({ url: redactedUrl, title: lastTitle, by, urlChanged, titleChanged });
    } catch {
      // must never break the app
    }
  }
}

export function withAgentAction(fn) {
  agentActionDepth++;
  agentNavUntil = Math.max(agentNavUntil, Date.now() + 1000);
  try {
    return fn();
  } finally {
    agentActionDepth--;
    checkNavigation({ by: 'agent' });
    setTimeout(() => checkNavigation({ by: 'agent' }), 0);
  }
}

// `ignorePrefix` is where a standalone hub lives; requests to it are not the app's.
export function startRecording({ ignorePrefix = null } = {}) {
  if (recording) return;
  recording = true;
  keepAstroSources();

  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[level];
    console[level] = function (...args) {
      try {
        const text = args.map((a) => {
          if (a instanceof Error) return errorText(a);
          const p = toPlain(a, { depth: 4, items: 40, nodes: 500 });
          return typeof p === 'string' ? p : JSON.stringify(p);
        }).join(' ');
        push(logs, { at: now(), atMs: Date.now(), level, text: text.slice(0, 4000) }, 200);
        if (level === 'error') emitProblem({ kind: 'console', summary: firstLine(text), detail: text.slice(0, 2000) });
      } catch {
        // recording must never break the app's own logging
      }
      return original.apply(this, args);
    };
  }
  addEventListener('error', (e) => {
    const failed = e.target !== window && (e.target?.src || e.target?.href);
    if (failed) {
      const url = redactText(String(failed));
      const text = `Failed to load ${url}`;
      push(logs, { at: now(), atMs: Date.now(), level: 'error', text: text.slice(0, 4000) }, 200);
      emitProblem({ kind: 'resource', url, summary: firstLine(text), detail: text.slice(0, 2000) });
      return;
    }
    const { error } = e;
    const text = error && typeof error === 'object' && ('stack' in error || 'message' in error) ? errorText(error) : redactText(String(e.message || 'Uncaught error'));
    push(logs, { at: now(), atMs: Date.now(), level: 'error', text: text.slice(0, 4000) }, 200);
    if (!IGNORED_WINDOW_ERROR.test(String(e.message ?? ''))) emitProblem({ kind: 'exception', summary: firstLine(text), detail: text.slice(0, 2000) });
  }, true);
  addEventListener('unhandledrejection', (e) => {
    let reason;
    if (e.reason instanceof Error) reason = errorText(e.reason);
    else {
      const p = toPlain(e.reason, { depth: 3, items: 20, nodes: 200 });
      reason = typeof p === 'string' ? p : JSON.stringify(p);
    }
    const text = redactText(`Unhandled rejection: ${reason}`);
    push(logs, { at: now(), atMs: Date.now(), level: 'error', text: text.slice(0, 4000) }, 200);
    if (!isAbortError(e.reason)) emitProblem({ kind: 'rejection', summary: firstLine(text), detail: text.slice(0, 2000) });
  });

  const track = (method, url) => {
    const entry = { at: now(), atMs: Date.now(), method: method.toUpperCase(), url: redactText(String(url)), status: null };
    const began = performance.now();
    let finished = false;
    push(requests, entry, 100);
    // Only the first call sets the time: what a body says is known later than the request ended.
    const done = (result) => {
      if (!finished) Object.assign(entry, { ms: Math.round(performance.now() - began), endedAtMs: Date.now() });
      finished = true;
      return Object.assign(entry, result);
    };
    return { entry, done };
  };
  const requestOf = (reqMeta) => (reqMeta?.preview ? { request: reqMeta.preview } : null); // for failed requests only
  // A request that went through, although its body says that it failed.
  const reportApiError = (redacted, { entry, done, reqMeta }) => {
    const hit = detectJsonApiError(redacted);
    if (!hit) return;
    const { method, url, status } = entry;
    const operationName = entry.operationName ?? reqMeta?.batchOpsById.get(hit.rpcId) ?? reqMeta?.batchOpsByIndex.get(hit.batchIndex);
    const response = JSON.stringify(redacted).slice(0, 2000);
    done({ apiError: hit, ...(operationName && { operationName }), response, ...requestOf(reqMeta) });
    const start = `${method} ${url}${operationName ? ` (${operationName})` : ''} -> ${status}`;
    const count = hit.count > 1 || hit.countTruncated ? ` (${hit.count}${hit.countTruncated ? '+' : ''} errors)` : '';
    emitProblem({
      kind: 'network', atMs: entry.endedAtMs ?? entry.atMs, method, url, status, apiError: true, apiErrorKind: hit.kind, apiErrorKey: apiErrorKeyOf(hit, operationName),
      ...(operationName && { operationName }),
      summary: firstLine(`${start} (${hit.kind}: ${hit.message})${count}`),
      detail: `${start} (${hit.kind})${count}\n${response}`.slice(0, 2000),
    });
  };
  const realFetch = window.fetch;
  window.fetch = async function (input, init) {
    if (init?.[INTERNAL_FETCH]) {
      const { [INTERNAL_FETCH]: _, ...cleanInit } = init;
      return realFetch.call(this, input, cleanInit);
    }
    const url = input?.url ?? String(input);
    if (isOwnRequest(url, ignorePrefix)) return realFetch.call(this, input, init);
    const { entry, done } = track(init?.method ?? input?.method ?? 'GET', url);
    const { method } = entry;
    const reqMeta = extractRequestMeta(init?.body, contentTypeOf(init?.headers));
    if (reqMeta?.operationName) entry.operationName = reqMeta.operationName;
    try {
      const res = await realFetch.call(this, input, init);
      done({ status: res.status, ...(res.status >= 400 && requestOf(reqMeta)) });
      if (res.status >= 400) {
        const text = `${method} ${entry.url} -> ${res.status}`;
        const prob = emitProblem({ kind: 'network', method, url: entry.url, status: res.status, summary: firstLine(text), detail: text.slice(0, 2000) });
        trackInspection(res.clone().text().then((t) => {
          const body = bodyText(t);
          if (!body) return;
          done({ status: res.status, response: body });
          prob.detail = `${text}\n${body}`.slice(0, 2000);
          notify(prob, { updated: true });
        }));
      } else if (canInspectResponse(res)) {
        trackInspection(readBoundedResponseText(res).then((t) => t && reportApiError(toPlain(JSON.parse(t), PLAIN_INSPECT_OPTS), { entry, done, reqMeta })));
      }
      return res;
    } catch (err) {
      const error = redactText(String(err));
      done({ error, ...requestOf(reqMeta) });
      const signal = init?.signal ?? (typeof Request !== 'undefined' && input instanceof Request ? input.signal : input?.signal);
      const isTimeout = err?.name === 'TimeoutError' || signal?.reason?.name === 'TimeoutError';
      if (isTimeout || !(isAbortError(err) || signal?.aborted)) {
        emitProblem({
          kind: 'network', method, url: entry.url, status: null, error,
          summary: firstLine(`${method} ${entry.url} -> ${error}`),
          detail: redactText(`${method} ${entry.url} -> ${errorText(err)}`).slice(0, 2000),
        });
      }
      throw err;
    }
  };
  const { open, send } = XMLHttpRequest.prototype;
  const meta = new WeakMap();
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    meta.set(this, [method, url]);
    return open.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function (body) {
    const [method, url] = meta.get(this) ?? ['GET', ''];
    if (isOwnRequest(url, ignorePrefix)) return send.call(this, body);
    const { entry, done } = track(method, url);
    const reqMeta = extractRequestMeta(body);
    if (reqMeta?.operationName) entry.operationName = reqMeta.operationName;
    let aborted = false;
    this.addEventListener('abort', () => {
      aborted = true;
    }, { once: true });
    this.addEventListener('loadend', () => {
      const { status } = this;
      const response = status >= 400 && ['', 'text'].includes(this.responseType) ? bodyText(this.responseText) : null;
      done({ ...(status ? { status, ...(response !== null && { response }) } : { error: 'Request failed' }), ...((!status || status >= 400) && requestOf(reqMeta)) });
      if (aborted) return;
      if (status >= 200 && status < 300) {
        try {
          const redacted = plainXhrBody(this);
          if (redacted) reportApiError(redacted, { entry, done, reqMeta });
        } catch {
          // not JSON after all
        }
      }
      if (status && status < 400) return;
      const text = `${entry.method} ${entry.url} -> ${status || 'Request failed'}`;
      emitProblem({
        kind: 'network', method: entry.method, url: entry.url, status: status || null, error: status ? undefined : 'Request failed',
        summary: firstLine(text), detail: (response ? `${text}\n${response}` : text).slice(0, 2000),
      });
    }, { once: true }); // a request object can be used again
    return send.call(this, body);
  };

  const note = (type) => (e) => {
    if (inWidget(e)) return;
    const el = resolveActionElement(e, type);
    if (!el) return;
    const locator = extractActionLocator(el, type);
    const source = extractElementSource(el);
    pushAction({
      at: now(), atMs: Date.now(), type, target: describe(el), ...(agentActionDepth > 0 && { by: 'agent' }), ...(locator && { locator }), ...(source && { source }),
    });
  };
  addEventListener('click', note('click'), true);
  addEventListener('change', note('change'), true); // which field, never its value
  addEventListener('submit', note('submit'), true);
  lastUrl = location.href;
  lastTitle = document.title;
  const pollNav = () => checkNavigation({ by: Date.now() < agentNavUntil ? 'agent' : null });
  addEventListener('popstate', pollNav);
  addEventListener('hashchange', pollNav);
  setInterval(pollNav, 500);
}

// ---------- errors inside a successful response, and what a request asked for ----------
const MAX_INSPECT_JSON_BYTES = 200_000;
const MAX_INSPECT_READ_MS = 2000; // a slow or endless body is given up
const MAX_REQUEST_PREVIEW_CHARS = 500;
const MAX_OPERATION_NAME_CHARS = 80;
const MAX_API_MESSAGE_CHARS = 160;
const JSON_CONTENT_TYPE = /^application\/(?:[\w.+-]+\+)?json\b/i;
const SAFE_PREVIEW_KEY = /^[A-Za-z_$][\w$.-]{0,63}$/;
const MORE_ITEMS = /^… \d+ more$/; // how toPlain() ends a list it has cut
const PLAIN_INSPECT_OPTS = { depth: 5, items: 30, text: 500, nodes: 400 }; // deep enough for extensions.code in a GraphQL batch

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v.trim() !== '';
const isCode = (v) => isText(v) || Number.isFinite(v);
const withoutMarker = (list) => {
  const truncated = MORE_ITEMS.test(list.at(-1));
  return { items: truncated ? list.slice(0, -1) : list, truncated };
};
const countOf = (count, truncated) => ({ ...((count > 1 || truncated) && { count }), ...(truncated && { countTruncated: true }) });

// { message, code? } of a string or an object with a message or a code, or null.
function describeApiError(v) {
  if (isText(v)) return { message: v.trim().slice(0, MAX_API_MESSAGE_CHARS) };
  if (!isPlainObject(v) || !(isText(v.message) || isCode(v.code))) return null;
  const message = isText(v.message) ? v.message.trim() : `Error ${v.code}`;
  return { message: message.slice(0, MAX_API_MESSAGE_CHARS), ...(isCode(v.code) && { code: v.code }) };
}
function describeApiErrors(list) {
  const { items, truncated } = withoutMarker(list);
  const found = items.map(describeApiError).filter(Boolean);
  return found.length ? { ...found[0], ...countOf(found.length, truncated) } : null;
}
function graphqlError(obj) {
  if (!Array.isArray(obj.errors)) return null;
  const { items, truncated } = withoutMarker(obj.errors);
  const valid = items.filter((e) => isText(e) || (isPlainObject(e) && isText(e.message)));
  if (!valid.length) return null;
  const [first] = valid;
  const code = first.extensions?.code;
  return { kind: 'graphql', message: (first.message ?? first).trim().slice(0, MAX_API_MESSAGE_CHARS), ...(isCode(code) && { code }), ...countOf(valid.length, truncated) };
}
function jsonRpcError(obj) {
  const error = obj.jsonrpc === '2.0' ? describeApiError(obj.error) : null;
  return error && { kind: 'jsonrpc', ...error, ...(isCode(obj.id) && { rpcId: obj.id }) };
}

// The error that a JSON body reports although the request succeeded, or null. `redacted` comes from toPlain().
export function detectJsonApiError(redacted) {
  if (Array.isArray(redacted)) {
    const { items, truncated } = withoutMarker(redacted);
    const failing = items.flatMap((item, batchIndex) => {
      const hit = isPlainObject(item) ? graphqlError(item) ?? jsonRpcError(item) : null;
      return hit ? [{ ...hit, batchIndex, ...(isCode(item.id) && { rpcId: item.id }) }] : [];
    });
    if (!failing.length) return null;
    const { count: _, countTruncated: __, ...first } = failing[0]; // the count is that of the batch
    return { ...first, ...countOf(failing.length, truncated) };
  }
  if (!isPlainObject(redacted)) return null;
  const known = graphqlError(redacted) ?? jsonRpcError(redacted);
  if (known) return known;
  const { ok, success, error, message, detail, errors, data, result } = redacted;
  if (ok === false || success === false) {
    const found = describeApiError(error) ?? describeApiError(message) ?? describeApiError(detail) ?? (Array.isArray(errors) ? describeApiErrors(errors) : describeApiError(errors));
    if (found) return { kind: 'envelope', ...found, ...(found.code === undefined && isCode(redacted.code) && { code: redacted.code }) };
  }
  const saysNone = typeof error === 'string' && /^(?:none|null|false)$/i.test(error.trim());
  if (data === undefined && result === undefined && Object.keys(redacted).length <= 5 && !saysNone) {
    const found = describeApiError(error);
    if (found) return { kind: 'envelope', ...found };
  }
  return null;
}
// Tells different errors of one endpoint apart.
export const apiErrorKeyOf = ({ kind, code, message }, operationName) =>
  [kind, operationName ? normalizeText(operationName, 80) : '', code != null ? normalizeText(String(code), 40) : '', normalizeText(message, 80)].join(':');

// What a request body looks like, without anything the user typed: no texts, no numbers, and only keys that are identifiers.
export function toShapePreview(value, { depth = 3, items = 20, nodes = 200 } = {}) {
  let left = nodes;
  const walk = (v, d) => {
    if (v === null || typeof v === 'boolean') return v;
    if (typeof v === 'number') return '<number>';
    if (typeof v === 'string') return `<string:${v.length}>`;
    if (typeof v !== 'object') return `<${typeof v}>`;
    if (left-- <= 0) return '[truncated]';
    if (d <= 0) return Array.isArray(v) ? `[array of ${v.length}]` : '[object]';
    if (Array.isArray(v)) {
      const { items: list, truncated } = withoutMarker(v);
      const out = list.slice(0, items).map((x) => walk(x, d - 1));
      if (truncated) out.push(v.at(-1));
      else if (list.length > items) out.push(`… ${list.length - items} more`);
      return out;
    }
    const out = {};
    const isOperation = 'variables' in v || 'operationName' in v;
    // One more than the limit: toPlain() adds a key that counts those it left out.
    for (const [k, inner] of Object.entries(v).slice(0, items + 1)) {
      if (k === '…' && /^\d+ more keys$/.test(inner)) {
        out[k] = inner;
        continue;
      }
      const base = SAFE_PREVIEW_KEY.test(k) ? k : `<key:${k.length}>`;
      let name = base;
      for (let n = 2; Object.hasOwn(out, name); n++) name = `${base}#${n}`;
      if (SECRET_KEY.test(k)) out[name] = REDACTED;
      else if (k === 'query' && typeof inner === 'string' && (isOperation || /^\s*(?:query|mutation|subscription|\{)/.test(inner))) out[name] = `<graphql:${inner.length}>`;
      else out[name] = walk(inner, d - 1);
    }
    return out;
  };
  return walk(value, depth);
}

function operationOf(item) {
  if (!isPlainObject(item)) return null;
  if (item.jsonrpc === '2.0' && isText(item.method)) return redactText(item.method.trim()).slice(0, MAX_OPERATION_NAME_CHARS);
  const name = typeof item.operationName === 'string' ? item.operationName.trim() : '';
  const found = /^[A-Za-z_]\w*$/.test(name) ? name : typeof item.query === 'string' ? /^\s*(?:query|mutation|subscription)\s+([A-Za-z_]\w*)/.exec(item.query)?.[1] : null;
  return found ? found.slice(0, MAX_OPERATION_NAME_CHARS) : null;
}
// { operationName, batchOpsById, batchOpsByIndex, preview } of a JSON body, or null. Any other kind of body is never read.
export function extractRequestMeta(rawBody, contentType = null) {
  if (typeof rawBody !== 'string' || !rawBody || rawBody.length > MAX_INSPECT_JSON_BYTES) return null;
  if (!JSON_CONTENT_TYPE.test(contentType ?? '') && !/^\s*[{[]/.test(rawBody)) return null;
  try {
    const redacted = toPlain(JSON.parse(rawBody), { depth: 4, items: 20, text: 200, nodes: 200 });
    const batchOpsById = new Map();
    const batchOpsByIndex = new Map();
    let operationName = null;
    if (Array.isArray(redacted)) {
      const { items, truncated } = withoutMarker(redacted);
      items.forEach((item, i) => {
        const name = operationOf(item);
        if (!name) return;
        batchOpsByIndex.set(i, name);
        if (item.jsonrpc === '2.0' && isCode(item.id)) batchOpsById.set(item.id, name);
      });
      const names = new Set(batchOpsByIndex.values());
      if (!truncated && names.size === 1 && batchOpsByIndex.size === items.length) [operationName] = names;
    } else operationName = operationOf(redacted);
    return { operationName, batchOpsById, batchOpsByIndex, preview: JSON.stringify(toShapePreview(redacted)).slice(0, MAX_REQUEST_PREVIEW_CHARS) };
  } catch {
    return null; // not JSON
  }
}
function contentTypeOf(headers) {
  try {
    return headers ? new Headers(headers).get('content-type') : null;
  } catch {
    return null; // fetch() will say what is wrong with them
  }
}

const isSmallJson = (type, length) => JSON_CONTENT_TYPE.test(type ?? '') && (length == null || (Number(length) >= 0 && Number(length) <= MAX_INSPECT_JSON_BYTES));
const canInspectResponse = (res) => res.status >= 200 && res.status < 300 && res.type !== 'opaque' && res.type !== 'opaqueredirect' && !res.bodyUsed
  && isSmallJson(res.headers?.get?.('content-type'), res.headers?.get?.('content-length'));

// Reads a copy, so that the app can still read the response itself. Null when there is too much of it, or it takes too long.
async function readBoundedResponseText(res) {
  let cloned;
  try {
    cloned = res.clone();
  } catch {
    return null;
  }
  if (!cloned.body?.getReader) {
    const text = await cloned.text();
    return text.length > MAX_INSPECT_JSON_BYTES ? null : text;
  }
  const reader = cloned.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  let stopped = false;
  const stop = () => {
    stopped = true;
    reader.cancel().catch(() => {});
  };
  const timer = setTimeout(stop, MAX_INSPECT_READ_MS);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (stopped) return null;
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > MAX_INSPECT_JSON_BYTES) {
        stop();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    clearTimeout(timer);
  }
}
// The redacted JSON body of a finished XMLHttpRequest, or null.
function plainXhrBody(xhr) {
  const type = xhr.getResponseHeader('content-type');
  if (!JSON_CONTENT_TYPE.test(type ?? '') || !isSmallJson(type, xhr.getResponseHeader('content-length'))) return null;
  if (xhr.responseType === 'json') return xhr.response && typeof xhr.response === 'object' ? toPlain(xhr.response, PLAIN_INSPECT_OPTS) : null;
  if (xhr.responseType !== '' && xhr.responseType !== 'text') return null;
  const text = xhr.responseText;
  return typeof text === 'string' && text && text.length <= MAX_INSPECT_JSON_BYTES ? toPlain(JSON.parse(text), PLAIN_INSPECT_OPTS) : null;
}

const pendingInspections = new Set(); // response bodies that are being read
function trackInspection(reading) {
  const settled = reading.catch(() => {}).finally(() => pendingInspections.delete(settled));
  pendingInspections.add(settled);
}
export async function waitForPendingInspections(timeoutMs = 300) {
  if (!pendingInspections.size) return;
  await Promise.race([Promise.allSettled([...pendingInspections]), new Promise((r) => setTimeout(r, timeoutMs))]);
}

export function bodyText(t) {
  if (typeof t !== 'string' || !t) return '';
  if (t.length > 200_000) {
    // Beyond what toPlain() parses, so secrets in it could not be found by key.
    return /^\s*[{[]/.test(t) ? '[response body omitted: >200KB JSON]' : redactText(t.slice(0, 4000)).slice(0, 2000);
  }
  const p = toPlain(t); // the whole text: cut JSON cannot be parsed
  return (typeof p === 'string' ? redactText(t.slice(0, 20_000)) : JSON.stringify(p)).slice(0, 2000);
}

const describe = (el) => {
  const text = label(el);
  return selector(el) + (text ? ` "${text}"` : '');
};

// Parent in the composed tree, the path a click event takes: through slots and out of open shadow roots.
export function composedParent(n) {
  return n.assignedSlot ?? n.parentElement ?? (n.parentNode instanceof ShadowRoot ? n.parentNode.host : null);
}
const isPageRoot = (n) => n === document.body || n === document.documentElement;

// What the user has typed is never read, whether it is in a form control, an editor or an ARIA text field.
const TEXT_CONTROL_ROLES = new Set(['textbox', 'searchbox', 'combobox']);
const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="searchbox"], [role="combobox"]';
const MAX_GATHERED_TEXT = 140; // label() keeps 120
const isOwnTextControl = (n) => n instanceof Element
  && (n.matches('input, textarea, select') || n.isContentEditable === true || TEXT_CONTROL_ROLES.has((n.getAttribute('role') ?? '').trim().toLowerCase()));
export function isTextControl(el) {
  for (let n = el; n && !isPageRoot(n); n = composedParent(n)) if (isOwnTextControl(n)) return true;
  return false;
}
function isHiddenNode(el) {
  if (typeof el.checkVisibility === 'function') return !el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  return el.hidden || el.getAttribute('aria-hidden') === 'true';
}
// The text an element shows, without that of any text field in it.
function safeVisibleText(el) {
  if (isTextControl(el)) return '';
  if (!el.querySelector(EDITABLE)) return el.innerText ?? el.textContent ?? '';
  const parts = [];
  let length = 0;
  const gather = (node) => {
    for (const child of node.childNodes) {
      if (length >= MAX_GATHERED_TEXT) return;
      if (child.nodeType === 3) {
        const text = child.data.trim();
        if (!text) continue;
        parts.push(text);
        length += text.length + 1;
      } else if (child instanceof Element && !isOwnTextControl(child) && !child.matches('script, style, [data-screensquire]') && !isHiddenNode(child)) gather(child);
    }
  };
  gather(el);
  return parts.join(' ');
}
// Null, never an empty text, when there is none.
function ariaLabelledByText(el) {
  const ids = (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean);
  const root = el.getRootNode();
  const texts = ids.map((id) => root.getElementById?.(id)).filter(Boolean).map((ref) => safeVisibleText(ref).trim()).filter(Boolean);
  return texts.join(' ') || null;
}
const cleanLabel = (text) => redactText(text.trim().replace(/\s+/g, ' ')).slice(0, 120);

export function label(el) {
  const own = el.getAttribute('aria-label')?.trim();
  if (isTextControl(el)) return cleanLabel(own || ariaLabelledByText(el) || (el.matches('input, textarea, select') ? el.name ?? '' : ''));
  return cleanLabel(own || el.getAttribute('alt')?.trim() || safeVisibleText(el));
}

// ---------- which element an action was on, and how a test can find it ----------
const ACTION_TARGETS = `a[href], button, summary, ${EDITABLE}, ${['button', 'link', 'menuitem', 'tab', 'checkbox', 'radio', 'switch', 'option'].map((r) => `[role="${r}"]`).join(', ')}`;
// The control that was clicked, not the icon in it. Null for anything of ScreenSquire's own.
function resolveActionElement(e, type) {
  const raw = e.composedPath?.().find((n) => n instanceof Element) ?? (e.target instanceof Element ? e.target : null);
  if (!raw || raw.closest('[data-screensquire]')) return null;
  if (type !== 'click') return raw;
  for (let n = raw; n && !isPageRoot(n) && !n.matches('[data-screensquire]'); n = composedParent(n)) if (n.matches(ACTION_TARGETS)) return n;
  return raw;
}

const INPUT_ROLES = { submit: 'button', button: 'button', reset: 'button', checkbox: 'checkbox', radio: 'radio', text: 'textbox', email: 'textbox', tel: 'textbox', url: 'textbox' };
const inputTypeOf = (el) => (el.getAttribute('type') || 'text').trim().toLowerCase().slice(0, 30);
function roleOf(el, tag) {
  const explicit = el.getAttribute('role')?.trim();
  if (explicit) return explicit.slice(0, 40);
  if (tag === 'a') return el.hasAttribute('href') ? 'link' : null;
  if (tag === 'button') return 'button';
  if (tag === 'input') return INPUT_ROLES[inputTypeOf(el)] ?? null;
  if (tag === 'select') return 'combobox';
  return tag === 'textarea' || el.isContentEditable ? 'textbox' : null;
}
// Without any value, and without text from an editor. Null when the element cannot be described.
function extractActionLocator(el, type) {
  try {
    const short = (value) => redactText(value.trim()).slice(0, 80);
    const tag = el.tagName.toLowerCase();
    const isField = el.matches('input, textarea, select');
    const role = roleOf(el, tag);
    const testId = short(el.getAttribute('data-testid') ?? '');
    let within = '';
    for (let n = composedParent(el); n && !testId && !within && !isPageRoot(n); n = composedParent(n)) within = short(n.getAttribute('data-testid') ?? '');
    // The accessible name only. The `name` attribute is not one, so it is kept apart.
    const name = cleanLabel(el.getAttribute('aria-label')?.trim() || ariaLabelledByText(el)
      || (isField ? [...(el.labels ?? [])].map((lbl) => safeVisibleText(lbl).trim()).filter(Boolean).join(' ') : '')
      || (isTextControl(el) ? '' : el.getAttribute('alt')?.trim() || safeVisibleText(el)));
    const fieldName = isField ? short(el.getAttribute('name') ?? '') : '';
    const { selectorSteps } = verifyElementPath(el);
    const isSecretStep = selectorSteps?.some((step) => redactText(step) !== step); // a changed selector finds nothing
    const sensitive = isSensitiveControl(el);
    return {
      tag,
      ...(role && { role }),
      ...(name && { name }),
      ...(fieldName && { fieldName }),
      ...(testId && { testId }),
      ...(within && { withinTestId: within }),
      ...(selectorSteps?.length && !isSecretStep && { selectorSteps }),
      ...(tag === 'input' && { inputType: inputTypeOf(el) }),
      ...(type === 'change' && !sensitive && tag === 'input' && /^(?:checkbox|radio)$/.test(inputTypeOf(el)) && { checked: Boolean(el.checked) }),
      ...(sensitive && { sensitive: true }),
    };
  } catch {
    return null;
  }
}

// Up to 5 steps in each tree. An id or test id ends the search in its own tree only: a shadow root's host still follows.
// Without `nth`, which twin it is among its siblings is left out.
export function selector(el, { nth = true } = {}) {
  const parts = [];
  let steps = 0;
  for (let n = el; n && n !== document.body; ) {
    const tree = n.getRootNode();
    const host = tree instanceof ShadowRoot ? tree.host : null;
    const test = n.getAttribute('data-testid');
    const unique = test ? `[data-testid="${test}"]` : n.id && !/^[:«]|\d{4,}/.test(n.id) ? `#${CSS.escape(n.id)}` : null;
    const tag = n.tagName.toLowerCase();
    const twins = unique || !nth ? [] : [...(n.parentNode?.children ?? [])].filter((c) => c.tagName === n.tagName);
    parts.unshift(unique ?? (twins.length > 1 ? `${tag}:nth-of-type(${twins.indexOf(n) + 1})` : tag));
    if (!unique && ++steps < 5 && n.parentElement) n = n.parentElement;
    else {
      n = host;
      steps = 0;
    }
  }
  return parts.join(' > ');
}

const matchesUniquely = (tree, sel, expected) => {
  try {
    const list = tree.querySelectorAll(sel);
    return list.length === 1 && list[0] === expected;
  } catch {
    return false;
  }
};
const stableId = (n) => (n.id && !/^[:«]|\d{4,}/.test(n.id) ? `#${CSS.escape(n.id)}` : null);
// Not the lower-cased tag name: SVG names such as linearGradient only match as written.
function tagStep(n) {
  const twins = [...(n.parentNode?.children ?? [])].filter((c) => c.localName === n.localName);
  const tag = CSS.escape(n.localName);
  return twins.length > 1 ? `${tag}:nth-of-type(${twins.indexOf(n) + 1})` : tag;
}
// A selector that finds `target`, and nothing else, in its own tree. Null when there is none.
function uniqueSelector(tree, target) {
  const concise = [];
  for (let n = target; n && n !== document.body && concise.length < 5; n = n.parentElement) {
    const test = n.getAttribute('data-testid');
    const mark = test ? `[data-testid="${CSS.escape(test)}"]` : stableId(n);
    concise.unshift(mark ?? tagStep(n));
    if (mark) break;
  }
  const short = concise.join(' > ');
  if (matchesUniquely(tree, short, target)) return short;

  const steps = [];
  for (let n = target; n; n = n.parentElement) {
    const id = stableId(n);
    if (id && matchesUniquely(tree, id, n)) {
      steps.unshift(id);
      break;
    }
    steps.unshift(tagStep(n));
  }
  const anchored = steps.join(' > ');
  if (matchesUniquely(tree, anchored, target)) return anchored;
  const scoped = `:scope > ${anchored}`;
  return tree instanceof ShadowRoot && matchesUniquely(tree, scoped, target) ? scoped : null;
}
// For finding an element again after the page has changed: one selector per open tree, outermost first. Unlike selector(),
// which is for reading, each one was checked to match that element only.
export function verifyElementPath(el) {
  const tag = el.tagName.toLowerCase();
  const selectorSteps = [];
  for (let target = el; target; ) {
    const tree = target.getRootNode();
    const step = uniqueSelector(tree, target);
    if (!step) return { selectorSteps: null, tag };
    selectorSteps.unshift(step);
    target = tree instanceof ShadowRoot ? tree.host : null;
  }
  return { selectorSteps, tag };
}

// React keeps two copies of its tree and a DOM node may point at the outdated one.
// Walks down from the root's current copy to find the live twin.
function liveFiber(fiber) {
  const path = [];
  for (let f = fiber; f; f = f.return) path.unshift(f);
  let live = path[0].stateNode?.current;
  for (const want of path.slice(1)) {
    let child = live?.child;
    while (child && child !== want && child !== want.alternate) child = child.sibling;
    if (!child) return fiber;
    live = child;
  }
  return live ?? fiber;
}

// Nearest named React or Vue components, innermost first, with the innermost one's props. Of Svelte, the name of the file.
// `owner` is that innermost component, for finding what else it renders.
function components(el, max = 5) {
  const names = [];
  let props;
  let owner;
  const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
  for (let f = key && liveFiber(el[key]); f && names.length < max; f = f.return) {
    const type = f.type?.render ?? f.type?.type ?? f.type;
    const name = f.type?.displayName ?? type?.displayName ?? type?.name;
    if (typeof f.type === 'string' || !name) continue;
    if (!names.length) {
      props = f.memoizedProps;
      owner = { kind: 'react', fiber: f };
    }
    names.push(name);
  }
  if (!key) {
    let host = el;
    while (host && !host.__vueParentComponent) host = host.parentElement;
    for (let c = host?.__vueParentComponent; c && names.length < max; c = c.parent) {
      const name = c.type.name ?? c.type.__name;
      if (!name) continue;
      if (!names.length) {
        props = c.props;
        owner = { kind: 'vue', instance: c };
      }
      names.push(name);
    }
  }
  if (!names.length) {
    const source = extractElementSource(el);
    const name = source?.framework === 'svelte' && /([^\\/]+)\.svelte$/.exec(source.file)?.[1];
    if (name) names.push(name);
  }
  return { names, props, owner };
}
export const componentName = (el) => components(el, 1).names[0];
export const componentNames = (el, max = 8) => components(el, max).names;

// ---------- where an element comes from ----------
const positiveInt = (v) => (Number.isInteger(v) && v > 0 ? v : undefined);
const fromZero = (v) => (Number.isInteger(v) && v >= 0 ? v + 1 : undefined);
const cleanFile = (file) => (typeof file === 'string' && file.trim() ? redactText(file.trim()).slice(0, 500) : null);
// `/deps/x.js?v=...` is a library that Vite bundled, wherever its cache folder is.
const isNonProjectFrame = (file) =>
  /\/node_modules\/|\/deps\/[^/?]+\?v=|\/@vite\/|\/@react-refresh|\/@id\/|\/__screensquire\/|^(?:node|vite):/.test(file.replace(/\\/g, '/'));
const sourceAt = (framework, file, line, column) => (file ? { file, ...(line && { line }), ...(line && column && { column }), framework } : null);
// The first hit on the way up from `start`, itself included.
function climb(start, up, max, look) {
  for (let n = start, i = 0; n && i < max; n = n[up], i++) {
    const hit = look(n);
    if (hit) return hit;
  }
  return null;
}

function reactSource(el) {
  const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
  const start = key && liveFiber(el[key]);
  // React 18 has the original location. React 19 only has a stack, with the lines of the code as the browser got it.
  const original = climb(start, 'return', 12, ({ _debugSource: s }) => sourceAt('react', cleanFile(s?.fileName), positiveInt(s?.lineNumber), positiveInt(s?.columnNumber)));
  return original ?? climb(start, 'return', 12, (fiber) => {
    const frames = parseStackFrames(fiber._debugStack?.stack, { maxLines: 20, transformFile: (f) => redactText(f).slice(0, 500) })
      .filter((f) => !isNonProjectFrame(f.file)).slice(0, 6);
    if (!frames.length) return null;
    return {
      ...sourceAt('react', frames[0].file, frames[0].line, frames[0].column),
      rawUrl: true,
      ...(frames.length > 1 && {
        candidateFrames: frames.map(({ fn, file, line, column }) => ({ file, line, ...(column && { column }), ...(fn && { fn }) })),
      }),
    };
  });
}
function vueSource(el) {
  const instance = climb(el, 'parentElement', Infinity, (n) => n.__vueParentComponent);
  return climb(instance, 'parent', 8, (c) => sourceAt('vue', cleanFile(c.type?.__file)));
}
const svelteSource = (el) => climb(el, 'parentElement', 5, ({ __svelte_meta: meta }) => {
  const loc = meta?.loc;
  if (!loc) return null;
  const isSvelte4 = typeof loc.char === 'number' && !('parent' in meta); // counts lines from 0, Svelte 5 from 1
  return sourceAt('svelte', cleanFile(loc.file), isSvelte4 ? fromZero(loc.line) : positiveInt(loc.line), fromZero(loc.column));
});
const astroSource = (el) => climb(el, 'parentElement', 5, (n) => {
  const kept = astroMeta.get(n);
  const [, line, column] = /^(\d+)(?::(\d+))?$/.exec(n.getAttribute?.(ASTRO_LOC) ?? kept?.loc ?? '') ?? [];
  return sourceAt('astro', cleanFile(n.getAttribute?.(ASTRO_FILE) ?? kept?.file), positiveInt(Number(line)), positiveInt(Number(column)));
});

// { file, line?, column?, framework, rawUrl?, candidateFrames? } or null. With `rawUrl` the location is that of the code as
// the browser got it, which only the hub can translate.
export function extractElementSource(el) {
  try {
    return reactSource(el) ?? vueSource(el) ?? svelteSource(el) ?? astroSource(el);
  } catch {
    return null;
  }
}

// A short form to show at once. Never a home folder, and never a line number that is not the original one.
export function formatSourceHint(source) {
  if (typeof source?.file !== 'string' || !source.file) return '';
  let s = source.file.replace(/\\/g, '/').split(/[?#]/, 1)[0]
    .replace(/^https?:\/\/[^/]*/i, '')
    .replace(/^file:\/\/(?:\/(?=[A-Za-z]:\/))?/i, '')
    .replace(/^\/@fs\/(?=[A-Za-z]:\/)/, '')
    .replace(/^\/@fs\//, '/');
  const isAbs = /^(?:\/|[A-Za-z]:\/)/.test(s);
  if (isAbs) s = s.replace(/^(?:\/(?:home|Users)\/[^/]+|\/root|[A-Za-z]:\/Users\/[^/]+)(?:\/|$)/i, '').replace(/^(?:[A-Za-z]:)?\/+/, '');
  const known = /(?:^|\/)((?:src|app|pages|components|lib|routes|views|packages)\/.+)$/.exec(s);
  if (known) s = known[1];
  else if (isAbs) s = s.split('/').filter(Boolean).slice(-2).join('/');
  const line = !source.rawUrl && positiveInt(source.line) ? `:${source.line}` : '';
  return s && s.slice(-(120 - line.length)) + line;
}
export const elementSourceHint = (el) => formatSourceHint(extractElementSource(el));

// ---------- secrets in component props ----------
// A password field's value also sits in the `value` prop of the component around it, under a name that gives nothing away.
const CONTROLS = 'input, textarea, select';
const SECRET_AUTOCOMPLETE = /^(current-password|new-password|one-time-code|cc-.+)$/i;
const MAX_OWNED = 500;

export function isSensitiveControl(field) {
  if (field.matches('input[type="password" i]')) return true;
  if ((field.getAttribute('autocomplete') ?? '').split(/\s+/).some((t) => SECRET_AUTOCOMPLETE.test(t))) return true;
  return ['name', 'id'].some((a) => SECRET_KEY.test(field.getAttribute(a) ?? '')); // also a password shown as text
}
const isSensitiveField = (el) =>
  (el.matches(CONTROLS) && isSensitiveControl(el)) || [...(el.querySelectorAll?.(CONTROLS) ?? [])].some(isSensitiveControl);

// The outermost page elements a component renders. `truncated` means there were too many to visit.
function componentHostElements(owner) {
  const elements = new Set();
  const seen = new Set();
  const todo = [];
  const add = (...nodes) => todo.push(...nodes.filter((n) => n && typeof n === 'object'));
  if (owner.kind === 'react') add(owner.fiber.child);
  else {
    add(owner.instance.subTree);
    if (owner.instance.vnode?.el instanceof Element) elements.add(owner.instance.vnode.el);
  }
  while (todo.length) {
    const n = todo.pop();
    if (seen.has(n)) continue;
    if (seen.size >= MAX_OWNED) return { elements: [...elements], truncated: true };
    seen.add(n);
    if (owner.kind === 'react') {
      add(n.sibling);
      if (typeof n.type === 'string' && n.stateNode instanceof Element) elements.add(n.stateNode);
      else add(n.child);
    } else {
      if (n.el instanceof Element) elements.add(n.el);
      add(n.component?.subTree, n.suspense?.activeBranch);
      if (Array.isArray(n.children)) add(...n.children);
    }
  }
  return { elements: [...elements], truncated: false };
}

// Anything that cannot be checked fully counts as sensitive.
function isSensitiveContext(el, owner) {
  try {
    if (isSensitiveField(el)) return true;
    if (!owner) return false;
    const { elements, truncated } = componentHostElements(owner);
    return truncated || elements.some(isSensitiveField);
  } catch {
    return true;
  }
}

function hideValues(v) {
  if (!v || typeof v !== 'object') return;
  for (const [k, inner] of Object.entries(v)) {
    if ((k === 'value' || k === 'defaultValue') && inner != null && typeof inner !== 'boolean') v[k] = REDACTED;
    else hideValues(inner);
  }
}
function redactProps(el, owner, props) {
  const plain = toPlain(props, { depth: 3, items: 20, text: 200, nodes: 100 });
  if (isSensitiveContext(el, owner)) hideValues(plain);
  return plain;
}

// ---------- one element in detail ----------
// Never `value`, other `data-*` or `aria-value*`, which can hold what the user typed.
const ATTRIBUTES = [
  'id', 'class', 'role', 'type', 'name', 'href', 'src', 'alt', 'title', 'placeholder', 'data-testid',
  'aria-label', 'aria-labelledby', 'aria-describedby', 'aria-expanded', 'aria-selected', 'aria-checked', 'aria-pressed', 'aria-disabled', 'aria-invalid',
  'aria-required', 'aria-hidden', 'aria-current', 'aria-live', 'aria-controls', 'aria-haspopup', 'aria-modal', 'aria-level',
];
const STYLES = [
  'display', 'position', 'boxSizing', 'width', 'height', 'margin', 'padding', 'color', 'backgroundColor', 'fontSize', 'fontFamily', 'fontWeight',
  'lineHeight', 'borderRadius', 'border', 'opacity', 'zIndex', 'flexDirection', 'justifyContent', 'alignItems', 'gap', 'gridTemplateColumns',
];

export function inspectElement(el, boxOverride = null) {
  const r = el.getBoundingClientRect();
  const { names, props, owner } = components(el, 8);
  const source = extractElementSource(el);
  const attributes = {};
  for (const name of ATTRIBUTES) {
    const value = el.getAttribute(name);
    if (value !== null) attributes[name] = redactText(value).slice(0, 200);
  }
  const computed = getComputedStyle(el);
  const styles = {};
  for (const name of STYLES) {
    const value = computed[name];
    if (value && !/^(none|normal|auto|0px)$|^0px none/.test(value)) styles[name] = value;
  }
  return {
    selector: redactText(selector(el)).slice(0, 240),
    tag: el.tagName.toLowerCase(),
    text: redactText(label(el)).slice(0, 120),
    box: boxOverride ?? [r.x, r.y, r.width, r.height].map(Math.round),
    ...(names.length && { components: names }),
    ...(source && { source }),
    ...(props !== undefined && { props: redactProps(el, owner, props) }),
    attributes,
    styles,
  };
}

const INTERESTING = 'a, button, input, textarea, select, img, video, canvas, svg, h1, h2, h3, h4, label, li, td, th, p, [role], [data-testid]';

// Elements whose centre lies in `rect` (viewport coordinates). Component props can hold what was typed (`value` of a controlled
// field), so a capture with typed text masked goes without them.
export function elementsIn(rect, max, { includeSelectorSteps = false, includeProps = true } = {}) {
  const found = [];
  for (const el of document.body.querySelectorAll('*')) {
    if (el.closest('[data-screensquire]') || el.parentElement?.closest('svg')) continue;
    const ownText = [...el.childNodes].some((n) => n.nodeType === 3 && n.data.trim());
    if (!ownText && !el.matches(INTERESTING)) continue;
    const r = el.getBoundingClientRect();
    const x = r.x + r.width / 2;
    const y = r.y + r.height / 2;
    if (!r.width || !r.height || x < rect.x || y < rect.y || x > rect.x + rect.width || y > rect.y + rect.height) continue;
    if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const { names, props, owner } = components(el);
    const item = { selector: selector(el), text: label(el), box: [r.x, r.y, r.width, r.height].map(Math.round) };
    if (includeSelectorSteps) item.selectorSteps = verifyElementPath(el).selectorSteps;
    if (names.length) item.components = names;
    const { candidateFrames: _, ...source } = extractElementSource(el) ?? {};
    if (source.file) item.source = source;
    if (props && includeProps) item.props = redactProps(el, owner, props);
    if (el.disabled) item.disabled = true;
    if (el.getAttribute('aria-invalid') === 'true') item.invalid = true;
    found.push(item);
    if (found.length >= max) break;
  }
  return found;
}

const storage = (get) => {
  try {
    return toPlain(Object.fromEntries(Object.entries(get()).filter(([k]) => !k.startsWith('screensquire:'))));
  } catch {
    return undefined; // storage can be blocked
  }
};

// Apps opt in with: (window.__SCREENSQUIRE_STATE__ ??= {}).cart = () => cartStore.getState()
async function appState() {
  const sources = Object.entries(window.__SCREENSQUIRE_STATE__ ?? {});
  if (!sources.length) return undefined;
  const out = {};
  for (const [name, source] of sources) {
    try {
      const value = typeof source === 'function' ? source() : source;
      out[name] = toPlain(await Promise.race([value, new Promise((r) => setTimeout(r, 1000, '[timed out]'))]));
    } catch (err) {
      out[name] = `[failed: ${err?.message}]`;
    }
  }
  return out;
}

const focusedElement = () => {
  const active = document.activeElement;
  return active && active !== document.body && !active.closest('[data-screensquire]') ? active : null;
};
// Where the focused element is, for finding out whether a redaction covers it. Kept in the page.
export function focusedBox() {
  const r = focusedElement()?.getBoundingClientRect();
  return r ? [r.x, r.y, r.width, r.height].map(Math.round) : null;
}

// The recorded buffers as they were at `cutoffMs`, for a replay. Copies: Verify goes by the hub's clock in the kept problems,
// and here all times are those of the page.
export function getReplaySnapshot({ cutoffMs = Date.now(), hubClockOffsetMs = 0 } = {}) {
  const until = (list) => list.filter((x) => (x.atMs ?? Date.parse(x.at)) <= cutoffMs);
  const copies = (list) => list.map((x) => ({ ...x }));
  const onPageClock = (p) => (p.kind === 'server' && Number.isFinite(p.atMs) ? { ...p, atMs: p.atMs - hubClockOffsetMs } : { ...p });
  return {
    actions: until(copies(actions)),
    network: until(copies(requests)),
    console: until(copies(logs)),
    problems: until(problems.map(onPageClock)),
    url: redactText(location.href),
    title: document.title,
    capturedAtMs: cutoffMs,
  };
}

// `region` is a viewport rectangle; null means the whole viewport. `element` is the one the user picked, `box` where it was.
export async function collect({ region = null, element = null, box = null, since, maxElements, includeSelectorSteps = false, includeProps = true } = {}) {
  const view = { x: 0, y: 0, width: innerWidth, height: innerHeight };
  const recent = (list) => (since ? list.filter((x) => x.at >= since) : list).map(({ atMs: _, endedAtMs: __, ...x }) => x); // those two are for a replay only
  const active = focusedElement();
  const limit = maxElements === undefined ? (element ? 20 : region ? 80 : 150) : maxElements;
  return {
    capturedAt: now(),
    url: redactText(location.href),
    title: document.title,
    viewport: { width: innerWidth, height: innerHeight, scale: devicePixelRatio, scrollX: Math.round(scrollX), scrollY: Math.round(scrollY) },
    browser: navigator.userAgent,
    language: navigator.language,
    online: navigator.onLine,
    colorScheme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
    region: region ?? undefined,
    pickedElement: element ? inspectElement(element, box) : undefined,
    focused: active ? describe(active) : undefined,
    appState: await appState(),
    elements: limit === 0 ? undefined : elementsIn(region ?? view, limit, { includeSelectorSteps, includeProps }),
    console: recent(logs),
    network: recent(requests),
    actions: recent(actions).map(({ at, type, target, by }) => ({ at, type, target, ...(by && { by }) })), // the rest is for a replay only
    localStorage: storage(() => localStorage),
    sessionStorage: storage(() => sessionStorage),
  };
}
