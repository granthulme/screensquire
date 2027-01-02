// A page with the widget, on a hub whose project is a git repository of its own.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/config.js';
import { createHub } from '../../src/hub.js';

// `setup` runs before the hub starts, for remotes, queued commits and changed files. `dir` holds the repository `cwd`
// and has room for others. `fixture` is the HTML served at `/`. With `knowsItsUrl` the hub can give out links to itself.
export async function gitSite(t, { fixture, token = 'e2e-test-token', setup, checks, knowsItsUrl = false } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'screensquire-e2e-git-'));
  let hub;
  let server;
  t.after(async () => {
    hub?.close();
    if (server) {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const cwd = path.join(dir, 'work');
  mkdirSync(cwd);
  const run = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  run('init', '-q', '-b', 'main');
  run('config', 'user.email', 'test@example.com');
  run('config', 'user.name', 'Test');
  run('config', 'commit.gpgsign', 'false');
  writeFileSync(path.join(cwd, 'app.txt'), 'v1\n');
  run('add', 'app.txt');
  run('commit', '-qm', 'init');
  await setup?.({ cwd, dir, run });

  const fake = { label: 'Fake', command: process.execPath, args: [path.join(import.meta.dirname, '../fake-agent.js')] };
  hub = createHub({
    config: loadConfig(cwd, { agent: 'fake', agents: { fake }, checks }), base: '/__screensquire', token,
    prefsFile: path.join(cwd, '.git/preferences.json'), dictationFile: path.join(cwd, '.git/dictation.json'),
    ...(knowsItsUrl && { getHubUrl: () => `http://127.0.0.1:${server.address().port}/__screensquire` }),
  });
  server = http.createServer((req, res) => hub.handle(req, res, () => {
    res.writeHead(req.url === '/' ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
    res.end(req.url === '/' ? fixture : '');
  }));
  server.on('upgrade', (req, socket, head) => hub.upgrade(req, socket, head) || socket.destroy());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, cwd, dir, run };
}
