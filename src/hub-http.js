// The hub over HTTP: the widget's files, the companion page, the REST API and the MCP endpoint.
import { createHmac } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { toPlain } from '../widget/redact.js';
import { CAPTURE_ID_RE, parseDataUrl, verifySafeSubdir } from './captures.js';
import { Chat } from './chat.js';
import { projectFingerprint, readPrefs, readUserDictation, urlOrigin, validateDictationLayer } from './config.js';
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
import { MAX_MCP_BODY_BYTES, SUPPORTED_PROTOCOLS } from './mcp.js';
import { MISSING_REPORT_PAGE, REPORT_HEADERS } from './report.js';
import { MAX_LOG_BODY_BYTES } from './server-logs.js';

const require = createRequire(import.meta.url);

// Every file the browser may load. A widget module that is not listed here is not served.
export const WIDGET_FILES = {
  '/widget.js': new URL('../widget/widget.js', import.meta.url),
  '/app.js': new URL('../widget/app.js', import.meta.url),
  '/context.js': new URL('../widget/context.js', import.meta.url),
  '/capture.js': new URL('../widget/capture.js', import.meta.url),
  '/dom.js': new URL('../widget/dom.js', import.meta.url),
  '/picker.js': new URL('../widget/picker.js', import.meta.url),
  '/style-editor.js': new URL('../widget/style-editor.js', import.meta.url),
  '/annotate.js': new URL('../widget/annotate.js', import.meta.url),
  '/layout.js': new URL('../widget/layout.js', import.meta.url),
  '/triage.js': new URL('../widget/triage.js', import.meta.url),
  '/audit.js': new URL('../widget/audit.js', import.meta.url),
  '/audit-ui.js': new URL('../widget/audit-ui.js', import.meta.url),
  '/verify.js': new URL('../widget/verify.js', import.meta.url),
  '/diff.js': new URL('../widget/diff.js', import.meta.url),
  '/stack.js': new URL('../widget/stack.js', import.meta.url),
  '/mcp.js': new URL('../widget/mcp.js', import.meta.url),
  '/fab.js': new URL('../widget/fab.js', import.meta.url),
  '/git-ui.js': new URL('../widget/git-ui.js', import.meta.url),
  '/settings.js': new URL('../widget/settings.js', import.meta.url),
  '/dictation.js': new URL('../widget/dictation.js', import.meta.url),
  '/captures-ui.js': new URL('../widget/captures-ui.js', import.meta.url),
  '/mark.svg': new URL('../widget/mark.svg', import.meta.url),
  '/prefs.js': new URL('../widget/prefs.js', import.meta.url),
  '/report.js': new URL('../widget/report.js', import.meta.url),
  '/redact.js': new URL('../widget/redact.js', import.meta.url),
  '/flow.js': new URL('../widget/flow.js', import.meta.url),
  '/modern-screenshot.js': require.resolve('modern-screenshot').replace(/index\.c?js$/, 'index.mjs'),
};
const COMPANION = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ScreenSquire</title><style>html{color-scheme:light dark}body{margin:0}</style><body><script type="module" src="widget.js" data-companion></script></body></html>`;

const NO_LOG_TEXT = 'Give a "message" or a "stack"';
// What is wrong with the body of POST /api/log, or null.
function logProblem(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'Body must be a JSON object';
  for (const key of ['message', 'stack', 'method', 'url']) if (body[key] != null && typeof body[key] !== 'string') return `"${key}" must be a string`;
  if (body.level != null && !['error', 'warn'].includes(body.level)) return '"level" must be "error" or "warn"';
  if (body.status != null && !(Number.isInteger(body.status) && body.status >= 100 && body.status <= 599)) return '"status" must be an HTTP status';
  return body.message?.trim() || body.stack?.trim() ? null : NO_LOG_TEXT;
}

export function createHubHttp({
  config, token, base, prefsAt, dictationAt, chats, turns, installedCache, appStates,
  maxBytes, chatIdRe, goodToken, allowed, isDirectLocal, isLocalPage,
  getEffectiveDictation, mcp, storage, broadcastChat, serverLogs, reportStore,
}) {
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
      const chatId = chatIdRe.test(rawChatId) ? rawChatId : null;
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
    const saved = /^\/api\/captures\/([^/]+)\/([^/]+)$/.exec(route);
    if (saved) {
      if (req.method !== 'GET') return reply(405, { error: 'Use GET' });
      if (!goodToken(/^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1])) return reply(401, { error: 'Wrong or missing token' });
      const [, id, file] = saved;
      const ext = /^image-(?:[1-9]|1[0-2])\.(png|jpg|webp)$/.exec(file)?.[1];
      if (!CAPTURE_ID_RE.test(id) || !ext) return reply(400, { error: 'Invalid capture' });
      let image = null;
      try {
        const { exists, safe, dir } = verifySafeSubdir(config.cwd, 'captures', id);
        const at = exists && safe ? path.join(dir, file) : null;
        if (at && lstatSync(at).isFile()) image = readFileSync(at);
      } catch {
        // pruned
      }
      if (!image) return reply(404, { error: 'That capture is no longer there' });
      res.writeHead(200, { 'content-type': { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' }[ext], 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
      return res.end(image);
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
      '/api/log': MAX_LOG_BODY_BYTES,
    };
    const limit = limits[route] ?? maxBytes;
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
    if (route === '/api/log') {
      const problem = logProblem(body);
      if (problem) return reply(400, { error: problem });
      const { message, stack, level, method, url, status } = body;
      const entry = serverLogs.ingest({ message, stack, level, method, url, status });
      return entry ? reply(200, { ok: true, id: entry.serverId }) : reply(400, { error: NO_LOG_TEXT });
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

  // A report that an agent has prepared. Only for a browser on this computer that opens the page itself, and never for a script
  // of another site, so this comes before the CORS headers.
  function showReport(req, res, id) {
    const reply = (code, body, headers = {}) => res.writeHead(code, { ...REPORT_HEADERS, 'content-type': `text/${body.startsWith('<') ? 'html' : 'plain'}; charset=utf-8`, ...headers }).end(body);
    if (req.headers.origin || !isDirectLocal(req)) return reply(403, 'Open this page in a browser on the computer that runs ScreenSquire.');
    if (req.method !== 'GET') return reply(405, 'Use GET', { allow: 'GET' });
    const html = reportStore.page(id);
    return html ? reply(200, html) : reply(404, MISSING_REPORT_PAGE);
  }

  function handle(req, res, next) {
    const { pathname } = new URL(req.url, 'http://x');
    if (!pathname.startsWith(`${base}/`)) return next ? next() : res.writeHead(404).end();
    const route = pathname.slice(base.length);
    if (!allowed(req)) return res.writeHead(403).end('This host or origin is not allowed. See "allowedHosts" in screensquire.config.json.');
    if (route.startsWith('/report/')) return showReport(req, res, route.slice('/report/'.length));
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
    if (WIDGET_FILES[route]) {
      const contentType = route.endsWith('.svg') ? 'image/svg+xml' : /\.jpe?g$/.test(route) ? 'image/jpeg' : 'text/javascript; charset=utf-8';
      res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-cache' });
      return res.end(readFileSync(WIDGET_FILES[route]));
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

  return { handle };
}
