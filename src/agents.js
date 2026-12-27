// How to start each agent as an ACP (Agent Client Protocol) server on stdio.
// Adapter versions are pinned: they run with your credentials, so upgrades should be deliberate.
import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';

export const AGENTS = {
  claude: { label: 'Claude Code', command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp@0.119.2'], detect: 'claude' },
  antigravity: { label: 'Antigravity', command: 'agy', args: ['acp'] },
  codex: { label: 'Codex', command: 'npx', args: ['-y', '@agentclientprotocol/codex-acp@2.17.0'], detect: 'codex' },
  opencode: { label: 'OpenCode', command: 'opencode', args: ['acp'] },
};

function isExecutableFile(p) {
  try {
    const st = statSync(p);
    if (!st.isFile()) return false;
    if (process.platform === 'win32') return true;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function candidatePaths(basePath, env) {
  if (process.platform !== 'win32') return [basePath];
  const exts = (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean);
  const lower = basePath.toLowerCase();
  if (exts.some((e) => lower.endsWith(e.toLowerCase()))) return [basePath];
  return [basePath, ...exts.map((e) => basePath + e)];
}

export function isCommandInstalled(cmd, env = process.env, cwd = process.cwd()) {
  if (typeof cmd !== 'string' || !cmd.trim()) return false;
  if (cmd.includes('/') || cmd.includes('\\')) {
    const resolved = path.resolve(cwd, cmd);
    return candidatePaths(resolved, env).some(isExecutableFile);
  }
  const pathVal = env.PATH ?? env.Path ?? '';
  for (const dir of pathVal.split(path.delimiter)) {
    if (!dir) continue;
    const base = path.resolve(cwd, dir, cmd);
    if (candidatePaths(base, env).some(isExecutableFile)) return true;
  }
  return false;
}

export function detectInstalledAgents(agents, baseEnv = process.env, cwd = process.cwd()) {
  const installed = [];
  for (const [name, spec] of Object.entries(agents ?? {})) {
    if (!spec?.command) continue;
    const agentEnv = spec.env ? { ...baseEnv, ...spec.env } : baseEnv;
    if (isCommandInstalled(spec.detect ?? spec.command, agentEnv, cwd)) installed.push(name);
  }
  return installed;
}

const installedCache = new WeakMap();

export function getInstalledAgents(config, { ttlMs = 30_000, now = Date.now(), env = config?.env ?? process.env } = {}) {
  const cached = installedCache.get(config);
  if (cached && now - cached.at < ttlMs) return cached.list;
  const list = detectInstalledAgents(config.agents, env, config.cwd);
  installedCache.set(config, { at: now, list });
  return list;
}
