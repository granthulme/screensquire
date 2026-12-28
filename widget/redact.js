// Shared by the widget (before anything leaves the page) and the hub (for state pushed by native apps).
export const SECRET_KEY = /pass(word|wd|phrase)?$|secret|token|jwt|api[-_]?key|private[-_]?key|authorization|cookie|credential|session[-_]?id|^sid$|csrf|xsrf|otp|cvv|cvc|card[-_]?number|^ssn$/i;
const SECRET_VALUE = /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*|\b(?:sk|pk|rk|whsec|ghp|gho|ghs|github_pat|xox[abpsr]|AKIA|AIza)[-_]?[A-Za-z0-9_-]{16,}|\bBearer\s+[\w.~+/-]{8,}=*/g;
export const REDACTED = '[redacted]';

export function redactText(text) {
  return text
    .replace(SECRET_VALUE, REDACTED)
    .replace(/([?&#;]|^)([\w.-]+)=([^&#;\s]+)/g, (all, sep, key) => (SECRET_KEY.test(key) ? `${sep}${key}=${REDACTED}` : all));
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
