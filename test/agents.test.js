import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import WebSocket from 'ws';
import { detectInstalledAgents, getInstalledAgents, isCommandInstalled } from '../src/agents.js';
import { Chat } from '../src/chat.js';
import { CONFIG_FILE, loadConfig } from '../src/config.js';
import { startHub } from '../src/hub.js';

function makeBin(dir, name) {
  const file = path.join(dir, name);
  writeFileSync(file, '#!/bin/sh\nexit 0\n', 'utf8');
  chmodSync(file, 0o755);
  return file;
}

test('isCommandInstalled and detectInstalledAgents check real executable files, env.PATH, and relative cwd paths', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'screensquire-agents-'));
  try {
    const binDir = path.join(root, 'bin');
    const customDir = path.join(root, 'custom');
    mkdirSync(binDir);
    mkdirSync(customDir);
    mkdirSync(path.join(binDir, 'codex')); // directory of same name must NOT count as installed
    makeBin(binDir, 'claude');
    makeBin(customDir, 'my-tool');
    mkdirSync(path.join(root, 'scripts'));
    makeBin(path.join(root, 'scripts'), 'local-agent');

    const env = { PATH: binDir };
    assert.equal(isCommandInstalled('claude', env, root), true);
    assert.equal(isCommandInstalled('codex', env, root), false);
    assert.equal(isCommandInstalled('./scripts/local-agent', env, root), true);

    const installed = detectInstalledAgents({
      claude: { command: 'npx', args: [], detect: 'claude' },
      codex: { command: 'npx', args: [], detect: 'codex' },
      customEnv: { command: 'my-tool', args: [], env: { PATH: customDir } },
      rel: { command: './scripts/local-agent', args: [] },
    }, env, root);
    assert.deepEqual(installed, ['claude', 'customEnv', 'rel']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('loadConfig drops inherited detect on custom command override, auto-picks installed default, and cli init omits agent unless passed', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'screensquire-cfg-'));
  try {
    const binDir = path.join(root, 'bin');
    mkdirSync(binDir);
    makeBin(binDir, 'agy');
    makeBin(binDir, 'my-claude-wrapper');

    // Overriding claude.command drops inherited detect: 'claude'
    const cfg1 = loadConfig(root, {
      agents: { claude: { command: 'my-claude-wrapper' } },
    }, { env: { PATH: binDir } });
    assert.equal(cfg1.agents.claude.detect, undefined);
    assert.equal(cfg1.agent, 'claude');
    assert.equal(cfg1.autoAgent, undefined);

    // Without claude installed and no explicit agent, auto-picks antigravity (agy)
    const cfg2 = loadConfig(root, { model: 'project-model', mode: 'plan' }, { env: { PATH: binDir } });
    assert.equal(cfg2.agent, 'antigravity');
    assert.deepEqual(cfg2.autoAgent, { from: 'claude', to: 'antigravity' });

    // screensquire init without --agent omits "agent"
    const cli = path.join(import.meta.dirname, '../bin/cli.js');
    execFileSync(process.execPath, [cli, 'init', '--cwd', root], { stdio: 'pipe' });
    const written = JSON.parse(readFileSync(path.join(root, CONFIG_FILE), 'utf8'));
    assert.equal(Object.hasOwn(written, 'agent'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an auto-substituted agent ignores the project-wide model and mode, but keeps its own', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'screensquire-substitute-'));
  const fake = { command: process.execPath, args: [path.join(import.meta.dirname, 'fake-agent.js')] };
  const settingsWith = async (spec) => {
    const config = loadConfig(root, { model: 'big', mode: 'plan', agents: { antigravity: { ...fake, ...spec } } }, { env: { PATH: '' } });
    assert.deepEqual(config.autoAgent, { from: 'claude', to: 'antigravity' });
    const chat = new Chat(config);
    try {
      await chat.start();
      return Object.fromEntries(chat.acp.settings.map((s) => [s.id, s.value]));
    } finally {
      chat.stop();
    }
  };
  try {
    assert.deepEqual(await settingsWith({}), { model: 'small', mode: 'ask' });
    assert.deepEqual(await settingsWith({ model: 'big', mode: 'plan' }), { model: 'big', mode: 'plan' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Chat.agentOptions filters installed harnesses, retains missing historical agent, falls back when none installed, and refreshes on git message', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'screensquire-snap-agents-'));
  const binDir = path.join(root, 'bin');
  mkdirSync(binDir);
  const fakeScript = path.join(import.meta.dirname, 'fake-agent.js');
  const fakeSpec = { label: 'Fake', command: process.execPath, args: [fakeScript] };

  try {
    // 1. None installed -> fallback to all configured agents
    const emptyCfg = loadConfig(root, { agent: 'claude' }, { env: { PATH: binDir } });
    const emptyChat = new Chat(emptyCfg);
    assert.equal(emptyChat.agentOptions().length, Object.keys(emptyCfg.agents).length);

    // 2. Only agy installed, reopening old chat on claude -> keeps claude labeled (not installed)
    makeBin(binDir, 'agy');
    const partialCfg = loadConfig(root, { agent: 'claude' }, { env: { PATH: binDir } });
    const oldChat = new Chat(partialCfg, { agent: 'claude' });
    const opts = oldChat.agentOptions();
    assert.deepEqual(opts, [
      { value: 'antigravity', name: 'Antigravity' },
      { value: 'claude', name: 'Claude Code (not installed)' },
    ]);

    // 3. TTL cache refreshes when new binary is installed
    const t0 = Date.now() + 60_000;
    assert.deepEqual(getInstalledAgents(partialCfg, { ttlMs: 30_000, now: t0 }), ['antigravity']);
    makeBin(binDir, 'opencode');
    assert.deepEqual(getInstalledAgents(partialCfg, { ttlMs: 30_000, now: t0 + 5_000 }), ['antigravity']);
    assert.deepEqual(getInstalledAgents(partialCfg, { ttlMs: 30_000, now: t0 + 40_000 }), ['antigravity', 'opencode']);

    // 4. Hub sends installed agents on chat snapshot and refreshes on git message
    rmSync(path.join(binDir, 'opencode'));
    let clock = 1_000_000;
    const hubCfg = loadConfig(root, { port: 0, agent: 'fake', agents: { fake: fakeSpec } }, { env: { PATH: binDir } });
    const hub = await startHub({
      config: hubCfg,
      installedCache: { ttlMs: 30_000, now: () => clock },
      token: 'secret',
      prefsFile: path.join(root, 'prefs.json'),
      dictationFile: path.join(root, 'dictation.json'),
    });
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/ws`);
      const msgs = [];
      ws.on('open', () => ws.send(JSON.stringify({ t: 'hello', token: 'secret' })));
      ws.on('message', (d) => msgs.push(JSON.parse(d)));
      const waitMsg = (fn) => new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timeout')), 5000);
        const check = () => {
          const i = msgs.findIndex(fn);
          if (i >= 0) { clearTimeout(t); resolve(msgs.splice(0, i + 1).at(-1)); }
          else setTimeout(check, 20);
        };
        check();
      });
      const snap = await waitMsg((m) => m.t === 'chat');
      assert.equal(snap.agents.some((a) => a.value === 'codex'), false);
      assert.equal(snap.agents.some((a) => a.value === 'antigravity'), true);
      assert.equal(snap.agents.some((a) => a.value === 'opencode'), false);

      const refresh = async () => {
        ws.send(JSON.stringify({ t: 'git' }));
        return (await waitMsg((m) => m.t === 'git')).agents.map((a) => a.value);
      };
      makeBin(binDir, 'opencode');
      clock += 10_000; // within the TTL
      const early = await refresh();
      assert.equal(early.includes('antigravity'), true);
      assert.equal(early.includes('opencode'), false);
      clock += 21_000; // past it
      assert.equal((await refresh()).includes('opencode'), true);
      ws.close();
    } finally {
      await hub.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
