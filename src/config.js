import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { cleanPrefs } from '../widget/prefs.js';
import { AGENTS } from './agents.js';

export const CONFIG_FILE = 'screensquire.config.json';

export const DEFAULTS = {
  agent: 'claude',
  model: null, // null keeps the agent's own default
  mode: null, // permission mode; null keeps the agent's own default
  host: '127.0.0.1',
  port: 4747,
  allowedHosts: [], // extra hostnames (no port) that may reach the hub, e.g. a tunnel
  agents: {}, // overrides or additions: { name: { label, command, args, env, model, mode } }
};

export function loadConfig(cwd, overrides = {}) {
  const file = path.join(cwd, CONFIG_FILE);
  let fromFile = {};
  if (existsSync(file)) {
    try {
      fromFile = JSON.parse(readFileSync(file, 'utf8'));
    } catch (err) {
      throw new Error(`${file} is not valid JSON: ${err.message}`);
    }
  }
  const given = Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined));
  const config = { ...DEFAULTS, ...fromFile, ...given, cwd };
  const agents = {};
  for (const name of new Set([...Object.keys(AGENTS), ...Object.keys(config.agents)])) {
    agents[name] = { label: name, args: [], ...AGENTS[name], ...config.agents[name] };
    if (!agents[name].command) throw new Error(`Agent "${name}" has no command in ${CONFIG_FILE}`);
  }
  config.agents = agents;
  if (!agents[config.agent]) {
    throw new Error(`Unknown agent "${config.agent}". Known agents: ${Object.keys(agents).join(', ')}`);
  }
  return config;
}

// Per user, outside every repository.
const userDir = () => path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'screensquire');
export const prefsFile = () => path.join(userDir(), 'preferences.json');

export function readPrefs(file) {
  try {
    return cleanPrefs(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return cleanPrefs(); // none saved yet, or damaged
  }
}
export function writePrefs(file, raw) {
  const prefs = cleanPrefs(raw);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(prefs, null, 2) + '\n');
  return prefs;
}

export function loadToken() {
  const dir = userDir();
  const file = path.join(dir, 'token');
  if (existsSync(file)) return readFileSync(file, 'utf8').trim();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const token = randomBytes(24).toString('base64url');
  writeFileSync(file, token + '\n', { mode: 0o600 });
  return token;
}
