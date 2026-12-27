// Pure unified-diff hunk parser and safe inline hunk editor.
// Shared between Node (src/git.js) and the browser widget (widget/widget.js).

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function normalizeLine(text, isFirstFileLine = false) {
  let s = text.endsWith('\r') ? text.slice(0, -1) : text;
  if (isFirstFileLine && s.startsWith('\uFEFF')) s = s.slice(1);
  return s;
}

export function encodeLines(lines) {
  if (!lines.length) return '';
  if (lines.every((l) => l === '')) return '\n'.repeat(lines.length);
  return lines.join('\n');
}

export function decodeLines(text) {
  const norm = String(text ?? '').replace(/\r\n/g, '\n');
  if (norm === '') return [];
  if (/^\n+$/.test(norm)) return Array(norm.length).fill('');
  return norm.split('\n');
}

export function parseHunks(unifiedPatch) {
  if (!unifiedPatch) return [];
  const raw = unifiedPatch.split('\n');
  // Drop trailing empty element from final newline.
  if (raw.length && raw.at(-1) === '') raw.pop();
  const hunks = [];
  let cur = null;
  let lastKind = null;
  for (const line of raw) {
    const m = HUNK_RE.exec(line);
    if (m) {
      cur = {
        header: line.endsWith('\r') ? line.slice(0, -1) : line,
        oldStart: Number(m[1]),
        oldCount: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]),
        newCount: m[4] === undefined ? 1 : Number(m[4]),
        lines: [],
        noNewlineOld: false,
        noNewlineNew: false,
      };
      hunks.push(cur);
      lastKind = null;
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('\\ ')) {
      if (lastKind === '-') cur.noNewlineOld = true;
      else if (lastKind === '+') cur.noNewlineNew = true;
      else if (lastKind === ' ') {
        cur.noNewlineOld = true;
        cur.noNewlineNew = true;
      }
      continue;
    }
    const kind = line[0];
    if (kind === ' ' || kind === '+' || kind === '-') {
      const body = line.slice(1);
      cur.lines.push({ kind, text: body.endsWith('\r') ? body.slice(0, -1) : body });
      lastKind = kind;
    }
  }
  return hunks;
}

function expectedNewLines(hunk) {
  const out = [];
  for (const l of hunk.lines) {
    if (l.kind === '-') continue;
    out.push(normalizeLine(l.text, hunk.newStart === 1 && out.length === 0));
  }
  return out;
}

export function hunkNewSideText(hunk) {
  return encodeLines(expectedNewLines(hunk));
}

function splitFileText(fileText) {
  const hasBom = fileText.startsWith('\uFEFF');
  const body = hasBom ? fileText.slice(1) : fileText;
  if (body === '') {
    return { hasBom, hasFinalNewline: false, rawLines: [], eols: [], dominantEol: '\n' };
  }
  const rawLines = [];
  const eols = [];
  let crlf = 0;
  let lf = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\n') {
      const isCr = i > start && body[i - 1] === '\r';
      rawLines.push(body.slice(start, isCr ? i - 1 : i));
      eols.push(isCr ? '\r\n' : '\n');
      if (isCr) crlf++;
      else lf++;
      start = i + 1;
    }
  }
  const hasFinalNewline = start === body.length;
  if (!hasFinalNewline) {
    const rest = body.slice(start);
    rawLines.push(rest.endsWith('\r') ? rest.slice(0, -1) : rest);
    eols.push('');
  }
  const dominantEol = crlf > lf ? '\r\n' : '\n';
  return { hasBom, hasFinalNewline, rawLines, eols, dominantEol };
}

function pickEol(eols, startIdx, count, fallback) {
  let crlf = 0;
  let lf = 0;
  const end = Math.min(eols.length, startIdx + count);
  for (let i = Math.max(0, startIdx); i < end; i++) {
    if (eols[i] === '\r\n') crlf++;
    else if (eols[i] === '\n') lf++;
  }
  if (crlf === 0 && lf === 0) return fallback;
  return crlf >= lf ? '\r\n' : '\n';
}

export function extractHunkForEdit(fileText, hunk) {
  const parsed = splitFileText(fileText);
  const expected = expectedNewLines(hunk);
  const startIdx = hunk.newCount === 0 ? hunk.newStart : hunk.newStart - 1;
  if (startIdx < 0 || startIdx + expected.length > parsed.rawLines.length) {
    return { ok: false, reason: 'changed' };
  }
  for (let i = 0; i < expected.length; i++) {
    if (parsed.rawLines[startIdx + i] !== expected[i]) {
      return { ok: false, reason: 'changed' };
    }
  }
  const eol = pickEol(parsed.eols, startIdx, expected.length, parsed.dominantEol);
  return {
    ok: true,
    text: encodeLines(expected),
    meta: {
      startIdx,
      count: expected.length,
      eol,
      hasBom: parsed.hasBom,
      hasFinalNewline: parsed.hasFinalNewline,
      wasEmpty: parsed.rawLines.length === 0,
    },
  };
}

export function applyHunkEdit(fileText, hunk, editedText) {
  const check = extractHunkForEdit(fileText, hunk);
  if (!check.ok) return check;
  const parsed = splitFileText(fileText);
  const { startIdx, count, eol, hasBom, hasFinalNewline, wasEmpty } = check.meta;
  const replacement = decodeLines(editedText);

  const beforeLines = parsed.rawLines.slice(0, startIdx);
  const beforeEols = parsed.eols.slice(0, startIdx);
  const afterLines = parsed.rawLines.slice(startIdx + count);
  const afterEols = parsed.eols.slice(startIdx + count);

  const outLines = [...beforeLines, ...replacement, ...afterLines];
  if (!outLines.length) {
    return { ok: true, content: '' };
  }

  const outEols = [
    ...beforeEols.map((e) => e || eol),
    ...replacement.map(() => eol),
    ...afterEols,
  ];
  const keepFinalNewline = wasEmpty ? !hunk.noNewlineNew : hasFinalNewline;
  outEols[outEols.length - 1] = keepFinalNewline ? (outEols[outEols.length - 1] || eol) : '';

  let content = hasBom ? '\uFEFF' : '';
  for (let i = 0; i < outLines.length; i++) {
    content += outLines[i] + outEols[i];
  }
  return { ok: true, content };
}
