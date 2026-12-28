#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { CONFIG_FILE, formatHost, loadConfig, loadToken } from '../src/config.js';
import { startHub } from '../src/hub.js';
import { runMcpStdio } from '../src/mcp-stdio.js';
import { PROXY_BASE, startDevProxy } from '../src/proxy.js';

const HELP = `screensquire [command] [options]

  start            Start the hub for the project in this folder (default)
  proxy <target>   Put ScreenSquire in front of a running dev server: a port such as 3000, or its URL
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
  --url <url>      MCP endpoint URL for \`screensquire mcp\`
  --chat <id>      Optional chat ID to prefer for \`screensquire mcp\`
  --allow-remote   Allow non-loopback --url in \`screensquire mcp\``;

const { values, positionals } = parseArgs({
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

function readBridgeToken() {
  if (process.env.SCREENSQUIRE_TOKEN) return process.env.SCREENSQUIRE_TOKEN.trim();
  if (process.env.SCREENSQUIRE_TOKEN_FILE) return readFileSync(process.env.SCREENSQUIRE_TOKEN_FILE, 'utf8').trim();
  return loadToken();
}

async function main() {
  if (values.help) return console.log(HELP);
  if (command === 'token') return console.log(loadToken());
  if (command === 'mcp') {
    const cfg = values.url ? null : load();
    const url = values.url ?? `http://${formatHost(cfg.host)}:${cfg.port}/mcp`;
    await runMcpStdio({
      url,
      token: readBridgeToken(),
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
    const res = await fetch(`http://127.0.0.1:${load().port}/api/trigger`, {
      method: 'POST',
      headers: { authorization: `Bearer ${loadToken()}` },
      body: JSON.stringify({ kind: command === 'shot' ? 'screen' : 'clip' }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return;
  }
  if (command === 'proxy') {
    const target = positionals[1];
    if (!target) throw new Error('Usage: screensquire proxy <target>, where <target> is the port or URL of your running dev server, such as 3000 or http://localhost:3000');
    const proxy = await startDevProxy({
      config: load(),
      target,
      allowRemoteTarget: Boolean(values['allow-remote-target']),
      nextDistDir: values['next-dist-dir'],
    });
    console.log(`ScreenSquire dev proxy is running for ${cwd}
Agent: ${describeAgent(proxy.config)}
Open your app at: ${proxy.openUrl}
Proxying to:      ${proxy.targetUrl}
MCP endpoint:     ${proxy.url}${PROXY_BASE}/mcp`);
    return stopOnSignal(proxy);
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
