// Runs the project's own checks (type check, tests, linter) on what a turn changed. Only commands from the project's
// configuration, one at a time, and what they print loses its secrets before it goes anywhere.
import { spawn } from 'node:child_process';
import { NESTED_VARS, SECRET_VARS } from './acp.js';
import { collectEnvSecretValues, redactLogText, stripAnsi } from './log-redact.js';
import { groupGone, signalGroup } from './process-group.js';

export const MAX_CHECK_OUTPUT_CHARS = 8000;
export const MAX_CHECK_RAW_BYTES = 64 * 1024;
export const MAX_CANCEL_WAIT_MS = 3000;
const HEAD_BYTES = 16 * 1024;
const MAX_LINE_BYTES = 16 * 1024;
const KILL_AFTER_MS = 2000;
const DRAIN_MS = 100; // for output still in the pipes when the process has ended
const MAX_SUMMARY_CHARS = 200;

const isWindows = process.platform === 'win32';
const liveChecks = new Set(); // functions that kill a check at once
process.on('exit', () => liveChecks.forEach((killNow) => killNow()));

// ---------- output ----------
// Keeps the first and the last lines. Only whole lines are ever dropped, so that no secret is cut in two, and the two streams
// are put together by line for the same reason.
export function createOutputBuffer(maxBytes = MAX_CHECK_RAW_BYTES) {
  const head = [];
  const tail = [];
  let headBytes = 0;
  let headFull = false;
  let tailBytes = 0;
  let trimmed = false;
  const add = (line) => {
    const bytes = Buffer.byteLength(line, 'utf8') + 1;
    if (!headFull && headBytes + bytes <= HEAD_BYTES) {
      head.push(line);
      headBytes += bytes;
      return;
    }
    headFull = true;
    tail.push({ line, bytes });
    tailBytes += bytes;
    while (headBytes + tailBytes > maxBytes) {
      tailBytes -= tail.shift().bytes;
      trimmed = true;
    }
  };
  function stream() {
    let partial = '';
    let overlong = false;
    const end = () => {
      if (overlong) add('[overlong line omitted]');
      else if (partial) add(partial);
      partial = '';
      overlong = false;
    };
    return {
      push(chunk) {
        const parts = chunk.split('\n');
        parts.forEach((part, i) => {
          if (!overlong) partial += part;
          if (Buffer.byteLength(partial, 'utf8') > MAX_LINE_BYTES) {
            overlong = true;
            partial = '';
          }
          if (i === parts.length - 1) return;
          if (partial || overlong) end();
          else add('');
        });
      },
      end,
    };
  }
  return { stream, text: () => [...head, ...(trimmed ? ['… [buffer trimmed] …'] : []), ...tail.map((x) => x.line)].join('\n') };
}

export function sanitizeCheckOutput(raw, { sourceResolver = null, extraSecretValues = [], maxChars = MAX_CHECK_OUTPUT_CHARS } = {}) {
  let text = redactLogText(stripAnsi(String(raw ?? '')).replace(/\r\n/g, '\n'), { extraSecretValues });
  text = (sourceResolver?.sanitizeText(text) ?? text).trim();
  if (text.length <= maxChars) return text;
  const marker = '\n… [output truncated] …\n';
  const room = maxChars - marker.length;
  const start = text.slice(0, Math.floor(room * 0.25));
  const end = text.slice(-Math.floor(room * 0.75));
  const lastBreak = start.lastIndexOf('\n');
  const firstBreak = end.indexOf('\n');
  return `${lastBreak > 0 ? start.slice(0, lastBreak) : start}${marker}${firstBreak >= 0 && firstBreak < end.length - 1 ? end.slice(firstBreak + 1) : end}`;
}

// The line that says most: the first that speaks of an error, or else the last one.
function summaryOf(output) {
  const lines = output.split('\n').map((l) => l.trim()).filter(Boolean);
  const said = lines.find((l) => /\b(?:error|failed|failure|exception)\b|^[✕✖×]/i.test(l)) ?? lines.at(-1) ?? '';
  return said.slice(0, MAX_SUMMARY_CHARS);
}

// ---------- one process ----------
// Returns { done, stop, abandon }. `done` gives { code, signal, error, output, secrets } and never waits for a process that the
// check has left behind.
function spawnCheck(spec, cwd) {
  const env = { ...process.env };
  for (const k of [...NESTED_VARS, ...SECRET_VARS]) delete env[k];
  Object.assign(env, { FORCE_COLOR: '0', NO_COLOR: '1', CI: 'true' }, spec.env);
  const secrets = collectEnvSecretValues(env);
  const buffer = createOutputBuffer();
  const proc = spawn(spec.command, spec.args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: !isWindows, windowsHide: true, shell: isWindows });

  const killNow = () => signalGroup(proc, 'SIGKILL');
  liveChecks.add(killNow);

  let stopping = false;
  let finish;
  const done = new Promise((resolve) => (finish = resolve));
  let finished = false;
  const settle = (result) => {
    if (finished) return;
    finished = true;
    clearTimeout(killTimer);
    liveChecks.delete(killNow);
    proc.stdout?.destroy();
    proc.stderr?.destroy();
    streams.forEach((s) => s.end());
    finish({ code: null, signal: null, error: null, ...result, output: buffer.text(), secrets });
  };
  let killTimer = null;

  const streams = [];
  const ended = [proc.stdout, proc.stderr].filter(Boolean).map((pipe) => {
    const s = buffer.stream();
    streams.push(s);
    pipe.setEncoding('utf8').on('data', s.push);
    pipe.on('error', () => {});
    return new Promise((resolve) => pipe.once('close', resolve).once('end', resolve));
  });

  proc.once('error', (error) => settle({ error }));
  proc.once('exit', async (code, signal) => {
    let timer;
    await Promise.race([Promise.all(ended), new Promise((r) => (timer = setTimeout(r, DRAIN_MS)))]);
    clearTimeout(timer);
    // What it started in its own group ends with it. When stopped, the group must be gone before anything else touches the files.
    if (!isWindows && signalGroup(proc, 'SIGTERM') && stopping) await groupGone(proc, () => finished);
    settle({ code, signal });
  });

  return {
    done,
    stop() {
      if (stopping || finished) return;
      stopping = true;
      signalGroup(proc, 'SIGTERM');
      killTimer = setTimeout(killNow, KILL_AFTER_MS);
    },
    abandon() {
      killNow();
      settle({ signal: 'SIGKILL' });
    },
  };
}

// ---------- a run ----------
const NOT_STARTED = { ENOENT: 'is not installed or not on PATH', EACCES: 'may not be executed' };

export function createCheckRunner({ cwd, checks = {}, sourceResolver = null }) {
  let run = null; // { chatId, itemId, results, status, cancelled, current, done }
  const snapshotOf = ({ status, results }) => ({ status, results: results.map((r) => ({ ...r })) });

  async function runOne(active, id) {
    const spec = checks[id];
    const startedAt = Date.now();
    const seconds = Math.round(spec.timeoutMs / 1000);
    let timedOut = false;
    let result;
    try {
      active.current = spawnCheck(spec, cwd);
      const timer = setTimeout(() => {
        timedOut = true;
        active.current?.stop();
      }, spec.timeoutMs);
      result = await active.current.done;
      clearTimeout(timer);
    } catch (error) {
      result = { code: null, error, output: '', secrets: [] }; // spawn() itself throws on some errors
    }
    active.current = null;
    const clean = (text) => sanitizeCheckOutput(text, { sourceResolver, extraSecretValues: result.secrets });
    const output = clean(result.output);
    const base = { exitCode: result.code ?? null, durationMs: Date.now() - startedAt };
    if (active.cancelled) return { ...base, status: 'cancelled', summary: '' };
    if (result.error) return { ...base, status: 'error', summary: clean(`"${spec.command}" ${NOT_STARTED[result.error.code] ?? `could not be started: ${result.error.message}`}`).slice(0, MAX_SUMMARY_CHARS) };
    if (timedOut) return { ...base, status: 'timeout', summary: `Timed out after ${seconds} s`, output };
    if (result.code === 0) return { ...base, status: 'passed', summary: '' };
    const ending = result.code === null ? `Ended by ${result.signal}` : `Exit code ${result.code}`;
    return { ...base, status: 'failed', summary: summaryOf(output) || ending, output };
  }

  async function runAll(active, onUpdate) {
    const tell = () => {
      try {
        onUpdate?.(snapshotOf(active));
      } catch {
        // Whoever listens must not stop the run.
      }
    };
    const change = (i, fields) => (active.results[i] = { ...active.results[i], ...fields });
    tell();
    for (const [i, { id }] of active.results.entries()) {
      if (active.cancelled) {
        change(i, { status: 'cancelled' });
        continue;
      }
      change(i, { status: 'running' });
      tell();
      change(i, await runOne(active, id));
      if (i < active.results.length - 1 && !active.cancelled) tell();
    }
    active.status = active.cancelled ? 'cancelled' : active.results.every((r) => r.status === 'passed') ? 'passed' : 'failed';
    run = null; // before the last update, so that whoever hears it can start the next run
    tell();
  }

  // Throws when it cannot start. Without `checkIds`, runs every check.
  function start({ chatId, itemId, checkIds, onUpdate }) {
    if (run) throw new Error(run.itemId === itemId ? 'The checks are already running.' : 'Checks are already running on another card. Wait for them, or cancel them first.');
    const all = Object.keys(checks);
    if (!all.length) throw new Error('No checks are set up for this project.');
    if (checkIds !== undefined && (!Array.isArray(checkIds) || !checkIds.length)) throw new Error('No checks were chosen.');
    const ids = [...new Set(checkIds ?? all)];
    if (!ids.every((id) => typeof id === 'string' && Object.hasOwn(checks, id))) throw new Error('That check is not set up for this project.');
    const results = ids.map((id) => ({ id, label: checks[id].label ?? id, status: 'pending', exitCode: null, durationMs: null, summary: '' }));
    run = { chatId, itemId, results, status: 'running', cancelled: false, current: null, done: null };
    run.done = runAll(run, onUpdate);
  }

  function stop(isWanted = () => true) {
    if (!run || !isWanted(run)) return false;
    run.cancelled = true;
    run.current?.stop();
    return true;
  }

  // Resolves once nothing of a check runs any more, or after `maxWaitMs` with what is left of it killed.
  async function cancelAllAndWait(maxWaitMs = MAX_CANCEL_WAIT_MS) {
    const active = run;
    if (!stop()) return;
    const timer = setTimeout(() => active.current?.abandon(), maxWaitMs);
    await active.done;
    clearTimeout(timer);
  }

  return {
    start,
    cancel: (itemId) => stop((r) => r.itemId === itemId),
    cancelChat: (chatId) => stop((r) => r.chatId === chatId),
    cancelAll: () => stop(),
    cancelAllAndWait,
    // The run under way, for a page that joins in the middle of it.
    active: () => run && { chatId: run.chatId, itemId: run.itemId, checks: snapshotOf(run) },
  };
}
