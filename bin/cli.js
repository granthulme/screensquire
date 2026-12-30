#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { CONFIG_FILE, formatHost, loadConfig, loadToken, projectFingerprint } from '../src/config.js';
import { startHub } from '../src/hub.js';
import { isLoopbackUrl, runMcpStdio } from '../src/mcp-stdio.js';
import { PROXY_BASE, startDevProxy } from '../src/proxy.js';
import { discoverHub, discoverHubs, verifyHub } from '../src/registry.js';

const HELP = `screensquire [command] [options]

  start            Start the hub for the project in this folder (default)
  proxy <target> [-- <cmd> [args...]]
                   Put ScreenSquire in front of a dev server: a port such as 3000, or its URL. With a
                   command after \`--\`, start that dev server too and show its errors in the chat
  init             Write ${CONFIG_FILE} here
  shot             Tell the open chat to take a screenshot (bind it to a keyboard shortcut)
  clip             Start or stop a clip in the open chat
  token            Print the pairing token
  mcp              Bridge stdio MCP clients to the running ScreenSquire hub

  --agent <name>   claude, antigravity, codex, opencode or a custom one
  --model <id>     Model for that agent
  --port <n>       Default 4747
  --host <addr>    Address to listen on, default 127.0.0.1
  --cwd <dir>      Project folder, default the current one
  --next-dist-dir <dir>
                   Next.js \`distDir\` for \`start\` and \`proxy\`, default .next
  --allow-remote-target
                   Allow a non-loopback <target> in \`screensquire proxy\`
  --url <url>      The MCP endpoint for \`mcp\`, the hub's address for \`shot\` and \`clip\`.
                   Without it, the running hub of this project is found by itself
  --chat <id>      Optional chat ID to prefer for \`screensquire mcp\`
  --allow-remote   Allow a non-loopback --url`;

// What follows `--` is the dev server's own command. It is taken off first, or its options would be read as ours.
const rawArgs = process.argv.slice(2);
const dashes = rawArgs.indexOf('--');
const childCommand = dashes < 0 ? null : rawArgs.slice(dashes + 1);
const { values, positionals } = parseArgs({
  args: dashes < 0 ? rawArgs : rawArgs.slice(0, dashes),
  allowPositionals: true,
  options: {
    agent: { type: 'string' },
    model: { type: 'string' },
    port: { type: 'string' },
    host: { type: 'string' },
    cwd: { type: 'string' },
    url: { type: 'string' },
    chat: { type: 'string' },
    'next-dist-dir': { type: 'string' },
    'allow-remote': { type: 'boolean' },
    'allow-remote-target': { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});
const command = positionals[0] ?? 'start';
const cwd = path.resolve(values.cwd ?? '.');
const load = () => loadConfig(cwd, { agent: values.agent, model: values.model, host: values.host, port: values.port && Number(values.port) });
const describeAgent = ({ agent, agents, autoAgent }) =>
  `${agents[agent].label}${autoAgent ? ` (auto-selected because "${autoAgent.from}" is not installed)` : ''}`;
function stopOnSignal(running) {
  const stop = () => running.close().then(() => process.exit(0));
  process.on('SIGINT', stop).on('SIGTERM', stop);
}

// Where to look for the hub of this project: an address given here comes first, the configured one last.
function discoveryOptions() {
  const cfg = load();
  const configuredUrl = `http://${formatHost(cfg.host)}:${cfg.port}`;
  return values.port || values.host ? { primaryUrl: configuredUrl } : { fallbackUrl: configuredUrl };
}

async function trigger(kind) {
  const token = loadToken();
  const post = (baseUrl) => fetch(`${baseUrl}/api/trigger`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    redirect: 'manual',
    body: JSON.stringify({ kind }),
  });
  const errorOf = async (res) => (await res.json().catch(() => null))?.error ?? `The hub answered with HTTP ${res.status}.`;
  if (values.url) {
    if (!URL.canParse(values.url) || !/^https?:$/.test(new URL(values.url).protocol)) throw new Error(`Invalid hub URL: "${values.url}"`);
    if (!values['allow-remote'] && !isLoopbackUrl(values.url)) throw new Error(`Refusing non-loopback hub URL "${values.url}" without --allow-remote.`);
    const res = await post(values.url.replace(/\/+$/, ''));
    if (!res.ok) throw new Error(await errorOf(res));
    return;
  }
  const { hubs, tlsError } = await discoverHubs(cwd, { token, ...discoveryOptions() });
  if (!hubs.length) throw new Error(tlsError ? tlsError.message : `No running ScreenSquire hub found for ${cwd}. Start your dev server or run \`screensquire\` first.`);
  let noChat = null;
  for (const { url } of hubs) {
    const res = await post(url);
    if (res.ok) return;
    const error = await errorOf(res);
    if (res.status !== 409) throw new Error(error);
    noChat ??= error; // another hub of this project may have the open chat
  }
  throw new Error(noChat);
}

function readBridgeToken() {
  if (process.env.SCREENSQUIRE_TOKEN) return process.env.SCREENSQUIRE_TOKEN.trim();
  if (process.env.SCREENSQUIRE_TOKEN_FILE) return readFileSync(process.env.SCREENSQUIRE_TOKEN_FILE, 'utf8').trim();
  return loadToken();
}

async function main() {
  if (values.help) return console.log(HELP);
  if (childCommand && command !== 'proxy') throw new Error('Only `screensquire proxy <target> -- <cmd>` takes a command after `--`.');
  if (childCommand && !childCommand[0]) throw new Error('Give the command of your dev server after `--`, such as: screensquire proxy 3000 -- npm run dev');
  if (command === 'token') return console.log(loadToken());
  if (command === 'mcp') {
    const token = readBridgeToken();
    const discovery = () => {
      const options = { token, ...discoveryOptions() };
      const fingerprint = projectFingerprint(cwd);
      return {
        verifyUrl: (baseUrl) => verifyHub(baseUrl, { token, fingerprint }),
        resolveUrl: async () => {
          const { hub, tlsError } = await discoverHub(cwd, options);
          return { baseUrl: hub?.url ?? null, mcpUrl: hub && `${hub.url}/mcp`, tlsError };
        },
      };
    };
    await runMcpStdio({
      ...(values.url ? { url: values.url } : discovery()),
      token,
      chatId: values.chat ?? null,
      allowRemote: Boolean(values['allow-remote']),
    });
    return;
  }
  if (command === 'init') {
    const file = path.join(cwd, CONFIG_FILE);
    if (existsSync(file)) throw new Error(`${file} already exists`);
    const initCfg = { ...(values.agent ? { agent: values.agent } : {}), model: values.model ?? null, port: Number(values.port ?? 4747) };
    writeFileSync(file, JSON.stringify(initCfg, null, 2) + '\n');
    return console.log(`Wrote ${file}`);
  }
  if (command === 'shot' || command === 'clip') {
    return trigger(command === 'shot' ? 'screen' : 'clip');
  }
  if (command === 'proxy') {
    const target = positionals[1];
    if (!target) throw new Error('Usage: screensquire proxy <target>, where <target> is the port or URL of your running dev server, such as 3000 or http://localhost:3000');
    // Before the start, or a signal during it would leave the dev server running.
    let running = null;
    let shuttingDown = false;
    const shutDown = async () => {
      await running.close();
      process.exit(0);
    };
    const onSignal = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      if (running) shutDown();
    };
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, onSignal);
    const proxy = running = await startDevProxy({
      config: load(),
      target,
      childCommand,
      allowRemoteTarget: Boolean(values['allow-remote-target']),
      nextDistDir: values['next-dist-dir'],
    });
    if (shuttingDown) return shutDown();
    return console.log(`ScreenSquire dev proxy is running for ${cwd}
Agent: ${describeAgent(proxy.config)}
Open your app at: ${proxy.openUrl}
Proxying to:      ${proxy.targetUrl}
MCP endpoint:     ${proxy.url}${PROXY_BASE}/mcp`);
  }
  if (command !== 'start') throw new Error(`Unknown command "${command}"\n\n${HELP}`);
  const hub = await startHub({ config: load(), nextDistDir: values['next-dist-dir'] });
  console.log(`ScreenSquire is running for ${cwd}
Agent: ${describeAgent(hub.config)}

Web app, add to your development page:
  <script type="module" src="${hub.url}/widget.js"></script>

Game, desktop app or emulator, open this in Chrome:
  ${hub.url}/`);
  stopOnSignal(hub);
}

main().catch((err) => {
  console.error(err.code === 'EADDRINUSE' ? `Port ${err.port} is in use. Pick another with --port.` : err.message);
  process.exit(1);
});
