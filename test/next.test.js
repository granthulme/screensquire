import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AcpAgent } from '../src/acp.js';
import { DEFAULTS, formatHost, hasExplicitPort, loadConfig, loadToken, projectFingerprint } from '../src/config.js';
import { startHub } from '../src/hub.js';
import withDefault, { closeNextHub, withScreenSquire } from '../src/next.js';
import ScriptDefault, { ScreenSquire } from '../src/next-script.js';
import { readHubHints } from '../src/registry.js';
import { createSourceResolver } from '../src/sourcemap.js';

const DEV = 'phase-development-server';
const HUB_KEY = Symbol.for('screensquire.nextHub');
const ENV = ['SCREENSQUIRE', 'SCREENSQUIRE_NEXT_HUB_URL', 'SCREENSQUIRE_NEXT_HUB_PROJECT', 'NEXT_PUBLIC_SCREENSQUIRE_URL', 'NODE_ENV', 'XDG_CONFIG_HOME'];
const saved = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'screensquire-next-')));
const reset = () => {
  for (const name of ENV) delete process.env[name];
  process.env.XDG_CONFIG_HOME = path.join(root, 'xdg');
};
reset();
afterEach(async () => {
  await closeNextHub();
  reset();
});
after(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

let count = 0;
function project(files = {}, sub = '.') {
  const dir = path.join(root, `p${++count}`);
  const write = (rel, content) => {
    const file = path.join(dir, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  };
  mkdirSync(path.join(dir, sub), { recursive: true });
  for (const [rel, content] of Object.entries(files)) write(rel, content);
  return { cwd: path.join(dir, sub), write };
}
const fake = { label: 'Fake', command: process.execPath, args: [path.join(import.meta.dirname, 'fake-agent.js')] };
const agent = { agent: 'fake', agents: { fake } };
const urlOf = (config) => config.env?.NEXT_PUBLIC_SCREENSQUIRE_URL;
const identify = (url, nonce = 'a'.repeat(32), options) => fetch(`${url}/api/identify?nonce=${nonce}`, options);

// ---------- withScreenSquire ----------
test('builds and production servers get the config unchanged and no hub', async () => {
  const { cwd } = project();
  const config = { reactStrictMode: true, env: { A: '1' } };
  for (const phase of ['phase-production-build', 'phase-production-server', 'phase-export', 'phase-test']) {
    assert.equal(await withScreenSquire(config, { ...agent, cwd, port: 0 })(phase, {}), config);
  }
  assert.equal(globalThis[HUB_KEY], undefined);
  assert.equal(process.env.SCREENSQUIRE_NEXT_HUB_URL, undefined);
  assert.deepEqual(config, { reactStrictMode: true, env: { A: '1' } });
  assert.equal(withDefault, withScreenSquire);
});

test('optIn and SCREENSQUIRE decide whether it runs', async () => {
  const on = async (options, env, localEnv) => {
    const { cwd } = project(localEnv ? { '.env.local': `SCREENSQUIRE=${localEnv}\n` } : {});
    if (env) process.env.SCREENSQUIRE = env;
    const result = Boolean(urlOf(await withScreenSquire({}, { ...agent, cwd, port: 0, ...options })(DEV, {})));
    await closeNextHub();
    delete process.env.SCREENSQUIRE;
    return result;
  };
  assert.equal(await on({}), true);
  assert.equal(await on({ optIn: true }), false);
  assert.equal(await on({ optIn: true }, '1'), true);
  assert.equal(await on({ optIn: true }, null, '1'), true);
  assert.equal(await on({}, '0'), false);
  assert.equal(await on({}, null, '0'), false);
  assert.equal(await on({}, '1', '0'), true, 'the shell wins');
});

test('objects, functions and async functions are wrapped, and one process has one hub', async () => {
  const { cwd } = project();
  const options = { ...agent, cwd, port: 0 };
  const forms = [{ distDir: 'd', env: { A: '1' } }, (phase, ctx) => ({ distDir: 'd', env: { A: '1' }, phase, ctx }), async () => ({ distDir: 'd', env: { A: '1' } })];
  const configs = await Promise.all(forms.map((form) => withScreenSquire(form, options)(DEV, { defaultConfig: 1 })));
  assert.equal(new Set(configs.map(urlOf)).size, 1, 'also when they start at the same time');
  for (const config of configs) {
    assert.equal(config.distDir, 'd');
    assert.equal(config.env.A, '1');
    assert.deepEqual(config.transpilePackages, ['screensquire']);
  }
  assert.deepEqual([configs[1].phase, configs[1].ctx], [DEV, { defaultConfig: 1 }]);
  assert.equal((await identify(urlOf(configs[0]))).status, 200);
  assert.equal(process.env.SCREENSQUIRE_NEXT_HUB_URL, urlOf(configs[0]));
  assert.equal(process.env.SCREENSQUIRE_NEXT_HUB_PROJECT, projectFingerprint(cwd));
});

test('an inherited hub is used for the same project only, and only on this machine', async () => {
  const { cwd } = project();
  const run = () => withScreenSquire({}, { ...agent, cwd, port: 0 })(DEV, {}).then(urlOf);
  process.env.SCREENSQUIRE_NEXT_HUB_URL = 'http://127.0.0.1:9';
  process.env.SCREENSQUIRE_NEXT_HUB_PROJECT = projectFingerprint(cwd);
  assert.equal(await run(), 'http://127.0.0.1:9');
  assert.equal(globalThis[HUB_KEY], undefined);
  process.env.SCREENSQUIRE_NEXT_HUB_PROJECT = projectFingerprint(root);
  assert.notEqual(await run(), 'http://127.0.0.1:9');
  await closeNextHub();
  process.env.SCREENSQUIRE_NEXT_HUB_URL = 'http://evil.example';
  process.env.SCREENSQUIRE_NEXT_HUB_PROJECT = projectFingerprint(cwd);
  assert.match(await run(), /^http:\/\/127\.0\.0\.1:/);
});

test('after closeNextHub() a new call starts a live hub', async () => {
  const { cwd } = project();
  const run = () => withScreenSquire({}, { ...agent, cwd, port: 0 })(DEV, {}).then(urlOf);
  const events = ['exit', 'SIGINT', 'SIGTERM'];
  const before = events.map((e) => process.listenerCount(e));
  const first = await run();
  assert.deepEqual(events.map((e) => process.listenerCount(e)), before.map((n) => n + 1));
  await closeNextHub();
  assert.deepEqual(events.map((e) => process.listenerCount(e)), before);
  assert.equal(globalThis[HUB_KEY], undefined);
  assert.equal(process.env.SCREENSQUIRE_NEXT_HUB_URL, undefined);
  assert.equal(process.env.SCREENSQUIRE_NEXT_HUB_PROJECT, undefined);
  await assert.rejects(identify(first));
  assert.equal((await identify(await run())).status, 200);
});

// Puts a server on a free port and makes that the default port, as if it were 4747.
async function occupied(t, start) {
  const seen = [];
  const { port, close } = await start((req) => seen.push(req));
  const original = DEFAULTS.port;
  DEFAULTS.port = port;
  t.after(() => {
    DEFAULTS.port = original;
    return close();
  });
  return { port, seen };
}
// Passes everything on to `url` and notes the headers, so that a hub's visitors can be watched.
const relay = (note, url) => new Promise((resolve) => {
  const server = http.createServer(async (req, res) => {
    note({ url: req.url, authorization: req.headers.authorization });
    const answer = await fetch(url + req.url);
    res.writeHead(answer.status, { 'content-type': 'application/json' }).end(await answer.text());
  });
  server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) }));
});
const muted = (t) => {
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  t.mock.method(console, 'warn', (line) => lines.push(line));
  return lines;
};
const noTokenSent = (seen) => {
  assert.ok(seen.length && seen.every((r) => r.url.startsWith('/api/identify?nonce=')));
  assert.ok(seen.every((r) => r.authorization === undefined));
};

test('a taken port: the hub of the same project is used', async (t) => {
  const { cwd } = project();
  const hub = await startHub({ config: loadConfig(cwd, { ...agent, port: 0 }) });
  t.after(() => hub.close());
  const { port, seen } = await occupied(t, (note) => relay(note, hub.url));
  const config = await withScreenSquire({}, { ...agent, cwd })(DEV, {});
  assert.equal(urlOf(config), `http://127.0.0.1:${port}`);
  assert.equal(globalThis[HUB_KEY].hub, null, 'nothing was started');
  noTokenSent(seen);
});

test('a taken port: the hub of another project is not used', async (t) => {
  const lines = muted(t);
  const { cwd } = project();
  const hub = await startHub({ config: loadConfig(project().cwd, { ...agent, port: 0 }) });
  t.after(() => hub.close());
  const { port, seen } = await occupied(t, (note) => relay(note, hub.url));
  const url = urlOf(await withScreenSquire({}, { ...agent, cwd })(DEV, {}));
  assert.notEqual(url, `http://127.0.0.1:${port}`);
  assert.equal((await identify(url)).status, 200);
  assert.deepEqual(lines, [`[screensquire] Port ${port} is in use; ScreenSquire hub started on ${url}`]);
  noTokenSent(seen);

  // As the second process of Next 15, which has neither the variables nor the singleton of the first.
  const first = globalThis[HUB_KEY];
  delete globalThis[HUB_KEY];
  delete process.env.SCREENSQUIRE_NEXT_HUB_URL;
  assert.equal(urlOf(await withScreenSquire({}, { ...agent, cwd })(DEV, {})), url, 'the hub of the first process is found');
  assert.equal(globalThis[HUB_KEY].hub, null);
  assert.deepEqual(readHubHints(cwd).map((e) => [e.url, e.mode]), [[url, 'next']]);
  assert.equal(existsSync(path.join(cwd, '.screensquire/next-hub.json')), false);
  globalThis[HUB_KEY] = first;
  await closeNextHub();

  const base = { a: 1 };
  assert.equal(await withScreenSquire(base, { ...agent, cwd, port })(DEV, {}), base, 'a port that was asked for is not replaced');
  assert.match(lines[1], new RegExp(`^\\[screensquire\\] Port ${port} is already in use by another process; ScreenSquire was not started\\.`));
  noTokenSent(seen);
});

test('a taken port: another server learns nothing', async (t) => {
  const lines = muted(t);
  const { cwd, write } = project();
  const { port, seen } = await occupied(t, (note) => new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      note({ url: req.url, authorization: req.headers.authorization });
      res.end(JSON.stringify({ service: 'screensquire', proof: 'f'.repeat(64) }));
    });
    server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) }));
  }));
  assert.notEqual(urlOf(await withScreenSquire({}, { ...agent, cwd })(DEV, {})), `http://127.0.0.1:${port}`);
  await closeNextHub();
  write('screensquire.config.json', { port });
  assert.equal(urlOf(await withScreenSquire({}, { ...agent, cwd })(DEV, {})), undefined);
  assert.match(lines.at(-1), /ScreenSquire was not started/);
  assert.equal(seen.length, 2);
  noTokenSent(seen);
});

test('config helpers', () => {
  assert.deepEqual([undefined, '0.0.0.0', '::', '::1', 'fe80::1', '[::1]', 'localhost'].map(formatHost), ['127.0.0.1', '127.0.0.1', '[::1]', '[::1]', '[fe80::1]', '[::1]', 'localhost']);
  const { cwd, write } = project();
  assert.equal(hasExplicitPort(cwd), false);
  assert.equal(hasExplicitPort(cwd, 1), true);
  for (const [content, expected] of [['{"port":4747}', true], ['{}', false], ['[]', false], ['{', false]]) {
    write('screensquire.config.json', content);
    assert.equal(hasExplicitPort(cwd), expected, content);
  }
  const link = path.join(root, 'link');
  symlinkSync(cwd, link);
  assert.match(projectFingerprint(cwd), /^[0-9a-f]{64}$/);
  assert.equal(projectFingerprint(link), projectFingerprint(cwd));
  assert.match(projectFingerprint(path.join(root, 'none')), /^[0-9a-f]{64}$/);
});

test('/api/identify answers local programs only, and /api/health has the project hash', async (t) => {
  const { cwd } = project();
  const hub = await startHub({ config: loadConfig(cwd, { ...agent, port: 0 }) });
  t.after(() => hub.close());
  const nonce = 'ab'.repeat(16);
  const res = await identify(hub.url, nonce);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await res.json(), { service: 'screensquire', proof: createHmac('sha256', loadToken()).update(`${nonce}:${projectFingerprint(cwd)}`).digest('hex') });
  for (const bad of ['', 'xyz', 'A'.repeat(32), 'a'.repeat(31), 'a'.repeat(65)]) assert.equal((await identify(hub.url, bad)).status, 400, bad);
  for (const headers of [{ origin: hub.url }, { 'x-forwarded-for': '1.2.3.4' }, { forwarded: 'for=1.2.3.4' }]) assert.equal((await identify(hub.url, nonce, { headers })).status, 403);
  assert.equal((await identify(hub.url, nonce, { method: 'POST' })).status, 403);
  const health = await (await fetch(`${hub.url}/api/health`, { headers: { authorization: `Bearer ${loadToken()}` } })).json();
  assert.equal(health.cwdHash, projectFingerprint(cwd));
  assert.ok(!JSON.stringify(health).includes(cwd));
});

test('agents do not inherit the hub of this project', async () => {
  const names = ['SCREENSQUIRE_NEXT_HUB_URL', 'SCREENSQUIRE_NEXT_HUB_PROJECT', 'NEXT_PUBLIC_SCREENSQUIRE_URL'];
  for (const name of names) process.env[name] = 'x';
  const spec = { command: process.execPath, args: ['-e', `console.error(JSON.stringify(${JSON.stringify(names)}.map((n) => process.env[n] ?? null)))`] };
  const [reason] = await once(new AcpAgent(spec, root), 'exit');
  assert.match(reason, /\[null,null,null\]/);
});

test('Ctrl+C ends the process and frees the port', async (t) => {
  const { cwd } = project();
  const code = `import { withScreenSquire } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, '../src/next.js')).href)};
const config = await withScreenSquire({}, ${JSON.stringify({ ...agent, cwd, port: 0 })})('${DEV}', {});
setInterval(() => {}, 1000);
console.log(config.env.NEXT_PUBLIC_SCREENSQUIRE_URL);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  const [line] = await once(child.stdout, 'data');
  const url = String(line).trim();
  assert.equal((await identify(url)).status, 200);
  child.kill('SIGINT');
  assert.deepEqual(await once(child, 'exit'), [null, 'SIGINT']);
  const server = net.createServer().listen(Number(new URL(url).port), '127.0.0.1');
  await once(server, 'listening');
  server.close();
});

// ---------- <ScreenSquire /> ----------
test('the component renders a script in development and nothing in production', () => {
  assert.equal(ScriptDefault, ScreenSquire);
  assert.equal(ScreenSquire(), null, 'no hub');
  process.env.NEXT_PUBLIC_SCREENSQUIRE_URL = 'http://127.0.0.1:4747/';
  const el = ScreenSquire();
  assert.equal(el.type, 'script');
  assert.deepEqual(el.props, { type: 'module', src: 'http://127.0.0.1:4747/widget.js' });
  assert.deepEqual(ScreenSquire({ hubUrl: 'http://h', nonce: 'n' }).props, { type: 'module', src: 'http://h/widget.js', nonce: 'n' });
  process.env.NODE_ENV = 'production';
  assert.equal(ScreenSquire({ hubUrl: 'http://h' }), null);
});

test('the widget is served as a loader and its UI', async (t) => {
  assert.equal(fileURLToPath(import.meta.resolve('screensquire/widget')), path.join(import.meta.dirname, '../widget/widget.js'));
  const hub = await startHub({ config: loadConfig(project().cwd, { ...agent, port: 0 }) });
  t.after(() => hub.close());
  assert.match(await (await fetch(`${hub.url}/`)).text(), /src="widget\.js" data-companion/);
  for (const [name, text] of [['widget.js', "import('./app.js')"], ['app.js', 'attachShadow']]) {
    const res = await fetch(`${hub.url}/${name}`);
    assert.match(res.headers.get('content-type'), /^text\/javascript/);
    assert.ok((await res.text()).includes(text), name);
  }
});

// ---------- source maps ----------
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const vlq = (n) => {
  let v = n < 0 ? (-n << 1) | 1 : n << 1;
  let out = '';
  do {
    out += B64[(v & 31) | (v > 31 ? 32 : 0)];
    v >>>= 5;
  } while (v);
  return out;
};
// Generated line 1, column 1 is `line`:`column` of `source`.
const mapTo = (source, line, column, more = {}) => ({ version: 3, sources: [source], names: [], mappings: `AA${vlq(line - 1)}${vlq(column - 1)}`, ...more });
const chunk = (name) => `x();\n//# sourceMappingURL=${name}.map\n`;
const PAGE = 'src/app/page.tsx';
const SITE = 'http://localhost:3000';
const at = (resolver, file, line = 1, column = 1) => resolver.resolveLocation({ file, line, column, rawUrl: true });
const files = (dir, source, line) => ({ [`${dir}/app.js`]: chunk('app.js'), [`${dir}/app.js.map`]: mapTo(source, line, 5) });

test('chunks of Next 16 are preferred to those of Next 15, under any basePath and distDir', () => {
  const src = `turbopack:///[project]/${PAGE}`;
  const both = project({ [PAGE]: 'x', ...files('.next/dev/static/chunks', src, 16), ...files('.next/static/chunks', src, 15) });
  assert.deepEqual(at(createSourceResolver(both), `${SITE}/_next/static/chunks/app.js`), { file: PAGE, line: 16, column: 5 });
  const old = project({ [PAGE]: 'x', ...files('.next/static/chunks', 'webpack://_N_E/./src/app/page.tsx?1a2b', 15) });
  assert.deepEqual(at(createSourceResolver(old), `${SITE}/my-app/_next/static/chunks/app.js?v=1`), { file: PAGE, line: 15, column: 5 });
  const custom = project({ [PAGE]: 'x', ...files('build-next/static/chunks', src, 7) });
  assert.equal(at(createSourceResolver({ ...custom, nextDistDir: './build-next/' }), `${SITE}/a/b/_next/static/chunks/app.js`).line, 7);
  for (const nextDistDir of ['../out', '/etc', '', '.', null]) {
    assert.equal(at(createSourceResolver({ ...old, nextDistDir }), `${SITE}/_next/static/chunks/app.js`).line, 15, `${nextDistDir} falls back to .next`);
  }
});

test('sectioned maps with their own sourceRoot, behind an encoded file name', () => {
  const map = {
    version: 3,
    sections: [
      { offset: { line: 0, column: 0 }, map: mapTo('other.tsx', 1, 1, { sourceRoot: 'turbopack:///[project]/src/' }) },
      { offset: { line: 2, column: 0 }, map: mapTo('page.tsx', 9, 3, { sourceRoot: '../../../src/app' }) },
      { offset: { line: 4, column: 0 }, map: mapTo(`turbopack:///[project]/${PAGE}`, 20, 2) },
    ],
  };
  const p = project({ [PAGE]: 'x', '.next/static/chunks/app chunk.js': 'a\n\nb\n\nc\n//# sourceMappingURL=app%20chunk.js.map', '.next/static/chunks/app chunk.js.map': map });
  const resolver = createSourceResolver(p);
  const url = `${SITE}/_next/static/chunks/app%20chunk.js`;
  assert.deepEqual(at(resolver, url, 3), { file: PAGE, line: 9, column: 3 });
  assert.deepEqual(at(resolver, url, 5), { file: PAGE, line: 20, column: 2 });
  for (const sections of [[], [{}], [{ offset: { line: -1, column: 0 }, map: mapTo(PAGE, 1, 1) }], [{ offset: { line: 0, column: 0 }, map: { version: 3 } }]]) {
    p.write('.next/static/chunks/bad.js', chunk('bad.js'));
    p.write('.next/static/chunks/bad.js.map', { version: 3, sections });
    assert.equal(at(createSourceResolver(p), `${SITE}/_next/static/chunks/bad.js`), null);
  }
});

test('in a monorepo, Turbopack paths start at its root but never lead out of the app', () => {
  const inside = 'turbopack:///[project]/apps/web/src/app/page.tsx';
  const p = project({
    [`apps/web/${PAGE}`]: 'x', 'apps/other/src/secret.ts': 'x', 'outside.ts': 'x',
    'apps/web/.next/dev/static/a.js': chunk('a.js'),
    'apps/web/.next/dev/static/a.js.map': { version: 3, sections: [{ offset: { line: 0, column: 0 }, map: mapTo(inside, 4, 2) }] },
    'apps/web/.next/dev/static/b.js': chunk('b.js'),
    'apps/web/.next/dev/static/b.js.map': mapTo('turbopack:///[project]/apps/other/src/secret.ts', 4, 2),
  }, 'apps/web');
  const resolver = createSourceResolver(p);
  assert.deepEqual(at(resolver, inside), { file: PAGE });
  assert.deepEqual(at(resolver, `${SITE}/_next/static/a.js`), { file: PAGE, line: 4, column: 2 });
  assert.equal(at(resolver, `${SITE}/_next/static/b.js`), null);
  for (const rel of ['apps/other/src/secret.ts', 'outside.ts', '../outside.ts']) assert.equal(at(resolver, `turbopack:///[project]/${rel}`), null, rel);
});

test('Webpack dev frames give the file only', () => {
  const p = project({ [PAGE]: 'x', 'src/app/(group)/page.tsx': 'x' });
  const resolver = createSourceResolver(p);
  const hit = at(resolver, 'webpack-internal:///(app-pages-browser)/./src/app/page.tsx', 88, 12);
  assert.deepEqual(hit, { file: PAGE });
  assert.deepEqual(at(resolver, 'webpack-internal:///./src/app/(group)/page.tsx', 1, 1), { file: 'src/app/(group)/page.tsx' });
  const { primary } = resolver.resolveStack('Error: x\n    at fail (webpack-internal:///(app-pages-browser)/./src/app/page.tsx:88:12)');
  assert.deepEqual(primary, { file: PAGE });
});

test('a module replaced by a Turbopack hot update gives the file only', () => {
  const p = project({ [`apps/web/${PAGE}`]: 'x', ...files('apps/web/.next/static/chunks', `turbopack:///[project]/apps/web/${PAGE}`, 15) }, 'apps/web');
  const resolver = createSourceResolver(p);
  const id = (text) => encodeURIComponent(encodeURIComponent(text)).replace(/%2520/g, '+');
  const url = `${SITE}/_next/static/chunks/app.js?id=`;
  assert.deepEqual(at(resolver, url + id(`[project]/apps/web/${PAGE} [app-client] (ecmascript)`)), { file: PAGE });
  assert.equal(at(resolver, url + id('[project]/node_modules/x.js [app-client] (ecmascript)')), null);
  assert.equal(at(resolver, `${url}%`), null);
});

test('a bundle is never given as a source file', () => {
  const p = project({ [PAGE]: 'x', '.next/dev/static/chunks/no-map.js': 'x', '.next/static/chunks/no-map.js': 'x', '.next/static/chunks/only15.js': 'x' });
  const resolver = createSourceResolver(p);
  for (const name of ['no-map.js', 'only15.js', 'missing.js']) assert.equal(at(resolver, `${SITE}/_next/static/chunks/${name}`), null, name);
  for (const file of [path.join(p.cwd, '.next/static/chunks/no-map.js'), 'webpack-internal:///./.next/static/chunks/no-map.js']) assert.equal(at(resolver, file), null, file);
});

test('framework chunks at the top of a stack are skipped', () => {
  const made = { [PAGE]: 'x', 'node_modules/react-dom/index.js': 'x' };
  const frames = [];
  for (let i = 0; i < 4; i++) {
    const name = `node_modules_${i}.js`;
    made[`.next/dev/static/chunks/${name}`] = chunk(name);
    made[`.next/dev/static/chunks/${name}.map`] = mapTo('turbopack:///[project]/node_modules/react-dom/index.js', 1, 1);
    frames.push({ file: `${SITE}/_next/static/chunks/${name}`, line: 1, column: 1 });
  }
  made['.next/dev/static/chunks/src_app_page.js'] = chunk('src_app_page.js');
  made['.next/dev/static/chunks/src_app_page.js.map'] = mapTo(`turbopack:///[project]/${PAGE}`, 12, 7);
  frames.push({ file: `${SITE}/_next/static/chunks/src_app_page.js`, line: 1, column: 1 });
  const { resolveSource } = createSourceResolver(project(made));
  assert.deepEqual(resolveSource({ ...frames[0], rawUrl: true, framework: 'react', candidateFrames: frames }, { pageOrigin: SITE }), { file: PAGE, line: 12, column: 7, framework: 'react' });
});

test('in-process config reload with a changed port restarts the hub on the new port', async () => {
  const { cwd } = project();
  const s1 = net.createServer();
  const s2 = net.createServer();
  await new Promise((r) => s1.listen(0, '127.0.0.1', r));
  await new Promise((r) => s2.listen(0, '127.0.0.1', r));
  const p1 = s1.address().port;
  const p2 = s2.address().port;
  await Promise.all([new Promise((r) => s1.close(r)), new Promise((r) => s2.close(r))]);

  const url1 = urlOf(await withScreenSquire({}, { ...agent, cwd, port: p1 })(DEV, {}));
  assert.equal(url1, `http://127.0.0.1:${p1}`);
  const url2 = urlOf(await withScreenSquire({}, { ...agent, cwd, port: p2 })(DEV, {}));
  assert.equal(url2, `http://127.0.0.1:${p2}`);
  assert.equal((await identify(url2)).status, 200);
});
