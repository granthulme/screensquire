import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { loadConfig } from './config.js';
import { createHub, formatHostForUrl } from './hub.js';

const BASE = '/__screensquire';

function readLocalEnv(envDir) {
  const file = path.join(envDir, '.env.local');
  if (!existsSync(file)) return {};
  try {
    return parseEnv(readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

// SCREENSQUIRE in the shell or .env.local: 1 turns it on, 0 turns it off, whatever the project says.
function isOn(optIn, localEnv) {
  const choice = process.env.SCREENSQUIRE ?? localEnv.SCREENSQUIRE;
  return choice ? !/^(0|false|off|no)$/i.test(choice) : !optIn;
}

export function mergeViteEnv(envDir, baseEnv = process.env) {
  const local = readLocalEnv(envDir);
  const merged = { ...baseEnv };
  for (const [k, v] of Object.entries(local)) {
    if (k.startsWith('SCREENSQUIRE_STT_') && (merged[k] === undefined || merged[k] === '')) {
      merged[k] = v;
    }
  }
  return merged;
}

// Dev server only: production builds are untouched.
export default function screensquire({ optIn = false, ...overrides } = {}) {
  let root;
  let envDir;
  let on;
  return {
    name: 'screensquire',
    apply: (_config, env) => env.command === 'serve' && !env.isPreview && env.mode !== 'test',
    config: () => ({ server: { watch: { ignored: ['**/.screensquire/**'] } } }),
    configResolved: (c) => {
      root = c.root;
      envDir = c.envDir || root;
      on = isOn(optIn, readLocalEnv(envDir));
    },
    configureServer(server) {
      if (!on) return;
      const mergedEnv = mergeViteEnv(envDir);
      const config = loadConfig(overrides.cwd ?? root, overrides, { env: mergedEnv });
      if (config.autoAgent) {
        server.config.logger.info(
          `[screensquire] Agent: ${config.agents[config.agent].label} (auto-selected because "${config.autoAgent.from}" is not installed)`,
        );
      }
      const getHubUrl = () => {
        const localUrl = server.resolvedUrls?.local?.[0];
        if (localUrl) {
          try {
            return `${new URL(localUrl).origin}${BASE}`;
          } catch {
            // fall through to address()
          }
        }
        const addr = server.httpServer?.address();
        if (!addr || typeof addr === 'string') return null;
        const proto = server.config.server?.https ? 'https' : 'http';
        return `${proto}://${formatHostForUrl(addr)}:${addr.port}${BASE}`;
      };
      const hub = createHub({ config, base: BASE, viteServer: server, getHubUrl });
      server.middlewares.use(hub.handle);
      server.httpServer?.on('upgrade', hub.upgrade);
      server.httpServer?.on('close', hub.close);
      // Before Vite's own listeners, which drop the source maps of the changed modules.
      const onFsEvent = (file) => hub.snapshotViteModules(file);
      const events = ['change', 'add', 'unlink'];
      for (const ev of events) server.watcher?.prependListener(ev, onFsEvent);
      server.httpServer?.on('close', () => {
        for (const ev of events) server.watcher?.removeListener(ev, onFsEvent);
      });
    },
    // First in <head>, so console and network are recorded before the app's own code runs.
    transformIndexHtml: () => (on ? [{ tag: 'script', attrs: { type: 'module', src: `${BASE}/widget.js` }, injectTo: 'head-prepend' }] : []),
  };
}
