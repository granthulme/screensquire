// Where the hubs of a project are listening: `.screensquire/hub.json`. Only a hint, as anyone who can write to the project can
// write it. A hub found there proves with an HMAC that it has the user's token before it is given that token.
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dataDir, verifySafeSubdir } from './captures.js';
import { projectFingerprint } from './config.js';
import { isLoopbackUrl } from './mcp-stdio.js';
import { classifyTlsError } from './mcp.js';

export const HUB_REGISTRY_FILE = 'hub.json';
export const HUB_LOCK_FILE = 'hub.json.lock';
export const MAX_REGISTRY_ENTRIES = 8;
export const VALID_MODES = new Set(['standalone', 'vite', 'next', 'proxy']);
export const LOCK_STALE_MS = 5000;
export const LOCK_MAX_WAIT_MS = 250;
const LOCK_STEP_MS = 10;
const RETRY_DELAYS_MS = [150, 400, 900];

const liveRegistryIds = new Set(); // the hubs of this process that are still open

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

const readLock = (lockPath) => {
  try {
    const st = lstatSync(lockPath);
    let held = null;
    try {
      held = st.isFile() ? JSON.parse(readFileSync(lockPath, 'utf8')) : null;
    } catch {
      // being written, or damaged
    }
    return { mtimeMs: st.mtimeMs, owner: held?.owner ?? null, pid: held?.pid ?? null };
  } catch {
    return null; // gone
  }
};

// A lock nobody can read is held until it is old: its owner may be about to write it.
const isAbandoned = (lock) => Date.now() - lock.mtimeMs > LOCK_STALE_MS || (Number.isInteger(lock.pid) && !isProcessAlive(lock.pid));

export function withRegistryLock(dir, fn) {
  const lockPath = path.join(dir, HUB_LOCK_FILE);
  const owner = randomUUID();
  const deadline = Date.now() + LOCK_MAX_WAIT_MS;
  for (;;) {
    try {
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, owner, at: Date.now() }), { flag: 'wx', mode: 0o600 });
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    const lock = readLock(lockPath);
    if (lock && isAbandoned(lock)) {
      const again = readLock(lockPath); // someone else may have replaced it by now
      if (again && again.owner === lock.owner && again.mtimeMs === lock.mtimeMs) rmSync(lockPath, { force: true });
    }
    if (Date.now() >= deadline) return { acquired: false };
    pause(LOCK_STEP_MS);
  }
  try {
    return { acquired: true, value: fn() };
  } finally {
    if (readLock(lockPath)?.owner === owner) rmSync(lockPath, { force: true });
  }
}

const currentBootAt = (now) => now - os.uptime() * 1000;

export function isEntryAlive(entry, { now = Date.now(), bootAt = currentBootAt(now) } = {}) {
  if (!entry || typeof entry !== 'object') return false;
  const { startedAt, pid, instanceId } = entry;
  if (typeof startedAt !== 'number' || !Number.isFinite(startedAt) || startedAt < bootAt - 5000) return false; // uptime() is rounded
  if (!isProcessAlive(pid)) return false;
  return pid !== process.pid || liveRegistryIds.has(instanceId);
}

function readEntries(dir) {
  const file = path.join(dir, HUB_REGISTRY_FILE);
  try {
    if (!lstatSync(file).isFile()) return [];
    const { entries } = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(entries) ? entries : [];
  } catch {
    return [];
  }
}

function writeEntries(dir, entries) {
  const file = path.join(dir, HUB_REGISTRY_FILE);
  if (!entries.length) return rmSync(file, { force: true });
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify({ version: 1, entries }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temp, file); // replaces a symlink, never follows it
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
}

const normalizeUrl = (raw) => {
  const u = new URL(raw);
  return u.origin + u.pathname.replace(/\/+$/, '');
};

// Never throws: a hub that cannot be found by others still works.
export function registerHub(cwd, { instanceId = randomUUID(), url, mode = 'standalone' } = {}) {
  const none = { instanceId: null, url: null, unregister() {} };
  let timer = null;
  try {
    if (!isLoopbackUrl(url) || !VALID_MODES.has(mode) || !verifySafeSubdir(cwd).safe) return none;
    const normalized = normalizeUrl(url);
    const dir = dataDir(cwd);
    const entry = { instanceId, url: normalized, mode, pid: process.pid, startedAt: Date.now() };
    const attempt = () => withRegistryLock(dir, () => {
      const others = readEntries(dir).filter((e) => isEntryAlive(e) && e.instanceId !== instanceId && e.url !== normalized);
      writeEntries(dir, [entry, ...others].slice(0, MAX_REGISTRY_ENTRIES));
    }).acquired;
    const retry = (n) => {
      if (n >= RETRY_DELAYS_MS.length) return;
      timer = setTimeout(() => {
        timer = null;
        try {
          if (!attempt()) retry(n + 1);
        } catch {
          // the folder has gone, or cannot be written any more
        }
      }, RETRY_DELAYS_MS[n]);
      timer.unref();
    };
    liveRegistryIds.add(instanceId);
    if (!attempt()) retry(0); // startup does not wait for another process
    let open = true;
    return {
      instanceId,
      url: normalized,
      unregister() {
        if (!open) return;
        open = false;
        clearTimeout(timer);
        unregisterHub(cwd, instanceId);
      },
    };
  } catch {
    clearTimeout(timer);
    liveRegistryIds.delete(instanceId);
    return none;
  }
}

export function unregisterHub(cwd, instanceId) {
  if (!instanceId) return;
  liveRegistryIds.delete(instanceId);
  try {
    const { exists, safe, dir } = verifySafeSubdir(cwd);
    if (!exists || !safe) return;
    withRegistryLock(dir, () => writeEntries(dir, readEntries(dir).filter((e) => isEntryAlive(e) && e.instanceId !== instanceId)));
  } catch {
    // its entry is ignored once this process has ended
  }
}

export function readHubHints(cwd, { now = Date.now(), bootAt = currentBootAt(now) } = {}) {
  try {
    const { exists, safe, dir } = verifySafeSubdir(cwd);
    if (!exists || !safe) return [];
    return readEntries(dir)
      .filter((e) => isEntryAlive(e, { now, bootAt }) && isLoopbackUrl(e.url) && VALID_MODES.has(e.mode))
      .slice(0, MAX_REGISTRY_ENTRIES);
  } catch {
    return [];
  }
}

// Whether the hub at that address has the user's token and serves this project. The token itself is never sent, as anything
// could be listening there.
export async function verifyHub(candidateUrl, { token, fingerprint, fetchImpl = fetch, timeoutMs = 1500 } = {}) {
  if (!isLoopbackUrl(candidateUrl) || !token || !fingerprint) return { ok: false, reason: 'invalid' };
  const base = String(candidateUrl).replace(/\/+$/, '');
  const nonce = randomBytes(16).toString('hex');
  let res;
  try {
    res = await fetchImpl(`${base}/api/identify?nonce=${nonce}`, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const tls = classifyTlsError(err);
    return tls.isTls ? { ok: false, reason: 'tls', code: tls.code, tlsMessage: tls.message } : { ok: false, reason: 'unreachable' };
  }
  try {
    if (res.status !== 200) {
      await res.body?.cancel();
      return { ok: false, reason: 'mismatch' };
    }
    const data = await res.json();
    if (data?.service !== 'screensquire' || !/^[0-9a-f]{64}$/i.test(data?.proof ?? '')) return { ok: false, reason: 'mismatch' };
    const expected = createHmac('sha256', token).update(`${nonce}:${fingerprint}`).digest();
    return timingSafeEqual(Buffer.from(data.proof, 'hex'), expected) ? { ok: true, url: base } : { ok: false, reason: 'mismatch' };
  } catch {
    return { ok: false, reason: 'mismatch' };
  }
}

export async function discoverHubs(cwd, { token, primaryUrl = null, fallbackUrl = null, modes = null, fetchImpl = fetch, timeoutMs = 1500, stopAfterFirst = false } = {}) {
  const fingerprint = projectFingerprint(cwd);
  const candidates = new Map();
  const add = (url, mode, source) => {
    if (!isLoopbackUrl(url)) return;
    const normalized = normalizeUrl(url);
    if (!candidates.has(normalized)) candidates.set(normalized, { url: normalized, mode, source });
  };
  add(primaryUrl, null, 'explicit');
  for (const e of readHubHints(cwd)) if (!modes || modes.includes(e.mode)) add(e.url, e.mode, 'registry');
  add(fallbackUrl, null, 'fallback');

  const hubs = [];
  let tlsError = null;
  for (const candidate of candidates.values()) {
    const res = await verifyHub(candidate.url, { token, fingerprint, fetchImpl, timeoutMs });
    if (res.ok) {
      hubs.push(candidate);
      if (stopAfterFirst) break;
    } else if (res.reason === 'tls') tlsError ??= { code: res.code, message: res.tlsMessage };
  }
  return { hubs, tlsError };
}

export async function discoverHub(cwd, opts = {}) {
  const { hubs, tlsError } = await discoverHubs(cwd, { ...opts, stopAfterFirst: true });
  return { hub: hubs[0] ?? null, tlsError };
}
