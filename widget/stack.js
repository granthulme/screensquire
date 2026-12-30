// Reads stack traces of Chromium, Firefox, Safari, Node and Python. Pure, and used by both the widget and the hub.
const MAX_LINE = 1000;
const PSEUDO = new Set(['<anonymous>', 'native code', '[native code]', 'eval', 'about:blank']);

const isDigit = (code) => code >= 48 && code <= 57;
// The `:<digits>` that ends at `end`, or null.
function numberBefore(text, end) {
  let i = end;
  while (i > 0 && isDigit(text.charCodeAt(i - 1))) i--;
  return i < end && text[i - 1] === ':' ? { value: Number(text.slice(i, end)), start: i - 1 } : null;
}
const positive = (n) => Number.isSafeInteger(n) && n > 0;

// `<file>:<line>[:<column>]`, read from the right, so that colons in the file itself do no harm.
export function parseLocationToken(token) {
  if (typeof token !== 'string' || !token || token.length > MAX_LINE) return null;
  const last = numberBefore(token, token.length);
  if (!last) return null;
  const before = numberBefore(token, last.start);
  const file = token.slice(0, (before ?? last).start).trim();
  const line = (before ?? last).value;
  if (!file || !positive(line) || PSEUDO.has(file) || file.startsWith('eval at ') || file.endsWith('<anonymous>')) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*$/i.test(file)) return null; // the number was a port
  return { file, line, column: before && positive(last.value) ? last.value : null };
}

// Prose can end in `:<number>` too. A location only holds spaces when it is clearly a path or URL.
const isLocation = (text) => !/\s/.test(text) || /^(?:[a-z][a-z0-9+.-]*:)?[\\/]/i.test(text);
const parseBare = (text) => (isLocation(text) ? parseLocationToken(text) : null);

// `File "app/main.py", line 3, in main`, as in a Python traceback. `<string>` and `<frozen ...>` are no files.
const PYTHON_FRAME = /^File "([^"<][^"]*)", line (\d+)(?:, in (.+))?$/;

// Leaves out what differs between two occurrences of the same problem.
export function normalizeText(s, max = 140) {
  const line = String(s ?? '').split('\n').find((l) => l.trim()) ?? '';
  return line
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, '<ts>')
    .replace(/\b(?:0x)?[0-9a-f]{8,}\b/gi, '<hex>')
    .replace(/\b\d{4,}\b/g, '<n>')
    .slice(0, max);
}

// The path of a request, the same whether the page or the server names it. `base` is the page's address.
export function normalizedPathname(url, base) {
  const raw = String(url ?? '');
  for (const at of [base, 'http://x/']) if (at && URL.canParse(raw, at)) return normalizeText(new URL(raw, at).pathname);
  return normalizeText(raw.split(/[?#]/)[0]);
}

export function parseStackLine(rawLine) {
  if (typeof rawLine !== 'string' || rawLine.length > MAX_LINE) return null; // cut, its line number could be wrong
  const indent = rawLine.slice(0, rawLine.length - rawLine.trimStart().length);
  const trimmed = rawLine.trim();
  const python = PYTHON_FRAME.exec(trimmed);
  if (python) return positive(Number(python[2])) ? { fn: python[3] ?? '', file: python[1], line: Number(python[2]), column: null, indent, lang: 'python' } : null;
  let fn = '';
  let at = null;
  if (trimmed.startsWith('at ')) {
    let rest = trimmed.slice(3).trim();
    for (const word of ['async ', 'new ']) if (rest.startsWith(word)) rest = rest.slice(word.length).trim();
    if (rest.endsWith(')')) {
      let open = rest.length - 1;
      for (let depth = 0; open >= 0; open--) {
        if (rest[open] === ')') depth++;
        else if (rest[open] === '(' && --depth === 0) break;
      }
      if (open < 0) return null;
      fn = rest.slice(0, open).trim();
      at = parseLocationToken(rest.slice(open + 1, -1));
    } else at = parseBare(rest);
  } else {
    const split = trimmed.indexOf('@');
    if (split < 0) return null;
    fn = trimmed.slice(0, split).trim();
    at = parseBare(trimmed.slice(split + 1).trim());
  }
  return at && { fn, ...at, indent };
}

export function parseStackFrames(stack, { maxLines = 40, transformFile = null } = {}) {
  if (typeof stack !== 'string' || !stack) return [];
  const frames = [];
  stack.split(/\r?\n/, maxLines).forEach((rawLine, lineIndex) => {
    const frame = parseStackLine(rawLine);
    if (!frame) return;
    const { fn, file, line, column, lang } = frame;
    frames.push({ fn, file: transformFile ? transformFile(file) : file, line, column, rawLine, lineIndex, ...(lang && { lang }) });
  });
  return frames;
}

export function formatSourceLocation(source) {
  if (!source?.file) return '';
  const { file, line, column } = source;
  return `${file}${line ? `:${line}${column ? `:${column}` : ''}` : ''}`;
}
