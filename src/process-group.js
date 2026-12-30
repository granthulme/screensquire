// Signals for a program and everything it has started: checks, and the dev server of `screensquire proxy`. Both are spawned
// with `detached`, so on POSIX they lead a process group of their own.
const isWindows = process.platform === 'win32';

// Whether there was still something to signal. Signal 0 only asks.
export function signalGroup(proc, signal) {
  try {
    if (isWindows) return proc.exitCode === null && proc.signalCode === null && (signal === 0 || proc.kill(signal));
    return Boolean(proc.pid) && process.kill(-proc.pid, signal);
  } catch {
    return false;
  }
}

// Resolves once nothing of it runs any more, or as soon as `gaveUp()` says so.
export async function groupGone(proc, gaveUp = () => false) {
  while (!gaveUp() && signalGroup(proc, 0)) await new Promise((r) => setTimeout(r, 25));
}
