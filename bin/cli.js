#!/usr/bin/env node
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { CONFIG_FILE, loadConfig, loadToken } from '../src/config.js';
import { startHub } from '../src/hub.js';

const HELP = `screensquire [command] [options]

  start            Start the hub for the project in this folder (default)
  init             Write ${CONFIG_FILE} here
  shot             Tell the open chat to take a screenshot (bind it to a keyboard shortcut)
  clip             Start or stop a clip in the open chat
  token            Print the pairing token

  --agent <name>   claude, antigravity, codex, opencode or a custom one
  --model <id>     Model for that agent
  --port <n>       Default 4747
  --cwd <dir>      Project folder, default the current one`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { agent: { type: 'string' }, model: { type: 'string' }, port: { type: 'string' }, cwd: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
});
const command = positionals[0] ?? 'start';
const cwd = path.resolve(values.cwd ?? '.');
const load = () => loadConfig(cwd, { agent: values.agent, model: values.model, port: values.port && Number(values.port) });

async function main() {
  if (values.help) return console.log(HELP);
  if (command === 'token') return console.log(loadToken());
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
  if (command !== 'start') throw new Error(`Unknown command "${command}"\n\n${HELP}`);
  const hub = await startHub({ config: load() });
  const agentLabel = hub.config.agents[hub.config.agent].label;
  const autoNote = hub.config.autoAgent ? ` (auto-selected because "${hub.config.autoAgent.from}" is not installed)` : '';
  console.log(`ScreenSquire is running for ${cwd}
Agent: ${agentLabel}${autoNote}

Web app, add to your development page:
  <script type="module" src="${hub.url}/widget.js"></script>

Game, desktop app or emulator, open this in Chrome:
  ${hub.url}/`);
  const stop = () => hub.close().then(() => process.exit(0));
  process.on('SIGINT', stop).on('SIGTERM', stop);
}

main().catch((err) => {
  console.error(err.code === 'EADDRINUSE' ? `Port ${err.port} is in use. Pick another with --port.` : err.message);
  process.exit(1);
});
