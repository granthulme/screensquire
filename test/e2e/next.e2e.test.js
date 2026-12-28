// Real Next.js 15 and 16, in development with both bundlers, built, and with the package as it would be published.
// Each fixture runs its own tests one after the other; the two fixtures run side by side.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { chromium } from 'playwright';
import { loadConfig } from '../../src/config.js';
import { startDevProxy } from '../../src/proxy.js';

const skip = process.env.SCREENSQUIRE_E2E_SKIP === '1' && 'SCREENSQUIRE_E2E_SKIP=1';
const repoRoot = path.join(import.meta.dirname, '../..');
const TOKEN = 'next-e2e-token';
const WIDGET_TAG = /<script[^>]*src="(http:\/\/127\.0\.0\.1:\d+)\/widget\.js"[^>]*>/g;
const fake = { label: 'Fake', command: process.execPath, args: [path.join(import.meta.dirname, '../fake-agent.js')] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(fn, what, ms = 60_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`Timed out: ${what()}`);
}
const freePort = () => new Promise((resolve) => {
  const server = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});
const filesIn = (dir) => (existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)) : []);

let browser;
let tmp;
let childEnv;
async function setUp() {
  tmp =mkdtempSync(path.join(tmpdir(), 'ss-next-e2e-'));
  mkdirSync(path.join(tmp, 'xdg/screensquire'), { recursive: true });
  writeFileSync(path.join(tmp, 'xdg/screensquire/token'), `${TOKEN}\n`);
  childEnv = { ...process.env, XDG_CONFIG_HOME: path.join(tmp, 'xdg'), NEXT_TELEMETRY_DISABLED: '1' };
  for (const name of ['SCREENSQUIRE', 'SCREENSQUIRE_NEXT_HUB_URL', 'SCREENSQUIRE_NEXT_HUB_PROJECT', 'NEXT_PUBLIC_SCREENSQUIRE_URL', 'NODE_ENV']) delete childEnv[name];
  browser = await chromium.launch();
}
async function tearDown() {
  await browser?.close();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
}

// Runs `next` in its own process group, so that its workers can be found and stopped with it.
function runNext(dir, args, env = {}) {
  const proc = spawn(process.execPath, ['node_modules/next/dist/bin/next', ...args], { cwd: dir, env: { ...childEnv, ...env }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const run = { proc, out: '', exited: new Promise((resolve) => proc.on('exit', resolve)) };
  for (const stream of [proc.stdout, proc.stderr]) stream.on('data', (d) => (run.out += d));
  run.stop = async () => {
    const signal = (name) => {
      try {
        process.kill(-proc.pid, name);
      } catch {
        // already gone
      }
    };
    signal('SIGTERM');
    await Promise.race([run.exited, sleep(5000)]);
    signal('SIGKILL');
    await run.exited;
  };
  return run;
}
async function serveNext(t, dir, args, env) {
  const port = await freePort();
  const run = runNext(dir, [...args, '--port', String(port), '--hostname', '127.0.0.1'], env);
  t.after(run.stop);
  run.url = `http://127.0.0.1:${port}`;
  await waitUntil(() => {
    assert.equal(run.proc.exitCode, null, run.out);
    return fetch(run.url).then((r) => r.status, () => 0);
  }, () => `next ${args.join(' ')} did not answer:\n${run.out}`).then((status) => assert.equal(status, 200, run.out));
  return run;
}
// The ports on which processes of the group answer as a ScreenSquire hub.
async function hubPorts(run) {
  const group = String(run.proc.pid);
  const pids = execFileSync('ps', ['-eo', 'pid=,pgid='], { encoding: 'utf8' }).trim().split('\n').map((l) => l.trim().split(/\s+/)).filter(([, pgid]) => pgid === group).map(([pid]) => pid);
  const lines = execFileSync('ss', ['-ltnpH'], { encoding: 'utf8' }).split('\n').filter((line) => pids.some((pid) => line.includes(`pid=${pid},`)));
  const ports = new Set(lines.map((line) => /:(\d+)\s/.exec(line)?.[1]).filter(Boolean));
  const hubs = [];
  for (const port of ports) {
    const res = await fetch(`http://127.0.0.1:${port}/api/identify?nonce=${'a'.repeat(32)}`, { signal: AbortSignal.timeout(5000) }).catch(() => null);
    const data = await res?.json().catch(() => null);
    if (data?.service === 'screensquire') hubs.push(port);
  }
  return hubs;
}

async function openPage(t, url) {
  const context = await browser.newContext();
  t.after(() => context.close());
  context.setDefaultTimeout(30_000);
  const page = await context.newPage();
  page.problems = [];
  page.on('console', (m) => m.type() === 'error' && page.problems.push(m.text()));
  page.on('pageerror', (err) => page.problems.push(String(err)));
  await page.goto(url);
  await page.locator('[data-screensquire] .fab').waitFor();
  assert.equal(await page.locator('[data-screensquire]').count(), 1);
  return page;
}
const authorized = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', accept: 'application/json' };
const connectedPages = async (hubUrl) => (await (await fetch(`${hubUrl}/api/health`, { headers: authorized })).json()).mcp.connectedPages;
const connects = (hubUrl) => waitUntil(async () => (await connectedPages(hubUrl)) === 1, () => 'the page did not connect', 15_000);

// Clicks #fail and returns where the hub places the error.
async function sourceOfError(page, hubUrl, message) {
  await page.locator('#fail').click();
  return waitUntil(async () => {
    const res = await fetch(`${hubUrl}/mcp`, {
      method: 'POST', headers: authorized,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_runtime_problems', arguments: {} } }),
    });
    const { result } = await res.json();
    if (result.isError) return null;
    const { activeProblems } = JSON.parse(result.content.find((c) => c.type === 'text').text);
    const problem = activeProblems.find((p) => p.summary.includes(message));
    return problem && (problem.source ?? { unresolved: problem });
  }, () => `"${message}" was not reported`, 15_000);
}
const lineOf = (file, text) => readFileSync(file, 'utf8').split('\n').findIndex((l) => l.includes(text)) + 1;
function checkSource(source, dir, file, message, bundler) {
  if (bundler === 'webpack') assert.deepEqual(source, { file }, 'no line, because it could be wrong');
  else assert.deepEqual([source.file, source.line], [file, lineOf(path.join(dir, file), message)], JSON.stringify(source));
}

const FIXTURES = [
  { name: 'next15', bundlers: [['webpack', []], ['turbopack', ['--turbopack']]] },
  { name: 'next16', bundlers: [['turbopack', []], ['webpack', ['--webpack']]] },
];

describe('Next.js', { skip, concurrency: FIXTURES.length }, () => {
  before(setUp);
  after(tearDown);
  for (const { name, bundlers } of FIXTURES) {
    const dir = path.join(import.meta.dirname, 'fixtures', name);
    const pageFile = path.join(dir, 'app/page.tsx');
    const clean = () => rmSync(path.join(dir, '.next'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    const resetPage = () => writeFileSync(pageFile, readFileSync(pageFile, 'utf8').replace(/Fixture v\d+/, 'Fixture v1'));

    describe(name, { concurrency: 1 }, () => {
      after(clean);

      for (const [bundler, flags] of bundlers) {
        test(`${bundler}: the proxy needs no change to the app`, async (t) => {
          clean();
          resetPage();
          const next = await serveNext(t, dir, ['dev', ...flags], { SCREENSQUIRE: '0' });
          assert.doesNotMatch(await (await fetch(next.url)).text(), /widget\.js/, 'the app has no tag of its own');
          const proxy = await startDevProxy({
            target: new URL(next.url).port,
            config: loadConfig(dir, { agent: 'fake', agents: { fake }, port: 0 }),
            token: TOKEN,
            prefsFile: path.join(tmp, name, 'preferences.json'),
            dictationFile: path.join(tmp, name, 'dictation.json'),
          });
          t.after(() => proxy.close());
          const hubUrl = `${proxy.url}/__screensquire`;
          const page = await openPage(t, proxy.url);
          await connects(hubUrl);

          // Once the action answers, React runs and the page is ready for the rest.
          await page.locator('#greet').click();
          await page.locator('#greeting', { hasText: 'Hello, Ada' }).waitFor();
          try {
            await page.evaluate(() => (window.__sameDocument = true));
            writeFileSync(pageFile, readFileSync(pageFile, 'utf8').replace('Fixture v1', 'Fixture v2'));
            await page.locator('#title', { hasText: 'Fixture v2' }).waitFor();
            assert.equal(await page.evaluate(() => window.__sameDocument), true, 'updated without a reload');
          } finally {
            resetPage();
          }
          await page.locator('#title', { hasText: 'Fixture v1' }).waitFor();
          assert.deepEqual(page.problems, []);
          // The page now runs a module from a hot update, whose lines cannot be proven.
          assert.deepEqual(await sourceOfError(page, hubUrl, 'App boom'), { file: 'app/page.tsx' });
          const fresh = await openPage(t, proxy.url);
          await page.close();
          await connects(hubUrl);
          await fresh.waitForLoadState('load');
          checkSource(await sourceOfError(fresh, hubUrl, 'App boom'), dir, 'app/page.tsx', 'App boom', bundler);
        });
      }

      test('withScreenSquire and <ScreenSquire /> in both routers', async (t) => {
        clean();
        const next = await serveNext(t, dir, ['dev']);
        for (const [route, tags, file, message] of [['/', 1, 'app/page.tsx', 'App boom'], ['/pages-route', 2, 'pages/pages-route.tsx', 'Pages boom']]) {
          const found = [...(await (await fetch(next.url + route)).text()).matchAll(WIDGET_TAG)];
          assert.equal(found.length, tags, `${route}: ${tags === 2 ? '_document and _app' : 'the layout'}`);
          const hubUrl = found[0][1];
          assert.deepEqual(await hubPorts(next), [new URL(hubUrl).port], 'one hub for all processes of Next.js');
          const page = await openPage(t, next.url + route);
          await connects(hubUrl);
          await page.waitForLoadState('load');
          assert.deepEqual(page.problems, [], 'no hydration mismatch');
          checkSource(await sourceOfError(page, hubUrl, message), dir, file, message, bundlers[0][0]);
          await page.context().close();
        }
      });

      test('a build has nothing of ScreenSquire', async (t) => {
        clean();
        const build = runNext(dir, ['build']);
        t.after(build.stop);
        let building = true;
        build.exited.then(() => (building = false));
        while (building) {
          assert.deepEqual(await hubPorts(build), []);
          await sleep(250);
        }
        assert.equal(await build.exited, 0, build.out);
        assert.doesNotMatch(build.out, /\[screensquire\]/);
        const dist = path.join(dir, '.next');
        const built = filesIn(dist).filter((f) => /\.(?:js|html)$/.test(f) && !f.startsWith(path.join(dist, 'cache')));
        const shipped = built.filter((f) => f.startsWith(path.join(dist, 'static')) || f.endsWith('.html'));
        assert.ok(shipped.some((f) => f.endsWith('.html')) && shipped.some((f) => f.endsWith('.js')));
        for (const file of shipped) assert.ok(!readFileSync(file, 'utf8').includes('widget.js'), file);
        for (const file of built) assert.doesNotMatch(readFileSync(file, 'utf8'), /http:\/\/127\.0\.0\.1:\d+/, file);

        const next = await serveNext(t, dir, ['start']);
        for (const route of ['/', '/pages-route']) {
          const html = await (await fetch(next.url + route)).text();
          assert.match(html, /id="title"/);
          assert.doesNotMatch(html, /widget\.js|screensquire/i, route);
        }
      });

      test('the published package works outside this repository', async (t) => {
        const packDir = mkdtempSync(path.join(tmpdir(), 'screensquire-pack-'));
        try {
          const app = path.join(packDir, 'app');
          mkdirSync(app);
          for (const entry of ['app', 'pages', 'proxy.ts', 'next.config.mjs', 'tsconfig.json'].filter((e) => existsSync(path.join(dir, e)))) cpSync(path.join(dir, entry), path.join(app, entry), { recursive: true });
          execFileSync('pnpm', ['pack', '--pack-destination', packDir], { cwd: repoRoot, stdio: 'pipe' });
          const tarball = path.join(packDir, readdirSync(packDir).find((f) => f.endsWith('.tgz')));
          const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
          manifest.dependencies.screensquire = `file:${tarball}`;
          writeFileSync(path.join(app, 'package.json'), JSON.stringify(manifest, null, 2));
          execFileSync('pnpm', ['install', '--ignore-workspace', '--prefer-offline'], { cwd: app, stdio: 'pipe' });
          const installed = realpathSync(path.join(app, 'node_modules/screensquire'));
          assert.ok(!installed.startsWith(realpathSync(repoRoot) + path.sep), installed);

          const next = await serveNext(t, app, ['dev']);
          for (const route of ['/', '/pages-route']) assert.match(await (await fetch(next.url + route)).text(), new RegExp(WIDGET_TAG.source), route);
          await next.stop();
          rmSync(path.join(app, '.next'), { recursive: true, force: true });
          const build = runNext(app, ['build']);
          t.after(build.stop);
          assert.equal(await build.exited, 0, build.out);
        } finally {
          rmSync(packDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
      });
    });
  }
});
