import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, test } from 'node:test';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import WebSocket, { WebSocketServer } from 'ws';
import { loadConfig } from '../src/config.js';
import { startHub } from '../src/hub.js';
import {
  MAX_HEAD_SCAN_BYTES, PROXY_BASE, createDevProxy, createHtmlInjectStream, injectWidgetIntoHtml, parseTargetUrl, relaxDevCsp, rewriteLocationHeader,
  rewriteSetCookieHeaders, startDevProxy,
} from '../src/proxy.js';

const tmp = mkdtempSync(path.join(tmpdir(), 'screensquire-proxy-'));
const cli = path.join(import.meta.dirname, '../bin/cli.js');
const savedXdg = process.env.XDG_CONFIG_HOME;
process.env.XDG_CONFIG_HOME = path.join(tmp, 'xdg');
after(() => {
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
  rmSync(tmp, { recursive: true, force: true });
});

const TAG = `<script type="module" src="${PROXY_BASE}/widget.js" data-proxy></script>`;
const PAGE = '<!doctype html><html><head><title>App</title></head><body>Hi</body></html>';
const fake = { label: 'Fake', command: process.execPath, args: [path.join(import.meta.dirname, 'fake-agent.js')] };
const configFor = (more = {}) => loadConfig(tmp, { agent: 'fake', agents: { fake }, port: 0, ...more });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function upstream(t, handler, { host = '127.0.0.1', onUpgrade } = {}) {
  const server = http.createServer(handler);
  if (onUpgrade) server.on('upgrade', onUpgrade);
  server.listen(0, host);
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return server.address().port;
}
async function proxyTo(t, target, { config = {}, ...more } = {}) {
  const proxy = await startDevProxy({ target: String(target), config: configFor(config), ...more });
  t.after(() => proxy.close());
  return proxy;
}
// Plain requests, because fetch() does not let a test choose Host and similar headers.
function request(proxy, pathname, { method = 'GET', headers = {}, body, onChunk } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.port, path: pathname, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => {
        chunks.push(c);
        onChunk?.(c);
      });
      res.on('error', reject);
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, buf, text: buf.toString('utf8') });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}
const DOCUMENT = { accept: 'text/html,*/*', 'sec-fetch-dest': 'document' };
const streamed = async (chunks, options) => {
  const stream = createHtmlInjectStream(options);
  const out = [];
  stream.on('data', (c) => out.push(c));
  for (const c of chunks) stream.write(c);
  stream.end();
  await once(stream, 'end');
  return Buffer.concat(out);
};

// ---------- target ----------
test('parseTargetUrl takes ports and loopback URLs, and refuses the rest', () => {
  assert.equal(parseTargetUrl('3000').href, 'http://localhost:3000/');
  assert.equal(parseTargetUrl(' 3000 ').port, '3000');
  for (const url of ['http://localhost:3000', 'http://127.0.0.1:1', 'http://[::1]:3000', 'https://foo.localhost']) assert.ok(parseTargetUrl(url), url);
  assert.throws(() => parseTargetUrl('http://example.com'), /Refusing non-loopback proxy target "http:\/\/example\.com" without --allow-remote-target\./);
  assert.equal(parseTargetUrl('http://example.com', { allowRemoteTarget: true }).hostname, 'example.com');
  for (const bad of ['0', '70000', '', undefined, 'ftp://localhost', 'localhost:3000', 'http://me:pw@localhost']) assert.throws(() => parseTargetUrl(bad), Error, String(bad));
});

test('the target path only shows in openUrl, and is never put before a request', async (t) => {
  const seen = [];
  const port = await upstream(t, (req, res) => res.end(seen.push(req.url) && 'ok'));
  const proxy = await proxyTo(t, `http://localhost:${port}/app?tab=1`);
  assert.equal(proxy.openUrl, `${proxy.url}/app?tab=1`);
  assert.equal(proxy.targetUrl, `http://localhost:${port}`);
  await request(proxy, '/assets/main.js?v=2');
  assert.deepEqual(seen, ['/assets/main.js?v=2']);
});

test('a port reaches servers on 127.0.0.1 only and on ::1 only', async (t) => {
  for (const host of ['127.0.0.1', '::1']) {
    let port;
    try {
      port = await upstream(t, (_req, res) => res.end(host), { host });
    } catch {
      t.diagnostic(`${host} is not available`);
      continue;
    }
    assert.equal((await request(await proxyTo(t, port), '/')).text, host);
  }
});

// ---------- what is left alone ----------
test('media, scripts, fetches and frames pass through with their own headers', async (t) => {
  let seen;
  const port = await upstream(t, (req, res) => {
    seen = req.headers;
    if (req.url === '/video.mp4') return res.writeHead(206, { 'content-type': 'video/mp4', 'content-range': 'bytes 0-15/99' }).end(Buffer.alloc(16));
    if (req.url === '/app.js') return res.writeHead(304, { etag: '"v1"' }).end();
    res.writeHead(200, { 'content-type': 'text/html', etag: '"x"' }).end(PAGE);
  });
  const proxy = await proxyTo(t, port);
  const video = await request(proxy, '/video.mp4', { headers: { accept: '*/*', range: 'bytes=0-15' } });
  assert.deepEqual([video.status, video.buf.length, seen.range], [206, 16, 'bytes=0-15']);
  const script = await request(proxy, '/app.js', { headers: { accept: '*/*', 'if-none-match': '"v1"', 'accept-encoding': 'gzip, br' } });
  assert.deepEqual([script.status, seen['if-none-match'], seen['accept-encoding']], [304, '"v1"', 'gzip, br']);
  for (const dest of ['empty', 'iframe', 'frame']) {
    const res = await request(proxy, '/part', { headers: { accept: 'text/html', 'sec-fetch-dest': dest, 'if-none-match': '"x"', 'accept-encoding': 'gzip' } });
    assert.deepEqual([res.text, res.headers.etag, seen['if-none-match'], seen['accept-encoding']], [PAGE, '"x"', '"x"', 'gzip'], dest);
  }
  for (const headers of [{ rsc: '1' }, { 'next-router-prefetch': '1' }, { 'x-requested-with': 'XMLHttpRequest' }]) {
    assert.equal((await request(proxy, '/part', { headers: { accept: 'text/html', ...headers } })).text, PAGE);
  }
});

test('a request body arrives whole, also a chunked one of a DELETE', async (t) => {
  const port = await upstream(t, async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    res.end(`${req.method} ${body}`);
  });
  const proxy = await proxyTo(t, port);
  assert.equal((await request(proxy, '/', { method: 'POST', body: 'a=1' })).text, 'POST a=1');
  assert.equal((await request(proxy, '/', { method: 'DELETE', headers: { 'transfer-encoding': 'chunked' }, body: 'gone' })).text, 'DELETE gone');
});

// ---------- injection ----------
test('the widget goes first in <head>, once, and never into fragments', () => {
  const inject = (html, options) => injectWidgetIntoHtml(html, options).html;
  assert.equal(inject('<!doctype html><HTML><HEAD lang="en"><title>x</title>'), `<!doctype html><HTML><HEAD lang="en">${TAG}<title>x</title>`);
  assert.equal(inject('<!--<head>--><html><head><p>'), `<!--<head>--><html><head>${TAG}<p>`);
  assert.equal(inject('<html><header>x</header>'), `<html>${TAG}<header>x</header>`);
  assert.equal(inject('<html><body class="a">x'), `<html>${TAG}<body class="a">x`);
  assert.equal(inject('<!doctype html><title>Hi</title><p>x'), `<!doctype html>${TAG}<title>Hi</title><p>x`);
  assert.equal(inject('<!doctype html>just text'), `<!doctype html>${TAG}just text`);
  assert.match(inject('<head></head>', { nonce: 'n1' }), /data-proxy nonce="n1"><\/script>/);
  for (const same of ['<div>partial</div>', '<script>"<head>"</script>', `<head><script src="${PROXY_BASE}/widget.js"></script></head>`]) {
    assert.deepEqual(injectWidgetIntoHtml(same), { html: same, injected: false });
  }
});

test('bytes of the app are never changed, whatever their encoding and wherever chunks are cut', async () => {
  const html = Buffer.from('<!doctype html><!-- 🚀 漢字 --><html><head lang="en"><title>🚀 漢字</title></head><body>漢🚀</body></html>');
  const at = html.indexOf('<title>');
  const expected = Buffer.concat([html.subarray(0, at), Buffer.from(TAG), html.subarray(at)]);
  for (let cut = 1; cut < html.length; cut++) assert.deepEqual(await streamed([html.subarray(0, cut), html.subarray(cut)]), expected, `cut at ${cut}`);
  assert.deepEqual(await streamed([...html].map((b) => Buffer.from([b]))), expected);

  const latin = Buffer.concat([Buffer.from('<html><head>'), Buffer.from([0x80, 0xe9]), Buffer.from('</head>')]);
  assert.deepEqual(await streamed([latin]), Buffer.concat([Buffer.from(`<html><head>${TAG}`), Buffer.from([0x80, 0xe9]), Buffer.from('</head>')]));

  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<html><head></head></html>', 'utf16le')]);
  assert.deepEqual(await streamed([utf16]), utf16);
  assert.equal(injectWidgetIntoHtml(utf16).injected, false);
  assert.equal((await streamed([Buffer.from('<div>part'), Buffer.from('ial</div>')])).toString(), '<div>partial</div>');
});

test('a long start without any element gets the widget after the doctype', async () => {
  const filler = `<!--${'x'.repeat(MAX_HEAD_SCAN_BYTES)}-->`;
  const out = (await streamed([Buffer.from(`<!doctype html>${filler.slice(0, -3)}`), Buffer.from('--><p>late</p>')])).toString();
  assert.ok(out.startsWith(`<!doctype html>${TAG}<!--xx`));
  assert.ok(out.endsWith('x--><p>late</p>'));
});

test('pages stream: the start arrives before the server has finished', async (t) => {
  for (const [start, expected] of [
    ['<head></head><body><p>shell</p>', `<head>${TAG}</head><body><p>shell</p>`],
    ['<!doctype html><title>Hi</title><p>shell</p>', `<!doctype html>${TAG}<title>Hi</title><p>shell</p>`],
  ]) {
    let finish;
    const port = await upstream(t, (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.write(start);
      finish = () => res.end('<p>streamed</p>');
    });
    let first;
    const res = await request(await proxyTo(t, port), '/', {
      headers: DOCUMENT,
      onChunk: (c) => {
        first ??= c.toString();
        finish(); // only ever called because the start got through
      },
    });
    assert.equal(first, expected);
    assert.equal(res.text, `${expected}<p>streamed</p>`);
  }
});

test('compressed and UTF-16 pages', async (t) => {
  const encoders = { gzip: gzipSync, br: brotliCompressSync, deflate: deflateSync };
  let asked;
  const port = await upstream(t, (req, res) => {
    asked = req.headers['accept-encoding'];
    const name = req.url.slice(1);
    if (name === 'utf16') return res.writeHead(200, { 'content-type': 'text/html; charset=utf-16le' }).end(Buffer.from(PAGE, 'utf16le'));
    res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': name }).end(encoders[name](PAGE));
  });
  const proxy = await proxyTo(t, port);
  for (const name of Object.keys(encoders)) {
    const res = await request(proxy, `/${name}`, { headers: { ...DOCUMENT, 'accept-encoding': 'gzip, br' } });
    assert.equal(res.text, PAGE.replace('<head>', `<head>${TAG}`), name);
    assert.deepEqual([res.headers['content-encoding'], asked], [undefined, 'identity']);
  }
  assert.deepEqual((await request(proxy, '/utf16', { headers: DOCUMENT })).buf, Buffer.from(PAGE, 'utf16le'));
});

// ---------- CSP ----------
test('relaxDevCsp changes each policy no more than it needs', () => {
  const wsOrigin = 'ws://localhost:4747';
  const relax = (value) => relaxDevCsp(value, { wsOrigin, generateNonce: () => 'gen' });
  assert.deepEqual(relax("style-src 'self' 'nonce-x' 'sha256-abc='; script-src 'self' 'nonce-x' 'strict-dynamic'"), {
    header: "style-src 'self' 'unsafe-inline'; script-src 'self' 'nonce-x' 'strict-dynamic'", nonce: 'x',
  });
  assert.deepEqual(relax("script-src 'nonce-a' 'strict-dynamic', script-src 'self' 'unsafe-inline'"), {
    header: "script-src 'nonce-a' 'strict-dynamic', script-src 'self' 'unsafe-inline'", nonce: 'a',
  });
  assert.deepEqual(relax(["script-src 'strict-dynamic'", "script-src 'self' 'unsafe-inline'"]), {
    header: "script-src 'strict-dynamic' 'nonce-gen', script-src 'self' 'unsafe-inline'", nonce: 'gen',
  });
  assert.deepEqual(relax("script-src 'nonce-a'; script-src-elem 'self'"), { header: "script-src 'nonce-a'; script-src-elem 'self'", nonce: null });
  assert.deepEqual(relax("script-src 'nonce-a'"), { header: "script-src 'nonce-a'", nonce: 'a' });
  assert.deepEqual(relax("script-src https://cdn.example 'unsafe-inline'"), { header: "script-src https://cdn.example 'unsafe-inline' 'self'", nonce: null });
  assert.equal(relax('img-src https://cdn.example.com').header, "img-src https://cdn.example.com 'self' data: blob:");
  assert.equal(relax("img-src 'none'").header, "img-src 'self' data: blob:");
  assert.equal(relax("connect-src 'self'").header, `connect-src 'self' ${wsOrigin}`);
  assert.equal(relax('connect-src *; img-src *').header, 'connect-src *; img-src *');
  assert.equal(relax("default-src 'none'").header,
    `default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self' ${wsOrigin}; img-src 'self' data: blob:`);
  assert.deepEqual(relax(undefined), { header: undefined, nonce: null });
});

test('a page is always fresh, with the widget and the relaxed policy', async (t) => {
  const seen = [];
  const port = await upstream(t, (req, res) => {
    seen.push(req.headers);
    const headers = {
      'content-security-policy': "script-src 'strict-dynamic'; connect-src 'self'", 'last-modified': 'Mon, 01 Jan 2024 00:00:00 GMT', etag: '"a"',
      'accept-ranges': 'bytes', digest: 'x', 'content-digest': 'x', 'cache-control': 'max-age=99', 'content-type': 'text/html',
    };
    if (req.headers['if-modified-since'] || req.headers['if-none-match']) return res.writeHead(304, headers).end();
    res.writeHead(200, { ...headers, 'content-length': PAGE.length }).end(PAGE);
  });
  const proxy = await proxyTo(t, port);
  for (const kind of [{ accept: 'text/html' }, { 'sec-fetch-dest': 'document' }]) {
    const res = await request(proxy, '/', { headers: { ...kind, 'if-modified-since': 'Mon, 01 Jan 2024 00:00:00 GMT', 'if-none-match': '"a"', range: 'bytes=0-1' } });
    assert.equal(res.status, 200);
    const nonce = /data-proxy nonce="([^"]+)"/.exec(res.text)[1];
    assert.equal(res.headers['content-security-policy'], `script-src 'strict-dynamic' 'nonce-${nonce}'; connect-src 'self' ws://127.0.0.1:${proxy.port}`);
    assert.equal(res.headers['cache-control'], 'no-store');
    for (const name of ['etag', 'last-modified', 'accept-ranges', 'digest', 'content-digest', 'content-length']) assert.equal(res.headers[name], undefined, name);
  }
  for (const headers of seen) for (const name of ['if-modified-since', 'if-none-match', 'range']) assert.equal(headers[name], undefined, name);
});

// ---------- identity ----------
test('origin, cookies, redirects and policy follow the address the browser used', async (t) => {
  let seen;
  let port;
  port = await upstream(t, (req, res) => {
    seen = req.headers;
    if (req.url === '/go') return res.writeHead(302, { location: `http://localhost:${port}/dash?x=1`, 'set-cookie': ['a=1; Domain=localhost; Secure', 'b=2'] }).end();
    res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "connect-src 'self'" }).end(PAGE);
  });
  const proxy = await proxyTo(t, port, { config: { allowedHosts: ['dev.example.test'] } });
  for (const host of [`localhost:${proxy.port}`, `127.0.0.1:${proxy.port}`, 'dev.example.test']) {
    const page = await request(proxy, '/', { headers: { ...DOCUMENT, host, origin: `http://${host}`, referer: `http://${host}/from?q=1` } });
    assert.deepEqual([seen.host, seen.origin, seen.referer], [`localhost:${port}`, `http://localhost:${port}`, `http://localhost:${port}/from?q=1`], host);
    assert.equal(page.headers['content-security-policy'], `connect-src 'self' ws://${host}`);
    const go = await request(proxy, '/go', { headers: { host } });
    assert.equal(go.headers.location, '/dash?x=1');
    assert.deepEqual(go.headers['set-cookie'], [`a=1; Domain=${host.split(':')[0]}; Secure`, 'b=2']);
  }
  await request(proxy, '/', { headers: { origin: 'https://evil.example', referer: 'https://evil.example/x' } });
  assert.deepEqual([seen.origin, seen.referer], ['https://evil.example', 'https://evil.example/x'], 'other sites stay visible to the CSRF check');

  const tunnel = { host: 'dev.example.test', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'dev.example.test', forwarded: 'proto=https', origin: 'https://dev.example.test' };
  const page = await request(proxy, '/', { headers: { ...DOCUMENT, ...tunnel } });
  assert.equal(page.headers['content-security-policy'], "connect-src 'self' wss://dev.example.test");
  assert.equal(seen.origin, `http://localhost:${port}`);
  for (const name of ['x-forwarded-proto', 'x-forwarded-host', 'forwarded']) assert.equal(seen[name], undefined, name);
  const go = await request(proxy, '/go', { headers: tunnel });
  assert.equal(go.headers.location, '/dash?x=1');
  assert.match(go.headers['set-cookie'][0], /; Secure$/);
});

test('CSRF checks as in Rails and Django pass', async (t) => {
  const port = await upstream(t, (req, res) => {
    const { host } = new URL(req.headers.origin);
    const rails = host === (req.headers['x-forwarded-host'] ?? req.headers.host);
    const django = host === req.headers.host && new URL(req.headers.referer).host === req.headers.host;
    res.writeHead(rails && django ? 200 : 403).end();
  });
  const proxy = await proxyTo(t, port);
  const host = `127.0.0.1:${proxy.port}`;
  const headers = { origin: `http://${host}`, referer: `http://${host}/form`, 'x-forwarded-host': 'other.test', forwarded: 'host=other.test' };
  assert.equal((await request(proxy, '/', { method: 'POST', headers, body: 'x' })).status, 200);
  assert.equal((await request(proxy, '/', { method: 'POST', headers: { ...headers, origin: 'https://evil.example' }, body: 'x' })).status, 403);
});

test('rewriteLocationHeader', () => {
  const targetUrl = new URL('http://localhost:3000');
  const to = (location) => rewriteLocationHeader(location, { targetUrl });
  for (const host of ['localhost', '127.0.0.1', '[::1]']) assert.equal(to(`http://${host}:3000/a?b=1#c`), '/a?b=1#c');
  assert.equal(to('http://localhost:3000//evil.example/x?a=1'), '/.//evil.example/x?a=1');
  assert.equal(new URL(to('http://localhost:3000//evil.example/x'), 'http://localhost:4747/').host, 'localhost:4747');
  for (const same of ['/rel', 'rel', '//cdn.example/x', 'https://example.com/', 'http://localhost:3001/', 'https://localhost:3000/', undefined, '']) assert.equal(to(same), same);
});

test('rewriteSetCookieHeaders', () => {
  const targetUrl = new URL('https://localhost:3000');
  const rewrite = (cookies, more = {}) => rewriteSetCookieHeaders(cookies, { targetUrl, proxyHostname: 'dev.test', targetProtocol: 'https:', clientProtocol: 'http:', ...more });
  assert.deepEqual(rewrite(['a=1; Secure; Path=/', 'b=2; Path=/; secure']), ['a=1; Path=/', 'b=2; Path=/']);
  for (const kept of ['__Host-a=1; Secure; Path=/', '__Secure-a=1; Secure', 'a=1; SameSite=None; Secure', 'a=1; Domain=example.com']) assert.equal(rewrite(kept), kept);
  assert.equal(rewrite('a=1; Secure', { clientProtocol: 'https:' }), 'a=1; Secure');
  assert.equal(rewrite('a=1; domain=.LOCALHOST; Path=/'), 'a=1; Domain=dev.test; Path=/');
  assert.equal(rewrite('a=1; Domain=127.0.0.1'), 'a=1; Domain=dev.test');
  assert.equal(rewrite(undefined), undefined);
});

// ---------- upgrades ----------
test('WebSockets: ours go to the hub, all others to the dev server', async (t) => {
  const wss = new WebSocketServer({ noServer: true });
  let seen;
  let serverSide;
  const port = await upstream(t, (_req, res) => res.end(), {
    onUpgrade: (req, socket, head) => {
      seen = req.headers;
      wss.handleUpgrade(req, socket, head, (ws) => {
        serverSide = ws;
        ws.send('hello');
        ws.on('message', (m) => ws.send(`echo ${m}`));
      });
    },
  });
  const proxy = await proxyTo(t, port, { token: 'secret-token' });
  const base = `ws://127.0.0.1:${proxy.port}`;
  const ws = new WebSocket(`${base}/_next/webpack-hmr`, { origin: `http://127.0.0.1:${proxy.port}` });
  const messages = [];
  ws.on('message', (m) => {
    messages.push(String(m));
    if (messages.length === 1) ws.send('x');
  });
  while (messages.length < 2) await once(ws, 'message');
  assert.deepEqual(messages, ['hello', 'echo x']);
  assert.deepEqual([seen.host, seen.origin], [`localhost:${port}`, `http://localhost:${port}`]);
  ws.close();
  await once(serverSide, 'close');

  const second = new WebSocket(`${base}/hmr`);
  await once(second, 'message');
  serverSide.terminate();
  await once(second, 'close');

  seen = null;
  const own = new WebSocket(`${base}${PROXY_BASE}/ws`, { origin: `http://127.0.0.1:${proxy.port}` });
  await once(own, 'open');
  assert.equal(seen, null);
  own.terminate();
});

const rawExchange = (port, text) => new Promise((resolve, reject) => {
  let out = '';
  const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
  socket.on('data', (d) => (out += d)).on('close', () => resolve(out)).on('error', reject);
});
const upgradeText = (host, more = '') => `GET /hmr HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGVzdA==\r\n${more}\r\n`;

test('a refused upgrade ends the connection, so nothing can follow on it', async (t) => {
  let requests = 0;
  const port = await upstream(t, (_req, res) => res.end(String(requests++)), {
    onUpgrade: (_req, socket) => socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: keep-alive\r\nKeep-Alive: timeout=5\r\nX-Why: login\r\nContent-Length: 4\r\n\r\nnope'),
  });
  const proxy = await proxyTo(t, port);
  const out = await rawExchange(proxy.port, `${upgradeText('127.0.0.1')}GET /admin HTTP/1.1\r\nHost: evil.example\r\n\r\n`);
  assert.match(out, /^HTTP\/1\.1 401 Unauthorized\r\n/);
  assert.match(out, /X-Why: login\r\n/);
  assert.match(out, /Connection: close\r\n/);
  assert.doesNotMatch(out, /keep-alive/i);
  assert.ok(out.endsWith('\r\n\r\nnope'));
  assert.equal(requests, 0);
});

test('upgrades have the same guards as requests', async (t) => {
  let reached = 0;
  const port = await upstream(t, (_req, res) => res.end(), { onUpgrade: (_req, socket) => socket.destroy(void reached++) });
  const proxy = await proxyTo(t, port);
  assert.match(await rawExchange(proxy.port, upgradeText('evil.example')), /^HTTP\/1\.1 403 /);
  assert.match(await rawExchange(proxy.port, upgradeText('127.0.0.1', 'Origin: https://evil.example\r\n')), /^HTTP\/1\.1 403 /);
  assert.match(await rawExchange(proxy.port, upgradeText('127.0.0.1', 'X-ScreenSquire-Proxy: 1\r\n')), /^HTTP\/1\.1 508 /);
  assert.equal(reached, 0);
  assert.match(await rawExchange(proxy.port, upgradeText('127.0.0.1')), /^HTTP\/1\.1 502 /);
  assert.equal(reached, 1);
});

// ---------- guards ----------
test('unknown hosts, loops and odd request lines never reach the dev server', async (t) => {
  let reached = 0;
  const port = await upstream(t, (_req, res) => res.end(String(reached++)));
  const proxy = await proxyTo(t, port);
  assert.equal((await request(proxy, '/', { headers: { host: 'evil.example' } })).status, 403);
  assert.equal((await request(proxy, '/', { headers: { 'x-screensquire-proxy': '1' } })).status, 508);
  assert.equal((await request(proxy, '//')).status, 400);
  assert.equal((await request(proxy, 'http://localhost/x')).status, 400);
  assert.equal(reached, 0);
  const bare = await request(proxy, PROXY_BASE);
  assert.deepEqual([bare.status, bare.headers.location], [302, `${PROXY_BASE}/`]);
  assert.match((await request(proxy, `${PROXY_BASE}/widget.js`)).text, /import\('\.\/app\.js'\)/);
  assert.equal((await request(proxy, `${PROXY_BASE}/app.js`)).status, 200);
});

test('the proxy refuses itself as target, and a port that is taken', async (t) => {
  const port = await upstream(t, (_req, res) => res.end());
  await assert.rejects(startDevProxy({ target: String(port), config: configFor({ port }) }), { code: 'EADDRINUSE' });
  await assert.rejects(startHub({ config: configFor({ port }) }), { code: 'EADDRINUSE' });
  const spare = await new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port: free } = s.address();
      s.close(() => resolve(free));
    });
  });
  await assert.rejects(startDevProxy({ target: String(spare), config: configFor({ port: spare }) }), /is the proxy's own port/);
  await assert.rejects(startDevProxy({ target: String(spare), config: configFor({ port: spare }) }), /is the proxy's own port/, 'the port was freed');
  assert.throws(() => createDevProxy({ target: 'http://example.com', config: configFor() }), /--allow-remote-target/);
});

test('without a dev server there is a page that says so', async (t) => {
  const port = await upstream(t, (req) => req.socket.destroy());
  const proxy = await proxyTo(t, port);
  const res = await request(proxy, '/<script>', { headers: DOCUMENT });
  assert.equal(res.status, 502);
  assert.match(res.headers['content-type'], /^text\/html/);
  assert.ok(res.text.includes(`http://localhost:${port}`));
  assert.doesNotMatch(res.text, /<script>/);
  assert.equal((await request(proxy, '/', { headers: DOCUMENT })).status, 502, 'the proxy still runs');
});

test('an untrusted certificate is refused, with a hint', async (t) => {
  const key = path.join(tmp, 'key.pem');
  const cert = path.join(tmp, 'cert.pem');
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=localhost'], { stdio: 'ignore' });
  } catch {
    return t.skip('openssl is not available');
  }
  let reached = false;
  const server = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (_req, res) => res.end(String((reached = true))));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const res = await request(await proxyTo(t, `https://localhost:${server.address().port}`), '/', { headers: DOCUMENT });
  assert.equal(res.status, 502);
  assert.match(res.text, /NODE_EXTRA_CA_CERTS/);
  assert.equal(reached, false);
});

test('when the browser leaves, so does the request to the dev server', async (t) => {
  let closed;
  const gone = new Promise((r) => (closed = r));
  const port = await upstream(t, (_req, res) => {
    res.on('close', closed);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.flushHeaders();
  });
  const proxy = await proxyTo(t, port);
  const req = http.get({ host: '127.0.0.1', port: proxy.port, path: '/events', agent: false });
  await once(req, 'response'); // the headers alone get through
  req.on('error', () => {});
  req.destroy();
  await gone;
});

test('screensquire proxy on the command line', async (t) => {
  const port = await upstream(t, (_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE));
  const child = spawn(process.execPath, [cli, 'proxy', String(port), '--port', '0', '--cwd', tmp, '--next-dist-dir', '.next-custom'], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  for (let i = 0; i < 200 && !out.includes('/mcp'); i++) await sleep(25);
  const url = /Open your app at: (http:\/\/127\.0\.0\.1:\d+)\n/.exec(out)?.[1];
  assert.ok(url, out);
  assert.ok(out.includes(`Proxying to:      http://localhost:${port}\n`));
  assert.ok(out.includes(`MCP endpoint:     ${url}${PROXY_BASE}/mcp`));
  const page = await fetch(url, { headers: { accept: 'text/html' } });
  assert.ok((await page.text()).includes(TAG));
  child.kill('SIGTERM');
  assert.deepEqual(await once(child, 'exit'), [0, null]);
  assert.throws(() => execFileSync(process.execPath, [cli, 'proxy'], { stdio: 'pipe' }), /Usage: screensquire proxy <target>/);
});

// ---------- with the dev server's command ----------
const devServer = path.join(tmp, 'dev-server.js');
// Prints its arguments, starts a process of its own that ignores SIGTERM if told to, and fails on /boom.
writeFileSync(devServer, `
const http = require('node:http');
const { spawn } = require('node:child_process');
function boom() { throw new TypeError('boom happened'); }
const stubborn = process.argv.includes('--stubborn') ? "process.on('SIGTERM', () => {});" : '';
const helper = spawn(process.execPath, ['-e', stubborn + "setInterval(() => {}, 1000); console.log('helper up')"], { stdio: ['ignore', 'pipe', 'inherit'] });
helper.stdout.once('data', () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/exit') process.exit(7);
    try { if (req.url.startsWith('/boom')) boom(); res.end('fine'); } catch (err) { console.error(err); res.writeHead(500).end('no'); }
  });
  server.listen(Number(process.argv[2]), '127.0.0.1', () => console.log(JSON.stringify({ up: process.pid, helper: helper.pid, args: process.argv.slice(3), token: process.env.SCREENSQUIRE_TOKEN ?? null, cwd: process.cwd() })));
});
`);
const alive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
async function until(fn, ms = 6000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) {
    const value = fn();
    if (value) return value;
  }
  throw new Error('until timed out');
}
async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  return port;
}
const collectStream = () => {
  const stream = new PassThrough();
  stream.text = '';
  stream.on('data', (d) => (stream.text += d));
  return stream;
};
const startedLine = (text) => JSON.parse(/^\{"up".*\}$/m.exec(text)?.[0] ?? 'null');

test('the proxy starts the dev server, passes on its output, and finds the error behind a failed request', async (t) => {
  const port = await freePort();
  const [stdout, stderr] = [collectStream(), collectStream()];
  const saved = process.env.SCREENSQUIRE_TOKEN;
  process.env.SCREENSQUIRE_TOKEN = 'hub-secret';
  t.after(() => (saved === undefined ? delete process.env.SCREENSQUIRE_TOKEN : (process.env.SCREENSQUIRE_TOKEN = saved)));
  const proxy = await proxyTo(t, port, { token: 'secret', childCommand: [process.execPath, devServer, String(port)], stdout, stderr });
  const up = await until(() => startedLine(stdout.text));
  assert.deepEqual([up.token, realpathSync(up.cwd)], [null, realpathSync(tmp)]);

  assert.equal((await request(proxy, '/boom?token=abc')).status, 500);
  const [error] = await until(() => proxy.hub.serverLogs.recent().length && proxy.hub.serverLogs.recent());
  assert.match(stderr.text, /TypeError: boom happened\n\s+at boom/);
  assert.equal(error.summary, 'TypeError: boom happened');
  assert.deepEqual([error.source.file, error.source.line], ['dev-server.js', 4]);
  assert.deepEqual(error.correlated, { method: 'GET', path: '/boom', status: 500, tentative: false });

  await request(proxy, '/exit').catch(() => {});
  await until(() => proxy.hub.serverLogs.recent().some((e) => e.summary === 'Dev server process exited with code 7'));
  await until(() => !alive(up.helper)); // or it could keep the port
  assert.equal((await request(proxy, '/')).status, 502, 'the proxy stays');
});

test('closing the proxy ends the dev server with all it started, also what ignores SIGTERM', async (t) => {
  const port = await freePort();
  const stdout = collectStream();
  const proxy = await proxyTo(t, port, { childCommand: [process.execPath, devServer, String(port), '--stubborn'], stdout, stderr: collectStream() });
  const up = await until(() => startedLine(stdout.text));
  assert.ok(alive(up.up) && alive(up.helper));
  await proxy.close();
  await until(() => !alive(up.up) && !alive(up.helper), 500);
  assert.deepEqual(proxy.hub.serverLogs.recent(), [], 'its end was wanted');
});

test('a dev server that cannot be started ends the proxy with a reason', async () => {
  const port = await freePort();
  await assert.rejects(startDevProxy({ target: String(await freePort()), config: configFor({ port }), childCommand: ['screensquire-no-such-command'] }), /Could not start "screensquire-no-such-command": it is not installed or not on PATH/);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/`), 'the proxy has let go of its port');
  const run = (...args) => () => execFileSync(process.execPath, [cli, ...args], { stdio: 'pipe', timeout: 10_000 });
  assert.throws(run('proxy', '3000', '--port', '0', '--cwd', tmp, '--', 'screensquire-no-such-command'), /Could not start/);
  assert.throws(run('proxy', '3000', '--'), /Give the command of your dev server/);
  assert.throws(run('token', '--', 'ls'), /takes a command after/);
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  test(`on ${signal} the command line leaves no process behind, and the dev server gets its own options`, async (t) => {
    const port = await freePort();
    const child = spawn(process.execPath, [cli, 'proxy', String(port), '--port', '0', '--cwd', tmp, '--', process.execPath, devServer, String(port), '--port', '5', '--turbopack', '--', '-h'], { stdio: ['ignore', 'pipe', 'inherit'] });
    t.after(() => child.kill('SIGKILL'));
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    const up = await until(() => out.includes('/mcp\n') && startedLine(out));
    assert.deepEqual(up.args, ['--port', '5', '--turbopack', '--', '-h']);
    assert.ok(alive(up.up) && alive(up.helper));
    child.kill(signal);
    assert.deepEqual(await once(child, 'exit'), [0, null]);
    await until(() => !alive(up.up) && !alive(up.helper), 500);
  });
}

test('scheme-relative // request targets return 400 and HTTPS :443 Host rewrites Origin cleanly', async (t) => {
  let seen = null;
  const port = await upstream(t, (req, res) => {
    seen = { origin: req.headers.origin, referer: req.headers.referer, host: req.headers.host };
    res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
  });
  const proxy = await proxyTo(t, port, { config: { allowedHosts: ['dev.example.test'] } });

  // Raw //evil.example/__screensquire/widget.js must return 400
  const rawStatus = await new Promise((resolve, reject) => {
    const sock = net.connect(proxy.port, '127.0.0.1', () => {
      sock.write('GET //evil.example/__screensquire/widget.js HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
    });
    let data = '';
    sock.setEncoding('utf8').on('data', (d) => (data += d));
    sock.on('end', () => resolve(data.split('\r\n')[0]));
    sock.on('error', reject);
  });
  assert.match(rawStatus, /^HTTP\/1\.1 400 /);

  // Explicit Host: dev.example.test:443 behind X-Forwarded-Proto: https matches https://dev.example.test Origin/Referer
  const res = await request(proxy, '/action', {
    method: 'POST',
    headers: {
      host: 'dev.example.test:443',
      'x-forwarded-proto': 'https',
      origin: 'https://dev.example.test',
      referer: 'https://dev.example.test/form',
    },
  });
  assert.equal(res.status, 200);
  assert.equal(seen.origin, `http://localhost:${port}`);
  assert.equal(seen.referer, `http://localhost:${port}/form`);
});
