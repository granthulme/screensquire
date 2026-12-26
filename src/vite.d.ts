import type { Plugin } from 'vite';

export interface AgentOptions {
  label?: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  model?: string;
  mode?: string;
}

export interface ScreenSquireOptions {
  /** For shared projects: stay off until a developer sets SCREENSQUIRE=1 in `.env.local`. */
  optIn?: boolean;
  /** claude, antigravity, codex, opencode, or a name from `agents`. Default: claude. */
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
}

export default function screensquire(options?: ScreenSquireOptions): Plugin;
