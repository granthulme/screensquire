import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { createHub } from './hub.js';
import { loadConfig } from './config.js';

const BASE = '/__screensquire';

// SCREENSQUIRE in the shell or .env.local: 1 turns it on, 0 turns it off, whatever the project says.
function isOn(optIn, envDir) {
  const file = path.join(envDir, '.env.local');
  const choice = process.env.SCREENSQUIRE ?? (existsSync(file) ? parseEnv(readFileSync(file, 'utf8')).SCREENSQUIRE : undefined);
  return choice ? !/^(0|false|off|no)$/i.test(choice) : !optIn;
}

// Dev server only: production builds are untouched.
export default function screensquire({ optIn = false, ...overrides } = {}) {
  let root;
  let on;
  return {
    name: 'screensquire',
    apply: (_config, env) => env.command === 'serve' && !env.isPreview && env.mode !== 'test',
    config: () => ({ server: { watch: { ignored: ['**/.screensquire/**'] } } }),
    configResolved: (c) => {
      root = c.root;
      on = isOn(optIn, c.envDir || root);
    },
    configureServer(server) {
      if (!on) return;
      const hub = createHub({ config: loadConfig(overrides.cwd ?? root, overrides), base: BASE });
      server.middlewares.use(hub.handle);
      server.httpServer?.on('upgrade', hub.upgrade);
      server.httpServer?.on('close', hub.close);
    },
    // First in <head>, so console and network are recorded before the app's own code runs.
    transformIndexHtml: () => (on ? [{ tag: 'script', attrs: { type: 'module', src: `${BASE}/widget.js` }, injectTo: 'head-prepend' }] : []),
  };
}
