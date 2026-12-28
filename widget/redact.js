// Shared by the widget (before anything leaves the page) and the hub (for state pushed by native apps).
export const SECRET_KEY = /pass(word|wd|phrase)?$|secret|token|jwt|api[-_]?key|private[-_]?key|authorization|cookie|credential|session[-_]?id|^sid$|csrf|xsrf|otp|cvv|cvc|card[-_]?number|^ssn$/i;
const SECRET_VALUE = /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*|\b(?:sk|pk|rk|whsec|ghp|gho|ghs|github_pat|xox[abpsr]|AKIA|AIza)[-_]?[A-Za-z0-9_-]{16,}|\bBearer\s+[\w.~+/-]{8,}=*/g;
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
