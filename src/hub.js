import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { OFF_MCP, OFF_MCP_TOOLS } from '../widget/prefs.js';
import { toPlain } from '../widget/redact.js';
import { parseDataUrl } from './captures.js';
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
import { createHubMcp } from './hub-mcp.js';
import { createHubStorage } from './hub-storage.js';
import { MAX_MCP_BODY_BYTES, MCP_CALL_BUDGET_MS, SUPPORTED_PROTOCOLS } from './mcp.js';
import { RECORDER_DETAIL_CAP, createSourceResolver, originOf } from './sourcemap.js';

const MAX_BYTES = 80 * 1024 * 1024;
const require = createRequire(import.meta.url);
const PACKAGE_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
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

// Returns { handle, upgrade, close, snapshotViteModules } so it can run alone or inside another dev server under `base`.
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
  const resolveContext = options.resolveContext ?? ((context) => sourceResolver.resolveContext(context));
  const chats = new Map();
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

  // First of the parts, as its clean-up starts at once. What it asks of the MCP part it asks later.
  const storage = createHubStorage({
    config, chats, deleted, installedCache, packageVersion: PACKAGE_VERSION, chatIdRe: CHAT_ID,
    getEffectiveDictation, getEffectiveMcp: () => mcp.getEffectiveMcp(), countLiveMcpPages: () => mcp.countLiveMcpPages(), mcpEndpointUrl,
    isClosed, quietly,
  });

  const mcp = createHubMcp({
    config, mcpAt, token, tokenIsFromFile, isLoopback, packageVersion: PACKAGE_VERSION,
    allSockets, socketMeta, appStates, sourceResolver,
    mcpEndpointUrl, mcpReconnectGraceMs, mcpCallBudgetMs,
    broadcastAll, isClosed, quietly,
  });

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
      const result = await mcp.mcpServer.handleRequest(payload, { chatId, protocolHeader });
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
      return res.end(JSON.stringify({ mcp: mcp.publicMcpState() }));
    }
    if (route === '/api/health') {
      if (req.method !== 'GET') return reply(405, { error: 'Use GET' });
      if (!goodToken(/^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1])) return reply(401, { error: 'Wrong or missing token' });
      const diagnostics = await storage.buildDiagnostics();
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
      const result = await mcp.runMcpSelfTest(body);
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
    onCapturesSaved: (n) => n > 0 && storage.scheduleCapturePrune(),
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
          mcp: mcp.publicMcpState(),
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
      mcp.handleSocketClosed(ws, meta);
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
              mcp.handleReconnectGrace(assignedPageId, ws);
              broadcastAll({ t: 'mcp', mcp: mcp.publicMcpState() });
            }

            if (m.join === false) {
              ws.send(
                JSON.stringify({
                  t: 'presence',
                  pageId: assignedPageId,
                  serverNow: Date.now(),
                  mcp: mcp.publicMcpState(),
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
            mcp.notifyTabNavigation(meta, prevUrl);
          }
        } else if (m.t === 'mcpResult') {
          mcp.handleMcpResult(ws, m);
        } else if (m.t === 'mcpPong') {
          mcp.handleMcpPong(ws, m);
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
            mcp.ensureMcpWatcher();
            const eff = mcp.getEffectiveMcp({ silent: true });
            const saved = mcp.publicMcpState(eff);
            ws.send(JSON.stringify({ t: 'mcpConfigSaved', mcp: saved }));
            broadcastAll({ t: 'mcp', mcp: saved });
          } catch (err) {
            ws.send(JSON.stringify({ t: 'mcpConfigError', error: err.message }));
          }
        } else if (m.t === 'new') join(openChat(null, m.agent ?? requireChat().agent));
        else if (m.t === 'history') ws.send(JSON.stringify({ t: 'history', query: m.query, chats: listChats(config, chats, String(m.query ?? '')) }));
        else if (m.t === 'open') {
          if (!chats.has(m.id) && !Chat.restore(config, m.id, turns, installedCache, resolveContext, mcp.buildAcpMcpServers, queueOptions)) {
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
          if (captures.length) storage.scheduleCapturePrune();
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
        else if (m.t === 'diagnostics') ws.send(JSON.stringify({ t: 'diagnostics', diagnostics: await storage.buildDiagnostics() }));
        else if (m.t === 'pruneCaptures') {
          let reply; // always sent, or the button would stay disabled
          try {
            const result = storage.runCapturePrune({ force: true });
            reply = { result, diagnostics: await storage.buildDiagnostics() };
          } catch (err) {
            reply = { error: err.message, diagnostics: await storage.buildDiagnostics().catch(() => null) };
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
    storage.stopTimers();
    mcp.close();
    storage.removeLiveInstance();
    chats.forEach((c) => c.stop());
    allSockets.forEach((ws) => ws.terminate());
    wss.close();
    storage.finalizeDeletedOnClose();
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
