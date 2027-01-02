// Shared by the widget (before anything leaves the page) and the hub (for state pushed by native apps).
export const SECRET_KEY = /pass(word|wd|phrase)?$|secret|token|jwt|api[-_]?key|private[-_]?key|authorization|cookie|credential|session[-_]?id|^sid$|csrf|xsrf|otp|cvv|cvc|card[-_]?number|^ssn$/i;
export const SECRET_VALUE = /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*|\b(?:sk|pk|rk|whsec|ghp|gho|ghs|github_pat|xox[abpsr]|AKIA|AIza)[-_]?[A-Za-z0-9_-]{16,}|\bBearer\s+[\w.~+/-]{8,}=*/g;
export const REDACTED = '[redacted]';

export function redactText(text) {
  return redactKeyValuePairs(text
    .replace(SECRET_VALUE, REDACTED)
    .replace(/([?&#;]|^)([\w.-]+)=([^&#;\s]+)/g, (all, sep, key) => (SECRET_KEY.test(key) ? `${sep}${key}=${REDACTED}` : all)));
}

const QUOTE_START = /(\\*)(["'])/y;
const quoteAt = (text, i) => {
  QUOTE_START.lastIndex = i;
  return QUOTE_START.exec(text);
};
// Finds the end of the string whose (possibly escaped) opening quote is at `start`. An unclosed one ends with the text.
function scanQuoted(text, start) {
  const [open, esc, q] = quoteAt(text, start);
  let slashes = 0;
  for (let i = start + open.length; i < text.length; i++) {
    if (text[i] === '\\') slashes++;
    else {
      // In escaped JSON, \" ends the string and \\\" is a quote inside it.
      if (text[i] === q && (esc ? slashes === esc.length : slashes % 2 === 0)) return { end: i + 1, esc, q };
      slashes = 0;
    }
  }
  return { end: text.length, esc, q };
}

// The end of the [...] or {...} at `start`, or of the text if it was cut off.
function scanContainer(text, start) {
  let depth = 0;
  for (let i = start; i < text.length; ) {
    const c = text[i];
    if (c === '"' || c === "'" || c === '\\') {
      if (quoteAt(text, i)) {
        i = scanQuoted(text, i).end;
        continue;
      }
      while (text[i + 1] === '\\') i++; // backslashes without a quote: skipped at once, to stay linear
    } else if (c === '[' || c === '{') depth++;
    else if ((c === ']' || c === '}') && --depth === 0) return i + 1;
    i++;
  }
  return text.length;
}

// Secrets in text that holds JSON or JavaScript objects without being valid JSON itself. One pass, in linear time.
const NUMBER = /-?\d+(?:\.\d+)?(?=[,\s}\]]|$)/y;
function redactKeyValuePairs(text) {
  // The limit on backslashes keeps a long run of them from being scanned again from each position.
  const pair = /(?:(\\{0,64})(["'])([\w.-]+)\1\2|(?<![\w.-])([\w.-]+))\s*:\s*/g;
  let out = '';
  let pos = 0;
  for (let m; (m = pair.exec(text)); ) {
    if (!SECRET_KEY.test(m[3] ?? m[4])) continue;
    const start = m.index + m[0].length;
    if (text.startsWith(REDACTED, start)) continue;
    let end;
    let value;
    NUMBER.lastIndex = start;
    if (quoteAt(text, start)) {
      const s = scanQuoted(text, start);
      end = s.end;
      value = `${s.esc}${s.q}${REDACTED}${s.esc}${s.q}`;
    } else if (text[start] === '[' || text[start] === '{') {
      end = scanContainer(text, start);
      value = `${m[1] ?? ''}"${REDACTED}${m[1] ?? ''}"`;
    } else if (NUMBER.test(text)) {
      end = NUMBER.lastIndex;
      value = `"${REDACTED}"`;
    } else continue; // ordinary prose, e.g. "Invalid password: please try again"
    out += text.slice(pos, start) + value;
    pos = pair.lastIndex = end;
  }
  return out + text.slice(pos);
}

// Turns any value into plain JSON data: bounded in size, safe with cycles and DOM nodes, secrets removed.
export function toPlain(value, { depth = 8, items = 200, text = 4000, nodes = 20000 } = {}) {
  let left = nodes;
  const stack = new Set();
  const walk = (v, d) => {
    if (v === null || typeof v === 'boolean') return v;
    if (typeof v === 'number') return Number.isFinite(v) ? v : String(v);
    if (typeof v === 'string') {
      const s = v.length > text ? `${v.slice(0, text)}… (${v.length} characters)` : v;
      if (/^\s*[{[]/.test(v) && v.length <= 200000) {
        try {
          return walk(JSON.parse(v), d); // e.g. JSON kept in localStorage: redact inside it
        } catch {
          // ordinary text
        }
      }
      return redactText(s);
    }
    if (typeof v === 'bigint') return `${v}n`;
    if (typeof v === 'function') return `[function ${v.name || 'anonymous'}]`;
    if (typeof v !== 'object') return v === undefined ? undefined : String(v);
    if (left-- <= 0) return '[truncated]';
    if (stack.has(v)) return '[circular]';
    if (typeof v.nodeType === 'number' && typeof v.nodeName === 'string') return `[${v.nodeName.toLowerCase()} node]`;
    if (v instanceof Error) return { name: v.name, message: redactText(v.message), stack: redactText(v.stack ?? '') };
    if (v instanceof Date) return Number.isNaN(+v) ? 'Invalid Date' : v.toISOString();
    if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return `[binary, ${v.byteLength} bytes]`;
    if (d <= 0) return Array.isArray(v) ? `[array of ${v.length}]` : '[object]';
    stack.add(v);
    let out;
    if (Array.isArray(v) || v instanceof Set) {
      const list = [...v];
      out = list.slice(0, items).map((x) => walk(x, d - 1) ?? null);
      if (list.length > items) out.push(`… ${list.length - items} more`);
    } else {
      out = {};
      const keys = v instanceof Map ? [...v.keys()] : Object.keys(v);
      for (const k of keys.slice(0, items)) {
        const name = String(k);
        try {
          const raw = v instanceof Map ? v.get(k) : v[k];
          out[name] = SECRET_KEY.test(name) && raw != null && typeof raw !== 'boolean' ? REDACTED : walk(raw, d - 1);
        } catch (err) {
          out[name] = `[unreadable: ${err?.message}]`;
        }
      }
      if (keys.length > items) out['…'] = `${keys.length - items} more keys`;
    }
    stack.delete(v);
    return out;
  };
  return walk(value, depth);
}

// ---------- the data of a capture the user has redacted ----------
const NO_PLACE = ['appState', 'localStorage', 'sessionStorage', 'pushedState']; // cannot be tied to a part of the image
const MIN_TEXT = 3; // shorter ones are everywhere
const SHORT_TEXT = 6; // from here on, parts of words count too
const LABEL_ATTRIBUTES = ['alt', 'title', 'aria-label', 'placeholder'];
const QUOTED_LABEL = / "([^]*)"$/; // as describe() in context.js puts it after the selector

// Matches any of the texts, or null when there are none to look for.
function textMatcher(texts) {
  const clean = [...new Set(texts.map((s) => s.replace(/\s+/g, ' ').trim()))].filter((s) => s.length >= MIN_TEXT && s !== REDACTED);
  if (!clean.length) return null;
  const sources = clean.sort((a, b) => b.length - a.length).map((s) => {
    const words = s.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&').replace(/ /g, '(?:\\s|%20|\\+)+'); // also as it is in a URL
    return s.length < SHORT_TEXT ? `(?<![A-Za-z0-9_])${words}(?![A-Za-z0-9_])` : words;
  });
  return new RegExp(sources.join('|'), 'gi');
}

// Returns a copy of a capture's context without what `rects` ([x, y, width, height] in image pixels) cover: neither where it
// was, nor where the same text is repeated. If the image does not line up with the page, the texts of all elements go.
export function scrubRedactedContext(baseContext, rects, { imageWidth = 0, imageHeight = 0, matchesPage = false, focusedBox = null } = {}) {
  const context = structuredClone(baseContext ?? {});
  const omitted = [...NO_PLACE];
  for (const key of NO_PLACE) delete context[key];
  const elements = Array.isArray(context.elements) ? context.elements : [];
  const isItem = (x) => Boolean(x) && typeof x === 'object';
  const audited = (Array.isArray(context.auditFindings) ? context.auditFindings : []).flatMap((f) => (Array.isArray(f?.instances) ? f.instances.filter(isItem) : []));
  const everyElement = [...elements, ...(context.pickedElement ? [context.pickedElement] : []), ...audited];
  const hide = (el) => {
    el.text = REDACTED;
    for (const key of ['props', 'attributes']) if (el[key] !== undefined) el[key] = REDACTED;
  };

  const { viewport } = context;
  const shown = context.region ?? (viewport && { x: 0, y: 0, width: viewport.width, height: viewport.height });
  if (!matchesPage || !viewport || !(shown.width > 0 && shown.height > 0) || !(imageWidth > 0 && imageHeight > 0)) {
    everyElement.forEach(hide);
    for (const el of audited) el.selectorSteps = null;
    for (const key of ['replay', 'flow']) if (context[key] !== undefined) omitted.push(key);
    for (const key of ['focused', 'actions', 'title', 'replay', 'flow']) delete context[key];
    omitted.push('actions', 'title');
  } else {
    const [kx, ky] = [shown.width / imageWidth, shown.height / imageHeight];
    const areas = rects.map(([x, y, w, hgt]) => [shown.x + x * kx, shown.y + y * ky, w * kx, hgt * ky]);
    const isCovered = (box) => Array.isArray(box) && areas.some(([x, y, w, hgt]) => box[0] < x + w && box[0] + box[2] > x && box[1] < y + hgt && box[1] + box[3] > y);

    const texts = [];
    const isGone = (el) => audited.includes(el) && !Array.isArray(el.box); // so it cannot be shown to lie elsewhere
    for (const el of everyElement) {
      if (!isCovered(el.box) && !isGone(el)) continue;
      texts.push(el.text, ...LABEL_ATTRIBUTES.map((name) => el.attributes?.[name]));
      hide(el);
    }
    if (!focusedBox) delete context.focused;
    else if (context.focused && isCovered(focusedBox)) {
      texts.push(QUOTED_LABEL.exec(context.focused)?.[1]);
      context.focused = REDACTED;
    }

    const matcher = textMatcher(texts.filter((s) => typeof s === 'string'));
    const scrub = (s) => (matcher ? s.replace(matcher, REDACTED) : s);
    const scrubDeep = (v) => {
      if (typeof v === 'string') return scrub(v);
      if (Array.isArray(v)) return v.map(scrubDeep);
      return v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, inner]) => [k, scrubDeep(inner)])) : v;
    };
    // Only a whole id or attribute value: anything else in a selector is structure.
    const scrubSelector = (s) => s
      .replace(/="((?:[^"\\]|\\.)*)"/g, (all, value) => (scrub(value) === REDACTED ? `="${REDACTED}"` : all))
      .replace(/#((?:[\w-]|[^\x00-\x7f]|\\.)+)/g, (all, id) => (scrub(id.replace(/\\(.)/g, '$1')) === REDACTED ? `#${REDACTED}` : all));
    const scrubFields = (item, fields) => {
      for (const key of fields) if (typeof item?.[key] === 'string') item[key] = scrub(item[key]);
    };

    if (typeof context.focused === 'string' && context.focused !== REDACTED) context.focused = scrub(context.focused);
    const scrubAction = (action) => {
      if (typeof action.target !== 'string') return;
      // The label can join the texts of several elements, so it goes whatever it says. Going to a page has a URL instead.
      action.target = action.type === 'navigate' ? scrub(action.target) : scrubSelector(action.target.replace(QUOTED_LABEL, ''));
    };
    const scrubRequest = (x) => {
      scrubFields(x, ['url', 'error', 'response', 'request', 'operationName']);
      scrubFields(x?.apiError, ['message']);
    };
    const scrubTimeline = (timeline) => {
      for (const event of timeline ?? []) {
        if (event.kind === 'action') {
          scrubAction(event);
          const { locator } = event;
          if (!locator) continue;
          delete locator.name; // can join several texts, like the label
          scrubFields(locator, ['testId', 'withinTestId', 'fieldName']);
          if (Array.isArray(locator.selectorSteps)) locator.selectorSteps = locator.selectorSteps.map(scrubSelector);
        } else if (event.kind === 'network') scrubRequest(event);
        else if (event.kind === 'console') scrubFields(event, ['text']);
        else scrubFields(event, ['summary', 'detail', 'mappedDetail', 'url', 'error']);
      }
    };
    for (const action of context.actions ?? []) scrubAction(action);
    scrubFields(context, ['title', 'url']);
    for (const el of everyElement) {
      scrubFields(el, ['text', 'note']);
      for (const key of ['props', 'attributes']) if (el[key] !== undefined) el[key] = scrubDeep(el[key]);
      if (typeof el.selector === 'string') el.selector = scrubSelector(el.selector);
    }
    for (const el of audited) {
      if (Array.isArray(el.selectorSteps) && el.selectorSteps.some((step) => scrubSelector(step) !== step)) el.selectorSteps = null; // a changed step finds nothing
    }
    for (const x of context.console ?? []) scrubFields(x, ['text']);
    for (const x of context.network ?? []) scrubRequest(x);
    for (const x of context.triageProblems ?? []) scrubFields(x, ['summary', 'detail', 'mappedDetail', 'url', 'error', 'operationName']);
    scrubFields(context.replay, ['startUrl', 'endUrl']);
    scrubTimeline(context.replay?.timeline);
    scrubFields(context.flow, ['startUrl', 'endUrl']);
    for (const frame of context.flow?.keyframes ?? []) scrubFields(frame, ['url', 'label']);
    scrubTimeline(context.flow?.timeline);
  }
  context.redaction = { regions: rects.length, contextScrubbed: true, omitted };
  return context;
}

// The context of a draft with its drawings: always made from the original, so that a redaction taken back brings its data
// back. Without the size of the image nothing can be placed on the page, and scrubRedactedContext() then takes out every text.
export function buildRedactedContext(baseContext, { annotations = [], imageSize = null, matchesPage = false, focusedBox = null } = {}) {
  const areas = annotations
    .filter((s) => s.tool === 'redact')
    .map(({ points: [[x1, y1], [x2, y2]] }) => [Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1)]);
  const context = areas.length
    ? scrubRedactedContext(baseContext, areas, { imageWidth: imageSize?.width ?? 0, imageHeight: imageSize?.height ?? 0, matchesPage, focusedBox })
    : structuredClone(baseContext ?? {});
  if (annotations.length) {
    const tools = {};
    for (const { tool } of annotations) tools[tool] = (tools[tool] ?? 0) + 1;
    const callouts = annotations.filter((s) => s.tool === 'callout').map(({ label }, i) => ({ number: i + 1, label: label.trim() }));
    context.annotations = { count: annotations.length, tools, ...(callouts.length && { callouts }) };
  }
  return context;
}
