// Records what the app does and describes what is on screen. Everything returned here is already redacted.
import { REDACTED, SECRET_KEY, redactText, toPlain } from './redact.js';

const logs = [];
const requests = [];
const actions = [];
const push = (list, item, max) => {
  list.push(item);
  if (list.length > max) list.shift();
};
const now = () => new Date().toISOString();
const inWidget = (e) => e.composedPath?.().some((n) => n.dataset?.screensquire !== undefined);

let recording = false;
export function startRecording() {
  if (recording) return;
  recording = true;

  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[level];
    console[level] = function (...args) {
      try {
        const text = args.map((a) => {
          const p = toPlain(a, { depth: 4, items: 40, nodes: 500 });
          return typeof p === 'string' ? p : a instanceof Error ? p.stack || p.message : JSON.stringify(p);
        });
        push(logs, { at: now(), level, text: text.join(' ').slice(0, 4000) }, 200);
      } catch {
        // recording must never break the app's own logging
      }
      return original.apply(this, args);
    };
  }
  addEventListener('error', (e) => {
    const failed = e.target !== window && (e.target?.src || e.target?.href);
    const text = failed ? `Failed to load ${failed}` : e.error?.stack || e.message;
    push(logs, { at: now(), level: 'error', text: redactText(String(text)).slice(0, 4000) }, 200);
  }, true);
  addEventListener('unhandledrejection', (e) => {
    push(logs, { at: now(), level: 'error', text: redactText(`Unhandled rejection: ${e.reason?.stack || e.reason}`).slice(0, 4000) }, 200);
  });

  const track = (method, url) => {
    const entry = { at: now(), method: method.toUpperCase(), url: redactText(String(url)), status: null };
    const began = performance.now();
    push(requests, entry, 100);
    return (result) => Object.assign(entry, { ms: Math.round(performance.now() - began) }, result);
  };
  const realFetch = window.fetch;
  window.fetch = async function (input, init) {
    const url = input?.url ?? String(input);
    if (url.includes('/__screensquire/')) return realFetch.call(this, input, init);
    const done = track(init?.method ?? input?.method ?? 'GET', url);
    try {
      const res = await realFetch.call(this, input, init);
      done({ status: res.status });
      if (res.status >= 400) {
        res.clone().text().then((t) => done({ status: res.status, response: bodyText(t) }), () => {});
      }
      return res;
    } catch (err) {
      done({ error: String(err) });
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
    const done = track(method, url);
    this.addEventListener('loadend', () => {
      const text = this.status >= 400 && ['', 'text'].includes(this.responseType) ? { response: bodyText(this.responseText) } : {};
      done(this.status ? { status: this.status, ...text } : { error: 'Request failed' });
    });
    return send.call(this, body);
  };

  const note = (type) => (e) => {
    if (!inWidget(e) && e.target instanceof Element) push(actions, { at: now(), type, target: describe(e.target) }, 40);
  };
  addEventListener('click', note('click'), true);
  addEventListener('change', note('change'), true); // which field, never its value
  addEventListener('submit', note('submit'), true);
  let last = location.href;
  setInterval(() => {
    if (location.href === last) return;
    last = location.href;
    push(actions, { at: now(), type: 'navigate', target: redactText(last) }, 40);
  }, 500);
}

function bodyText(t) {
  const p = toPlain(t.slice(0, 20000));
  return (typeof p === 'string' ? p : JSON.stringify(p)).slice(0, 2000);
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

// Nearest named React or Vue components, innermost first, with the innermost one's props.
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
  return { names, props, owner };
}
export const componentName = (el) => components(el, 1).names[0];

// ---------- secrets in component props ----------
// A password field's value also sits in the `value` prop of the component around it, under a name that gives nothing away.
const CONTROLS = 'input, textarea, select';
const SECRET_AUTOCOMPLETE = /^(current-password|new-password|one-time-code|cc-.+)$/i;
const MAX_OWNED = 500;

function isSensitiveControl(field) {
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

function inspectElement(el, boxOverride = null) {
  const r = el.getBoundingClientRect();
  const { names, props, owner } = components(el, 8);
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
    ...(props !== undefined && { props: redactProps(el, owner, props) }),
    attributes,
    styles,
  };
}

const INTERESTING = 'a, button, input, textarea, select, img, video, canvas, svg, h1, h2, h3, h4, label, li, td, th, p, [role], [data-testid]';

// Elements whose centre lies in `rect` (viewport coordinates).
export function elementsIn(rect, max) {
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
    if (names.length) item.components = names;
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

// `region` is a viewport rectangle; null means the whole viewport. `element` is the one the user picked, `box` where it was.
export async function collect({ region = null, element = null, box = null, since } = {}) {
  const view = { x: 0, y: 0, width: innerWidth, height: innerHeight };
  const recent = (list) => (since ? list.filter((x) => x.at >= since) : list).map((x) => ({ ...x }));
  const active = document.activeElement;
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
    focused: active && active !== document.body && !active.closest('[data-screensquire]') ? describe(active) : undefined,
    appState: await appState(),
    elements: elementsIn(region ?? view, element ? 20 : region ? 80 : 150),
    console: recent(logs),
    network: recent(requests),
    actions: recent(actions),
    localStorage: storage(() => localStorage),
    sessionStorage: storage(() => sessionStorage),
  };
}
