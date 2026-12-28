import { randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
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
  prefsFile,
  publicDictation,
  readPrefs,
  readUserDictation,
  resolveEffectiveDictation,
  urlOrigin,
  validateDictationLayer,
  writePrefs,
  writeUserDictation,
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
import { askForMessage, commitAndPush, GitOpError, readFileForEdit, readRepo, revertPaths, switchBranch, writeFileEdit } from './git.js';
import { listChats } from './history.js';
import { RECORDER_DETAIL_CAP, createSourceResolver, originOf } from './sourcemap.js';

const MAX_BYTES = 80 * 1024 * 1024;
const require = createRequire(import.meta.url);
const PACKAGE_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const PRUNE_DELAY_MS = 60_000;
const HOURLY_MS = 60 * 60_000;
const OWNER_LEASE_MS = 24 * HOURLY_MS;
const CHAT_ID = /^[0-9a-f-]{36}$/;
const FILES = {
  '/widget.js': new URL('../widget/widget.js', import.meta.url),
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
  '/mark.svg': new URL('../widget/mark.svg', import.meta.url),
  '/mark.jpeg': new URL('../widget/mark.jpeg', import.meta.url),
  '/prefs.js': new URL('../widget/prefs.js', import.meta.url),
  '/redact.js': new URL('../widget/redact.js', import.meta.url),
  '/modern-screenshot.js': require.resolve('modern-screenshot').replace(/index\.c?js$/, 'index.mjs'),
};
const COMPANION = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ScreenSquire</title><style>html{color-scheme:light dark}body{margin:0}</style><body><script type="module" src="widget.js" data-companion></script></body></html>`;

const hostname = (host) => {
  try {
    return new URL(`http://${host}`).hostname;
  } catch {
    return '';
  }
};
const isLoopback = (name) => name === 'localhost' || name.endsWith('.localhost') || name === '127.0.0.1' || name === '[::1]';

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
  const installedCache = options.installedCache ?? {}; // { ttlMs, now }: how long the list of installed agents is kept
  const getEffectiveDictation = () => resolveEffectiveDictation(config, dictationAt);
  const sourceResolver = createSourceResolver({ cwd: config.cwd, viteServer: options.viteServer ?? null });
  const resolveContext = options.resolveContext ?? ((context) => sourceResolver.resolveContext(context));
  const chats = new Map();
  const deleted = new Map(); // kept in memory only, so a delete can be undone until the hub stops
  const sockets = new Set();
  const appStates = {}; // latest state pushed by each native app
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
  const isLocalPage = (req) =>
    ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) &&
    isLoopback(hostname(req.headers.host)) &&
    isLoopback(originHost(req)) &&
    !['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'cf-connecting-ip', 'x-real-ip'].some((h) => req.headers[h]);

  const broadcast = (msg) => {
    const live = [...sockets].filter((ws) => ws.readyState === 1);
    live.forEach((ws) => ws.send(JSON.stringify(msg)));
    return live.length;
  };

  // Holds no secrets: it is shown in the chat box and served by /api/health.
  async function buildDiagnostics() {
    const installed = getInstalledAgents(config, { ttlMs: installedCache.ttlMs, now: installedCache.now?.() });
    const repo = await readRepo(config.cwd).catch(() => null);
    const eff = getEffectiveDictation();
    const capStats = measureCaptures(config.cwd);
    return {
      version: PACKAGE_VERSION,
      node: process.version,
      agent: config.agent,
      agents: Object.entries(config.agents).map(([id, spec]) => ({ id, label: spec.label, installed: installed.includes(id) })),
      git: repo ? { branch: repo.branch, dirty: repo.files.length, github: repo.github ?? null } : null,
      dictation: {
        configured: Boolean(eff.url),
        origin: urlOrigin(eff.url),
        model: eff.model,
        hasKey: Boolean(eff.apiKey),
        cleanup: eff.cleanup !== false,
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
    const limits = { '/api/dictate': MAX_DICTATE_BODY_BYTES, '/api/dictate/clean': MAX_CLEAN_BODY_BYTES, '/api/dictate/test': MAX_TEST_BODY_BYTES };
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
    if (route === '/api/capture') {
      const images = body.images ?? (body.image ? [body.image] : []);
      try {
        images.forEach(parseDataUrl);
      } catch (err) {
        return reply(400, { error: err.message });
      }
      const context = { app, capturedAt: new Date().toISOString(), appState: { [app]: plain() } };
      const shown = broadcast({ t: 'attach', capture: { kind: 'screenshot', images, context } });
      return reply(shown ? 200 : 409, shown ? { ok: true, shown } : { error: 'No chat is open to receive it' });
    }
    if (route === '/api/trigger') {
      if (!['screen', 'clip'].includes(body.kind)) return reply(400, { error: 'kind must be "screen" or "clip"' });
      const shown = broadcast({ t: 'trigger', kind: body.kind });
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
      res.setHeader('access-control-allow-headers', 'authorization, content-type');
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

  function openChat(id, agent) {
    let chat = chats.get(id) ?? Chat.restore(config, id, turns, installedCache, resolveContext);
    if (!chat || (agent && chat.agent !== agent)) chat = new Chat(config, { agent: config.agents[agent] ? agent : config.agent, turns, installedCache, resolveContext });
    chats.set(chat.id, chat);
    return chat;
  }

  function deleteChat(id) {
    const chat = chats.get(id) ?? Chat.restore(config, id, turns, installedCache, resolveContext);
    if (!chat) return;
    if (chat.busy) throw new Error('The agent is still working in that chat. Stop it first.');
    chat.deletedAt = Date.now();
    noteDeleted(chat); // before the chat's file goes, or a crash in between would lose track of its captures
    chat.delete();
    chats.delete(id);
    deleted.set(id, chat);
    broadcast({ t: 'deleted', id });
  }

  function undeleteChat(id) {
    const chat = deleted.get(id);
    if (!chat) return;
    chat.undelete();
    quietly(() => removeDeletedRecord(id));
    deleted.delete(id);
    chats.set(id, chat);
    broadcast({ t: 'undeleted', id });
  }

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
      broadcast({ t: 'git', repo });
    }
  }
  async function gitAction(ws, run) {
    const done = (error) => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'gitDone', error }));
    try {
      await withGitLock(run);
      done();
    } catch (err) {
      done(err.message);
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

  async function commit(ws, chat, { paths, message }) {
    const model = chat.acp?.settings?.find((s) => s.id === 'model')?.value ?? chat.chosen.model;
    const r = await commitAndPush(config.cwd, {
      paths: (Array.isArray(paths) ? paths : []).map(String),
      message: String(message ?? ''),
      writeMessage: (changes) => askForMessage(config.agents[chat.agent], config.cwd, model, changes),
      onStep: (text) => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'gitStep', text })),
    });
    const what = r.message ? `Committed \`${r.sha.slice(0, 7)}\`` : 'Pushed';
    if (r.pushError) {
      chat.tell(`${r.message ? `${what} on \`${r.branch}\`, but it was not pushed.\n${r.message}` : `\`${r.branch}\` could not be pushed.`}`);
      return chat.add({ type: 'error', text: `Push failed: ${r.pushError}` });
    }
    chat.tell(`${what}${r.message ? ' and pushed' : ''} to \`${r.remote}/${r.branch}\`. [View on GitHub](${r.url})${r.message ? `\n${r.message}` : ''}`);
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

  function onSocket(ws) {
    let chat = null;
    let authed = false;
    const fail = (err) => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'error', text: err.message }));
    const join = (next) => {
      const last = chat;
      last?.clients.delete(ws);
      if (last !== next && !last?.clients.size) last?.rest(); // or every chat looked at would keep an agent running
      chat = next;
      chat.clients.add(ws);
      ws.send(JSON.stringify({ ...chat.snapshot(), dictation: publicDictation(getEffectiveDictation()) }));
      if (!chat.busy) chat.start().catch((err) => chat.busy || chat.add({ type: 'error', text: err.message }));
    };
    const timer = setTimeout(() => authed || ws.close(4401, 'No token'), 5000);
    ws.on('close', () => {
      clearTimeout(timer);
      sockets.delete(ws);
      chat?.clients.delete(ws);
    });
    ws.on('error', () => {});
    ws.on('message', async (raw) => {
      try {
        const m = JSON.parse(raw);
        if (!authed) {
          if (m.t !== 'hello' || !goodToken(m.token)) return ws.close(4401, 'Wrong token');
          authed = true;
          sockets.add(ws);
          return join(openChat(m.chat));
        }
        if (m.t === 'new') join(openChat(null, m.agent ?? chat.agent));
        else if (m.t === 'history') ws.send(JSON.stringify({ t: 'history', query: m.query, chats: listChats(config, chats, String(m.query ?? '')) }));
        else if (m.t === 'open') {
          if (!chats.has(m.id) && !Chat.restore(config, m.id, turns, installedCache, resolveContext)) throw new Error('That chat is no longer there.');
          join(openChat(m.id));
        } else if (m.t === 'delete') deleteChat(m.id);
        else if (m.t === 'undelete') undeleteChat(m.id);
        else if (m.t === 'prompt') {
          if (gitBusy) throw new Error('A git action is still running. Send again when it is done.');
          const captures = (m.captures ?? []).slice(0, 10);
          if (Object.keys(appStates).length) captures.forEach((c) => (c.context = { ...c.context, pushedState: appStates }));
          await chat.prompt(String(m.text ?? ''), captures);
          if (captures.length) scheduleCapturePrune();
        } else if (m.t === 'cancel') chat.cancel();
        else if (m.t === 'answer') chat.answer(m.id, m.option);
        else if (m.t === 'set') await chat.set(m.id, m.value);
        else if (m.t === 'prefs') broadcast({ t: 'prefs', prefs: writePrefs(prefsAt, m.prefs) });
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
            broadcast({ t: 'dictation', dictation });
          } catch (err) {
            ws.send(JSON.stringify({ t: 'dictationConfigError', error: err.message }));
          }
        } else if (m.t === 'git') ws.send(JSON.stringify({ t: 'git', repo: await readRepo(config.cwd), agents: chat.agentOptions() }));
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
        else if (m.t === 'branch') await gitAction(ws, () => changeBranch(chat, String(m.name ?? ''), m.create === true));
        else if (m.t === 'commit') await gitAction(ws, () => commit(ws, chat, m));
        else if (m.t === 'fileRead' || m.t === 'fileWrite' || m.t === 'revertTurn') {
          const requestId = m.requestId;
          const itemId = String(m.itemId ?? '');
          const relPath = m.path !== undefined ? String(m.path) : undefined;
          const send = (payload) => ws.readyState === 1 && ws.send(JSON.stringify(payload));
          try {
            // `chat` is passed as it is now: join() can move this socket to another chat before these finish.
            if (m.t === 'fileRead') {
              const { content, hash } = await readTurnFile(chat, itemId, relPath);
              send({ t: 'fileData', requestId, itemId, path: relPath, content, hash });
            } else if (m.t === 'fileWrite') {
              const { hash } = await withGitLock(() => writeTurnFile(chat, itemId, relPath, m));
              send({ t: 'fileSaved', requestId, itemId, path: relPath, hash });
            } else {
              const paths = await withGitLock(() => revertTurn(chat, itemId, m.paths));
              send({ t: 'revertDone', requestId, itemId, paths });
            }
          } catch (err) {
            send({ t: 'fileError', requestId, itemId, path: relPath, code: err.code ?? 'error', text: err.message });
          }
        }
      } catch (err) {
        fail(err);
        if (chat) ws.send(JSON.stringify({ t: 'status', busy: chat.busy, ready: Boolean(chat.ready), settings: chat.acp?.settings ?? [] }));
      }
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
    liveHubInstances.delete(hubInstanceId);
    chats.forEach((c) => c.stop());
    sockets.forEach((ws) => ws.terminate());
    wss.close();
    // Undo ends here, so the captures of deleted chats can go.
    quietly(() => purgeDeletedRecords({ includeOwn: true, extraDeletedChats: [...deleted.values()] }));
    deleted.clear();
  }

  return { config, token, handle, upgrade, close, snapshotViteModules: sourceResolver.snapshotViteModules };
}

export async function startHub(options = {}) {
  const hub = createHub(options);
  const server = http.createServer((req, res) => hub.handle(req, res));
  server.on('upgrade', (req, socket, head) => hub.upgrade(req, socket, head) || socket.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(hub.config.port, hub.config.host, resolve);
  });
  const { port } = server.address();
  return {
    ...hub,
    port,
    url: `http://127.0.0.1:${port}`,
    close: () => {
      hub.close();
      server.closeAllConnections();
      return new Promise((r) => server.close(r));
    },
  };
}
