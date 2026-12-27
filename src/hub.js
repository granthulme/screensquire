import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { WebSocketServer } from 'ws';
import { toPlain } from '../widget/redact.js';
import { parseDataUrl } from './captures.js';
import { Chat } from './chat.js';
import { loadConfig, loadToken, prefsFile, readPrefs, writePrefs } from './config.js';
import { askForMessage, commitAndPush, readRepo, switchBranch } from './git.js';
import { listChats } from './history.js';

const MAX_BYTES = 80 * 1024 * 1024;
const require = createRequire(import.meta.url);
const FILES = {
  '/widget.js': new URL('../widget/widget.js', import.meta.url),
  '/context.js': new URL('../widget/context.js', import.meta.url),
  '/capture.js': new URL('../widget/capture.js', import.meta.url),
  '/mark.svg': new URL('../widget/mark.svg', import.meta.url),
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

// Returns { handle, upgrade, close, url } so it can run alone or inside another dev server under `base`.
export function createHub(options = {}) {
  const config = options.config ?? loadConfig(options.cwd ?? process.cwd());
  const token = options.token ?? loadToken();
  const base = options.base ?? '';
  const prefsAt = options.prefsFile ?? prefsFile(); // read each time: hubs of other projects write it too
  const chats = new Map();
  const deleted = new Map(); // kept in memory only, so a delete can be undone until the hub stops
  const sockets = new Set();
  const appStates = {}; // latest state pushed by each native app
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BYTES });
  const idle = setInterval(() => chats.forEach((c) => c.releaseIfIdle()), 60_000);
  idle.unref();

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

  async function api(req, res, route) {
    const reply = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'POST') return reply(405, { error: 'Use POST' });
    if (route === '/token') {
      return isLocalPage(req) ? reply(200, { token }) : reply(403, { error: 'Pairing needed' });
    }
    if (!goodToken(/^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1])) return reply(401, { error: 'Wrong or missing token' });
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > MAX_BYTES) return reply(413, { error: 'Too large' });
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
      res.writeHead(200, { 'content-type': route.endsWith('.svg') ? 'image/svg+xml' : 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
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
    let chat = chats.get(id) ?? Chat.restore(config, id);
    if (!chat || (agent && chat.agent !== agent)) chat = new Chat(config, { agent: config.agents[agent] ? agent : config.agent });
    chats.set(chat.id, chat);
    return chat;
  }

  function deleteChat(id) {
    const chat = chats.get(id) ?? Chat.restore(config, id);
    if (!chat) return;
    if (chat.busy) throw new Error('The agent is still working in that chat. Stop it first.');
    chat.delete();
    chats.delete(id);
    deleted.set(id, chat);
    broadcast({ t: 'deleted', id });
  }

  function undeleteChat(id) {
    const chat = deleted.get(id);
    if (!chat) return;
    chat.undelete();
    deleted.delete(id);
    chats.set(id, chat);
    broadcast({ t: 'undeleted', id });
  }

  // One git action at a time, and never while an agent is editing.
  let gitBusy = false;
  async function gitAction(ws, run) {
    const done = (error) => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'gitDone', error }));
    if (gitBusy) return done('Another git action is still running.');
    if ([...chats.values()].some((c) => c.busy)) return done('The agent is still working. Stop it first, or wait.');
    gitBusy = true;
    try {
      await run();
      done();
    } catch (err) {
      done(err.message);
    } finally {
      gitBusy = false;
      const repo = await readRepo(config.cwd).catch(() => null);
      broadcast({ t: 'git', repo });
    }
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
      ws.send(JSON.stringify(chat.snapshot()));
      if (!chat.busy) chat.start().catch((err) => chat.add({ type: 'error', text: err.message }));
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
          if (!chats.has(m.id) && !Chat.restore(config, m.id)) throw new Error('That chat is no longer there.');
          join(openChat(m.id));
        } else if (m.t === 'delete') deleteChat(m.id);
        else if (m.t === 'undelete') undeleteChat(m.id);
        else if (m.t === 'prompt') {
          if (gitBusy) throw new Error('A git action is still running. Send again when it is done.');
          const captures = (m.captures ?? []).slice(0, 10);
          if (Object.keys(appStates).length) captures.forEach((c) => (c.context = { ...c.context, pushedState: appStates }));
          await chat.prompt(String(m.text ?? ''), captures);
        } else if (m.t === 'cancel') chat.cancel();
        else if (m.t === 'answer') chat.answer(m.id, m.option);
        else if (m.t === 'set') await chat.set(m.id, m.value);
        else if (m.t === 'prefs') broadcast({ t: 'prefs', prefs: writePrefs(prefsAt, m.prefs) });
        else if (m.t === 'git') ws.send(JSON.stringify({ t: 'git', repo: await readRepo(config.cwd) }));
        else if (m.t === 'branch') await gitAction(ws, () => changeBranch(chat, String(m.name ?? ''), m.create === true));
        else if (m.t === 'commit') await gitAction(ws, () => commit(ws, chat, m));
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
    clearInterval(idle);
    chats.forEach((c) => c.stop());
    sockets.forEach((ws) => ws.terminate());
    wss.close();
  }

  return { config, token, handle, upgrade, close };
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
