// Next.js 15 and 16: starts the hub with `next dev`. Builds and production servers are untouched.
import path from 'node:path';
import { formatHost, hasExplicitPort, isPluginEnabled, loadConfig, loadToken, mergeLocalEnv, projectFingerprint, readLocalEnv } from './config.js';
import { startHub } from './hub.js';
import { isLoopbackUrl } from './mcp-stdio.js';
import { discoverHub, verifyHub } from './registry.js';

const PHASE_DEVELOPMENT_SERVER = 'phase-development-server';
// The hub of this process. On globalThis, because Next.js can load its config, and this module with it, more than once.
const NEXT_HUB_KEY = Symbol.for('screensquire.nextHub');

// { url, hub }: `hub` only if it was started here, `url` null if there is none to use.
async function openHub({ projectDir, fingerprint, overrides, port, nextDistDir }) {
  const config = loadConfig(projectDir, overrides, { env: mergeLocalEnv(projectDir) });
  const start = async (cfg) => {
    const hub = await startHub({ config: cfg, nextDistDir, unref: true, mode: 'next' });
    return { url: hub.url, hub };
  };
  try {
    return await start(config);
  } catch (err) {
    if (err.code !== 'EADDRINUSE') throw err;
  }
  const candidateUrl = `http://${formatHost(config.host)}:${config.port}`;
  const token = loadToken();
  if ((await verifyHub(candidateUrl, { token, fingerprint })).ok) return { url: candidateUrl, hub: null };
  if (hasExplicitPort(projectDir, port)) {
    console.warn(`[screensquire] Port ${config.port} is already in use by another process; ScreenSquire was not started. Set a different port in withScreenSquire({ port }) or screensquire.config.json.`);
    return { url: null, hub: null };
  }
  // Next 15 starts its server with the environment from before the config was loaded, so that process does not learn from it
  // which port was used instead of a taken one. It finds the address in .screensquire/hub.json.
  const { hub: found } = await discoverHub(projectDir, { token, modes: ['next'] });
  if (found) return { url: found.url, hub: null };
  const opened = await start({ ...config, port: 0 });
  console.log(`[screensquire] Port ${config.port} is in use; ScreenSquire hub started on ${opened.url}`);
  return opened;
}

function stopWithProcess(hub) {
  const onSignal = (signal) => {
    hub.closeSync();
    if (process.listenerCount(signal) > 1) return; // someone else decides when to exit
    process.removeListener(signal, onSignal);
    process.kill(process.pid, signal);
  };
  const listeners = { exit: () => hub.closeSync(), SIGINT: onSignal, SIGTERM: onSignal };
  for (const [event, listener] of Object.entries(listeners)) process.on(event, listener);
  return listeners;
}

export function withScreenSquire(nextConfig = {}, options = {}) {
  const { optIn = false, port, host, cwd, ...rest } = options;
  return async function screensquireNextConfig(phase, ctx) {
    const base = typeof nextConfig === 'function' ? await nextConfig(phase, ctx) : (nextConfig ?? {});
    if (phase !== PHASE_DEVELOPMENT_SERVER) return base;
    const projectDir = path.resolve(cwd ?? process.cwd());
    if (!isPluginEnabled(optIn, readLocalEnv(projectDir))) return base;
    const fingerprint = projectFingerprint(projectDir);
    const withUrl = (url) => ({
      ...base,
      env: { ...base?.env, NEXT_PUBLIC_SCREENSQUIRE_URL: url },
      // Or the Pages Router would load <ScreenSquire /> from node_modules as it is, without filling in that value.
      transpilePackages: [...new Set([...(base?.transpilePackages ?? []), 'screensquire'])],
    });

    const key = JSON.stringify([fingerprint, host ?? null, port ?? null]);
    if (globalThis[NEXT_HUB_KEY] && globalThis[NEXT_HUB_KEY].key !== key) await closeNextHub();

    // Next.js runs several processes. The first one to get here passes its hub on to those it starts.
    const { SCREENSQUIRE_NEXT_HUB_URL: inherited, SCREENSQUIRE_NEXT_HUB_PROJECT: inheritedProject } = process.env;
    if (!globalThis[NEXT_HUB_KEY] && inherited && inheritedProject === fingerprint && isLoopbackUrl(inherited)) return withUrl(inherited);

    let entry = globalThis[NEXT_HUB_KEY];
    if (!entry) {
      entry = { key, project: fingerprint, url: null, hub: null, listeners: {} };
      globalThis[NEXT_HUB_KEY] = entry;
      const overrides = { ...rest, ...(port !== undefined && { port }), ...(host !== undefined && { host }) };
      entry.ready = openHub({ projectDir, fingerprint, overrides, port, nextDistDir: base?.distDir || '.next' }).then(({ url, hub }) => {
        entry.url = url;
        entry.hub = hub;
        if (hub) entry.listeners = stopWithProcess(hub);
        if (!url) return;
        process.env.SCREENSQUIRE_NEXT_HUB_URL = url;
        process.env.SCREENSQUIRE_NEXT_HUB_PROJECT = fingerprint;
      });
    }
    try {
      await entry.ready;
    } catch (err) {
      if (globalThis[NEXT_HUB_KEY] === entry) delete globalThis[NEXT_HUB_KEY];
      throw err;
    }
    return entry.url ? withUrl(entry.url) : base;
  };
}

export async function closeNextHub() {
  const entry = globalThis[NEXT_HUB_KEY];
  if (!entry) return;
  await entry.ready?.catch(() => {});
  if (globalThis[NEXT_HUB_KEY] === entry) delete globalThis[NEXT_HUB_KEY];
  for (const [event, listener] of Object.entries(entry.listeners)) process.removeListener(event, listener);
  if (entry.url && process.env.SCREENSQUIRE_NEXT_HUB_URL === entry.url) delete process.env.SCREENSQUIRE_NEXT_HUB_URL;
  if (entry.url && process.env.SCREENSQUIRE_NEXT_HUB_PROJECT === entry.project) delete process.env.SCREENSQUIRE_NEXT_HUB_PROJECT;
  await entry.hub?.close();
}

export default withScreenSquire;
