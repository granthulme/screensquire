import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { DEFAULT_MCP, DEFAULT_MCP_TOOLS, MCP_MODES, MCP_TOOL_IDS, OFF_MCP, OFF_MCP_TOOLS, cleanPrefs, resolveEffectiveMcp } from '../widget/prefs.js';
import { AGENTS, detectInstalledAgents } from './agents.js';

export const CONFIG_FILE = 'screensquire.config.json';

export const DEFAULT_DICTATION = {
  url: null, // no default URL out of the box -> triggers setup sheet on first Mic click
  model: 'whisper-large-v3',
  apiKey: null,
  language: 'en',
  vocabulary: '',
  timeoutMs: 100_000,
  cleanup: true,
};

export const DEFAULT_CAPTURES = {
  maxCount: 200, // 0 disables count cap
  maxBytes: 250 * 1024 * 1024, // 250 MB; 0 disables size cap
  maxAgeDays: 14, // 0 disables age cap
};
const CAPTURE_LIMITS = { maxCount: 1_000_000, maxBytes: 100 * 1024 * 1024 * 1024, maxAgeDays: 36_500 };

export const DEFAULTS = {
  agent: 'claude',
  model: null, // null keeps the agent's own default
  mode: null, // permission mode; null keeps the agent's own default
  host: '127.0.0.1',
  port: 4747,
  allowedHosts: [], // extra hostnames (no port) that may reach the hub, e.g. a tunnel
  agents: {}, // overrides or additions: { name: { label, command, args, env, model, mode, detect } }
  dictation: { ...DEFAULT_DICTATION },
  captures: { ...DEFAULT_CAPTURES }, // how much of .screensquire/captures/ is kept
  mcp: null, // live-page MCP server: a project can only restrict what the user allows
  checks: {}, // commands that check the project after a turn: { id: { command, args, label, timeoutMs, auto, env } }
};
export const MAX_CHECKS = 10;

const LANG_RE = /^[A-Za-z0-9-]{2,16}$/;
const TRUE_RE = /^(1|true|yes|on)$/i;
const FALSE_RE = /^(0|false|no|off)$/i;

function normalizeHttpUrl(raw, sourceLabel) {
  if (raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new Error(`Invalid dictation.url in ${sourceLabel}: must be an http:// or https:// URL`);
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid dictation.url in ${sourceLabel}: must be an http:// or https:// URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid dictation.url in ${sourceLabel}: must be an http:// or https:// URL`);
  }
  return trimmed.replace(/\/+$/, '');
}

export function urlOrigin(url) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : null;
  } catch {
    return null;
  }
}

export function validateDictationLayer(raw, sourceLabel) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  if (raw.url !== undefined) out.url = normalizeHttpUrl(raw.url, sourceLabel);
  if (raw.model !== undefined) {
    if (typeof raw.model !== 'string' || !raw.model.trim() || raw.model.trim().length > 128) {
      throw new Error(`Invalid dictation.model in ${sourceLabel}: must be a non-empty string (<= 128 chars)`);
    }
    out.model = raw.model.trim();
  }
  if (raw.apiKey !== undefined) {
    if (raw.apiKey === null || raw.apiKey === '') out.apiKey = null;
    else if (typeof raw.apiKey === 'string') out.apiKey = raw.apiKey.trim() || null;
    else throw new Error(`Invalid dictation.apiKey in ${sourceLabel}: must be a string or null`);
  }
  if (raw.language !== undefined) {
    if (typeof raw.language !== 'string') throw new Error(`Invalid dictation.language in ${sourceLabel}: must be a string`);
    const lang = raw.language.trim();
    if (lang !== '' && !LANG_RE.test(lang)) {
      throw new Error(`Invalid dictation.language in ${sourceLabel}: must be blank or a language code (2-16 letters/digits/hyphens)`);
    }
    out.language = lang;
  }
  if (raw.vocabulary !== undefined) {
    if (typeof raw.vocabulary !== 'string' || raw.vocabulary.length > 2000) {
      throw new Error(`Invalid dictation.vocabulary in ${sourceLabel}: must be a string (<= 2000 chars)`);
    }
    out.vocabulary = raw.vocabulary;
  }
  if (raw.timeoutMs !== undefined) {
    const n = Number(raw.timeoutMs);
    if (!Number.isInteger(n) || n < 1_000 || n > 300_000) {
      throw new Error(`Invalid dictation.timeoutMs in ${sourceLabel}: must be an integer between 1000 and 300000`);
    }
    out.timeoutMs = n;
  }
  if (raw.cleanup !== undefined) {
    if (typeof raw.cleanup !== 'boolean') {
      throw new Error(`Invalid dictation.cleanup in ${sourceLabel}: must be a boolean`);
    }
    out.cleanup = raw.cleanup;
  }
  return out;
}

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

// A project, plugin or user MCP layer. Throws on anything invalid, naming where it came from.
export function validateMcpLayer(raw, sourceLabel, { requireCustomTools = true } = {}) {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) throw new Error(`Invalid mcp in ${sourceLabel}: must be an object`);
  const out = {};
  if (raw.mode !== undefined) {
    if (typeof raw.mode !== 'string' || !Object.hasOwn(MCP_MODES, raw.mode)) {
      throw new Error(`Invalid mcp.mode in ${sourceLabel}: must be one of ${Object.keys(MCP_MODES).join(', ')}`);
    }
    out.mode = raw.mode;
  }
  if (raw.autoAttach !== undefined) {
    if (typeof raw.autoAttach !== 'boolean') throw new Error(`Invalid mcp.autoAttach in ${sourceLabel}: must be a boolean`);
    out.autoAttach = raw.autoAttach;
  }
  if (raw.tools !== undefined) {
    if (!isPlainObject(raw.tools)) throw new Error(`Invalid mcp.tools in ${sourceLabel}: must be an object of tool names to booleans`);
    const tools = {};
    for (const [id, value] of Object.entries(raw.tools)) {
      if (!MCP_TOOL_IDS.includes(id)) throw new Error(`Invalid mcp.tools in ${sourceLabel}: unknown tool "${id}"`);
      if (typeof value !== 'boolean') throw new Error(`Invalid mcp.tools.${id} in ${sourceLabel}: must be a boolean`);
      tools[id] = value;
    }
    out.tools = tools;
  }
  if (out.mode === 'custom' && requireCustomTools && !out.tools) {
    throw new Error(`Invalid mcp in ${sourceLabel}: mode "custom" needs a tools object`);
  }
  return out;
}

export function validateCapturesConfig(raw, sourceLabel) {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid captures in ${sourceLabel}: must be an object`);
  }
  const out = {};
  for (const [field, max] of Object.entries(CAPTURE_LIMITS)) {
    const val = raw[field];
    if (val === undefined) continue;
    if (typeof val !== 'number' || !Number.isInteger(val) || val < 0 || val > max) {
      throw new Error(`Invalid captures.${field} in ${sourceLabel}: must be an integer between 0 and ${max} (0 = unlimited)`);
    }
    out[field] = val;
  }
  return out;
}

// The checks of one layer, complete with their defaults. Throws on anything invalid, naming where it came from.
export function validateChecksConfig(raw, sourceLabel) {
  if (raw === undefined || raw === null) return {};
  const invalid = (what, rule) => new Error(`Invalid ${what} in ${sourceLabel}: must be ${rule}`);
  if (!isPlainObject(raw)) throw invalid('checks', 'an object of check names to commands');
  if (Object.keys(raw).length > MAX_CHECKS) throw invalid('checks', `at most ${MAX_CHECKS} checks`);
  const out = {};
  for (const [id, spec] of Object.entries(raw)) {
    const at = `checks.${id}`;
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(id)) throw invalid(`check name "${id}"`, '1-32 letters, digits, hyphens or underscores');
    if (!isPlainObject(spec)) throw invalid(at, 'an object with a command');
    const { command, args = [], label = id, timeoutMs = 60_000, auto = false, env = {} } = spec;
    if (typeof command !== 'string' || !command.trim() || command.length > 256 || /[\0\r\n]/.test(command)) {
      throw invalid(`${at}.command`, 'a non-empty string (<= 256 chars) on one line');
    }
    if (!Array.isArray(args) || args.length > 64 || !args.every((a) => typeof a === 'string' && a.length <= 1024 && !a.includes('\0'))) {
      throw invalid(`${at}.args`, 'an array of at most 64 strings (<= 1024 chars)');
    }
    if (typeof label !== 'string' || !label.trim() || label.length > 48) throw invalid(`${at}.label`, 'a non-empty string (<= 48 chars)');
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 600_000) throw invalid(`${at}.timeoutMs`, 'an integer between 1000 and 600000');
    if (typeof auto !== 'boolean') throw invalid(`${at}.auto`, 'a boolean');
    const isEnvEntry = ([k, v]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && k.length <= 128 && typeof v === 'string' && v.length <= 4096 && !v.includes('\0');
    if (!isPlainObject(env) || Object.keys(env).length > 32 || !Object.entries(env).every(isEnvEntry)) {
      throw invalid(`${at}.env`, 'an object of at most 32 variable names to strings (<= 4096 chars)');
    }
    out[id] = { command: command.trim(), args: [...args], label: label.trim(), timeoutMs, auto, env: { ...env } };
  }
  return out;
}

// What the page may know: never what is run, or with which variables.
export const publicChecks = (config) => Object.entries(config.checks ?? {}).map(([id, spec]) => ({ id, label: spec.label, auto: Boolean(spec.auto) }));

function parseEnvDictation(env) {
  const out = {};
  const val = (k) => {
    const v = env?.[k];
    return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
  };
  const url = val('SCREENSQUIRE_STT_URL');
  if (url !== undefined) out.url = normalizeHttpUrl(url, 'SCREENSQUIRE_STT_URL');
  const apiKey = val('SCREENSQUIRE_STT_API_KEY');
  if (apiKey !== undefined) out.apiKey = apiKey;
  const model = val('SCREENSQUIRE_STT_MODEL');
  if (model !== undefined) {
    if (model.length > 128) throw new Error('Invalid dictation.model in SCREENSQUIRE_STT_MODEL: must be <= 128 chars');
    out.model = model;
  }
  const language = val('SCREENSQUIRE_STT_LANGUAGE');
  if (language !== undefined) {
    if (!LANG_RE.test(language)) throw new Error('Invalid dictation.language in SCREENSQUIRE_STT_LANGUAGE');
    out.language = language;
  }
  const vocabulary = env?.SCREENSQUIRE_STT_VOCABULARY;
  if (typeof vocabulary === 'string' && vocabulary.trim() !== '') {
    if (vocabulary.length > 2000) throw new Error('Invalid dictation.vocabulary in SCREENSQUIRE_STT_VOCABULARY: must be <= 2000 chars');
    out.vocabulary = vocabulary;
  }
  const timeoutMs = val('SCREENSQUIRE_STT_TIMEOUT_MS');
  if (timeoutMs !== undefined) {
    const n = Number(timeoutMs);
    if (!Number.isInteger(n) || n < 1_000 || n > 300_000) {
      throw new Error('Invalid dictation.timeoutMs in SCREENSQUIRE_STT_TIMEOUT_MS: must be an integer between 1000 and 300000');
    }
    out.timeoutMs = n;
  }
  const cleanup = val('SCREENSQUIRE_STT_CLEANUP');
  if (cleanup !== undefined) {
    if (TRUE_RE.test(cleanup)) out.cleanup = true;
    else if (FALSE_RE.test(cleanup)) out.cleanup = false;
    else throw new Error('Invalid dictation.cleanup in SCREENSQUIRE_STT_CLEANUP: use true/false or 1/0');
  }
  return out;
}

export function sanitizeUserDictation(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  if (raw.url !== undefined) {
    try {
      out.url = normalizeHttpUrl(raw.url, 'dictation.json');
    } catch {
      // drop invalid url
    }
  }
  if (typeof raw.model === 'string' && raw.model.trim() && raw.model.trim().length <= 128) {
    out.model = raw.model.trim();
  }
  if (typeof raw.language === 'string') {
    const lang = raw.language.trim();
    if (lang === '' || LANG_RE.test(lang)) out.language = lang;
  }
  if (typeof raw.vocabulary === 'string' && raw.vocabulary.length <= 2000) {
    out.vocabulary = raw.vocabulary;
  }
  if (raw.timeoutMs !== undefined) {
    const n = Number(raw.timeoutMs);
    if (Number.isInteger(n) && n >= 1_000 && n <= 300_000) out.timeoutMs = n;
  }
  if (typeof raw.cleanup === 'boolean') out.cleanup = raw.cleanup;
  if (raw.apiKeys && typeof raw.apiKeys === 'object' && !Array.isArray(raw.apiKeys)) {
    const keys = {};
    for (const [orig, key] of Object.entries(raw.apiKeys)) {
      const cleanOrig = urlOrigin(orig);
      if (cleanOrig && cleanOrig === orig && typeof key === 'string' && key.trim()) {
        keys[cleanOrig] = key.trim();
      }
    }
    if (Object.keys(keys).length) out.apiKeys = keys;
  }
  return out;
}

export function resolveDictationConfig({ user = {}, project = {}, env = {}, override = {} } = {}) {
  const fields = ['url', 'model', 'language', 'vocabulary', 'timeoutMs', 'cleanup'];
  const layers = [
    ['default', DEFAULT_DICTATION],
    ['user', user],
    ['project', project],
    ['env', env],
    ['override', override],
  ];
  const effective = {};
  const locked = {};
  for (const f of fields) {
    let value = DEFAULT_DICTATION[f];
    let lock = null;
    for (const [name, layer] of layers) {
      if (layer && layer[f] !== undefined) {
        value = layer[f];
        if (name === 'project' || name === 'env' || name === 'override') lock = name;
      }
    }
    effective[f] = value;
    locked[f] = lock;
  }

  // Key resolution: explicit managed layer wins; otherwise user key scoped to effective URL's origin.
  const effectiveOrigin = urlOrigin(effective.url);
  let apiKey = effectiveOrigin ? (user?.apiKeys?.[effectiveOrigin] ?? null) : null;
  let apiKeyLock = null;
  for (const [name, layer] of [
    ['project', project],
    ['env', env],
    ['override', override],
  ]) {
    if (layer && layer.apiKey !== undefined) {
      apiKey = layer.apiKey;
      apiKeyLock = name;
    }
  }
  effective.apiKey = apiKey;
  locked.apiKey = apiKeyLock;

  return { ...effective, locked };
}

export function publicDictation(effective) {
  return {
    url: effective.url ?? null,
    model: effective.model ?? DEFAULT_DICTATION.model,
    language: effective.language ?? DEFAULT_DICTATION.language,
    vocabulary: effective.vocabulary ?? '',
    cleanup: effective.cleanup !== false,
    hasKey: Boolean(effective.apiKey),
    locked: { ...(effective.locked ?? {}) },
  };
}

export function resolveEffectiveDictation(config, userFilePath) {
  const user = readUserDictation(userFilePath);
  const layers = config.dictationLayers ?? {};
  return resolveDictationConfig({
    user,
    project: layers.project,
    env: layers.env,
    override: layers.override,
  });
}

export function loadConfig(cwd, overrides = {}, { env = process.env } = {}) {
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
  const projectDictation = validateDictationLayer(fromFile.dictation, CONFIG_FILE);
  const envDictation = parseEnvDictation(env);
  const overrideDictation = validateDictationLayer(given.dictation, 'plugin/options');
  const dictationLayers = { project: projectDictation, env: envDictation, override: overrideDictation };
  const projectCaptures = validateCapturesConfig(fromFile.captures, CONFIG_FILE);
  const overrideCaptures = validateCapturesConfig(given.captures, 'plugin/options');
  const mcpLayers = { project: validateMcpLayer(fromFile.mcp, CONFIG_FILE), override: validateMcpLayer(given.mcp, 'plugin/options') };

  const config = { ...DEFAULTS, ...fromFile, ...given, cwd, env };
  config.captures = { ...DEFAULT_CAPTURES, ...projectCaptures, ...overrideCaptures };
  config.checks = { ...validateChecksConfig(fromFile.checks, CONFIG_FILE), ...validateChecksConfig(given.checks, 'plugin/options') };
  if (Object.keys(config.checks).length > MAX_CHECKS) throw new Error(`Invalid checks in ${CONFIG_FILE} and plugin/options: must be at most ${MAX_CHECKS} checks`);
  config.dictationLayers = dictationLayers;
  config.mcpLayers = mcpLayers;
  config.dictation = resolveDictationConfig({
    project: projectDictation,
    env: envDictation,
    override: overrideDictation,
  });

  const agents = {};
  const customAgents = { ...fromFile.agents, ...given.agents };
  for (const name of new Set([...Object.keys(AGENTS), ...Object.keys(customAgents)])) {
    const custom = customAgents[name];
    const merged = { label: name, args: [], ...AGENTS[name], ...custom };
    if (custom?.command && !Object.hasOwn(custom, 'detect')) delete merged.detect;
    if (!merged.command) throw new Error(`Agent "${name}" has no command in ${CONFIG_FILE}`);
    agents[name] = merged;
  }
  config.agents = agents;
  if (!agents[config.agent]) {
    throw new Error(`Unknown agent "${config.agent}". Known agents: ${Object.keys(agents).join(', ')}`);
  }

  const explicitAgent = Boolean(given.agent || Object.hasOwn(fromFile, 'agent'));
  const installed = detectInstalledAgents(config.agents, env, cwd);
  if (!explicitAgent && installed.length > 0 && !installed.includes(config.agent)) {
    config.autoAgent = { from: config.agent, to: installed[0] };
    config.agent = installed[0];
  }
  return config;
}

// The address to reach a server that listens on `host`.
export function formatHost(host) {
  if (!host || host === '0.0.0.0') return '127.0.0.1';
  if (host === '::' || host === '::1') return '[::1]';
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

// Identifies a project without giving away its path.
export function projectFingerprint(cwd) {
  const resolved = path.resolve(cwd);
  let canonical = resolved;
  try {
    canonical = realpathSync(resolved);
  } catch {
    // the folder does not exist
  }
  return createHash('sha256').update(canonical).digest('hex');
}

export function readLocalEnv(envDir) {
  try {
    return parseEnv(readFileSync(path.join(envDir, '.env.local'), 'utf8'));
  } catch {
    return {};
  }
}

// SCREENSQUIRE in the shell or .env.local: 1 turns it on, 0 turns it off, whatever the project says.
export function isPluginEnabled(optIn, localEnv, baseEnv = process.env) {
  const choice = baseEnv.SCREENSQUIRE ?? localEnv.SCREENSQUIRE;
  return choice ? !/^(0|false|off|no)$/i.test(choice) : !optIn;
}

export function mergeLocalEnv(envDir, baseEnv = process.env) {
  const merged = { ...baseEnv };
  for (const [k, v] of Object.entries(readLocalEnv(envDir))) {
    if (k.startsWith('SCREENSQUIRE_STT_') && (merged[k] === undefined || merged[k] === '')) merged[k] = v;
  }
  return merged;
}

// Whether someone chose the port, in the options or the config file, rather than getting the default.
export function hasExplicitPort(cwd, optionsPort) {
  if (optionsPort !== undefined) return true;
  try {
    const raw = JSON.parse(readFileSync(path.join(cwd, CONFIG_FILE), 'utf8'));
    return isPlainObject(raw) && Object.hasOwn(raw, 'port');
  } catch {
    return false;
  }
}

// Per user, outside every repository.
const userDir = () => path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'screensquire');
export const prefsFile = () => path.join(userDir(), 'preferences.json');
export const dictationFile = () => path.join(userDir(), 'dictation.json');
export const mcpFile = () => path.join(userDir(), 'mcp.json');
export const tokenFile = () => path.join(userDir(), 'token');

// The user's MCP choice. None saved yet means Read-only; a file that cannot be read or makes no sense means Off.
export function readUserMcp(file) {
  if (!existsSync(file)) return { ...DEFAULT_MCP, tools: { ...DEFAULT_MCP_TOOLS }, damaged: false };
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    const layer = validateMcpLayer(raw, 'mcp.json', { requireCustomTools: false });
    if (layer.mode === undefined || layer.autoAttach === undefined) throw new Error('mcp.json needs mode and autoAttach');
    return { mode: layer.mode, autoAttach: layer.autoAttach, tools: { ...OFF_MCP_TOOLS, ...layer.tools }, damaged: false };
  } catch {
    return { ...OFF_MCP, tools: { ...OFF_MCP_TOOLS }, damaged: true };
  }
}

export function writeUserMcp(file, policy) {
  const layer = validateMcpLayer(policy, 'mcp settings', { requireCustomTools: false });
  const clean = {
    mode: layer.mode ?? DEFAULT_MCP.mode,
    autoAttach: layer.autoAttach ?? DEFAULT_MCP.autoAttach,
    tools: { ...OFF_MCP_TOOLS, ...layer.tools },
  };
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(clean, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
  if (process.platform !== 'win32') {
    try {
      chmodSync(file, 0o600);
    } catch {
      // ignore if filesystem does not support chmod
    }
  }
  return clean;
}

export function resolveEffectiveMcpConfig(config, userFilePath) {
  const user = readUserMcp(userFilePath);
  const effective = resolveEffectiveMcp({ user, project: config.mcpLayers?.project ?? {}, override: config.mcpLayers?.override ?? {} });
  return { ...effective, damaged: user.damaged };
}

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

export function readUserDictation(file) {
  try {
    return sanitizeUserDictation(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return {};
  }
}

export function writeUserDictation(file, data) {
  const clean = sanitizeUserDictation(data);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(clean, null, 2) + '\n', { mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      chmodSync(file, 0o600);
    } catch {
      // ignore if filesystem does not support chmod
    }
  }
  return clean;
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
