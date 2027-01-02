import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { Chat } from './chat.js';
import { createCheckRunner } from './checks.js';
import { dictationFile, loadConfig, loadToken, mcpFile, prefsFile, publicChecks, resolveEffectiveDictation } from './config.js';
import { createHubHttp } from './hub-http.js';
import { createHubMcp } from './hub-mcp.js';
import { createHubStorage } from './hub-storage.js';
import { createHubWs } from './hub-ws.js';
import { collectEnvSecretValues } from './log-redact.js';
import { MCP_CALL_BUDGET_MS } from './mcp.js';
import { registerHub } from './registry.js';
import { createReportStore } from './report.js';
import { createServerLogStore } from './server-logs.js';
import { createSourceResolver } from './sourcemap.js';

const MAX_BYTES = 80 * 1024 * 1024;
const PACKAGE_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const CHAT_ID = /^[0-9a-f-]{36}$/;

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

// Returns { handle, upgrade, close, serverLogs, snapshotViteModules } so it can run alone or inside another dev server under `base`.
export function createHub(options = {}) {
  const config = options.config ?? loadConfig(options.cwd ?? process.cwd());
  const token = options.token ?? loadToken();
  const tokenIsFromFile = options.token === undefined;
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
  const hubInstanceId = randomUUID();
  const serverLogs = createServerLogStore({
    hubInstanceId, sourceResolver,
    onError: (error, { updated }) => broadcastChat({ t: 'serverError', hubInstanceId, error, updated }),
  });
  const resolveContext = options.resolveContext ?? ((context) => sourceResolver.resolveContext(context, { lookupServerError: serverLogs.getById }));
  const checkRunner = createCheckRunner({ cwd: config.cwd, checks: config.checks ?? {}, sourceResolver });
  const autoCheckIds = publicChecks(config).filter((c) => c.auto).map((c) => c.id);
  const chats = new Map();
  const anyChatBusy = () => [...chats.values()].some((c) => c.busy);
  const deleted = new Map(); // kept in memory only, so a delete can be undone until the hub stops
  const allSockets = new Set(); // every authenticated WS (chat + presence-only)
  const chatSockets = new Set(); // ONLY sockets that have joined a chat
  const socketMeta = new Map(); // ws -> { pageId, chatId, url, title, visible, visibilityState, focused, mcp, lastActiveAt, missedPings, firstMissedAt }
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

  let closed = false;
  const isClosed = () => closed;
  const quietly = (run) => {
    try {
      return run();
    } catch {
      return undefined; // cleaning up must never take the host dev server down
    }
  };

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

  // When the project was last changed from here. A server error last seen before that may be fixed. The time is that of the
  // files and not of the turn's end, or errors from after the last edit would count as older. `root`: what the paths start from.
  let latestChangedMtimeMs = 0;
  function noteChangedFiles(files, root = config.cwd) {
    for (const f of files) {
      let mtimeMs;
      try {
        ({ mtimeMs } = statSync(path.join(root, f.path)));
      } catch {
        mtimeMs = Date.now(); // deleted
      }
      latestChangedMtimeMs = Math.max(latestChangedMtimeMs, mtimeMs);
    }
  }

  // First of the parts, as its clean-up starts at once. What it asks of the MCP part it asks later.
  const storage = createHubStorage({
    config, chats, deleted, installedCache, packageVersion: PACKAGE_VERSION, chatIdRe: CHAT_ID, hubInstanceId,
    getEffectiveDictation, getEffectiveMcp: () => mcp.getEffectiveMcp(), countLiveMcpPages: () => mcp.countLiveMcpPages(), mcpEndpointUrl,
    isClosed, quietly,
  });

  const reportStore = createReportStore({
    version: PACKAGE_VERSION, cwd: config.cwd, sanitizeText: sourceResolver.sanitizeText, isLoopback, getHubUrl,
    getSecretValues: () => collectEnvSecretValues({ ...process.env, screensquire_hub_token: token, screensquire_dictation_api_key: getEffectiveDictation().apiKey }),
  });

  const mcp = createHubMcp({
    config, mcpAt, token, tokenIsFromFile, isLoopback, packageVersion: PACKAGE_VERSION,
    allSockets, socketMeta, appStates, sourceResolver,
    mcpEndpointUrl, mcpReconnectGraceMs, mcpCallBudgetMs, mcpNavUnloadWaitMs: options.mcpNavUnloadWaitMs ?? 12_000,
    broadcastAll, isClosed, quietly,
    getRecentServerErrors: (opts) => serverLogs.recent(opts),
    getServerErrorGroups: (opts) => serverLogs.groupedRecent({ ...opts, resolvedBeforeMs: latestChangedMtimeMs }),
    createReport: reportStore.create,
  });

  const queueOptions = {
    canDrain: () => !closed && !wsLayer.isGitBusy(), // so a turn that is still ending when the hub closes starts no other
    onCapturesSaved: (n) => n > 0 && storage.scheduleCapturePrune(),
    onFilesChanged: noteChangedFiles,
    beforeTurn: () => checkRunner.cancelAllAndWait(), // a check can write to the project, which the turn would be blamed for
    afterTurn: (chat, { changesItem, turnFailed, cancelled, stopReason, drainPending }) => {
      if (!autoCheckIds.length || !changesItem || turnFailed || cancelled || stopReason !== 'end_turn' || drainPending) return;
      if (closed || anyChatBusy() || wsLayer.isGitBusy()) return;
      quietly(() => wsLayer.startChecksForItem(chat, changesItem.id, autoCheckIds));
    },
  };
  function openChat(id, agent) {
    let chat = chats.get(id) ?? Chat.restore(config, id, turns, installedCache, resolveContext, mcp.buildAcpMcpServers, queueOptions);
    if (!chat || (agent && chat.agent !== agent)) {
      chat = new Chat(config, {
        agent: config.agents[agent] ? agent : config.agent,
        turns,
        installedCache,
        resolveContext,
        getMcpServers: mcp.buildAcpMcpServers,
        ...queueOptions,
      });
    }
    chats.set(chat.id, chat);
    return chat;
  }

  function deleteChat(id) {
    const chat = chats.get(id) ?? Chat.restore(config, id, turns, installedCache, resolveContext, mcp.buildAcpMcpServers, queueOptions);
    if (!chat) return;
    if (chat.busy) throw new Error('The agent is still working in that chat. Stop it first.');
    checkRunner.cancelChat(id);
    chat.deletedAt = Date.now();
    storage.noteDeleted(chat); // before the chat's file goes, or a crash in between would lose track of its captures
    chat.delete();
    chats.delete(id);
    deleted.set(id, chat);
    broadcastChat({ t: 'deleted', id });
  }

  function undeleteChat(id) {
    const chat = deleted.get(id);
    if (!chat) return;
    chat.undelete();
    quietly(() => storage.removeDeletedRecord(id));
    deleted.delete(id);
    chats.set(id, chat);
    broadcastChat({ t: 'undeleted', id });
  }

  const httpLayer = createHubHttp({
    config, token, base, prefsAt, dictationAt, chats, turns, installedCache, appStates,
    maxBytes: MAX_BYTES, chatIdRe: CHAT_ID, goodToken, allowed, isDirectLocal, isLocalPage,
    getEffectiveDictation, mcp, storage, broadcastChat, serverLogs, reportStore,
  });

  const wsLayer = createHubWs({
    config, base, prefsAt, dictationAt, mcpAt, wss, chats, allSockets, chatSockets, socketMeta, turns, installedCache,
    sourceResolver, resolveContext, attachAppStates, goodToken, allowed, getEffectiveDictation,
    mcp, storage, openChat, deleteChat, undeleteChat, broadcastChat, broadcastAll, queueOptions, checkRunner, anyChatBusy,
    hubInstanceId, serverLogs,
  });

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(idle);
    storage.stopTimers();
    mcp.close();
    reportStore.clear();
    storage.removeLiveInstance();
    checkRunner.cancelAll();
    serverLogs.close();
    chats.forEach((c) => c.stop());
    allSockets.forEach((ws) => ws.terminate());
    wss.close();
    storage.finalizeDeletedOnClose();
    deleted.clear();
  }

  return { config, token, handle: httpLayer.handle, upgrade: wsLayer.upgrade, close, serverLogs, snapshotViteModules: sourceResolver.snapshotViteModules };
}

// `mode`, and `register: false`, are about the entry in .screensquire/hub.json, through which other processes find this hub.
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
  let reg = null;
  const closeSync = () => {
    reg?.unregister();
    hub.close();
    server.closeAllConnections();
    server.close();
  };
  const addr = server.address();
  const port = addr.port;
  hubUrl = `http://${formatHostForUrl(addr)}:${port}`;
  if (options.register !== false) reg = registerHub(hub.config.cwd, { url: hubUrl, mode: options.mode ?? 'standalone' });
  return {
    ...hub,
    port,
    url: hubUrl,
    closeSync, // for exit handlers
    close: () => {
      reg?.unregister();
      hub.close();
      server.closeAllConnections();
      return new Promise((r) => server.close(r));
    },
  };
}
