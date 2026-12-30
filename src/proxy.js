// Reverse proxy in front of any local dev server. It serves the hub under /__screensquire on the same origin and adds the
// widget to HTML pages, so that the app itself needs no change.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { Transform, pipeline } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { SECRET_VARS } from './acp.js';
import { loadConfig } from './config.js';
import { createHub, formatHostForUrl, hostname, isLoopback } from './hub.js';
import { collectEnvSecretValues } from './log-redact.js';
import { classifyTlsError } from './mcp.js';
import { isLoopbackUrl } from './mcp-stdio.js';
import { groupGone, signalGroup } from './process-group.js';
import { registerHub } from './registry.js';

export const PROXY_BASE = '/__screensquire';
export const MAX_HEAD_SCAN_BYTES = 64 * 1024;
const PROXY_HOP_HEADER = 'x-screensquire-proxy';
const WIDGET_SRC = `${PROXY_BASE}/widget.js`;
const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
const LOOPBACK_LITERALS = new Set(['localhost', '127.0.0.1', '[::1]']);
const DECOMPRESSORS = { gzip: createGunzip, 'x-gzip': createGunzip, deflate: createInflate, br: createBrotliDecompress };

const parseUrl = (raw, base) => {
  try {
    return new URL(raw, base);
  } catch {
    return null;
  }
};
// Many systems resolve `localhost` to 127.0.0.1 alone, but some dev servers listen on ::1 only. Node tries both in turn.
const lookupLocalhost = (_name, options, callback) => {
  const all = [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }];
  if (options.all) callback(null, all);
  else callback(null, all[0].address, all[0].family);
};
const effectivePort =(url) => url.port || (url.protocol === 'https:' ? '443' : '80');

// ---------- target ----------
// A URL, or just the port of a server on this machine.
export function parseTargetUrl(rawTarget, { allowRemoteTarget = false } = {}) {
  const target = String(rawTarget ?? '').trim();
  let expanded = target;
  if (/^\d{1,5}$/.test(target)) {
    const port = Number(target);
    if (port < 1 || port > 65535) throw new Error(`Invalid proxy target port "${target}": use 1 to 65535.`);
    expanded = `http://localhost:${port}`;
  }
  const url = parseUrl(expanded);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    throw new Error(`Invalid proxy target "${target}": use a port or an http:// or https:// URL.`);
  }
  if (url.username || url.password) throw new Error('The proxy target must not contain a user name or password.');
  if (!allowRemoteTarget && !isLoopbackUrl(url.href)) throw new Error(`Refusing non-loopback proxy target "${target}" without --allow-remote-target.`);
  return url;
}

// ---------- Content-Security-Policy ----------
const has = (tokens, token) => tokens.some((t) => t.toLowerCase() === token);
const isNonce = (t) => /^'nonce-/i.test(t);
const isHash = (t) => /^'sha(?:256|384|512)-/i.test(t);
const nonceOf = (tokens) => {
  for (const t of tokens) {
    const nonce = /^'nonce-([A-Za-z0-9+/=_-]+)'$/i.exec(t)?.[1];
    if (nonce) return nonce;
  }
  return null;
};
// Adds tokens to a directive, which starts as a copy of default-src if the policy does not have it.
function allow(policy, name, tokens) {
  const next = (policy.get(name) ?? policy.get('default-src') ?? []).filter((t) => t.toLowerCase() !== "'none'");
  for (const t of tokens) if (t && !has(next, t.toLowerCase())) next.push(t);
  policy.set(name, next);
}

// Lets the widget run under the app's own policies, changing no more of them than needed. `nonce` is for its <script>.
export function relaxDevCsp(headerValue, { wsOrigin, generateNonce = () => randomBytes(16).toString('base64') } = {}) {
  const policies = [headerValue ?? []].flat().flatMap((v) => String(v).split(',')).map((text) => {
    const policy = new Map();
    for (const part of text.split(';')) {
      const [name, ...tokens] = part.trim().split(/\s+/);
      if (name && !policy.has(name.toLowerCase())) policy.set(name.toLowerCase(), tokens); // the first of a name counts
    }
    return policy;
  }).filter((p) => p.size);
  if (!policies.length) return { header: headerValue, nonce: null };

  const scripts = policies.map((policy) => {
    const name = ['script-src-elem', 'script-src', 'default-src'].find((n) => policy.has(n));
    if (!name) return null;
    const tokens = policy.get(name);
    const strictDynamic = has(tokens, "'strict-dynamic'");
    return { policy, name: name === 'default-src' ? 'script-src' : name, strictDynamic, allowsSelf: !strictDynamic && (has(tokens, '*') || has(tokens, "'self'")), nonce: nonceOf(tokens) };
  }).filter((s) => s && !s.allowsSelf); // a nonce there would switch off its 'unsafe-inline'
  const strict = scripts.filter((s) => s.strictDynamic);
  const reused = [...strict, ...scripts].find((s) => s.nonce)?.nonce ?? null;
  const nonce = reused ?? (strict.length ? generateNonce() : null);
  for (const s of scripts) {
    if (s.strictDynamic) allow(s.policy, s.name, [`'nonce-${nonce}'`]);
    else if (!s.nonce || s.nonce !== nonce) allow(s.policy, s.name, ["'self'"]);
  }

  for (const policy of policies) {
    const styles = ['style-src-elem', 'style-src'].filter((n) => policy.has(n));
    if (!styles.length && policy.has('default-src')) styles.push('style-src');
    for (const name of styles) {
      // With a nonce or hash present, browsers ignore 'unsafe-inline'.
      policy.set(name, (policy.get(name) ?? policy.get('default-src')).filter((t) => !isNonce(t) && !isHash(t)));
      allow(policy, name, ["'unsafe-inline'"]);
    }
    for (const [name, tokens] of [['connect-src', ["'self'", wsOrigin]], ['img-src', ["'self'", 'data:', 'blob:']]]) {
      const current = policy.get(name) ?? policy.get('default-src');
      if (current && !has(current, '*')) allow(policy, name, tokens);
    }
  }
  const header = policies.map((p) => [...p].map(([name, tokens]) => [name, ...tokens].join(' ')).join('; ')).join(', ');
  return { header, nonce };
}

// ---------- HTML ----------
// All of this works on bytes. In a latin1 string every index is a byte offset, whatever the page's own encoding is.
const buildWidgetTag = (nonce = null) => `<script type="module" src="${WIDGET_SRC}" data-proxy${nonce ? ` nonce="${nonce}"` : ''}></script>`;
const isUtf16Charset = (contentType) => /charset\s*=\s*["']?\s*(?:utf-16|ucs-2)/i.test(contentType);
const hasUtf16Bom = (buf) => buf.length >= 2 && ((buf[0] === 0xfe && buf[1] === 0xff) || (buf[0] === 0xff && buf[1] === 0xfe));
const splice = (buf, index, tag) => Buffer.concat([buf.subarray(0, index), tag, buf.subarray(index)]);

// Where the widget goes: { status: 'found', index, kind }, 'pending' when a tag or comment is still incomplete, or 'none'.
function findHeadInsertionIndex(text) {
  const pending = { status: 'pending' };
  let seenDocRoot = false;
  let i = 0;
  while ((i = text.indexOf('<', i)) >= 0) {
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      if (end < 0) return pending;
      i = end + 3;
      continue;
    }
    if (text.length - i < 4 && '<!--'.startsWith(text.slice(i))) return pending;
    const name = /^<([a-z][a-z0-9-]*)/i.exec(text.slice(i, i + 64))?.[1].toLowerCase();
    if (name && i + 1 + name.length === text.length) return pending; // `<he` may become `<head`
    if (name === 'body') return { status: 'found', index: i, kind: 'body' };
    if (name && name !== 'html' && name !== 'head' && seenDocRoot) return { status: 'found', index: i, kind: 'implicit-head' };
    if (!name && !/^<[!?/]/.test(text.slice(i, i + 2))) {
      i++; // a bare `<` in text
      continue;
    }
    const end = text.indexOf('>', i);
    if (end < 0) return pending;
    if (name === 'head') return { status: 'found', index: end + 1, kind: 'head' };
    if (name === 'html' || /^<!doctype\s+html\b/i.test(text.slice(i, end + 1))) seenDocRoot = true;
    i = end + 1;
    if (/^(?:script|style|title|textarea)$/.test(name ?? '')) { // tags in there are text
      const close = text.slice(i).search(new RegExp(`</${name}`, 'i'));
      if (close < 0) return pending;
      i += close;
    }
  }
  return { status: 'none' };
}

// For a document in which no element was found in time. Anything without a doctype or <html> is a fragment and stays as it is.
function injectFallbackAfterDocRoot(buf, latin1, tagBuf) {
  let index = -1;
  for (const m of latin1.matchAll(/<!--[\s\S]*?(?:-->|$)|<!doctype\s+html\b[^>]*>|<html(?=[\s>/])[^>]*>/gi)) {
    if (!m[0].startsWith('<!--')) index = m.index + m[0].length;
  }
  return index < 0 ? { output: buf, injected: false } : { output: splice(buf, index, tagBuf), injected: true };
}

function injectBuffer(buf, nonce) {
  const latin1 = buf.toString('latin1');
  if (hasUtf16Bom(buf) || latin1.includes(WIDGET_SRC)) return { output: buf, injected: false };
  const tagBuf = Buffer.from(buildWidgetTag(nonce), 'latin1');
  const at = findHeadInsertionIndex(latin1);
  return at.status === 'found' ? { output: splice(buf, at.index, tagBuf), injected: true } : injectFallbackAfterDocRoot(buf, latin1, tagBuf);
}

// { output, injected } for a Buffer, { html, injected } for a string.
export function injectWidgetIntoHtml(input, { nonce = null } = {}) {
  if (Buffer.isBuffer(input)) return injectBuffer(input, nonce);
  const { output, injected } = injectBuffer(Buffer.from(String(input), 'utf8'), nonce);
  return { html: injected ? output.toString('utf8') : String(input), injected };
}

// Holds back only the start of the page, up to the place for the widget. Everything after that passes through as it comes.
export function createHtmlInjectStream({ nonce = null, maxScanBytes = MAX_HEAD_SCAN_BYTES } = {}) {
  const tagBuf = Buffer.from(buildWidgetTag(nonce), 'latin1');
  let chunks = [];
  let size = 0;
  let done = false;
  const finish = (output, callback) => {
    done = true;
    chunks = [];
    callback(null, output);
  };
  return new Transform({
    transform(chunk, _encoding, callback) {
      if (done) return callback(null, chunk);
      if (!chunk.length) return callback();
      chunks.push(chunk);
      size += chunk.length;
      const buf = Buffer.concat(chunks);
      const latin1 = buf.toString('latin1');
      if (hasUtf16Bom(buf) || latin1.includes(WIDGET_SRC)) return finish(buf, callback);
      const at = findHeadInsertionIndex(latin1);
      if (at.status === 'found') return finish(splice(buf, at.index, tagBuf), callback);
      if (size >= maxScanBytes) return finish(injectFallbackAfterDocRoot(buf, latin1, tagBuf).output, callback);
      chunks = [buf];
      callback();
    },
    flush(callback) {
      if (done || !chunks.length) return callback();
      callback(null, injectWidgetIntoHtml(Buffer.concat(chunks), { nonce }).output);
    },
  });
}

// ---------- headers ----------
function isSameTargetOrLoopbackAlias(url, targetUrl) {
  if (url.origin === targetUrl.origin) return true;
  return url.protocol === targetUrl.protocol && effectivePort(url) === effectivePort(targetUrl) &&
    LOOPBACK_LITERALS.has(url.hostname) && LOOPBACK_LITERALS.has(targetUrl.hostname);
}

// Redirects to the dev server become relative, so the browser stays on the proxy whatever address it uses for it.
export function rewriteLocationHeader(location, { targetUrl }) {
  if (typeof location !== 'string' || !/^https?:\/\//i.test(location)) return location;
  const url = parseUrl(location);
  if (!url || !isSameTargetOrLoopbackAlias(url, targetUrl)) return location;
  const pathname = url.pathname || '/';
  return `${pathname.startsWith('//') ? `/.${pathname}` : pathname}${url.search}${url.hash}`; // `//host` would leave the origin
}

export function rewriteSetCookieHeaders(cookies, { targetUrl, proxyHostname, targetProtocol, clientProtocol }) {
  if (cookies === undefined || cookies === null) return cookies;
  const targetIsLoopback = LOOPBACK_LITERALS.has(targetUrl.hostname);
  const rewrite = (cookie) => {
    const name = cookie.split('=', 1)[0].trim();
    let out = cookie.replace(/(;\s*domain\s*=\s*)([^;]*)/gi, (whole, _key, value) => {
      const domain = value.trim().replace(/^\./, '').toLowerCase();
      const matches = domain === targetUrl.hostname.toLowerCase() || (targetIsLoopback && (LOOPBACK_LITERALS.has(domain) || domain === '::1'));
      return matches ? `; Domain=${proxyHostname}` : whole;
    });
    // Browsers refuse these without Secure.
    const needsSecure = /^__(?:Host|Secure)-/.test(name) || /;\s*samesite\s*=\s*none\s*(?:;|$)/i.test(out);
    if (clientProtocol === 'http:' && targetProtocol === 'https:' && !needsSecure) out = out.replace(/;\s*secure\s*(?=;|$)/gi, '');
    return out;
  };
  return Array.isArray(cookies) ? cookies.map(rewrite) : rewrite(cookies);
}

const isAppFetch = (req) =>
  Boolean(req.headers.rsc || req.headers['next-router-prefetch']) || String(req.headers['x-requested-with'] ?? '').toLowerCase() === 'xmlhttprequest';

// Whether the request may be changed so that its answer can be. Strict, because scripts, media and fetches need their caching
// and range headers.
function isDocumentNavigationRequest(req) {
  if (req.method !== 'GET' || isAppFetch(req)) return false;
  const dest = req.headers['sec-fetch-dest'];
  return dest === undefined ? /text\/html/i.test(req.headers.accept ?? '') : dest.toLowerCase() === 'document';
}
// Whether the answer is a page to add the widget to. Never one in a frame.
function shouldInjectHtml(req, upRes) {
  if (req.method !== 'GET' || isAppFetch(req)) return false;
  const dest = req.headers['sec-fetch-dest'];
  if (dest !== undefined && dest.toLowerCase() !== 'document') return false;
  const { statusCode: status, headers } = upRes;
  if (status < 200 || status >= 600 || status === 204 || status === 206 || (status >= 300 && status < 400)) return false;
  const type = headers['content-type'] ?? '';
  if (!/^text\/html(?:\s*;|$)/i.test(type) || isUtf16Charset(type)) return false;
  const encoding = encodingOf(headers);
  return !encoding || encoding === 'identity' || Object.hasOwn(DECOMPRESSORS, encoding);
}
const encodingOf = (headers) => String(headers['content-encoding'] ?? '').trim().toLowerCase();

function detectClientProtocol(req) {
  if (req.socket?.encrypted) return 'https:';
  const forwarded = String(req.headers['x-forwarded-proto'] ?? '').split(',', 1)[0].trim().toLowerCase();
  return forwarded === 'https' ? 'https:' : 'http:';
}

function withoutHopByHop(headers) {
  const out = { ...headers };
  const named = String(headers.connection ?? '').split(',').map((name) => name.trim().toLowerCase());
  for (const name of [...HOP_BY_HOP, ...named]) delete out[name];
  return out;
}

// The dev server sees one consistent address, its own, so that its CSRF checks pass.
function upstreamHeaders(req, { targetUrl, proxyHost }) {
  const headers = withoutHopByHop(req.headers);
  for (const name of ['x-forwarded-host', 'x-forwarded-proto', 'forwarded', 'expect']) delete headers[name];
  headers.host = targetUrl.host;
  headers[PROXY_HOP_HEADER] = '1';
  for (const name of ['origin', 'referer']) {
    const url = headers[name] && parseUrl(headers[name]);
    if (!url || url.host.toLowerCase() !== proxyHost) continue;
    headers[name] = name === 'origin' ? targetUrl.origin : `${targetUrl.origin}${url.pathname}${url.search}${url.hash}`;
  }
  return headers;
}

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
function badGatewayPage(targetUrl, err) {
  const tls = classifyTlsError(err);
  const reason = tls.isTls
    ? 'Its HTTPS certificate is not trusted. Set NODE_EXTRA_CA_CERTS=/path/to/ca.pem in the environment, then start "screensquire proxy" again.'
    : 'Start your dev server, then reload this page.';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Waiting for the dev server</title>
<style>html{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:15vh auto;padding:0 1rem}</style></head>
<body><h1>Cannot reach the dev server</h1><p>ScreenSquire could not connect to <code>${escapeHtml(targetUrl.origin)}</code> (${escapeHtml(tls.code ?? err?.code ?? 'connection failed')}).</p><p>${escapeHtml(reason)}</p></body></html>`;
}

// ---------- proxy ----------
// Returns { hub, config, target, handle, upgrade, close }.
export function createDevProxy({ target, config = loadConfig(process.cwd()), token, prefsFile, dictationFile, mcpFile, allowRemoteTarget = false, getProxyUrl = () => null, nextDistDir } = {}) {
  const targetUrl = parseTargetUrl(target, { allowRemoteTarget });
  const getHubUrl = () => {
    const url = getProxyUrl();
    return url ? `${url}${PROXY_BASE}` : null;
  };
  const hub = createHub({ config, base: PROXY_BASE, token, prefsFile, dictationFile, mcpFile, getHubUrl, nextDistDir });
  const tunnels = new Set(); // sockets of upgraded connections, which the server no longer knows

  const knownHost = (name) => isLoopback(name) || config.allowedHosts.includes(name);
  // Only paths: `http://other/` or `//` in the request line is refused.
  const pathnameOf = (req) => (req.url.startsWith('/') && !req.url.startsWith('//') ? parseUrl(req.url, 'http://x')?.pathname : null) ?? null;
  const openUpstream = (req, headers) =>
    (targetUrl.protocol === 'https:' ? https : http).request({
      hostname: targetUrl.hostname.replace(/^\[|\]$/g, ''),
      port: effectivePort(targetUrl),
      method: req.method,
      path: req.url,
      headers,
      agent: false,
      autoSelectFamily: true,
      ...(targetUrl.hostname === 'localhost' && { lookup: lookupLocalhost }),
    });

  function handle(req, res) {
    const plain = (code, text, headers = {}) => res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', ...headers }).end(text);
    const pathname = pathnameOf(req);
    if (pathname === null) return plain(400, 'Bad request');
    if (pathname === PROXY_BASE) return res.writeHead(302, { location: `${PROXY_BASE}/` }).end();
    if (pathname.startsWith(`${PROXY_BASE}/`)) return hub.handle(req, res);
    // Before anything is forwarded, or a website could reach the dev server through DNS rebinding.
    if (!knownHost(hostname(req.headers.host))) return plain(403, 'This host is not allowed. See "allowedHosts" in screensquire.config.json.');
    if (req.headers[PROXY_HOP_HEADER]) return plain(508, 'Loop detected: the proxy target leads back to a ScreenSquire proxy.');

    const clientProtocol = detectClientProtocol(req);
    const { host: proxyHost, hostname: proxyHostname } = new URL(`${clientProtocol}//${req.headers.host}`);
    const headers = upstreamHeaders(req, { targetUrl, proxyHost });
    if (req.headers['transfer-encoding']) headers['transfer-encoding'] = 'chunked'; // or a DELETE body would go out unframed
    if (isDocumentNavigationRequest(req)) {
      headers['accept-encoding'] = 'identity';
      for (const name of ['if-none-match', 'if-modified-since', 'range']) delete headers[name];
    }

    let upReq;
    const fail = (err) => {
      req.unpipe();
      req.resume();
      if (res.headersSent) return void res.destroy();
      if (res.destroyed) return;
      res.writeHead(502, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(badGatewayPage(targetUrl, err));
    };
    try {
      upReq = openUpstream(req, headers);
    } catch {
      return plain(400, 'Bad request');
    }
    upReq.on('error', fail);
    upReq.on('response', (upRes) => {
      try {
        respond(upRes);
      } catch (err) {
        upRes.destroy(); // for example a header that Node refuses to send
        fail(err);
      }
    });
    res.on('close', () => {
      if (!res.writableFinished) upReq.destroy();
    });
    req.pipe(upReq);

    function respond(upRes) {
      if (upRes.statusCode >= 500) hub.serverLogs.noteHttp5xx({ method: req.method, path: pathname, status: upRes.statusCode });
      const out = withoutHopByHop(upRes.headers);
      if (out.location) out.location = rewriteLocationHeader(out.location, { targetUrl });
      if (out['set-cookie']) out['set-cookie'] = rewriteSetCookieHeaders(out['set-cookie'], { targetUrl, proxyHostname, targetProtocol: targetUrl.protocol, clientProtocol });
      const through = [];
      if (shouldInjectHtml(req, upRes)) {
        const wsOrigin = `${clientProtocol === 'https:' ? 'wss:' : 'ws:'}//${proxyHost}`;
        const { header, nonce } = relaxDevCsp(out['content-security-policy'], { wsOrigin });
        if (header) out['content-security-policy'] = header;
        const decompress = DECOMPRESSORS[encodingOf(upRes.headers)];
        if (decompress) through.push(decompress());
        through.push(createHtmlInjectStream({ nonce }));
        for (const name of ['content-length', 'content-encoding', 'etag', 'last-modified', 'accept-ranges', 'content-md5', 'digest', 'repr-digest', 'content-digest']) delete out[name];
        out['cache-control'] = 'no-store'; // or a reload could reuse the page with its original policy
      }
      res.writeHead(upRes.statusCode, upRes.statusMessage, out);
      res.flushHeaders(); // event streams may send nothing for a while
      pipeline(upRes, ...through, res, () => {}); // tears down both sides on an error
    }
  }

  function upgrade(req, socket, head) {
    socket.on('error', () => socket.destroy());
    const refuse = (status) => {
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`, () => socket.destroy());
    };
    const pathname = pathnameOf(req);
    if (pathname === null) return refuse('400 Bad Request');
    if (pathname === PROXY_BASE || pathname.startsWith(`${PROXY_BASE}/`)) return hub.upgrade(req, socket, head) || refuse('404 Not Found');
    const { origin } = req.headers;
    if (!knownHost(hostname(req.headers.host)) || (origin && !knownHost(parseUrl(origin)?.hostname ?? ''))) return refuse('403 Forbidden');
    if (req.headers[PROXY_HOP_HEADER]) return refuse('508 Loop Detected');

    const clientProtocol = detectClientProtocol(req);
    const { host: proxyHost } = new URL(`${clientProtocol}//${req.headers.host}`);
    const headers = { ...upstreamHeaders(req, { targetUrl, proxyHost }), connection: 'Upgrade', upgrade: req.headers.upgrade };
    delete headers['content-length'];
    const track = (s) => {
      tunnels.add(s);
      s.on('close', () => tunnels.delete(s));
    };
    const writeHead = (upRes, skip, extra = '') => {
      let text = `HTTP/1.1 ${upRes.statusCode} ${upRes.statusMessage}\r\n`;
      for (let i = 0; i < upRes.rawHeaders.length; i += 2) {
        if (!skip.includes(upRes.rawHeaders[i].toLowerCase())) text += `${upRes.rawHeaders[i]}: ${upRes.rawHeaders[i + 1]}\r\n`;
      }
      socket.write(`${text}${extra}\r\n`, 'latin1');
    };
    let upReq;
    try {
      upReq = openUpstream(req, headers);
    } catch {
      return refuse('400 Bad Request');
    }
    track(socket);
    socket.on('close', () => upReq.destroy());
    upReq.on('error', () => {
      if (socket.bytesWritten) socket.destroy();
      else refuse('502 Bad Gateway');
    });
    upReq.on('upgrade', (upRes, upSocket, upHead) => {
      track(upSocket);
      upSocket.on('error', () => upSocket.destroy());
      upSocket.on('close', () => socket.destroy());
      socket.on('close', () => upSocket.destroy());
      if (socket.destroyed) return upSocket.destroy();
      writeHead(upRes, []);
      if (upHead.length) socket.write(upHead);
      if (head.length) upSocket.write(head);
      socket.pipe(upSocket).pipe(socket);
    });
    // Refused. The connection must end here: whatever came next on it would reach the dev server unchecked.
    upReq.on('response', (upRes) => {
      writeHead(upRes, HOP_BY_HOP, 'Connection: close\r\n');
      socket.resume();
      socket.on('finish', () => socket.destroy());
      upRes.on('error', () => socket.destroy());
      upRes.pipe(socket);
    });
    upReq.end();
  }

  function close() {
    hub.close();
    for (const socket of tunnels) socket.destroy();
  }

  return { hub, config, target: targetUrl, handle, upgrade, close };
}

// ---------- the dev server ----------
const STOP_AFTER_MS = 3000;
const liveProxyChildren = new Set(); // killers of dev servers that still run
process.on('exit', () => liveProxyChildren.forEach((killNow) => killNow()));

// Starts the dev server and passes on what it prints. Its errors also go to the hub. Rejects when it cannot be started.
async function runDevServer([command, ...args], { cwd, serverLogs, stdout = process.stdout, stderr = process.stderr }) {
  const env = { ...process.env };
  for (const k of SECRET_VARS) delete env[k];
  const extraSecretValues = collectEnvSecretValues(env);
  const isWindows = process.platform === 'win32';
  const child = spawn(command, args, { cwd, env, stdio: ['inherit', 'pipe', 'pipe'], detached: !isWindows, windowsHide: true, shell: isWindows });
  const killNow = () => signalGroup(child, 'SIGKILL');
  liveProxyChildren.add(killNow);

  // Everything it has started ends with it, or a leftover server would keep the port.
  let ending = null;
  const endGroup = () => (ending ??= (async () => {
    const goneWithin = (ms) => {
      const end = Date.now() + ms;
      return groupGone(child, () => Date.now() > end);
    };
    signalGroup(child, 'SIGTERM');
    await goneWithin(STOP_AFTER_MS);
    if (killNow()) await goneWithin(1000);
    liveProxyChildren.delete(killNow);
  })());

  let stopping = false;
  child.once('exit', (code, signal) => {
    if (!stopping && code !== 0) serverLogs.ingest({ message: signal ? `Dev server process was ended by ${signal}` : `Dev server process exited with code ${code}` });
    endGroup();
  });
  const decoder = new StringDecoder('utf8'); // a character can be cut in two
  child.stdout.pipe(stdout, { end: false });
  child.stderr.pipe(stderr, { end: false });
  child.stderr.on('data', (chunk) => serverLogs.ingestStderr(decoder.write(chunk), { extraSecretValues }));
  try {
    await once(child, 'spawn'); // rejects on 'error'
  } catch (err) {
    liveProxyChildren.delete(killNow);
    const why = { ENOENT: 'it is not installed or not on PATH', EACCES: 'it may not be executed' }[err.code] ?? err.message;
    throw new Error(`Could not start "${command}": ${why}.`, { cause: err });
  }
  child.on('error', () => {}); // a signal that could not be sent
  return {
    stop() {
      stopping = true;
      return endGroup();
    },
  };
}

// With `childCommand`, an array, the dev server is started too, and ends with the proxy.
export async function startDevProxy(options = {}) {
  let url = null;
  let reg = null;
  let devServer = null;
  let closing = null;
  const proxy = createDevProxy({ ...options, config: options.config ?? loadConfig(options.cwd ?? process.cwd()), getProxyUrl: () => url });
  const { config, target } = proxy;
  const server = http.createServer(proxy.handle);
  server.on('upgrade', proxy.upgrade);
  const close = () => (closing ??= (async () => {
    reg?.unregister();
    proxy.close();
    server.closeAllConnections();
    await Promise.all([devServer?.stop(), new Promise((resolve) => server.close(resolve))]);
  })());
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, resolve);
    });
  } catch (err) {
    await close();
    throw err;
  }
  const { port } = server.address();
  if (isLoopbackUrl(target.href) && Number(effectivePort(target)) === port) {
    await close();
    throw new Error(`The proxy target ${target.origin} is the proxy's own port. Point it at your dev server, or pick another port with --port.`);
  }
  url = `http://${formatHostForUrl(server.address())}:${port}`;
  if (options.register !== false) reg = registerHub(config.cwd, { url: `${url}${PROXY_BASE}`, mode: 'proxy' });
  if (options.childCommand?.length) { // only now that the proxy has its port
    try {
      devServer = await runDevServer(options.childCommand, { cwd: config.cwd, serverLogs: proxy.hub.serverLogs, stdout: options.stdout, stderr: options.stderr });
    } catch (err) {
      await close();
      throw err;
    }
  }
  const startPath = (target.pathname || '/') + target.search;
  return { ...proxy, port, url, startPath, openUrl: startPath === '/' ? url : `${url}${startPath}`, targetUrl: target.origin, close };
}
