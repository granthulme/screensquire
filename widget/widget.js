// Entry point: starts recording at once, then loads the UI (app.js), at most once per page.
import { startRecording } from './context.js';

const MOUNT_KEY = Symbol.for('screensquire.widget');
const scripts = [...document.querySelectorAll('script[src*="widget.js"][type=module]')];
const script = scripts.find((s) => s.src === import.meta.url) ?? scripts[0] ?? null;
const inProxyFrame = window.top !== window && script?.dataset.proxy !== undefined;
if (inProxyFrame) {
  // Never mount a second widget or MCP presence inside an iframe when proxy-injected.
} else if (window[MOUNT_KEY]) {
  console.info('[screensquire] Widget already loaded on this page; skipping duplicate script.');
} else {
  window[MOUNT_KEY] = true;
  const companion = script?.dataset.companion !== undefined;
  const base = new URL('.', import.meta.url);
  if (!companion) startRecording({ ignorePrefix: base.href });
  await import('./app.js');
}
