import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, statSync, watch, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { OFF_MCP, OFF_MCP_TOOLS } from '../widget/prefs.js';
import { toPlain } from '../widget/redact.js';
import { getInstalledAgents } from './agents.js';
import {
  CAPTURE_ID_RE,
  dataDir,
  exceedsLimits,
  listCaptureDirs,
  measureCaptures,
  parseDataUrl,
  pruneCaptures,
  pruneResult,
  verifySafeSubdir,
} from './captures.js';
import { Chat } from './chat.js';
import {
  dictationFile,
  loadConfig,
  loadToken,
  mcpFile,
  prefsFile,
  projectFingerprint,
  publicDictation,
  readPrefs,
  readUserDictation,
  readUserMcp,
  resolveEffectiveDictation,
  resolveEffectiveMcpConfig,
  tokenFile,
  urlOrigin,
  validateDictationLayer,
  validateMcpLayer,
  writePrefs,
  writeUserDictation,
  writeUserMcp,
} from './config.js';
import {
  cleanTranscript,
  DictationError,
  MAX_AUDIO_BYTES,
  MAX_CLEAN_BODY_BYTES,
  MAX_DICTATE_BODY_BYTES,
  MAX_RAW_CHARS,
  MAX_TEST_BODY_BYTES,
  testSpeechServer,
  transcribeAudio,
} from './dictation.js';
import { askForMessage, commitAndPush, GitOpError, readFileForEdit, readRepo, revertPaths, sanitizeGitError, switchBranch, writeFileEdit } from './git.js';
import { listChats } from './history.js';
import {
  DEFAULT_PROTOCOL,
  MAX_MCP_BODY_BYTES,
  MCP_CALL_BUDGET_MS,
  MCP_STEP_TIMEOUT_MS,
  SUPPORTED_PROTOCOLS,
  classifyTlsError,
  createMcpServer,
} from './mcp.js';
import { RECORDER_DETAIL_CAP, createSourceResolver, originOf } from './sourcemap.js';

const CLI_PATH = fileURLToPath(new URL('../bin/cli.js', import.meta.url));

const MAX_BYTES = 80 * 1024 * 1024;
const require = createRequire(import.meta.url);
const PACKAGE_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const PRUNE_DELAY_MS = 60_000;
const HOURLY_MS = 60 * 60_000;
const OWNER_LEASE_MS = 24 * HOURLY_MS;
const CHAT_ID = /^[0-9a-f-]{36}$/;
const FILES = {
  '/widget.js': new URL('../widget/widget.js', import.meta.url),
  '/app.js': new URL('../widget/app.js', import.meta.url),
  '/context.js': new URL('../widget/context.js', import.meta.url),
  '/capture.js': new URL('../widget/capture.js', import.meta.url),
  '/dom.js': new URL('../widget/dom.js', import.meta.url),
  '/picker.js': new URL('../widget/picker.js', import.meta.url),
  '/annotate.js': new URL('../widget/annotate.js', import.meta.url),
  '/layout.js': new URL('../widget/layout.js', import.meta.url),
  '/triage.js': new URL('../widget/triage.js', import.meta.url),
  '/verify.js': new URL('../widget/verify.js', import.meta.url),
  '/diff.js': new URL('../widget/diff.js', import.meta.url),
  '/stack.js': new URL('../widget/stack.js', import.meta.url),
  '/mcp.js': new URL('../widget/mcp.js', import.meta.url),
  '/mark.svg': new URL('../widget/mark.svg', import.meta.url),
  '/mark.jpeg': new URL('../widget/mark.jpeg', import.meta.url),
  '/prefs.js': new URL('../widget/prefs.js', import.meta.url),
  '/redact.js': new URL('../widget/redact.js', import.meta.url),
  '/modern-screenshot.js': require.resolve('modern-screenshot').replace(/index\.c?js$/, 'index.mjs'),
};
const COMPANION = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ScreenSquire</title><style>html{color-scheme:light dark}body{margin:0}</style><body><script type="module" src="widget.js" data-companion></script></body></html>`;

export const hostname = (host) => {
  try {
    return new URL(`http://${host}`).hostname;
  } catch {
    return '';
  }
};
export const isLoopback = (name) => name === 'localhost' || name.endsWith('.localhost') || name === '127.0.0.1' || name === '[::1]';

export function formatHostForUrl(addr) {
  if (!addr || typeof addr === 'string') return '127.0.0.1';
  const raw = String(addr.address ?? '');
  if (addr.family === 'IPv6' || raw.includes(':')) {
    if (raw === '::' || raw === '::1') return '[::1]';
    return raw.startsWith('[') ? raw : `[${raw}]`;
  }
  return raw === '0.0.0.0' || !raw ? '127.0.0.1' : raw;
}

const liveHubInstances = new Set(); // hubs running in this process

// Whether the hub that deleted a chat still runs, so the delete can still be undone there.
// The time checks come first: after a crash or reboot another program can have the same process ID.
function isOwnerAlive(record, { now = Date.now(), bootAt = now - os.uptime() * 1000 } = {}) {
  const ts = record.refreshedAt ?? record.deletedAt;
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts < bootAt || now - ts > OWNER_LEASE_MS) return false;
  if (record.ownerPid === process.pid) return liveHubInstances.has(record.instanceId);
  if (!Number.isInteger(record.ownerPid) || record.ownerPid <= 0) return false;
  try {
    process.kill(record.ownerPid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

const validCaptureIds = (ids) => (Array.isArray(ids) ? ids.filter((id) => typeof id === 'string' && CAPTURE_ID_RE.test(id)) : []);
const captureIdsOf = (items) => (Array.isArray(items) ? items.flatMap((it) => (it?.type === 'user' ? validCaptureIds(it.captureIds) : [])) : []);

// Returns { handle, upgrade, close, snapshotViteModules } so it can run alone or inside another dev server under `base`.
export function createHub(options = {}) {
  const config = options.config ?? loadConfig(options.cwd ?? process.cwd());
  const token = options.token ?? loadToken();
  const base = options.base ?? '';
  const prefsAt = options.prefsFile ?? prefsFile(); // read each time: hubs of other projects write it too
  const dictationAt = options.dictationFile ?? dictationFile();
  const mcpAt = options.mcpFile ?? (options.prefsFile ? path.join(path.dirname(options.prefsFile), 'mcp.json') : mcpFile());
  const mcpReconnectGraceMs = options.mcpReconnectGraceMs ?? 5000;
  const mcpCallBudgetMs = options.mcpCallBudgetMs ?? MCP_CALL_BUDGET_MS;
  const getHubUrl = options.getHubUrl ?? (() => null);
  const mcpEndpointUrl = () => {
    const u = getHubUrl();
    return u ? `${String(u).replace(/\/+$/, '')}/mcp` : null;
  };
  const installedCache = options.installedCache ?? {}; // { ttlMs, now }: how long the list of installed agents is kept
  const getEffectiveDictation = () => resolveEffectiveDictation(config, dictationAt);
  const sourceResolver = createSourceResolver({ cwd: config.cwd, viteServer: options.viteServer ?? null, nextDistDir: options.nextDistDir ?? '.next' });
  const resolveContext = options.resolveContext ?? ((context) => sourceResolver.resolveContext(context));
  const chats = new Map();
  const deleted = new Map(); // kept in memory only, so a delete can be undone until the hub stops
  const allSockets = new Set(); // every authenticated WS (chat + presence-only)
  const chatSockets = new Set(); // ONLY sockets that have joined a chat
  const socketMeta = new Map(); // ws -> { pageId, chatId, url, title, visible, visibilityState, focused, mcp, lastActiveAt, missedPings, firstMissedAt }
  const recentlyDisconnected = new Map(); // pageId -> { pageId, chatId, url, title, visible, visibilityState, focused, lastActiveAt, disconnectedAt, timer, waiters }
  const pendingMcpCalls = new Map(); // reqId -> { ws, pageId, resolve, reject, timer }
  const pendingMcpPings = new Map(); // reqId -> { ws, resolve, reject, timer }
  const pageWriteQueues = new Map(); // pageId -> Promise
  const tabMetaWaiters = new Map(); // pageId -> Set<{ fromUrl, resolve }>
  const appStates = {}; // latest state pushed by each native app
  // Not to a capture the user has redacted: nobody checked that state for what the redaction hides.
  const attachAppStates = (captures) => {
    if (!Object.keys(appStates).length) return;
    for (const c of captures) if (c && typeof c === 'object' && !(c.context?.annotations?.tools?.redact > 0)) c.context = { ...c.context, pushedState: appStates };
  };
  const activeTurns = new Set();
  const turns = {
    start(chatId) {
      const t = { chatId, shared: activeTurns.size > 0 };
      if (activeTurns.size > 0) for (const x of activeTurns) x.shared = true;
      activeTurns.add(t);
      return t;
    },
    isShared(t) {
      return Boolean(t?.shared);
    },
    end(t) {
      activeTurns.delete(t);
    },
  };
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BYTES });
  const idle = setInterval(() => chats.forEach((c) => c.releaseIfIdle()), 60_000);
  idle.unref();

  // ---------- capture storage ----------
  const hubInstanceId = randomUUID();
  const chatCaptureCache = new Map(); // file -> { mtimeMs, size, captureIds }, so only changed chats are read again
  let closed = false;
  let pruneDebounceTimer = null;
  const quietly = (run) => {
    try {
      return run();
    } catch {
      return undefined; // cleaning up must never take the host dev server down
    }
  };

  // A deleted chat's captures are noted on disk, so they are removed even if this hub never gets to close.
  function writeDeletedRecord(chatId, record) {
    if (!CHAT_ID.test(chatId) || !verifySafeSubdir(config.cwd, 'deleted').safe) return;
    const file = path.join(dataDir(config.cwd, 'deleted'), `${chatId}.json`);
    const temp = `${file}.${randomUUID()}.tmp`; // renamed into place, so another hub never reads half a record
    try {
      writeFileSync(temp, JSON.stringify({ ...record, chatId, captureIds: validCaptureIds(record.captureIds) }), { flag: 'wx' });
      renameSync(temp, file);
    } catch (err) {
      rmSync(temp, { force: true });
      throw err;
    }
  }
  function removeDeletedRecord(chatId) {
    const { exists, safe, dir } = verifySafeSubdir(config.cwd, 'deleted');
    if (exists && safe && CHAT_ID.test(chatId)) rmSync(path.join(dir, `${chatId}.json`), { force: true });
  }
  const ownRecord = (chat) => ({
    captureIds: captureIdsOf(chat.items),
    ownerPid: process.pid,
    instanceId: hubInstanceId,
    deletedAt: chat.deletedAt,
    refreshedAt: Date.now(),
  });
  function noteDeleted(chat) {
    const record = ownRecord(chat);
    if (record.captureIds.length) quietly(() => writeDeletedRecord(chat.id, record));
  }

  function readDeletedRecords() {
    const { exists, safe, dir } = verifySafeSubdir(config.cwd, 'deleted');
    const found = new Map();
    if (!exists || !safe) return found;
    for (const name of quietly(() => readdirSync(dir)) ?? []) {
      const chatId = name.slice(0, -'.json'.length);
      if (!name.endsWith('.json') || !CHAT_ID.test(chatId)) continue;
      quietly(() => {
        const file = path.join(dir, name);
        if (!lstatSync(file).isFile()) return;
        const record = JSON.parse(readFileSync(file, 'utf8'));
        if (record && typeof record === 'object') found.set(chatId, { chatId, captureIds: validCaptureIds(record.captureIds), record, onDisk: true });
      });
    }
    return found;
  }

  // Sorts deleted chats into those that can still be restored somewhere (protected) and those that cannot (finalized).
  // `includeOwn` is for closing, when this hub's own deleted chats can no longer be restored either.
  function collectDeletedRecords({ includeOwn = false, extraDeletedChats = [] } = {}) {
    const candidates = readDeletedRecords();
    if (includeOwn) {
      for (const chat of extraDeletedChats) {
        const record = ownRecord(chat);
        if (record.captureIds.length && !candidates.has(chat.id)) {
          candidates.set(chat.id, { chatId: chat.id, captureIds: record.captureIds, record, onDisk: false });
        }
      }
    }
    const protectedIds = new Set();
    const orphanIds = new Set();
    const finalized = [];
    for (const c of candidates.values()) {
      const own = c.record.instanceId === hubInstanceId;
      // Asked before looking for the chat's file: a live hub writes the record first and removes the file after.
      if (own ? !includeOwn : isOwnerAlive(c.record)) {
        c.captureIds.forEach((id) => protectedIds.add(id));
      } else if (existsSync(path.join(config.cwd, '.screensquire', 'chats', `${c.chatId}.json`))) {
        quietly(() => removeDeletedRecord(c.chatId)); // the chat is there after all
      } else {
        finalized.push(c);
        c.captureIds.forEach((id) => orphanIds.add(id));
      }
    }
    return { protectedIds, orphanIds, finalized };
  }

  // Drops the records that are dealt with, and keeps the others for a later try.
  function settleDeletedRecords(finalized, result) {
    for (const c of finalized) {
      quietly(() => {
        if (result.skippedReason !== null) {
          if (!c.onDisk) writeDeletedRecord(c.chatId, c.record);
          return;
        }
        const failed = c.captureIds.filter((id) => result.failedIds.includes(id));
        if (failed.length) writeDeletedRecord(c.chatId, { ...c.record, captureIds: failed });
        else removeDeletedRecord(c.chatId);
      });
    }
  }

  function savedChatCaptures() {
    const dir = path.join(config.cwd, '.screensquire', 'chats');
    const names = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.json')) : [];
    const files = new Set(names.map((name) => path.join(dir, name)));
    for (const file of chatCaptureCache.keys()) if (!files.has(file)) chatCaptureCache.delete(file);
    for (const file of files) {
      // A chat that is half-written right now keeps what was known of it.
      quietly(() => {
        const { mtimeMs, size } = statSync(file);
        const known = chatCaptureCache.get(file);
        if (known?.mtimeMs === mtimeMs && known.size === size) return;
        chatCaptureCache.set(file, { mtimeMs, size, captureIds: captureIdsOf(JSON.parse(readFileSync(file, 'utf8')).items) });
      });
    }
    return [...chatCaptureCache.values()].flatMap((c) => c.captureIds);
  }
  function captureOwners(del, { includeOwn = false } = {}) {
    const open = [...chats.values()];
    const kept = open.filter((c) => c.busy || c.clients.size > 0);
    if (!includeOwn) kept.push(...deleted.values());
    const idsOf = (list) => list.flatMap((c) => captureIdsOf(c.items));
    return {
      protectedIds: new Set([...idsOf(kept), ...del.protectedIds]),
      referencedIds: new Set([...idsOf(open), ...savedChatCaptures()]),
    };
  }

  // Removes only the captures of chats deleted for good, whatever the limits are.
  function purgeDeletedRecords({ includeOwn = false, extraDeletedChats = [] } = {}) {
    const del = collectDeletedRecords({ includeOwn, extraDeletedChats });
    if (!del.finalized.length) return;
    const noLimits = { maxCount: 0, maxBytes: 0, maxAgeDays: 0 };
    const result = pruneCaptures(config.cwd, noLimits, { ...captureOwners(del, { includeOwn }), orphanIds: del.orphanIds });
    settleDeletedRecords(del.finalized, result);
  }

  // `force` runs now instead of at the scheduled moment. It does not weaken any protection.
  function runCapturePrune({ force = false } = {}) {
    if (closed) return pruneResult();
    if (force) clearTimeout(pruneDebounceTimer);
    const listing = listCaptureDirs(config.cwd);
    if (!listing.ok) return pruneResult([], listing.skippedReason);
    const del = collectDeletedRecords({ includeOwn: false });
    if (!del.orphanIds.size && !exceedsLimits(config.captures, listing.entries)) return pruneResult(listing.entries);
    const result = pruneCaptures(config.cwd, config.captures, { ...captureOwners(del), orphanIds: del.orphanIds, graceMs: 5 * 60_000 });
    settleDeletedRecords(del.finalized, result);
    return result;
  }
  function scheduleCapturePrune() {
    if (closed) return;
    clearTimeout(pruneDebounceTimer);
    pruneDebounceTimer = setTimeout(() => quietly(runCapturePrune), PRUNE_DELAY_MS);
    pruneDebounceTimer.unref();
  }

  liveHubInstances.add(hubInstanceId);
  quietly(purgeDeletedRecords);
  scheduleCapturePrune(); // not at once, so open tabs are back in their chats before the limits apply
  const hourlyPruneTimer = setInterval(() => {
    deleted.forEach(noteDeleted); // renews the lease on chats that can still be restored
    quietly(runCapturePrune);
  }, HOURLY_MS);
  hourlyPruneTimer.unref();

  const goodToken = (given) => {
    const a = Buffer.from(String(given ?? ''));
    const b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const knownHost = (name) => isLoopback(name) || config.allowedHosts.includes(name);
  const originHost = (req) => {
    try {
      return new URL(req.headers.origin).hostname;
    } catch {
      return '';
    }
  };
  // Host stops DNS rebinding. Origin stops other websites. Native clients send no Origin and rely on the token.
  const allowed = (req) => knownHost(hostname(req.headers.host)) && (!req.headers.origin || knownHost(originHost(req)));
  // Only a page on this machine, not arriving through a proxy or tunnel, gets the token without pairing.
  const isDirectLocal = (req) =>
    ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) &&
    isLoopback(hostname(req.headers.host)) &&
    !['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'cf-connecting-ip', 'x-real-ip'].some((h) => req.headers[h]);
  const isLocalPage = (req) => isDirectLocal(req) && isLoopback(originHost(req));

  const broadcastChat = (msg) => {
    const live = [...chatSockets].filter((ws) => ws.readyState === 1);
    const data = JSON.stringify(msg);
    live.forEach((ws) => ws.send(data));
    return live.length;
  };
  const broadcastAll = (msg) => {
    const live = [...allSockets].filter((ws) => ws.readyState === 1);
    const data = JSON.stringify(msg);
    live.forEach((ws) => ws.send(data));
    return live.length;
  };

  const countLiveMcpPages = () => {
    let n = 0;
    for (const ws of allSockets) {
      if (ws.readyState === 1 && socketMeta.get(ws)?.mcp) n++;
    }
    return n;
  };

  let lastEffectiveMcpKey = null;
  const publicMcpState = (eff) => {
    const policy = eff ?? getEffectiveMcp();
    return {
      ...policy,
      endpoint: mcpEndpointUrl(),
      connectedPages: countLiveMcpPages(),
    };
  };

  function getEffectiveMcp({ silent = false } = {}) {
    const eff = resolveEffectiveMcpConfig(config, mcpAt);
    const key = JSON.stringify(eff);
    if (lastEffectiveMcpKey !== null && key !== lastEffectiveMcpKey) {
      lastEffectiveMcpKey = key;
      if (!silent) broadcastAll({ t: 'mcp', mcp: publicMcpState(eff) });
    } else if (lastEffectiveMcpKey === null) {
      lastEffectiveMcpKey = key;
    }
    return eff;
  }

  // Watch mcp.json directory so external edits (another hub or manual edit) push live updates.
  let mcpWatcher = null;
  let mcpWatchTimer = null;
  function ensureMcpWatcher() {
    if (closed || mcpWatcher) return;
    const dir = path.dirname(mcpAt);
    const baseName = path.basename(mcpAt);
    if (!existsSync(dir)) return;
    quietly(() => {
      mcpWatcher = watch(dir, (_ev, name) => {
        if (name && name !== baseName && !String(name).startsWith(`${baseName}.`)) return;
        clearTimeout(mcpWatchTimer);
        mcpWatchTimer = setTimeout(() => {
          if (!closed) quietly(() => getEffectiveMcp());
        }, 40);
        mcpWatchTimer.unref();
      });
      mcpWatcher.on('error', () => {});
      mcpWatcher.unref?.();
    });
  }
  getEffectiveMcp({ silent: true });
  ensureMcpWatcher();

  // ---------- MCP live-page routing, budgets & serialization ----------
  function findLiveSocketByPageId(pageId) {
    for (const ws of allSockets) {
      if (ws.readyState === 1 && socketMeta.get(ws)?.mcp && socketMeta.get(ws).pageId === pageId) return ws;
    }
    return null;
  }

  function getMcpCandidates() {
    const list = [];
    const liveIds = new Set();
    for (const ws of allSockets) {
      if (ws.readyState !== 1) continue;
      const meta = socketMeta.get(ws);
      if (!meta?.mcp) continue;
      liveIds.add(meta.pageId);
      list.push({
        pageId: meta.pageId,
        chatId: meta.chatId ?? null,
        url: meta.url ?? '',
        title: meta.title ?? '',
        visible: Boolean(meta.visible),
        visibilityState: meta.visibilityState ?? (meta.visible ? 'visible' : 'hidden'),
        focused: Boolean(meta.focused),
        lastActiveAt: meta.lastActiveAt ?? 0,
        status: 'live',
        ws,
      });
    }
    const now = Date.now();
    for (const [pageId, entry] of recentlyDisconnected.entries()) {
      if (liveIds.has(pageId)) continue;
      if (now - entry.disconnectedAt >= mcpReconnectGraceMs) continue;
      list.push({
        pageId,
        chatId: entry.chatId ?? null,
        url: entry.url ?? '',
        title: entry.title ?? '',
        visible: Boolean(entry.visible),
        visibilityState: entry.visibilityState ?? (entry.visible ? 'visible' : 'hidden'),
        focused: Boolean(entry.focused),
        lastActiveAt: entry.lastActiveAt ?? 0,
        status: 'reconnecting',
        entry,
      });
    }
    return list;
  }

  const sortCandidatesByActivity = (list) =>
    [...list].sort((a, b) => Number(b.focused) - Number(a.focused) || Number(b.visible) - Number(a.visible) || b.lastActiveAt - a.lastActiveAt);

  const briefCandidates = (list) =>
    list.map(({ pageId, url, title, visible, status }) => ({ pageId, url, title, visible, status }));

  function formatCandidatesError(message, list) {
    return `${message}\nAvailable pages: ${JSON.stringify(briefCandidates(list))}`;
  }

  function waitForReconnect(pageId, maxWaitMs) {
    const live = findLiveSocketByPageId(pageId);
    if (live) return Promise.resolve(live);
    if (maxWaitMs <= 0) return Promise.resolve(null);
    const entry = recentlyDisconnected.get(pageId);
    if (!entry) return Promise.resolve(null);
    return new Promise((resolve) => {
      const done = (ws) => {
        clearTimeout(t);
        entry.waiters.delete(done);
        resolve(ws ?? null);
      };
      const t = setTimeout(() => done(null), maxWaitMs);
      entry.waiters.add(done);
    });
  }

  function waitForTabNavigation(pageId, fromUrl, action, maxWaitMs) {
    if (maxWaitMs <= 0) return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (page) => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        const set = tabMetaWaiters.get(pageId);
        if (set) {
          set.delete(metaWaiter);
          if (!set.size) tabMetaWaiters.delete(pageId);
        }
        const disc = recentlyDisconnected.get(pageId);
        disc?.waiters.delete(onReconnect);
        if (liveWs) liveWs.off('close', onDisconnect);
        resolve(page);
      };
      const t = setTimeout(() => finish(null), maxWaitMs);
      const pageFromWs = (ws) => {
        const meta = socketMeta.get(ws);
        return meta
          ? { pageId: meta.pageId, url: meta.url, title: meta.title, visible: meta.visible, visibilityState: meta.visibilityState }
          : null;
      };
      const onReconnect = (ws) => {
        if (ws && ws.readyState === 1) finish(pageFromWs(ws));
      };
      const onDisconnect = () => {
        const entry = recentlyDisconnected.get(pageId);
        if (entry) entry.waiters.add(onReconnect);
      };
      const metaWaiter = {
        fromUrl,
        resolve: (page) => {
          if (action !== 'reload') finish(page);
        },
      };
      if (!tabMetaWaiters.has(pageId)) tabMetaWaiters.set(pageId, new Set());
      tabMetaWaiters.get(pageId).add(metaWaiter);

      const liveWs = findLiveSocketByPageId(pageId);
      if (liveWs) {
        liveWs.once('close', onDisconnect);
      } else {
        const entry = recentlyDisconnected.get(pageId);
        if (entry) entry.waiters.add(onReconnect);
      }
    });
  }

  function sendMcpCallToSocket(ws, pageId, { tool, args, tier, effectiveTools, callDeadline }) {
    const stepCap = tool === 'capture_screenshot' ? MCP_STEP_TIMEOUT_MS.screenshot : MCP_STEP_TIMEOUT_MS.default;
    const stepMs = Math.min(stepCap, callDeadline - Date.now());
    if (stepMs <= 0) {
      const err = new Error(
        tier === 'write'
          ? 'Timed out before dispatching interactive tool; the action did not run.'
          : 'MCP tool call timed out.',
      );
      err.code = 'timeout';
      return Promise.reject(err);
    }
    const reqId = randomUUID();
    const expiresAt = Date.now() + stepMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingMcpCalls.delete(reqId);
        if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'mcpCancel', reqId }));
        const meta = socketMeta.get(ws);
        const hiddenHint = meta?.visibilityState === 'hidden' ? ' The target tab is currently in the background (hidden), which may throttle timers/rendering.' : '';
        const msg =
          tier === 'write'
            ? `The action timed out and may have already run in the page; inspect the page before retrying.${hiddenHint}`
            : `Tool "${tool}" timed out after ${Math.round(stepMs)}ms.${hiddenHint}`;
        const err = new Error(msg);
        err.code = 'timeout';
        reject(err);
      }, stepMs);
      pendingMcpCalls.set(reqId, { ws, pageId, resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ t: 'mcpCall', reqId, tool, args, effectiveTools, expiresAt }));
      } catch (sendErr) {
        clearTimeout(timer);
        pendingMcpCalls.delete(reqId);
        reject(sendErr);
      }
    });
  }

  async function invokePage({ chatId = null, pageId = null, tool, args, tier = 'read', effectiveTools = [] }) {
    const callDeadline = Date.now() + mcpCallBudgetMs;
    const rem = () => callDeadline - Date.now();
    const candidates = getMcpCandidates();

    const makeNoPage = () => {
      const err = new Error('No live browser page is connected to ScreenSquire. Open your app in a browser tab with ScreenSquire loaded.');
      err.code = 'no_page';
      return err;
    };

    let orderedTargets = [];
    if (pageId) {
      const match = candidates.find((c) => c.pageId === pageId);
      if (!match) {
        if (!candidates.length) throw makeNoPage();
        throw new Error(formatCandidatesError(`No connected or reconnecting page with pageId "${pageId}".`, candidates));
      }
      orderedTargets = [match];
    } else if (chatId) {
      const matching = candidates.filter((c) => c.chatId === chatId);
      if (matching.length === 1) {
        orderedTargets = [matching[0]];
      } else if (matching.length > 1) {
        if (tier === 'write') {
          throw new Error(formatCandidatesError('Multiple browser tabs are connected to this chat; specify pageId for interactive tools.', matching));
        }
        orderedTargets = sortCandidatesByActivity(matching);
      } else {
        if (!candidates.length) throw makeNoPage();
        if (tier === 'write') {
          throw new Error(formatCandidatesError('This chat\'s browser tab is not connected; specify pageId to run an interactive tool on another tab.', candidates));
        }
        orderedTargets = sortCandidatesByActivity(candidates);
      }
    } else {
      if (!candidates.length) throw makeNoPage();
      if (candidates.length === 1) {
        orderedTargets = [candidates[0]];
      } else {
        if (tier === 'write') {
          throw new Error(formatCandidatesError('Multiple browser tabs are connected or reconnecting; specify pageId for interactive tools.', candidates));
        }
        orderedTargets = sortCandidatesByActivity(candidates);
      }
    }

    // Resolve the chosen target candidate to a live WebSocket, respecting grace & call budget.
    let targetWs = null;
    let targetPageId = null;
    for (const cand of orderedTargets) {
      if (cand.status === 'live' && cand.ws.readyState === 1) {
        targetWs = cand.ws;
        targetPageId = cand.pageId;
        break;
      }
      if (cand.status === 'reconnecting') {
        const graceRem = Math.max(0, mcpReconnectGraceMs - (Date.now() - cand.entry.disconnectedAt));
        const waitMs = Math.min(graceRem, Math.max(0, rem()));
        const reconnected = await waitForReconnect(cand.pageId, waitMs);
        if (reconnected && reconnected.readyState === 1) {
          targetWs = reconnected;
          targetPageId = cand.pageId;
          break;
        }
      }
      if (pageId || tier === 'write') break;
    }

    if (!targetWs || !targetPageId) {
      throw new Error(
        pageId
          ? `Page "${pageId}" did not reconnect within the grace window.`
          : 'Target browser tab is reloading and did not reconnect in time.',
      );
    }

    const executeOnTarget = async () => {
      const checkFreshTools = () => {
        const fresh = getEffectiveMcp();
        if (!fresh.effectiveTools.includes(tool)) {
          throw new Error(
            fresh.enabled
              ? `Tool "${tool}" is disabled by current ScreenSquire MCP settings. Enable it in Settings → MCP server.`
              : 'ScreenSquire MCP server is disabled in Settings (or restricted by project config). Enable it in Settings → MCP server.',
          );
        }
        return fresh.effectiveTools;
      };
      let freshTools = checkFreshTools();
      let ws = findLiveSocketByPageId(targetPageId) ?? targetWs;
      if (ws.readyState !== 1) {
        if (tier === 'write') {
          throw new Error('Target page disconnected before running interactive tool; the action did not run.');
        }
        const reconnected = await waitForReconnect(targetPageId, Math.min(mcpReconnectGraceMs, Math.max(0, rem())));
        if (!reconnected) throw new Error('Target page disconnected before running tool.');
        ws = reconnected;
        freshTools = checkFreshTools();
      }

      if (tool === 'navigate_page') {
        const metaBefore = socketMeta.get(ws);
        const fromUrl = metaBefore?.url ?? '';
        const navWaitPromise = waitForTabNavigation(targetPageId, fromUrl, args.action, Math.min(mcpReconnectGraceMs, Math.max(0, rem())));
        const res = await sendMcpCallToSocket(ws, targetPageId, { tool, args, tier, effectiveTools: freshTools, callDeadline });
        if (!res?.navigating) return res;
        const settledPage = await navWaitPromise;
        if (settledPage) {
          return { ok: true, status: 'navigated', action: args.action, page: settledPage };
        }
        const liveNow = findLiveSocketByPageId(targetPageId);
        const curMeta = liveNow ? socketMeta.get(liveNow) : null;
        const fallbackPage = curMeta
          ? { pageId: curMeta.pageId, url: curMeta.url, title: curMeta.title, visible: curMeta.visible, visibilityState: curMeta.visibilityState }
          : res.page;
        return { ok: true, status: 'navigating', action: args.action, page: fallbackPage, note: 'Navigation initiated; page is still loading.' };
      }

      try {
        const result = await sendMcpCallToSocket(ws, targetPageId, { tool, args, tier, effectiveTools: freshTools, callDeadline });
        if (tool === 'get_page_context' && !pageId && !chatId && candidates.length > 1) {
          const others = briefCandidates(getMcpCandidates().filter((c) => c.pageId !== targetPageId));
          if (others.length) result.otherPages = others;
        }
        return result;
      } catch (err) {
        if (err?.code === 'disconnected') {
          if (tier === 'write') {
            throw new Error('Page disconnected while running interactive tool; the action may have run—inspect the page before retrying.');
          }
          // Safe single retry for read-only tools when the same pageId reconnects within the remaining budget.
          const waitMs = Math.min(mcpReconnectGraceMs, Math.max(0, rem()));
          const reconnected = await waitForReconnect(targetPageId, waitMs);
          if (reconnected && reconnected.readyState === 1 && rem() > 50) {
            const retryTools = checkFreshTools();
            const retryResult = await sendMcpCallToSocket(reconnected, targetPageId, { tool, args, tier, effectiveTools: retryTools, callDeadline });
            if (tool === 'get_page_context' && !pageId && !chatId && candidates.length > 1) {
              const others = briefCandidates(getMcpCandidates().filter((c) => c.pageId !== targetPageId));
              if (others.length) retryResult.otherPages = others;
            }
            return retryResult;
          }
        }
        throw err;
      }
    };

    if (tier !== 'write') return executeOnTarget();

    // Per-page interactive serialization with immediate queue-deadline expiry.
    const MIN_QUEUE_DISPATCH_MS = 50;
    const prev = pageWriteQueues.get(targetPageId) ?? Promise.resolve();
    let expiredInQueue = false;
    const waitTurn = new Promise((resolve, reject) => {
      const waitMs = Math.max(0, rem() - MIN_QUEUE_DISPATCH_MS);
      if (waitMs <= 0) {
        expiredInQueue = true;
        return reject(new Error('Timed out waiting in page queue; the action did not run.'));
      }
      const qTimer = setTimeout(() => {
        expiredInQueue = true;
        reject(new Error('Timed out waiting in page queue; the action did not run.'));
      }, waitMs);
      prev.finally(() => {
        clearTimeout(qTimer);
        if (!expiredInQueue) resolve();
      });
    });
    const runQueued = waitTurn.then(() => {
      if (expiredInQueue || rem() < MIN_QUEUE_DISPATCH_MS) {
        throw new Error('Timed out waiting in page queue; the action did not run.');
      }
      return executeOnTarget();
    });
    const tail = prev.finally(() => (expiredInQueue ? undefined : runQueued.catch(() => {})));
    pageWriteQueues.set(targetPageId, tail);
    tail.finally(() => {
      if (pageWriteQueues.get(targetPageId) === tail) pageWriteQueues.delete(targetPageId);
    });
    return runQueued;
  }

  const mcpServer = createMcpServer({
    version: PACKAGE_VERSION,
    getPolicy: () => getEffectiveMcp(),
    invokePage,
    getFallbackState: () => (Object.keys(appStates).length ? appStates : null),
    sourceResolver,
  });

  function buildAcpMcpServers(chatId, capabilities) {
    const eff = getEffectiveMcp();
    const endpoint = mcpEndpointUrl();
    if (!eff.enabled || !eff.effectiveAutoAttach || !endpoint) return [];
    if (capabilities?.mcpCapabilities?.http === true) {
      return [
        {
          type: 'http',
          name: 'screensquire-live',
          url: endpoint,
          headers: [
            { name: 'Authorization', value: `Bearer ${token}` },
            { name: 'X-ScreenSquire-Chat', value: chatId },
          ],
        },
      ];
    }
    const env =
      options.token === undefined && existsSync(tokenFile())
        ? [{ name: 'SCREENSQUIRE_TOKEN_FILE', value: tokenFile() }]
        : [{ name: 'SCREENSQUIRE_TOKEN', value: token }];
    let remoteEndpoint = false;
    try {
      remoteEndpoint = !isLoopback(new URL(endpoint).hostname.toLowerCase());
    } catch {
      remoteEndpoint = false;
    }
    return [
      {
        name: 'screensquire-live',
        command: process.execPath,
        args: [CLI_PATH, 'mcp', '--url', endpoint, '--chat', chatId, ...(remoteEndpoint ? ['--allow-remote'] : [])],
        env,
      },
    ];
  }

  async function runMcpSelfTest(body = {}) {
    const endpoint = mcpEndpointUrl();
    const liveCount = countLiveMcpPages();
    if (!endpoint) {
      return {
        ok: false,
        endpoint: null,
        steps: {
          endpoint: { ok: false, detail: 'MCP endpoint URL is not available yet.' },
          tools: { ok: false, count: 0 },
          page: { ok: false, count: liveCount, detail: liveCount ? 'Skipped' : 'No live page connected.' },
        },
        message: 'MCP endpoint URL is not available yet.',
      };
    }

    const postMcp = async (payload, extraHeaders = {}) => {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: `Bearer ${token}`,
          ...extraHeaders,
        },
        body: JSON.stringify(payload),
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      });
      if (res.status >= 300 && res.status < 400) {
        throw new Error(`MCP endpoint returned unexpected redirect (${res.status}).`);
      }
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      return { status: res.status, ok: res.ok, data, text };
    };

    let negotiated = DEFAULT_PROTOCOL;
    try {
      const init = await postMcp({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: DEFAULT_PROTOCOL,
          capabilities: {},
          clientInfo: { name: 'screensquire-test', version: PACKAGE_VERSION },
        },
      });
      if (!init.ok || !init.data?.result?.protocolVersion) {
        const detail = init.data?.error?.message ?? `HTTP ${init.status}`;
        return {
          ok: false,
          endpoint,
          steps: {
            endpoint: { ok: false, detail },
            tools: { ok: false, count: 0 },
            page: { ok: false, count: liveCount },
          },
          message: `MCP endpoint check failed: ${detail}`,
        };
      }
      negotiated = init.data.result.protocolVersion;
    } catch (err) {
      const tls = classifyTlsError(err);
      if (tls.isTls) {
        return {
          ok: false,
          code: 'tls_untrusted',
          endpoint,
          steps: {
            endpoint: { ok: false, code: tls.code, detail: tls.message },
            tools: { ok: false, count: 0 },
            page: { ok: false, count: liveCount },
          },
          message: tls.message,
        };
      }
      const detail = err?.cause?.code ?? err?.code ?? err?.message ?? 'Request failed';
      return {
        ok: false,
        endpoint,
        steps: {
          endpoint: { ok: false, detail: String(detail) },
          tools: { ok: false, count: 0 },
          page: { ok: false, count: liveCount },
        },
        message: `Could not reach MCP endpoint: ${detail}`,
      };
    }

    let toolsStep = { ok: false, count: 0, detail: '' };
    try {
      const list = await postMcp(
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        { 'mcp-protocol-version': negotiated },
      );
      const tools = Array.isArray(list.data?.result?.tools) ? list.data.result.tools : [];
      toolsStep = {
        ok: list.ok && tools.length > 0,
        count: tools.length,
        detail: tools.length > 0 ? `${tools.length} ${tools.length === 1 ? 'tool' : 'tools'} enabled` : 'No tools enabled (MCP is Off or restricted)',
      };
    } catch (err) {
      toolsStep = { ok: false, count: 0, detail: err?.message ?? 'tools/list failed' };
    }

    const preferredId = typeof body?.pageId === 'string' ? body.pageId : null;
    const targetWs = (preferredId && findLiveSocketByPageId(preferredId)) || [...allSockets].find((s) => s.readyState === 1 && socketMeta.get(s)?.mcp) || null;
    let pageStep;
    if (!targetWs) {
      pageStep = { ok: false, count: 0, detail: 'No live browser page connected.' };
    } else {
      const reqId = randomUUID();
      pageStep = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          pendingMcpPings.delete(reqId);
          resolve({ ok: false, count: countLiveMcpPages(), detail: 'Live page did not respond to ping within 2s.' });
        }, 2000);
        pendingMcpPings.set(reqId, {
          ws: targetWs,
          timer,
          resolve: (page) => {
            clearTimeout(timer);
            pendingMcpPings.delete(reqId);
            resolve({ ok: true, count: countLiveMcpPages(), page, detail: 'Live page responded.' });
          },
          reject: (err) => {
            clearTimeout(timer);
            pendingMcpPings.delete(reqId);
            resolve({ ok: false, count: countLiveMcpPages(), detail: err?.message ?? 'Live page disconnected.' });
          },
        });
        try {
          targetWs.send(JSON.stringify({ t: 'mcpPing', reqId, serverNow: Date.now() }));
        } catch (err) {
          clearTimeout(timer);
          pendingMcpPings.delete(reqId);
          resolve({ ok: false, count: countLiveMcpPages(), detail: err?.message ?? 'Failed to ping page.' });
        }
      });
    }

    const ok = Boolean(toolsStep.ok && pageStep.ok);
    const message = ok
      ? `MCP server is working (${toolsStep.count} tools enabled, ${pageStep.count} live ${pageStep.count === 1 ? 'page' : 'pages'}).`
      : !toolsStep.ok
        ? `MCP endpoint responded, but ${toolsStep.detail}.`
        : `MCP endpoint responded (${toolsStep.count} tools), but ${pageStep.detail}`;

    return {
      ok,
      endpoint,
      steps: {
        endpoint: { ok: true, protocolVersion: negotiated, detail: `Reachable (${negotiated})` },
        tools: toolsStep,
        page: pageStep,
      },
      message,
    };
  }

  // Holds no secrets: it is shown in the chat box and served by /api/health.
  async function buildDiagnostics() {
    const installed = getInstalledAgents(config, { ttlMs: installedCache.ttlMs, now: installedCache.now?.() });
    const repo = await readRepo(config.cwd).catch(() => null);
    const eff = getEffectiveDictation();
    const mcpEff = getEffectiveMcp();
    const capStats = measureCaptures(config.cwd);
    return {
      version: PACKAGE_VERSION,
      node: process.version,
      cwdHash: projectFingerprint(config.cwd),
      agent: config.agent,
      agents: Object.entries(config.agents).map(([id, spec]) => ({ id, label: spec.label, installed: installed.includes(id) })),
      git: repo ? {
        branch: repo.branch,
        dirty: repo.files.length,
        remote: repo.remote ?? null,
        provider: repo.provider ?? null,
        github: repo.github ?? null,
      } : null,
      dictation: {
        configured: Boolean(eff.url),
        origin: urlOrigin(eff.url),
        model: eff.model,
        hasKey: Boolean(eff.apiKey),
        cleanup: eff.cleanup !== false,
      },
      mcp: {
        enabled: mcpEff.enabled,
        userMode: mcpEff.user.mode,
        effectiveToolsCount: mcpEff.effectiveTools.length,
        effectiveAutoAttach: mcpEff.effectiveAutoAttach,
        restricted: Boolean(mcpEff.restrictionSummary),
        connectedPages: countLiveMcpPages(),
        endpoint: mcpEndpointUrl(),
      },
      captures: { ...capStats, limits: config.captures },
      chats: { open: chats.size, busy: [...chats.values()].filter((c) => c.busy).length },
    };
  }

  // What to test: the form's values where they are not locked, else the saved ones. Throws on invalid input.
  // A stored or managed key only ever goes to the origin it belongs to.
  function resolveDictationTest(body) {
    const effective = getEffectiveDictation();
    const locked = effective.locked ?? {};
    const given = (field) => validateDictationLayer({ [field]: body[field] }, 'dictation test')[field];
    const url = locked.url || body.url === undefined ? effective.url : given('url');
    if (!url) throw new Error('Enter a speech server URL (http:// or https://).');
    const model = locked.model || body.model === undefined ? effective.model : given('model');
    const targetOrigin = urlOrigin(url);
    let apiKey = null;
    let keyWithheld = false;
    if (locked.apiKey) {
      const sameOrigin = Boolean(effective.url && targetOrigin && targetOrigin === urlOrigin(effective.url));
      if (sameOrigin) apiKey = effective.apiKey;
      else keyWithheld = Boolean(effective.apiKey);
    } else if (body.clearApiKey !== true) {
      const typed = body.apiKey === undefined ? null : given('apiKey');
      apiKey = typed ?? (targetOrigin ? (readUserDictation(dictationAt).apiKeys?.[targetOrigin] ?? null) : null);
    }
    return { settings: { ...effective, url, model, apiKey }, keyWithheld };
  }

  async function api(req, res, route) {
    const reply = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (route === '/mcp') {
      if (!goodToken(/^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1])) return reply(401, { error: 'Wrong or missing token' });
      if (req.method === 'GET') {
        res.writeHead(405, { allow: 'POST, DELETE', 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ error: 'Use POST or DELETE' }));
      }
      if (req.method === 'DELETE') {
        res.writeHead(204, { 'cache-control': 'no-store' });
        return res.end();
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST, DELETE', 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ error: 'Use POST or DELETE' }));
      }
      const protocolHeader = typeof req.headers['mcp-protocol-version'] === 'string' ? req.headers['mcp-protocol-version'].trim() : null;
      if (protocolHeader && !SUPPORTED_PROTOCOLS.includes(protocolHeader)) {
        res.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Unsupported MCP-Protocol-Version header.' } }));
      }
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > MAX_MCP_BODY_BYTES) return reply(413, { error: 'Too large' });
        chunks.push(c);
      }
      let payload;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        res.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
      }
      const rawChatId = typeof req.headers['x-screensquire-chat'] === 'string' ? req.headers['x-screensquire-chat'].trim() : '';
      const chatId = CHAT_ID.test(rawChatId) ? rawChatId : null;
      const result = await mcpServer.handleRequest(payload, { chatId, protocolHeader });
      if (result.status === 202 || result.body === null) {
        res.writeHead(202, { 'cache-control': 'no-store' });
        return res.end();
      }
      res.writeHead(result.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify(result.body));
    }
    // Proves to another local process that this hub has the user's token and serves that project. Neither side reveals the token.
    if (route === '/api/identify') {
      if (req.method !== 'GET' || req.headers.origin || !isDirectLocal(req)) return reply(403, { error: 'Local programs only' });
      const nonce = new URL(req.url, 'http://x').searchParams.get('nonce') ?? '';
      if (!/^[0-9a-f]{32,64}$/.test(nonce)) return reply(400, { error: 'Invalid nonce' });
      const proof = createHmac('sha256', token).update(`${nonce}:${projectFingerprint(config.cwd)}`).digest('hex');
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ service: 'screensquire', proof }));
    }
    if (route === '/api/mcp/state') {
      if (req.method !== 'GET') return reply(405, { error: 'Use GET' });
      if (!goodToken(/^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1])) return reply(401, { error: 'Wrong or missing token' });
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ mcp: publicMcpState() }));
    }
    if (route === '/api/health') {
      if (req.method !== 'GET') return reply(405, { error: 'Use GET' });
      if (!goodToken(/^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1])) return reply(401, { error: 'Wrong or missing token' });
      const diagnostics = await buildDiagnostics();
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify(diagnostics));
    }
    if (req.method !== 'POST') return reply(405, { error: 'Use POST' });
    if (route === '/token') {
      return isLocalPage(req) ? reply(200, { token }) : reply(403, { error: 'Pairing needed' });
    }
    if (!goodToken(/^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1])) return reply(401, { error: 'Wrong or missing token' });
    const limits = {
      '/api/dictate': MAX_DICTATE_BODY_BYTES,
      '/api/dictate/clean': MAX_CLEAN_BODY_BYTES,
      '/api/dictate/test': MAX_TEST_BODY_BYTES,
      '/api/mcp/test': MAX_TEST_BODY_BYTES,
    };
    const limit = limits[route] ?? MAX_BYTES;
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > limit) return reply(413, { error: 'Too large' });
      chunks.push(c);
    }
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    } catch {
      return reply(400, { error: 'Body must be JSON' });
    }
    const app = String(body.app ?? 'app');
    const plain = () => toPlain(body.state ?? {});
    if (route === '/api/state') {
      appStates[app] = { at: new Date().toISOString(), state: plain() };
      return reply(200, { ok: true });
    }
    if (route === '/api/mcp/test') {
      const result = await runMcpSelfTest(body);
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify(result));
    }
    if (route === '/api/capture') {
      const images = body.images ?? (body.image ? [body.image] : []);
      try {
        images.forEach(parseDataUrl);
      } catch (err) {
        return reply(400, { error: err.message });
      }
      const context = { app, capturedAt: new Date().toISOString(), appState: { [app]: plain() } };
      const shown = broadcastChat({ t: 'attach', capture: { kind: 'screenshot', images, context } });
      return reply(shown ? 200 : 409, shown ? { ok: true, shown } : { error: 'No chat is open to receive it' });
    }
    if (route === '/api/trigger') {
      if (!['screen', 'clip'].includes(body.kind)) return reply(400, { error: 'kind must be "screen" or "clip"' });
      const shown = broadcastChat({ t: 'trigger', kind: body.kind });
      return reply(shown ? 200 : 409, shown ? { ok: true, shown } : { error: 'No chat is open to receive it' });
    }
    if (route === '/api/dictate') {
      const effective = getEffectiveDictation();
      if (!effective.url) return reply(400, { error: 'No speech server is configured.', code: 'not_configured' });
      const b64 = typeof body.audioBase64 === 'string' ? body.audioBase64.trim() : '';
      if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
        return reply(400, { error: 'Invalid or missing audio data.' });
      }
      const bytes = Buffer.from(b64, 'base64');
      if (!bytes.length) return reply(400, { error: 'The recording is empty.' });
      if (bytes.length > MAX_AUDIO_BYTES) return reply(413, { error: 'The recording is too long (15 MB limit).' });
      const ac = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) ac.abort();
      };
      res.on('close', onClose);
      try {
        const result = await transcribeAudio(effective, { bytes, contentType: body.mimeType, signal: ac.signal });
        if (!res.writableEnded) return reply(200, result);
      } catch (err) {
        if (ac.signal.aborted || res.writableEnded) return;
        const status = err instanceof DictationError ? err.status : 502;
        const payload = { error: err.message };
        if (err instanceof DictationError && err.code) payload.code = err.code;
        return reply(status, payload);
      } finally {
        res.off('close', onClose);
      }
      return;
    }
    if (route === '/api/dictate/test') {
      let probe;
      try {
        probe = resolveDictationTest(body);
      } catch (err) {
        return reply(400, { error: err.message });
      }
      const ac = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) ac.abort();
      };
      res.on('close', onClose);
      try {
        const result = await testSpeechServer(probe.settings, { signal: ac.signal, keyWithheld: probe.keyWithheld });
        if (!ac.signal.aborted) return reply(200, result);
      } finally {
        res.off('close', onClose);
      }
      return;
    }
    if (route === '/api/dictate/clean') {
      const raw = typeof body.raw === 'string' ? body.raw.trim() : '';
      if (!raw) return reply(400, { error: 'Missing transcript text.' });
      if (raw.length > MAX_RAW_CHARS) return reply(400, { error: 'Transcript text is too long.' });
      const effective = getEffectiveDictation();
      const chatId = typeof body.chatId === 'string' ? body.chatId : '';
      const targetChat = chatId ? (chats.get(chatId) ?? Chat.restore(config, chatId, turns, installedCache)) : null;
      const agentName = targetChat?.agent ?? config.agent;
      const spec = config.agents[agentName];
      if (!effective.cleanup || !spec) {
        return reply(200, { text: raw, raw, cleaned: false });
      }
      const cleanupModel = readPrefs(prefsAt).cleanupModels?.[agentName] ?? null;
      const recentMessages = (targetChat?.items ?? [])
        .filter((it) => (it.type === 'user' || it.type === 'agent') && typeof it.text === 'string' && it.text.trim())
        .slice(-2)
        .map((it) => it.text.slice(0, 400));
      const ac = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) ac.abort();
      };
      res.on('close', onClose);
      try {
        const result = await cleanTranscript(spec, {
          projectCwd: config.cwd,
          model: cleanupModel,
          raw,
          before: typeof body.before === 'string' ? body.before.slice(-1500) : '',
          after: typeof body.after === 'string' ? body.after.slice(0, 1500) : '',
          recentMessages,
          vocabulary: effective.vocabulary,
          signal: ac.signal,
        });
        if (!res.writableEnded) return reply(200, result);
      } finally {
        res.off('close', onClose);
      }
      return;
    }
    reply(404, { error: 'Not found' });
  }

  function handle(req, res, next) {
    const { pathname } = new URL(req.url, 'http://x');
    if (!pathname.startsWith(`${base}/`)) return next ? next() : res.writeHead(404).end();
    const route = pathname.slice(base.length);
    if (!allowed(req)) return res.writeHead(403).end('This host or origin is not allowed. See "allowedHosts" in screensquire.config.json.');
    if (req.headers.origin) {
      res.setHeader('access-control-allow-origin', req.headers.origin);
      res.setHeader('access-control-allow-headers', 'authorization, content-type, mcp-protocol-version, x-screensquire-chat');
      res.setHeader('vary', 'origin');
    }
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    if (route === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY' });
      return res.end(COMPANION);
    }
    if (FILES[route]) {
      const contentType = route.endsWith('.svg') ? 'image/svg+xml' : /\.jpe?g$/.test(route) ? 'image/jpeg' : 'text/javascript; charset=utf-8';
      res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-cache' });
      return res.end(readFileSync(FILES[route]));
    }
    if (route === '/prefs' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify(readPrefs(prefsAt)));
    }
    api(req, res, route).catch((err) => {
      if (!res.headersSent) res.writeHead(500);
      res.end(String(err.message));
    });
  }

  const queueOptions = {
    canDrain: () => !closed && !gitBusy, // so a turn that is still ending when the hub closes starts no other
    onCapturesSaved: (n) => n > 0 && scheduleCapturePrune(),
  };
  function openChat(id, agent) {
    let chat = chats.get(id) ?? Chat.restore(config, id, turns, installedCache, resolveContext, buildAcpMcpServers, queueOptions);
    if (!chat || (agent && chat.agent !== agent)) {
      chat = new Chat(config, {
        agent: config.agents[agent] ? agent : config.agent,
        turns,
        installedCache,
        resolveContext,
        getMcpServers: buildAcpMcpServers,
        ...queueOptions,
      });
    }
    chats.set(chat.id, chat);
    return chat;
  }

  function deleteChat(id) {
    const chat = chats.get(id) ?? Chat.restore(config, id, turns, installedCache, resolveContext, buildAcpMcpServers, queueOptions);
    if (!chat) return;
    if (chat.busy) throw new Error('The agent is still working in that chat. Stop it first.');
    chat.deletedAt = Date.now();
    noteDeleted(chat); // before the chat's file goes, or a crash in between would lose track of its captures
    chat.delete();
    chats.delete(id);
    deleted.set(id, chat);
    broadcastChat({ t: 'deleted', id });
  }

  function undeleteChat(id) {
    const chat = deleted.get(id);
    if (!chat) return;
    chat.undelete();
    quietly(() => removeDeletedRecord(id));
    deleted.delete(id);
    chats.set(id, chat);
    broadcastChat({ t: 'undeleted', id });
  }

  // Without `root`: the page has no need for a local path.
  const publicRepo = (repo) => repo && {
    branch: repo.branch,
    branches: repo.branches,
    remote: repo.remote,
    github: repo.github,
    provider: repo.provider,
    providerLabel: repo.providerLabel,
    remoteLabel: repo.remoteLabel,
    files: repo.files,
    ahead: repo.ahead,
  };

  // One git action at a time, and never while an agent is editing.
  let gitBusy = false;
  async function withGitLock(run) {
    if (gitBusy) throw new GitOpError('busy', 'Another git action is still running.');
    if ([...chats.values()].some((c) => c.busy)) throw new GitOpError('busy', 'The agent is still working. Stop it first, or wait.');
    gitBusy = true;
    try {
      return await run();
    } finally {
      gitBusy = false;
      const repo = await readRepo(config.cwd).catch(() => null);
      broadcastChat({ t: 'git', repo: publicRepo(repo) });
    }
  }
  async function gitAction(ws, run) {
    const done = (error) => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'gitDone', error }));
    try {
      await withGitLock(run);
      done();
    } catch (err) {
      done(await sanitizeGitError(config.cwd, err));
    }
  }

  function findChangesItem(chat, itemId) {
    const i = chat.items.findIndex((x) => x?.type === 'changes' && x?.id === itemId);
    if (i < 0) throw new GitOpError('not_found', 'That diff card was not found.');
    return { i, item: chat.items[i] };
  }

  function requireEditableFile(item, relPath) {
    const fileIdx = item.files.findIndex((f) => f.path === relPath);
    if (fileIdx < 0) throw new GitOpError('unsupported', 'That file is not part of this turn.');
    const file = item.files[fileIdx];
    if (file.risky || file.binary || file.symlink || file.submodule || file.truncated || file.status === 'D' || (item.reverted ?? []).includes(relPath)) {
      throw new GitOpError('unsupported', 'This file cannot be edited inline.');
    }
    return { fileIdx, file };
  }

  function readTurnFile(chat, itemId, relPath) {
    const { item } = findChangesItem(chat, itemId);
    requireEditableFile(item, relPath);
    return readFileForEdit(config.cwd, relPath, { before: item.before, after: item.after });
  }

  async function writeTurnFile(chat, itemId, relPath, { content, hash }) {
    const { i, item } = findChangesItem(chat, itemId);
    const { fileIdx, file: oldFile } = requireEditableFile(item, relPath);
    const res = await writeFileEdit(config.cwd, relPath, {
      content: String(content ?? ''),
      expectedHash: String(hash ?? ''),
      before: item.before,
      after: item.after,
    });
    const files = item.files.slice();
    files[fileIdx] = res.file;
    const totalAdditions = (item.totalAdditions ?? 0) + (res.file.additions - oldFile.additions);
    const totalDeletions = (item.totalDeletions ?? 0) + (res.file.deletions - oldFile.deletions);
    chat.put(i, { ...item, after: res.after, files, totalAdditions, totalDeletions });
    chat.save();
    const noteText = `Edited \`${relPath}\` from the diff preview.`;
    chat.note(noteText, `edit:${relPath}`);
    for (const c of chats.values()) if (c !== chat && c.items.length) c.note(noteText, `edit:${relPath}`);
    return res;
  }

  // Without `wanted`, reverts every file of the turn that can be.
  async function revertTurn(chat, itemId, wanted) {
    const { i, item } = findChangesItem(chat, itemId);
    if (item.shared) throw new GitOpError('unsupported', 'This turn overlapped with another chat, so revert is disabled.');
    const already = new Set(item.reverted ?? []);
    let paths;
    if (Array.isArray(wanted)) {
      paths = [...new Set(wanted.map(String))];
      for (const p of paths) {
        const entry = item.files.find((f) => f.path === p);
        if (!entry) throw new GitOpError('unsupported', `"${p}" is not part of this turn.`);
        if (entry.submodule) throw new GitOpError('unsupported', `Submodule "${p}" cannot be reverted automatically.`);
        if (already.has(p)) throw new GitOpError('unsupported', `"${p}" was already reverted.`);
      }
    } else {
      if (item.filesTruncated) {
        throw new GitOpError('unsupported', 'Too many files changed in this turn to revert all at once. Revert individual files or use git.');
      }
      paths = item.files.filter((f) => !f.submodule && !already.has(f.path)).map((f) => f.path);
    }
    if (!paths.length) throw new GitOpError('unsupported', 'There is nothing left to revert.');
    const statuses = new Map(item.files.map((f) => [f.path, f.status]));
    await revertPaths(config.cwd, { before: item.before, after: item.after, paths, statuses });
    chat.put(i, { ...item, reverted: [...already, ...paths] });
    chat.save();
    const msg = paths.length === 1
      ? `Reverted \`${paths[0]}\` to before that turn.`
      : `Reverted ${paths.length} files to before that turn: ${paths.map((p) => `\`${p}\``).join(', ')}.`;
    chat.tell(msg);
    for (const c of chats.values()) if (c !== chat && c.items.length) c.tell(msg);
    return paths;
  }

  async function changeBranch(chat, name, create) {
    const changed = await switchBranch(config.cwd, name, create);
    const extra = changed ? ` ${changed} uncommitted ${changed === 1 ? 'change' : 'changes'} came along.` : '';
    const text = `${create ? 'Created and switched to' : 'Switched to'} branch \`${name}\`.${extra}`;
    chat.tell(text);
    for (const c of chats.values()) if (c !== chat && c.items.length) c.tell(text);
  }

  async function commit(ws, chat, { paths, message, push }) {
    const model = chat.acp?.settings?.find((s) => s.id === 'model')?.value ?? chat.chosen.model;
    const r = await commitAndPush(config.cwd, {
      paths: (Array.isArray(paths) ? paths : []).map(String),
      message: String(message ?? ''),
      push: typeof push === 'boolean' ? push : undefined,
      writeMessage: (changes) => askForMessage(config.agents[chat.agent], config.cwd, model, changes),
      onStep: (text) => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'gitStep', text })),
    });
    const what = r.committed ? `Committed \`${r.sha.slice(0, 7)}\`` : 'Pushed';
    const body = r.committed && r.message ? `\n${r.message}` : '';
    if (r.pushError) {
      chat.tell(r.committed ? `${what} on \`${r.branch}\`, but it was not pushed.${body}` : `\`${r.branch}\` could not be pushed.`);
      return chat.add({ type: 'error', text: `Push failed: ${r.pushError}` });
    }
    if (!r.pushed) return chat.tell(`${what} on \`${r.branch}\`.${body}`);
    const link = r.url ? ` [View on ${r.providerLabel ?? 'remote'}](${r.url})` : '';
    chat.tell(`${what}${r.committed ? ' and pushed' : ''} to \`${r.remote}/${r.branch}\`.${link}${body}`);
  }

  // Always an answer, whatever was sent.
  function resolveForWidget(m) {
    const isId = (v) => typeof v === 'string' || typeof v === 'number';
    const pageOrigin = typeof m.origin === 'string' ? originOf(m.origin) : null;
    const reply = { t: 'sourceResolved', reqId: isId(m.reqId) ? m.reqId : null };
    if (m.source !== undefined) reply.source = sourceResolver.resolveSource(m.source, { pageOrigin });
    if (Array.isArray(m.stacks)) {
      reply.stacks = m.stacks.slice(0, 10).map((s) => {
        const { mapped, primary } = sourceResolver.resolveStack(s?.text, { pageOrigin, inputCap: RECORDER_DETAIL_CAP });
        return { id: isId(s?.id) ? s.id : '', mapped, primary };
      });
    }
    return reply;
  }

  // Protocol-level WS ping to distinguish a live (possibly JS-busy) tab from a dead socket.
  function probeExistingSocketAlive(existingWs, timeoutMs = 500) {
    if (existingWs.readyState !== 1) return Promise.resolve('closed');
    return new Promise((resolve) => {
      let done = false;
      const finish = (outcome) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        existingWs.off('pong', onPong);
        existingWs.off('close', onClose);
        resolve(outcome);
      };
      const onPong = () => finish('pong');
      const onClose = () => finish('closed');
      const t = setTimeout(() => finish('timeout'), timeoutMs);
      existingWs.once('pong', onPong);
      existingWs.once('close', onClose);
      try {
        existingWs.ping();
      } catch {
        finish('closed');
      }
    });
  }

  function onSocket(ws) {
    let chat = null;
    let authed = false;
    let handshaking = false;
    const bufferedMessages = [];
    const fail = (text) => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'error', text }));
    const requireChat = () => {
      if (!chat) throw new Error('No chat is joined on this connection.');
      return chat;
    };
    const join = (next) => {
      const last = chat;
      last?.clients.delete(ws);
      if (last !== next && !last?.clients.size) last?.rest(); // or every chat looked at would keep an agent running
      chat = next;
      chat.clients.add(ws);
      chatSockets.add(ws);
      const meta = socketMeta.get(ws);
      if (meta) {
        meta.chatId = chat.id;
        meta.lastActiveAt = Date.now();
      }
      ws.send(
        JSON.stringify({
          ...chat.snapshot(),
          dictation: publicDictation(getEffectiveDictation()),
          ...(meta?.pageId && { pageId: meta.pageId }),
          serverNow: Date.now(),
          mcp: publicMcpState(),
        }),
      );
      if (!chat.busy) chat.start().catch((err) => chat.busy || chat.add({ type: 'error', text: err.message }));
    };
    const timer = setTimeout(() => {
      if (!authed && !handshaking) ws.close(4401, 'No token');
    }, 5000);

    ws.on('close', () => {
      clearTimeout(timer);
      allSockets.delete(ws);
      chatSockets.delete(ws);
      chat?.clients.delete(ws);
      const meta = socketMeta.get(ws);
      socketMeta.delete(ws);

      for (const [reqId, pending] of pendingMcpCalls.entries()) {
        if (pending.ws !== ws) continue;
        clearTimeout(pending.timer);
        pendingMcpCalls.delete(reqId);
        const err = new Error('Browser page disconnected.');
        err.code = 'disconnected';
        pending.reject(err);
      }
      for (const [reqId, pending] of pendingMcpPings.entries()) {
        if (pending.ws !== ws) continue;
        clearTimeout(pending.timer);
        pendingMcpPings.delete(reqId);
        pending.reject(new Error('Browser page disconnected.'));
      }

      if (meta?.mcp && meta.pageId && !closed) {
        const existingGrace = recentlyDisconnected.get(meta.pageId);
        if (existingGrace) clearTimeout(existingGrace.timer);
        const entry = {
          pageId: meta.pageId,
          chatId: meta.chatId ?? null,
          url: meta.url ?? '',
          title: meta.title ?? '',
          visible: Boolean(meta.visible),
          visibilityState: meta.visibilityState ?? 'hidden',
          focused: Boolean(meta.focused),
          lastActiveAt: meta.lastActiveAt ?? Date.now(),
          disconnectedAt: Date.now(),
          waiters: existingGrace?.waiters ?? new Set(),
          timer: null,
        };
        entry.timer = setTimeout(() => {
          if (recentlyDisconnected.get(meta.pageId) === entry) {
            recentlyDisconnected.delete(meta.pageId);
            for (const fn of [...entry.waiters]) fn(null);
          }
        }, mcpReconnectGraceMs);
        entry.timer.unref?.();
        recentlyDisconnected.set(meta.pageId, entry);
        broadcastAll({ t: 'mcp', mcp: publicMcpState() });
      }
    });
    ws.on('error', () => {});

    async function handleSocketMessage(raw) {
      try {
        const m = JSON.parse(raw);
        if (!authed) {
          if (m.t !== 'hello' || !goodToken(m.token)) return ws.close(4401, 'Wrong token');
          handshaking = true;
          let assignedPageId = null;
          let hasMcpPage = false;
          try {
            if (m.page && typeof m.page === 'object' && m.page.mcp === 1) {
              hasMcpPage = true;
              const requestedId = typeof m.page.pageId === 'string' && m.page.pageId.trim() ? m.page.pageId.trim().slice(0, 128) : randomUUID();
              const existingWs = [...allSockets].find((s) => s !== ws && socketMeta.get(s)?.pageId === requestedId);
              if (!existingWs) {
                assignedPageId = requestedId;
              } else if (existingWs.readyState !== 1) {
                socketMeta.delete(existingWs);
                assignedPageId = requestedId;
              } else {
                const outcome = await probeExistingSocketAlive(existingWs, 500);
                const existingMeta = socketMeta.get(existingWs);
                if (outcome === 'closed' || existingWs.readyState !== 1) {
                  socketMeta.delete(existingWs);
                  assignedPageId = requestedId;
                } else if (outcome === 'pong') {
                  if (existingMeta) {
                    existingMeta.missedPings = 0;
                    existingMeta.firstMissedAt = 0;
                  }
                  assignedPageId = randomUUID();
                } else {
                  // Timed out on 500ms ping: never kill a potentially healthy/throttled tab on a single miss.
                  const alreadyDead =
                    existingMeta && existingMeta.missedPings >= 1 && existingMeta.firstMissedAt && Date.now() - existingMeta.firstMissedAt > 5000;
                  if (alreadyDead) {
                    socketMeta.delete(existingWs);
                    try {
                      existingWs.terminate();
                    } catch {
                      // ignore
                    }
                    assignedPageId = requestedId;
                  } else {
                    if (existingMeta) {
                      existingMeta.missedPings = (existingMeta.missedPings ?? 0) + 1;
                      existingMeta.firstMissedAt ||= Date.now();
                    }
                    assignedPageId = randomUUID();
                  }
                }
              }
            }

            if (ws.readyState !== 1) return;
            authed = true;
            clearTimeout(timer);
            allSockets.add(ws);

            if (hasMcpPage) {
              const p = m.page;
              const visibilityState = typeof p.visibilityState === 'string' ? p.visibilityState : p.visible === false ? 'hidden' : 'visible';
              socketMeta.set(ws, {
                pageId: assignedPageId,
                chatId: null,
                url: typeof p.url === 'string' ? p.url.slice(0, 2000) : '',
                title: typeof p.title === 'string' ? p.title.slice(0, 500) : '',
                visible: visibilityState === 'visible',
                visibilityState,
                focused: Boolean(p.focused),
                mcp: true,
                lastActiveAt: Date.now(),
                missedPings: 0,
                firstMissedAt: 0,
              });
              const grace = recentlyDisconnected.get(assignedPageId);
              if (grace) {
                clearTimeout(grace.timer);
                recentlyDisconnected.delete(assignedPageId);
                for (const fn of [...grace.waiters]) fn(ws);
              }
              broadcastAll({ t: 'mcp', mcp: publicMcpState() });
            }

            if (m.join === false) {
              ws.send(
                JSON.stringify({
                  t: 'presence',
                  pageId: assignedPageId,
                  serverNow: Date.now(),
                  mcp: publicMcpState(),
                }),
              );
            } else {
              join(openChat(m.chat));
            }
          } finally {
            handshaking = false;
          }
          while (bufferedMessages.length && ws.readyState === 1) {
            await handleSocketMessage(bufferedMessages.shift());
          }
          return;
        }

        if (m.t === 'joinChat') {
          join(openChat(m.chat));
        } else if (m.t === 'tabMeta') {
          const meta = socketMeta.get(ws);
          if (meta) {
            const prevUrl = meta.url;
            if (typeof m.url === 'string') meta.url = m.url.slice(0, 2000);
            if (typeof m.title === 'string') meta.title = m.title.slice(0, 500);
            if (typeof m.visibilityState === 'string') {
              meta.visibilityState = m.visibilityState;
              meta.visible = m.visibilityState === 'visible';
            } else if (typeof m.visible === 'boolean') {
              meta.visible = m.visible;
              meta.visibilityState = m.visible ? 'visible' : 'hidden';
            }
            if (typeof m.focused === 'boolean') meta.focused = m.focused;
            meta.lastActiveAt = Date.now();
            if (meta.url !== prevUrl) {
              const waiters = tabMetaWaiters.get(meta.pageId);
              if (waiters) {
                const page = {
                  pageId: meta.pageId,
                  url: meta.url,
                  title: meta.title,
                  visible: meta.visible,
                  visibilityState: meta.visibilityState,
                };
                for (const w of [...waiters]) {
                  if (meta.url !== w.fromUrl) w.resolve(page);
                }
              }
            }
          }
        } else if (m.t === 'mcpResult') {
          const pending = pendingMcpCalls.get(m.reqId);
          if (pending && pending.ws === ws) {
            clearTimeout(pending.timer);
            pendingMcpCalls.delete(m.reqId);
            if (m.ok) pending.resolve(m.result);
            else pending.reject(new Error(typeof m.error === 'string' && m.error ? m.error : 'MCP tool failed in browser.'));
          }
        } else if (m.t === 'mcpPong') {
          const pending = pendingMcpPings.get(m.reqId);
          if (pending && pending.ws === ws) {
            pending.resolve(m.page ?? null);
          }
        } else if (m.t === 'mcpConfig') {
          try {
            const incoming = m.config && typeof m.config === 'object' ? m.config : {};
            const patch = validateMcpLayer(incoming, 'mcp settings', { requireCustomTools: false });
            const existing = readUserMcp(mcpAt);
            const base = existing.damaged ? { ...OFF_MCP, tools: { ...OFF_MCP_TOOLS } } : existing;
            const nextUser = {
              mode: patch.mode ?? base.mode,
              autoAttach: patch.autoAttach ?? base.autoAttach,
              tools: patch.tools ? { ...OFF_MCP_TOOLS, ...base.tools, ...patch.tools } : { ...OFF_MCP_TOOLS, ...base.tools },
            };
            writeUserMcp(mcpAt, nextUser);
            ensureMcpWatcher();
            const eff = getEffectiveMcp({ silent: true });
            const mcp = publicMcpState(eff);
            ws.send(JSON.stringify({ t: 'mcpConfigSaved', mcp }));
            broadcastAll({ t: 'mcp', mcp });
          } catch (err) {
            ws.send(JSON.stringify({ t: 'mcpConfigError', error: err.message }));
          }
        } else if (m.t === 'new') join(openChat(null, m.agent ?? requireChat().agent));
        else if (m.t === 'history') ws.send(JSON.stringify({ t: 'history', query: m.query, chats: listChats(config, chats, String(m.query ?? '')) }));
        else if (m.t === 'open') {
          if (!chats.has(m.id) && !Chat.restore(config, m.id, turns, installedCache, resolveContext, buildAcpMcpServers, queueOptions)) {
            throw new Error('That chat is no longer there.');
          }
          join(openChat(m.id));
        } else if (m.t === 'delete') deleteChat(m.id);
        else if (m.t === 'undelete') undeleteChat(m.id);
        else if (m.t === 'prompt') {
          const activeChat = requireChat();
          if (gitBusy) throw new Error('A git action is still running. Send again when it is done.');
          const captures = (m.captures ?? []).slice(0, 10);
          attachAppStates(captures);
          await activeChat.prompt(String(m.text ?? ''), captures);
          if (captures.length) scheduleCapturePrune();
        } else if (m.t === 'queue') {
          // An answer of its own, with the id: the page then gives the message back to its writer.
          try {
            const activeChat = requireChat();
            const captures = (m.captures ?? []).slice(0, 10);
            attachAppStates(captures);
            activeChat.enqueue(String(m.text ?? ''), captures, { id: typeof m.id === 'string' ? m.id : undefined });
          } catch (err) {
            ws.send(JSON.stringify({ t: 'queueError', id: m.id, text: err.message }));
          }
        } else if (m.t === 'queueEdit') requireChat().editQueued(m.id, String(m.text ?? ''));
        else if (m.t === 'queueRemove') requireChat().removeQueued(m.id);
        else if (m.t === 'queueClear') requireChat().clearQueue();
        else if (m.t === 'queueResume') requireChat().resumeQueue();
        else if (m.t === 'queueSendNow') requireChat().sendQueuedNow(m.id);
        else if (m.t === 'cancel') requireChat().cancel();
        else if (m.t === 'answer') requireChat().answer(m.id, m.option);
        else if (m.t === 'set') await requireChat().set(m.id, m.value);
        else if (m.t === 'prefs') broadcastAll({ t: 'prefs', prefs: writePrefs(prefsAt, m.prefs) });
        else if (m.t === 'dictationConfig') {
          try {
            const incoming = m.config && typeof m.config === 'object' ? m.config : {};
            const current = getEffectiveDictation();
            const locked = current.locked ?? {};
            const existingUser = readUserDictation(dictationAt);
            const nextUser = { ...existingUser, ...(existingUser.apiKeys && { apiKeys: { ...existingUser.apiKeys } }) };
            const toValidate = {};
            for (const f of ['url', 'model', 'language', 'cleanup']) {
              if (!locked[f] && incoming[f] !== undefined) toValidate[f] = incoming[f];
            }
            const validated = validateDictationLayer(toValidate, 'dictation setup');
            for (const [k, v] of Object.entries(validated)) {
              if (k === 'url' && v === null) delete nextUser.url;
              else nextUser[k] = v;
            }
            const effectiveUrl = locked.url ? current.url : (nextUser.url ?? null);
            const effectiveOrigin = urlOrigin(effectiveUrl);
            if (!locked.apiKey) {
              if (incoming.clearApiKey === true) {
                if (effectiveOrigin && nextUser.apiKeys) {
                  delete nextUser.apiKeys[effectiveOrigin];
                  if (!Object.keys(nextUser.apiKeys).length) delete nextUser.apiKeys;
                }
              } else if (typeof incoming.apiKey === 'string' && incoming.apiKey.trim()) {
                if (!effectiveOrigin) throw new Error('Set a speech server URL before saving an API key.');
                nextUser.apiKeys ??= {};
                nextUser.apiKeys[effectiveOrigin] = incoming.apiKey.trim();
              }
            }
            writeUserDictation(dictationAt, nextUser);
            const dictation = publicDictation(getEffectiveDictation());
            ws.send(JSON.stringify({ t: 'dictationConfigSaved', dictation }));
            broadcastChat({ t: 'dictation', dictation });
          } catch (err) {
            ws.send(JSON.stringify({ t: 'dictationConfigError', error: err.message }));
          }
        } else if (m.t === 'git') ws.send(JSON.stringify({ t: 'git', repo: publicRepo(await readRepo(config.cwd)), agents: requireChat().agentOptions() }));
        else if (m.t === 'diagnostics') ws.send(JSON.stringify({ t: 'diagnostics', diagnostics: await buildDiagnostics() }));
        else if (m.t === 'pruneCaptures') {
          let reply; // always sent, or the button would stay disabled
          try {
            const result = runCapturePrune({ force: true });
            reply = { result, diagnostics: await buildDiagnostics() };
          } catch (err) {
            reply = { error: err.message, diagnostics: await buildDiagnostics().catch(() => null) };
          }
          ws.send(JSON.stringify({ t: 'capturesPruned', ...reply }));
        } else if (m.t === 'resolveSource') ws.send(JSON.stringify(resolveForWidget(m)));
        else if (m.t === 'branch') await gitAction(ws, () => changeBranch(requireChat(), String(m.name ?? ''), m.create === true));
        else if (m.t === 'commit') await gitAction(ws, () => commit(ws, requireChat(), m));
        else if (m.t === 'fileRead' || m.t === 'fileWrite' || m.t === 'revertTurn') {
          const activeChat = requireChat();
          const requestId = m.requestId;
          const itemId = String(m.itemId ?? '');
          const relPath = m.path !== undefined ? String(m.path) : undefined;
          const send = (payload) => ws.readyState === 1 && ws.send(JSON.stringify(payload));
          try {
            // `activeChat` is passed as it is now: join() can move this socket to another chat before these finish.
            if (m.t === 'fileRead') {
              const { content, hash } = await readTurnFile(activeChat, itemId, relPath);
              send({ t: 'fileData', requestId, itemId, path: relPath, content, hash });
            } else if (m.t === 'fileWrite') {
              const { hash } = await withGitLock(() => writeTurnFile(activeChat, itemId, relPath, m));
              send({ t: 'fileSaved', requestId, itemId, path: relPath, hash });
            } else {
              const paths = await withGitLock(() => revertTurn(activeChat, itemId, m.paths));
              send({ t: 'revertDone', requestId, itemId, paths });
            }
          } catch (err) {
            send({ t: 'fileError', requestId, itemId, path: relPath, code: err.code ?? 'error', text: await sanitizeGitError(config.cwd, err) });
          }
        }
      } catch (err) {
        fail(await sanitizeGitError(config.cwd, err));
        if (chat) ws.send(JSON.stringify({ t: 'status', busy: chat.busy, ready: Boolean(chat.ready), settings: chat.acp?.settings ?? [] }));
      }
    }

    ws.on('message', (raw) => {
      if (handshaking) {
        bufferedMessages.push(raw);
        return;
      }
      handleSocketMessage(raw);
    });
  }

  function upgrade(req, socket, head) {
    if (new URL(req.url, 'http://x').pathname !== `${base}/ws`) return false;
    if (!allowed(req)) socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    else wss.handleUpgrade(req, socket, head, onSocket);
    return true;
  }

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(idle);
    clearInterval(hourlyPruneTimer);
    clearTimeout(pruneDebounceTimer);
    clearTimeout(mcpWatchTimer);
    if (mcpWatcher) {
      quietly(() => mcpWatcher.close());
      mcpWatcher = null;
    }
    for (const entry of recentlyDisconnected.values()) {
      clearTimeout(entry.timer);
      for (const fn of [...entry.waiters]) fn(null);
    }
    recentlyDisconnected.clear();
    for (const pending of pendingMcpCalls.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Hub closed.'));
    }
    pendingMcpCalls.clear();
    for (const pending of pendingMcpPings.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Hub closed.'));
    }
    pendingMcpPings.clear();
    liveHubInstances.delete(hubInstanceId);
    chats.forEach((c) => c.stop());
    allSockets.forEach((ws) => ws.terminate());
    wss.close();
    // Undo ends here, so the captures of deleted chats can go.
    quietly(() => purgeDeletedRecords({ includeOwn: true, extraDeletedChats: [...deleted.values()] }));
    deleted.clear();
  }

  return { config, token, handle, upgrade, close, snapshotViteModules: sourceResolver.snapshotViteModules };
}

export async function startHub(options = {}) {
  let hubUrl = null;
  const hub = createHub({ ...options, getHubUrl: options.getHubUrl ?? (() => hubUrl) });
  const server = http.createServer((req, res) => hub.handle(req, res));
  server.on('upgrade', (req, socket, head) => hub.upgrade(req, socket, head) || socket.destroy());
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(hub.config.port, hub.config.host, resolve);
    });
  } catch (err) {
    hub.close();
    server.close();
    throw err;
  }
  if (options.unref) server.unref();
  const closeSync = () => {
    hub.close();
    server.closeAllConnections();
    server.close();
  };
  const addr = server.address();
  const port = addr.port;
  hubUrl = `http://${formatHostForUrl(addr)}:${port}`;
  return {
    ...hub,
    port,
    url: hubUrl,
    closeSync, // for exit handlers
    close: () => {
      hub.close();
      server.closeAllConnections();
      return new Promise((r) => server.close(r));
    },
  };
}
