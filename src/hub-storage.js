// The captures on disk: which ones deleted chats leave behind, when they are pruned, and the diagnostics about them.
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getInstalledAgents } from './agents.js';
import {
  CAPTURE_ID_RE,
  dataDir,
  exceedsLimits,
  listCaptureDirs,
  measureCaptures,
  pruneCaptures,
  pruneResult,
  verifySafeSubdir,
} from './captures.js';
import { projectFingerprint, urlOrigin } from './config.js';
import { readRepo } from './git.js';

const PRUNE_DELAY_MS = 60_000;
const HOURLY_MS = 60 * 60_000;
const OWNER_LEASE_MS = 24 * HOURLY_MS;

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

// Starts the timers at once. The MCP getters are only called later: the MCP part of the hub is made after this one.
export function createHubStorage({
  config, chats, deleted, installedCache, packageVersion, chatIdRe,
  getEffectiveDictation, getEffectiveMcp, countLiveMcpPages, mcpEndpointUrl,
  isClosed, quietly,
}) {
  const hubInstanceId = randomUUID();
  const chatCaptureCache = new Map(); // file -> { mtimeMs, size, captureIds }, so only changed chats are read again
  let pruneDebounceTimer = null;

  // A deleted chat's captures are noted on disk, so they are removed even if this hub never gets to close.
  function writeDeletedRecord(chatId, record) {
    if (!chatIdRe.test(chatId) || !verifySafeSubdir(config.cwd, 'deleted').safe) return;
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
    if (exists && safe && chatIdRe.test(chatId)) rmSync(path.join(dir, `${chatId}.json`), { force: true });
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
      if (!name.endsWith('.json') || !chatIdRe.test(chatId)) continue;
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
    if (isClosed()) return pruneResult();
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
    if (isClosed()) return;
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

  // Holds no secrets: it is shown in the chat box and served by /api/health.
  async function buildDiagnostics() {
    const installed = getInstalledAgents(config, { ttlMs: installedCache.ttlMs, now: installedCache.now?.() });
    const repo = await readRepo(config.cwd).catch(() => null);
    const eff = getEffectiveDictation();
    const mcpEff = getEffectiveMcp();
    const capStats = measureCaptures(config.cwd);
    return {
      version: packageVersion,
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

  return {
    noteDeleted,
    removeDeletedRecord,
    runCapturePrune,
    scheduleCapturePrune,
    buildDiagnostics,
    stopTimers() {
      clearInterval(hourlyPruneTimer);
      clearTimeout(pruneDebounceTimer);
    },
    removeLiveInstance: () => liveHubInstances.delete(hubInstanceId),
    // Undo ends when the hub closes, so the captures of deleted chats can go.
    finalizeDeletedOnClose: () => quietly(() => purgeDeletedRecords({ includeOwn: true, extraDeletedChats: [...deleted.values()] })),
  };
}
