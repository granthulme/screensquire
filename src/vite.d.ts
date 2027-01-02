import type { Plugin } from 'vite';

export interface AgentOptions {
  label?: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  model?: string;
  mode?: string;
  /** Optional binary name or path checked on PATH when `command` is a wrapper such as `npx`. */
  detect?: string;
}

export interface DictationOptions {
  /** Base URL of an OpenAI-compatible speech server (up to `/v1`). Default: null (prompted on first Mic click). */
  url?: string | null;
  /** Speech-to-text model name. Default: `whisper-large-v3`. */
  model?: string;
  /** Optional Bearer API key. Prefer `~/.config/screensquire/dictation.json` or `SCREENSQUIRE_STT_API_KEY` in `.env.local`. */
  apiKey?: string | null;
  /** ISO language code (e.g. `en`) or empty string to auto-detect. Default: `en`. */
  language?: string;
  /** Comma-separated glossary terms to bias Whisper recognition. */
  vocabulary?: string;
  /** Speech server request timeout in milliseconds (1000..300000). Default: 100000. */
  timeoutMs?: number;
  /** Whether to run a read-only headless agent cleanup pass before inserting text. Default: true. */
  cleanup?: boolean;
}

export interface CapturesOptions {
  /** Most captures to keep in `.screensquire/captures/`. `0` disables this limit. Default: 200. */
  maxCount?: number;
  /** Most disk space for captures, in bytes. `0` disables this limit. Default: 262144000 (250 MB). */
  maxBytes?: number;
  /** Days to keep a capture. `0` disables this limit. Default: 14. */
  maxAgeDays?: number;
}

/** Access level of the live-page MCP server. */
export type McpMode = 'off' | 'read-only' | 'full' | 'custom';

/** The live-page MCP tools. The first seven change nothing in the page (`report_problem` only prepares a report); the last four act in it. */
export type McpToolName =
  | 'get_page_context'
  | 'get_runtime_problems'
  | 'inspect_element'
  | 'query_elements'
  | 'capture_screenshot'
  | 'audit_page'
  | 'report_problem'
  | 'interact_element'
  | 'navigate_page'
  | 'scroll_page'
  | 'replay_flow';

/** Per-tool switches. `false` always removes a tool; `true` only counts with `mode: 'custom'`. */
export type McpToolsOptions = Partial<Record<McpToolName, boolean>>;

/**
 * Restrictions on the live-page MCP server for this project.
 *
 * These options can only restrict (intersect with) each developer's own setting in
 * `~/.config/screensquire/mcp.json`. They never raise access: `mode: 'full'` here does not enable
 * a tool the developer turned off.
 */
export interface McpOptions {
  /** Highest access this project allows. Omitted: no restriction. */
  mode?: McpMode;
  /** `false` stops the server from being attached to ScreenSquire's own chats. `true` changes nothing. */
  autoAttach?: boolean;
  /** Tools to allow (`mode: 'custom'`) or to remove (`false`, any mode). */
  tools?: McpToolsOptions;
}

/** A command that checks the project, such as a type check or its tests. Runs in the project folder, never through a shell (except on Windows). */
export interface CheckOptions {
  /** The program to run, without arguments. */
  command: string;
  args?: string[];
  /** Name on the card. Default: the check's key. */
  label?: string;
  /** Stops the check after this many milliseconds (1000..600000). Default: 60000. */
  timeoutMs?: number;
  /** Also run by itself after each turn that changed files and ended well. Default: false. */
  auto?: boolean;
  /** Extra environment variables. */
  env?: Record<string, string>;
}

export interface ScreenSquireOptions {
  /** For shared projects: stay off until a developer sets SCREENSQUIRE=1 in `.env.local`. */
  optIn?: boolean;
  /** claude, antigravity, codex, opencode, or a name from `agents`. Default: claude (or first installed harness). */
  agent?: 'claude' | 'antigravity' | 'codex' | 'opencode' | (string & {});
  /** Model ID for that agent. Default: the agent's own. */
  model?: string | null;
  /** Permission mode for that agent. Default: the agent's own. */
  mode?: string | null;
  /** Folder the agent works in. Default: Vite's root. */
  cwd?: string;
  /** Extra hostnames that may use the chat, such as a tunnel. */
  allowedHosts?: string[];
  /** Agents to add or change. */
  agents?: Record<string, Partial<AgentOptions>>;
  /** Voice dictation speech server and cleanup options. */
  dictation?: DictationOptions;
  /** How many saved captures are kept, and for how long. */
  captures?: CapturesOptions;
  /** Restrictions on the live-page MCP server. Can only narrow each developer's own setting, never widen it. */
  mcp?: McpOptions;
  /** Commands that check a turn's changes, by name (at most 10). Run from the card, or by themselves with `auto`. */
  checks?: Record<string, CheckOptions>;
}

export default function screensquire(options?: ScreenSquireOptions): Plugin;
