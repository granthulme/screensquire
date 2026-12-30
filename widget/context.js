// Records what the app does and describes what is on screen. Everything returned here is already redacted.
import { REDACTED, SECRET_KEY, redactText, toPlain } from './redact.js';
import { parseStackFrames } from './stack.js';

export { parseStackFrames };

const logs = [];
const requests = [];
const actions = [];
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
// Every string in `fields` is already redacted.
function emitProblem(fields) {
  const entry = { id: ++problemSeq, at: now(), ...fields };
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
  if (urlChanged) push(actions, { at: now(), type: 'navigate', target: redactedUrl, ...(by && { by }) }, 40);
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
        push(logs, { at: now(), level, text: text.slice(0, 4000) }, 200);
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
      push(logs, { at: now(), level: 'error', text: text.slice(0, 4000) }, 200);
      emitProblem({ kind: 'resource', url, summary: firstLine(text), detail: text.slice(0, 2000) });
      return;
    }
    const { error } = e;
    const text = error && typeof error === 'object' && ('stack' in error || 'message' in error) ? errorText(error) : redactText(String(e.message || 'Uncaught error'));
    push(logs, { at: now(), level: 'error', text: text.slice(0, 4000) }, 200);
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
    push(logs, { at: now(), level: 'error', text: text.slice(0, 4000) }, 200);
    if (!isAbortError(e.reason)) emitProblem({ kind: 'rejection', summary: firstLine(text), detail: text.slice(0, 2000) });
  });

  const track = (method, url) => {
    const entry = { at: now(), method: method.toUpperCase(), url: redactText(String(url)), status: null };
    const began = performance.now();
    push(requests, entry, 100);
    return { entry, done: (result) => Object.assign(entry, { ms: Math.round(performance.now() - began) }, result) };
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
    try {
      const res = await realFetch.call(this, input, init);
      done({ status: res.status });
      if (res.status >= 400) {
        const text = `${method} ${entry.url} -> ${res.status}`;
        const prob = emitProblem({ kind: 'network', method, url: entry.url, status: res.status, summary: firstLine(text), detail: text.slice(0, 2000) });
        res.clone().text().then((t) => {
          const body = bodyText(t);
          if (!body) return;
          done({ status: res.status, response: body });
          prob.detail = `${text}\n${body}`.slice(0, 2000);
          notify(prob, { updated: true });
        }).catch(() => {});
      }
      return res;
    } catch (err) {
      const error = redactText(String(err));
      done({ error });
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
    let aborted = false;
    this.addEventListener('abort', () => {
      aborted = true;
    }, { once: true });
    this.addEventListener('loadend', () => {
      const { status } = this;
      const response = status >= 400 && ['', 'text'].includes(this.responseType) ? bodyText(this.responseText) : null;
      done(status ? { status, ...(response !== null && { response }) } : { error: 'Request failed' });
      if (aborted || (status && status < 400)) return;
      const text = `${entry.method} ${entry.url} -> ${status || 'Request failed'}`;
      emitProblem({
        kind: 'network', method: entry.method, url: entry.url, status: status || null, error: status ? undefined : 'Request failed',
        summary: firstLine(text), detail: (response ? `${text}\n${response}` : text).slice(0, 2000),
      });
    }, { once: true }); // a request object can be used again
    return send.call(this, body);
  };

  const note = (type) => (e) => {
    if (!inWidget(e) && e.target instanceof Element) {
      push(actions, { at: now(), type, target: describe(e.target), ...(agentActionDepth > 0 && { by: 'agent' }) }, 40);
    }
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

function label(el) {
  const text = el.matches('input, textarea, select')
    ? el.getAttribute('aria-label') ?? el.name ?? ''
    : el.getAttribute('aria-label') ?? el.getAttribute('alt') ?? el.innerText ?? '';
  return redactText(text.trim().replace(/\s+/g, ' ')).slice(0, 120);
}

// Up to 5 steps in each tree. An id or test id ends the search in its own tree only: a shadow root's host still follows.
export function selector(el) {
  const parts = [];
  let steps = 0;
  for (let n = el; n && n !== document.body; ) {
    const tree = n.getRootNode();
    const host = tree instanceof ShadowRoot ? tree.host : null;
    const test = n.getAttribute('data-testid');
    const unique = test ? `[data-testid="${test}"]` : n.id && !/^[:«]|\d{4,}/.test(n.id) ? `#${CSS.escape(n.id)}` : null;
    const tag = n.tagName.toLowerCase();
    const twins = unique ? [] : [...(n.parentNode?.children ?? [])].filter((c) => c.tagName === n.tagName);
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

// Elements whose centre lies in `rect` (viewport coordinates).
export function elementsIn(rect, max, { includeSelectorSteps = false } = {}) {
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
    if (props) item.props = redactProps(el, owner, props);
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

// `region` is a viewport rectangle; null means the whole viewport. `element` is the one the user picked, `box` where it was.
export async function collect({ region = null, element = null, box = null, since, maxElements, includeSelectorSteps = false } = {}) {
  const view = { x: 0, y: 0, width: innerWidth, height: innerHeight };
  const recent = (list) => (since ? list.filter((x) => x.at >= since) : list).map((x) => ({ ...x }));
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
    elements: limit === 0 ? undefined : elementsIn(region ?? view, limit, { includeSelectorSteps }),
    console: recent(logs),
    network: recent(requests),
    actions: recent(actions),
    localStorage: storage(() => localStorage),
    sessionStorage: storage(() => sessionStorage),
  };
}
