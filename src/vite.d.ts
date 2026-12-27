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
}

export default function screensquire(options?: ScreenSquireOptions): Plugin;
