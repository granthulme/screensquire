import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createServer as createViteServer } from 'vite';
import WebSocket from 'ws';
import { loadConfig, projectFingerprint } from '../src/config.js';
import { startHub } from '../src/hub.js';
import { runMcpStdio } from '../src/mcp-stdio.js';
import { closeNextHub, withScreenSquire } from '../src/next.js';
import { startDevProxy } from '../src/proxy.js';
import { HUB_LOCK_FILE, HUB_REGISTRY_FILE, LOCK_STALE_MS, MAX_REGISTRY_ENTRIES, discoverHub, discoverHubs, readHubHints, registerHub, unregisterHub, verifyHub, withRegistryLock } from '../src/registry.js';
import screensquireVite from '../src/vite.js';

const CLI = path.join(import.meta.dirname, '../bin/cli.js');
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'screensquire-registry-')));
const savedXdg = process.env.XDG_CONFIG_HOME;
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg');
mkdirSync(path.join(root, 'xdg/screensquire'), { recursive: true });
const TOKEN = 'registry-test-token';
writeFileSync(path.join(root, 'xdg/screensquire/token'), TOKEN);
after(() => {
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
  rmSync(root, { recursive: true, force: true });
});

let count = 0;
const project = () => {
  const dir = path.join(root, `p${++count}`);
  mkdirSync(dir);
  return dir;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (check, what, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (await check()) return;
  assert.fail(`Timed out: ${what}`);
};
const fileOf = (cwd) => path.join(cwd, '.screensquire', HUB_REGISTRY_FILE);
const lockOf = (cwd) => path.join(cwd, '.screensquire', HUB_LOCK_FILE);
const entriesOf = (cwd) => JSON.parse(readFileSync(fileOf(cwd), 'utf8')).entries;
const writeEntries = (cwd, entries) => {
  mkdirSync(path.join(cwd, '.screensquire'), { recursive: true });
  writeFileSync(fileOf(cwd), JSON.stringify({ version: 1, entries }));
};
const fake = { label: 'Fake', command: process.execPath, args: [path.join(import.meta.dirname, 'fake-agent.js')] };
const agent = { agent: 'fake', agents: { fake } };
const hubFor = async (t, cwd, more = {}) => {
  const hub = await startHub({ config: loadConfig(cwd, { ...agent, port: 0, ...more }) });
  t.after(() => hub.close());
  return hub;
};
// A live process that is not this one, for entries that this process did not register.
const livePid = process.ppid;
const entry = (url, more = {}) => ({ instanceId: randomUUID(), url, mode: 'standalone', pid: livePid, startedAt: Date.now(), ...more });

async function serve(t, handler, { port = 0 } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c)).on('end', () => {
      seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body: Buffer.concat(chunks).toString() });
      handler(req, res);
    });
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const close = () => new Promise((r) => {
    server.closeAllConnections();
    server.close(r);
  });
  t.after(close);
  return { seen, close, port: server.address().port, url: `http://127.0.0.1:${server.address().port}` };
}
const answerIdentify = (cwd, token = TOKEN) => (req, res) => {
  const nonce = new URL(req.url, 'http://x').searchParams.get('nonce');
  res.end(JSON.stringify({ service: 'screensquire', proof: createHmac('sha256', token).update(`${nonce}:${projectFingerprint(cwd)}`).digest('hex') }));
};

// ---------- the file ----------
test('hubs are written, listed newest first and removed, and the last one takes the file with it', () => {
  const cwd = project();
  const a = registerHub(cwd, { url: 'http://127.0.0.1:5001/?x=1#y' });
  const b = registerHub(cwd, { url: 'http://localhost:5002/__screensquire/', mode: 'vite' });
  assert.deepEqual([a.url, b.url], ['http://127.0.0.1:5001', 'http://localhost:5002/__screensquire']);
  assert.deepEqual(readHubHints(cwd).map((e) => [e.instanceId, e.url, e.mode, e.pid]), [
    [b.instanceId, b.url, 'vite', process.pid],
    [a.instanceId, a.url, 'standalone', process.pid],
  ]);
  if (process.platform !== 'win32') assert.equal(lstatSync(fileOf(cwd)).mode & 0o777, 0o600);
  assert.equal(readFileSync(path.join(cwd, '.screensquire/.gitignore'), 'utf8'), '*\n');
  const again = registerHub(cwd, { url: a.url });
  assert.deepEqual(entriesOf(cwd).map((e) => e.instanceId), [again.instanceId, b.instanceId], 'one entry for each address');
  a.unregister();
  again.unregister();
  again.unregister();
  assert.deepEqual(entriesOf(cwd).map((e) => e.instanceId), [b.instanceId]);
  unregisterHub(cwd, null);
  b.unregister();
  assert.deepEqual(readdirSync(path.join(cwd, '.screensquire')), ['.gitignore'], 'no file, lock or temporary file is left');

  const many = Array.from({ length: MAX_REGISTRY_ENTRIES + 2 }, (_, i) => registerHub(cwd, { url: `http://127.0.0.1:${6000 + i}` }));
  assert.equal(entriesOf(cwd).length, MAX_REGISTRY_ENTRIES);
  assert.equal(entriesOf(cwd)[0].url, many.at(-1).url);
  many.forEach((r) => r.unregister());
});

test('registering never throws, and does nothing where it must not write', (t) => {
  const isNoop = (reg) => {
    assert.deepEqual([reg.instanceId, reg.url], [null, null]);
    reg.unregister();
  };
  const cwd = project();
  for (const url of ['http://192.168.1.5:4747', 'https://example.com', 'nonsense', null, undefined]) isNoop(registerHub(cwd, { url }));
  isNoop(registerHub(cwd, { url: 'http://127.0.0.1:1', mode: 'other' }));
  isNoop(registerHub(cwd));
  isNoop(registerHub(path.join(cwd, 'missing\0'), { url: 'http://127.0.0.1:1' }));
  assert.equal(existsSync(path.join(cwd, '.screensquire')), false);

  const elsewhere = project();
  symlinkSync(elsewhere, path.join(cwd, '.screensquire'));
  isNoop(registerHub(cwd, { url: 'http://127.0.0.1:1' }));
  assert.deepEqual(readdirSync(elsewhere), []);
  writeFileSync(path.join(elsewhere, HUB_REGISTRY_FILE), JSON.stringify({ version: 1, entries: [entry('http://127.0.0.1:1')] }));
  assert.deepEqual(readHubHints(cwd), []);

  if (process.platform === 'win32' || process.getuid() === 0) return t.diagnostic('read-only folder not tested as this user');
  const readOnly = project();
  chmodSync(readOnly, 0o555);
  isNoop(registerHub(readOnly, { url: 'http://127.0.0.1:1' }));
  chmodSync(readOnly, 0o755);
});

test('a hub.json that is a link is neither read nor written through', () => {
  const cwd = project();
  const target = path.join(project(), 'target.json');
  const content = JSON.stringify({ version: 1, entries: [entry('http://127.0.0.1:1')] });
  writeFileSync(target, content);
  mkdirSync(path.join(cwd, '.screensquire'));
  symlinkSync(target, fileOf(cwd));
  assert.deepEqual(readHubHints(cwd), []);
  const reg = registerHub(cwd, { url: 'http://127.0.0.1:2' });
  assert.equal(lstatSync(fileOf(cwd)).isFile(), true);
  assert.equal(readFileSync(target, 'utf8'), content);
  reg.unregister();
});

test('an old entry stays while its process runs; those of ended processes and earlier boots go', () => {
  const cwd = project();
  const now = Date.now();
  const bootAt = now - 72 * 3600_000;
  const old = entry('http://127.0.0.1:1', { startedAt: now - 48 * 3600_000 });
  const child = Number(execFileSync(process.execPath, ['-p', 'process.pid']));
  writeEntries(cwd, [
    old,
    entry('http://127.0.0.1:2', { pid: child }),
    entry('http://127.0.0.1:3', { startedAt: bootAt - 6000 }),
    entry('http://127.0.0.1:4', { startedAt: 'yesterday' }),
    entry('http://127.0.0.1:5', { pid: process.pid }), // of a hub in this process that has closed
    entry('http://example.com'),
    entry('http://127.0.0.1:6', { mode: 'other' }),
    null,
  ]);
  assert.deepEqual(readHubHints(cwd, { now, bootAt }).map((e) => e.url), [old.url]);
  for (const damaged of ['', '{', '[]', 'null', '{"entries":{}}']) {
    writeFileSync(fileOf(cwd), damaged);
    assert.deepEqual(readHubHints(cwd), [], damaged);
  }
});

// ---------- the lock ----------
test('hubs that start at the same time in several processes are all listed', async (t) => {
  const cwd = project();
  const code = `import { registerHub } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, '../src/registry.js')).href)};
process.stdin.once('data', () => { registerHub(${JSON.stringify(cwd)}, { url: 'http://127.0.0.1:' + process.argv[1] }); console.log('done'); });
console.log('ready');
setInterval(() => {}, 1000);`;
  const children = [7001, 7002, 7003, 7004].map((port) => spawn(process.execPath, ['--input-type=module', '-e', code, String(port)], { stdio: ['pipe', 'pipe', 'inherit'] }));
  t.after(() => children.forEach((c) => c.kill('SIGKILL')));
  await Promise.all(children.map((c) => once(c.stdout, 'data')));
  const done = children.map((c) => once(c.stdout, 'data'));
  children.forEach((c) => c.stdin.write('go'));
  await Promise.all(done);
  await until(() => readHubHints(cwd).length === 4, 'all four are listed');
  assert.deepEqual(readHubHints(cwd).map((e) => e.url).sort(), [7001, 7002, 7003, 7004].map((p) => `http://127.0.0.1:${p}`));
});

test('a held lock is left alone, and the hub is listed once it is free', async () => {
  const cwd = project();
  mkdirSync(path.join(cwd, '.screensquire'));
  const held = JSON.stringify({ pid: livePid, owner: 'someone', at: Date.now() });
  for (const content of [held, '', '{"pid":']) {
    writeFileSync(lockOf(cwd), content);
    assert.deepEqual(withRegistryLock(path.join(cwd, '.screensquire'), () => assert.fail('has no lock')), { acquired: false });
    assert.equal(readFileSync(lockOf(cwd), 'utf8'), content);
  }
  const reg = registerHub(cwd, { url: 'http://127.0.0.1:1' });
  const dropped = registerHub(cwd, { url: 'http://127.0.0.1:2' });
  assert.equal(existsSync(fileOf(cwd)), false);
  dropped.unregister(); // before its turn came
  rmSync(lockOf(cwd));
  await until(() => readHubHints(cwd).length === 1, 'the retry succeeds');
  await sleep(300);
  assert.deepEqual(readHubHints(cwd).map((e) => e.url), [reg.url]);
  reg.unregister();
});

test('a lock is taken over when it is old or its process has ended, and only its owner removes it', () => {
  const cwd = project();
  const dir = path.join(cwd, '.screensquire');
  mkdirSync(dir);
  const old = new Date(Date.now() - LOCK_STALE_MS - 1000);
  writeFileSync(lockOf(cwd), '');
  utimesSync(lockOf(cwd), old, old);
  assert.deepEqual(withRegistryLock(dir, () => 'mine'), { acquired: true, value: 'mine' });
  const ended = Number(execFileSync(process.execPath, ['-p', 'process.pid']));
  writeFileSync(lockOf(cwd), JSON.stringify({ pid: ended, owner: 'x', at: Date.now() }));
  assert.equal(withRegistryLock(dir, () => 1).acquired, true);
  assert.equal(existsSync(lockOf(cwd)), false);
  withRegistryLock(dir, () => writeFileSync(lockOf(cwd), JSON.stringify({ pid: livePid, owner: 'other', at: Date.now() })));
  assert.equal(JSON.parse(readFileSync(lockOf(cwd), 'utf8')).owner, 'other');
});

// ---------- checking and finding ----------
test('only a hub with the token of this user and this project passes, and none is sent the token', async (t) => {
  const cwd = project();
  const other = project();
  const fingerprint = projectFingerprint(cwd);
  const check = (url, more) => verifyHub(url, { token: TOKEN, fingerprint, ...more });
  const good = await serve(t, answerIdentify(cwd));
  const wrongProject = await serve(t, answerIdentify(other));
  const wrongToken = await serve(t, answerIdentify(cwd, 'other'));
  const plain = await serve(t, (req, res) => res.end('hello'));
  const redirecting = await serve(t, (req, res) => res.writeHead(302, { location: good.url + req.url }).end());
  assert.deepEqual(await check(`${good.url}/`), { ok: true, url: good.url });
  for (const s of [wrongProject, wrongToken, plain, redirecting]) assert.deepEqual(await check(s.url), { ok: false, reason: 'mismatch' });
  for (const s of [good, wrongProject, wrongToken, plain, redirecting]) assert.ok(s.seen.every((r) => r.authorization === undefined && !JSON.stringify(r).includes(TOKEN)));
  for (const url of ['http://example.com', 'file:///etc', null]) assert.deepEqual(await check(url, { fetchImpl: () => assert.fail('not asked') }), { ok: false, reason: 'invalid' });
  assert.deepEqual(await check(good.url, { token: '' }), { ok: false, reason: 'invalid' });
  await plain.close();
  assert.deepEqual(await check(plain.url), { ok: false, reason: 'unreachable' });
});

test('an untrusted certificate is told apart, with what to do about it', async (t) => {
  const cwd = project();
  const [key, cert] = ['key.pem', 'cert.pem'].map((f) => path.join(cwd, f));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', key, '-out', cert, '-days', '1', '-nodes', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  const server = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, answerIdentify(cwd));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = `https://127.0.0.1:${server.address().port}`;
  const res = await verifyHub(url, { token: TOKEN, fingerprint: projectFingerprint(cwd) });
  assert.deepEqual([res.ok, res.reason], [false, 'tls']);
  assert.match(res.tlsMessage, /NODE_EXTRA_CA_CERTS/);
  writeEntries(cwd, [entry(url, { mode: 'vite' })]);
  const { hub, tlsError } = await discoverHub(cwd, { token: TOKEN });
  assert.equal(hub, null);
  assert.match(tlsError.message, /NODE_EXTRA_CA_CERTS/);
});

test('hubs are looked for at the given address, then in the file, then at the configured address', async (t) => {
  const cwd = project();
  const [a, b, c, d] = await Promise.all([1, 2, 3, 4].map(() => serve(t, answerIdentify(cwd))));
  writeEntries(cwd, [entry(a.url, { mode: 'next' }), entry('http://127.0.0.1:1'), entry(b.url, { mode: 'vite' })]);
  const find = async (options) => (await discoverHubs(cwd, { token: TOKEN, ...options })).hubs;
  assert.deepEqual(await find({ primaryUrl: c.url, fallbackUrl: d.url }), [
    { url: c.url, mode: null, source: 'explicit' },
    { url: a.url, mode: 'next', source: 'registry' },
    { url: b.url, mode: 'vite', source: 'registry' },
    { url: d.url, mode: null, source: 'fallback' },
  ]);
  assert.deepEqual((await find({ primaryUrl: b.url, fallbackUrl: a.url })).map((h) => h.url), [b.url, a.url], 'each is asked once');
  assert.deepEqual((await find({ modes: ['vite'] })).map((h) => h.url), [b.url]);
  c.seen.length = d.seen.length = 0;
  assert.equal((await discoverHub(cwd, { token: TOKEN, fallbackUrl: d.url })).hub.url, a.url);
  assert.equal(d.seen.length, 0, 'the first is enough');
});

test('standalone, proxy, Vite and Next.js hubs are found, and forgotten when they close', async (t) => {
  const find = async (cwd) => (await discoverHubs(cwd, { token: TOKEN })).hubs;
  const one = project();
  const hub = await startHub({ config: loadConfig(one, { ...agent, port: 0 }) });
  assert.deepEqual(await find(one), [{ url: hub.url, mode: 'standalone', source: 'registry' }]);
  hub.closeSync();
  assert.equal(existsSync(fileOf(one)), false);
  const hidden = await startHub({ config: loadConfig(one, { ...agent, port: 0 }), register: false });
  assert.deepEqual(await find(one), []);
  await hidden.close();

  const two = project();
  const upstream = await serve(t, (req, res) => res.end('app'));
  const proxy = await startDevProxy({ target: upstream.url, config: loadConfig(two, { ...agent, port: 0 }) });
  assert.deepEqual(await find(two), [{ url: `${proxy.url}/__screensquire`, mode: 'proxy', source: 'registry' }]);
  await proxy.close();
  assert.equal(existsSync(fileOf(two)), false);

  const three = project();
  writeFileSync(path.join(three, 'index.html'), '<!doctype html>');
  const vite = await createViteServer({ root: three, base: '/app/', logLevel: 'silent', server: { host: '127.0.0.1', port: 0 }, plugins: [screensquireVite(agent)] });
  assert.deepEqual(await find(three), []);
  await vite.listen();
  assert.deepEqual(await find(three), [{ url: `http://127.0.0.1:${vite.httpServer.address().port}/__screensquire`, mode: 'vite', source: 'registry' }]);
  await vite.close();
  assert.equal(existsSync(fileOf(three)), false);

  const four = project();
  const { env } = await withScreenSquire({}, { ...agent, cwd: four, port: 0 })('phase-development-server', {});
  assert.deepEqual(await find(four), [{ url: env.NEXT_PUBLIC_SCREENSQUIRE_URL, mode: 'next', source: 'registry' }]);
  await closeNextHub();
  assert.equal(existsSync(fileOf(four)), false);
});

// ---------- screensquire mcp ----------
function bridge(cwd, options = {}) {
  const [stdin, stdout, stderr] = [new PassThrough(), new PassThrough(), new PassThrough()];
  const replies = [];
  let log = '';
  let buffer = '';
  stderr.on('data', (d) => (log += d));
  stdout.on('data', (d) => {
    const lines = (buffer + d).split('\n');
    buffer = lines.pop();
    replies.push(...lines.map((l) => JSON.parse(l)));
  });
  const fingerprint = projectFingerprint(cwd);
  const done = runMcpStdio({
    token: TOKEN,
    verifyUrl: (url) => verifyHub(url, { token: TOKEN, fingerprint }),
    resolveUrl: async () => {
      const { hub, tlsError } = await discoverHub(cwd, { token: TOKEN });
      return { baseUrl: hub?.url ?? null, mcpUrl: hub && `${hub.url}/mcp`, tlsError };
    },
    stdin, stdout, stderr, registerSignals: false, ...options,
  });
  let id = 0;
  return {
    log: () => log,
    ask: async (method = 'ping', params = {}) => {
      const mine = ++id;
      stdin.write(JSON.stringify({ jsonrpc: '2.0', id: mine, method, params }) + '\n');
      await until(() => replies.some((r) => r.id === mine), `an answer to ${method}`);
      return replies.find((r) => r.id === mine);
    },
    end: () => {
      stdin.end();
      return done;
    },
  };
}

test('the bridge finds the hub, and never gives the token to what replaces it on the same port', async (t) => {
  const cwd = project();
  const b = bridge(cwd);
  assert.match((await b.ask()).error.message, /^No running ScreenSquire hub found for this project\./);
  const hub = await startHub({ config: loadConfig(cwd, { ...agent, port: 0 }) });
  assert.deepEqual((await b.ask()).result, {});
  assert.deepEqual((await b.ask()).result, {});
  assert.equal(b.log().split(`Connected to ${hub.url}/mcp`).length, 2, 'said once');
  const { port } = hub;
  await hub.close();

  const plain = await serve(t, (req, res) => res.end('{}'), { port });
  assert.match((await b.ask()).error.message, /No running ScreenSquire hub/);
  assert.ok(plain.seen.length && plain.seen.every((r) => r.url.startsWith('/api/identify') && r.authorization === undefined));
  await plain.close();

  // A hub of another project has the same token, but is not the one asked for.
  const other = project();
  const stranger = await serve(t, answerIdentify(other), { port });
  writeEntries(cwd, [entry(stranger.url)]);
  assert.match((await b.ask()).error.message, /No running ScreenSquire hub/);
  assert.ok(stranger.seen.length && stranger.seen.every((r) => r.method === 'GET' && r.url.startsWith('/api/identify')));

  const next = await hubFor(t, cwd);
  assert.deepEqual((await b.ask()).result, {});
  assert.match(b.log(), new RegExp(`Connected to ${next.url}/mcp`));
  await b.end();
});

test('a call whose connection drops is not sent again', async (t) => {
  const cwd = project();
  const hub = await serve(t, (req, res) => (req.url === '/mcp' ? req.socket.resetAndDestroy() : answerIdentify(cwd)(req, res)));
  writeEntries(cwd, [entry(hub.url)]);
  const b = bridge(cwd);
  const { error } = await b.ask('tools/call', { name: 'click_element', arguments: {} });
  assert.equal(error.code, -32000);
  assert.match(error.message, /dropped after sending the request \(.+\); the action may have already run/);
  assert.equal(hub.seen.filter((r) => r.url === '/mcp').length, 1);
  await b.end();
});

test('a refused connection is looked up again and tried once more', async () => {
  const refused = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  const run = async (failures) => {
    const calls = [];
    let resolved = 0;
    const b = bridge(root, {
      verifyUrl: async () => ({ ok: true }),
      resolveUrl: async () => ({ baseUrl: `http://127.0.0.1:${++resolved}`, mcpUrl: `http://127.0.0.1:${resolved}/mcp`, tlsError: null }),
      fetchImpl: async (url) => {
        calls.push(url);
        if (calls.length <= failures) throw refused();
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }));
      },
    });
    const reply = await b.ask();
    await b.end();
    return { calls, reply };
  };
  const once = await run(1);
  assert.deepEqual(once.calls, ['http://127.0.0.1:1/mcp', 'http://127.0.0.1:2/mcp']);
  assert.deepEqual(once.reply.result, {});
  const twice = await run(5);
  assert.equal(twice.calls.length, 2);
  assert.match(twice.reply.error.message, /Could not reach ScreenSquire MCP hub at http:\/\/127\.0\.0\.1:2\/mcp/);
});

test('messages that arrive together share one check, and later ones are checked again', async () => {
  let checks = 0;
  let lookups = 0;
  const b = bridge(root, {
    verifyUrl: async () => (++checks, await sleep(20), { ok: true }),
    resolveUrl: async () => (++lookups, await sleep(20), { baseUrl: 'http://127.0.0.1:1', mcpUrl: 'http://127.0.0.1:1/mcp', tlsError: null }),
    fetchImpl: async (_url, { body }) => new Response(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(body).id, result: {} })),
  });
  await Promise.all([b.ask(), b.ask(), b.ask()]);
  assert.deepEqual([lookups, checks], [1, 0]);
  await Promise.all([b.ask(), b.ask()]);
  assert.deepEqual([lookups, checks], [1, 1]);
  await b.ask();
  assert.deepEqual([lookups, checks], [1, 2]);
  await b.end();
});

// ---------- the command line ----------
const cli = async (args, { input } = {}) => {
  const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, SCREENSQUIRE_TOKEN: '' }, stdio: ['pipe', 'pipe', 'pipe'] });
  let [stdout, stderr] = ['', ''];
  child.stdout.on('data', (d) => (stdout += d));
  child.stderr.on('data', (d) => (stderr += d));
  child.stdin.end(input);
  const [code] = await once(child, 'close');
  return { code, stdout, stderr };
};
const openChat = async (t, hub) => {
  const ws = new WebSocket(`${hub.url.replace('http', 'ws')}/ws`);
  t.after(() => ws.terminate());
  const triggers = [];
  const joined = new Promise((resolve) => ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.t === 'trigger') triggers.push(m.kind);
    if (m.t === 'chat') resolve();
  }));
  ws.on('open', () => ws.send(JSON.stringify({ t: 'hello', token: hub.token })));
  await joined;
  return triggers;
};

test('shot and clip reach the hub with an open chat, wherever it runs', async (t) => {
  const cwd = project();
  writeFileSync(path.join(cwd, 'screensquire.config.json'), JSON.stringify({ port: 1 })); // where nothing listens
  const none = await cli(['shot', '--cwd', cwd]);
  assert.equal(none.code, 1);
  assert.match(none.stderr, /No running ScreenSquire hub found for /);

  const first = await hubFor(t, cwd);
  const second = await hubFor(t, cwd);
  const closed = await cli(['shot', '--cwd', cwd]);
  assert.equal(closed.code, 1);
  assert.match(closed.stderr, /No chat is open/);

  const triggers = await openChat(t, first); // not the newest, which answers first and has no chat
  assert.deepEqual(await cli(['shot', '--cwd', cwd]), { code: 0, stdout: '', stderr: '' });
  assert.equal((await cli(['clip', '--cwd', cwd, '--url', `${first.url}/`])).code, 0);
  assert.equal((await cli(['clip', '--cwd', cwd, '--port', String(first.port)])).code, 0);
  assert.deepEqual(triggers, ['screen', 'clip', 'clip']);
  const direct = await cli(['shot', '--cwd', cwd, '--url', second.url]);
  assert.equal(direct.code, 1, 'an address that was given is the only one tried');
  assert.match((await cli(['shot', '--cwd', cwd, '--url', 'http://example.com'])).stderr, /non-loopback/);
  assert.match((await cli(['shot', '--cwd', cwd, '--url', 'nonsense'])).stderr, /Invalid hub URL/);
});

test('mcp without --url bridges to the hub of the project', async (t) => {
  const cwd = project();
  const hub = await hubFor(t, cwd);
  const { code, stdout, stderr } = await cli(['mcp', '--cwd', cwd], { input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n' });
  assert.equal(code, 0);
  assert.equal(JSON.parse(stdout).result.serverInfo.name, 'screensquire');
  assert.equal(stderr, `[screensquire mcp] Connected to ${hub.url}/mcp\n`);
});
