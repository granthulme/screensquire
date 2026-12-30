// Stdio-to-Streamable-HTTP MCP bridge (`screensquire mcp`).
import readline from 'node:readline';
import { MCP_STDIO_DRAIN_MS, classifyTlsError } from './mcp.js';

export function isLoopbackUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host.endsWith('.localhost') || host === '[::1]';
}

function errorReplyFor(parsed, message) {
  const mk = (id) => ({ jsonrpc: '2.0', id, error: { code: -32000, message } });
  if (Array.isArray(parsed)) {
    const replies = parsed.filter((m) => m && typeof m === 'object' && Object.hasOwn(m, 'id') && m.id !== undefined).map((m) => mk(m.id));
    return replies.length ? replies : null;
  }
  if (parsed && typeof parsed === 'object' && Object.hasOwn(parsed, 'id') && parsed.id !== undefined) {
    return mk(parsed.id);
  }
  return null;
}

const NO_HUB = 'No running ScreenSquire hub found for this project. Start your dev server or run `screensquire` / `screensquire proxy`, or pass --url.';
// Nothing was sent yet, so sending it again cannot repeat an action.
const PRE_CONNECT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'EADDRNOTAVAIL']);
const isPreConnectError = (err) => PRE_CONNECT_CODES.has(err?.code) || PRE_CONNECT_CODES.has(err?.cause?.code);

// Either `url`, or `resolveUrl` and `verifyUrl` to find the hub of the project and to check it before each message.
export async function runMcpStdio({
  url,
  resolveUrl = null,
  verifyUrl = null,
  token,
  chatId = null,
  allowRemote = false,
  drainTimeoutMs = MCP_STDIO_DRAIN_MS,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  fetchImpl = fetch,
  registerSignals = true,
} = {}) {
  const discovery = url === undefined && Boolean(resolveUrl && verifyUrl);
  if (!discovery) {
    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new Error(`Invalid MCP hub URL: "${url}"`);
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error(`MCP hub URL must use http:// or https:// (got "${parsedUrl.protocol}")`);
    }
    if (!allowRemote && !isLoopbackUrl(url)) {
      throw new Error(`Refusing non-loopback MCP hub URL "${url}" without --allow-remote.`);
    }
  }
  if (!token) {
    throw new Error('Missing ScreenSquire token. Run `screensquire token` or set SCREENSQUIRE_TOKEN.');
  }

  let protocolVersion = null;
  const inFlight = new Set();
  const controllers = new Set();

  const writeLine = (msg) => {
    if (msg === null || msg === undefined) return;
    stdout.write(JSON.stringify(msg) + '\n');
  };

  let activeBaseUrl = null;
  let activeMcpUrl = null;
  let loggedUrl = null;
  let targeting = null;
  const forget = (mcpUrl) => {
    if (activeMcpUrl === mcpUrl) activeBaseUrl = activeMcpUrl = null;
  };
  async function findTarget() {
    if (activeBaseUrl && !(await verifyUrl(activeBaseUrl)).ok) activeBaseUrl = activeMcpUrl = null;
    if (!activeBaseUrl) {
      const found = await resolveUrl();
      if (!found?.mcpUrl || !isLoopbackUrl(found.mcpUrl)) throw Object.assign(new Error(found?.tlsError?.message ?? NO_HUB), { noHub: true });
      activeBaseUrl = found.baseUrl;
      activeMcpUrl = found.mcpUrl;
      if (loggedUrl !== activeMcpUrl) stderr.write(`[screensquire mcp] Connected to ${activeMcpUrl}\n`);
      loggedUrl = activeMcpUrl;
    }
    return activeMcpUrl;
  }
  // Checked again for every message, as another process may have taken the port. Messages that arrive together share one check.
  const currentTarget = () => {
    if (!discovery) return url;
    targeting ??= findTarget().finally(() => (targeting = null));
    return targeting;
  };

  const forward = async (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeLine({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }

    const ac = new AbortController();
    controllers.add(ac);
    let target = url;
    try {
      const headers = {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${token}`,
        ...(chatId ? { 'x-screensquire-chat': chatId } : {}),
        ...(protocolVersion ? { 'mcp-protocol-version': protocolVersion } : {}),
      };
      const send = () => fetchImpl(target, {
        method: 'POST',
        headers,
        body: trimmed,
        redirect: 'manual',
        signal: ac.signal,
      });
      target = await currentTarget();
      let res;
      try {
        res = await send();
      } catch (err) {
        if (!discovery || ac.signal.aborted || !isPreConnectError(err)) throw err;
        forget(target);
        target = await currentTarget();
        res = await send();
      }
      if (res.status >= 300 && res.status < 400) {
        const reply = errorReplyFor(parsed, `MCP hub returned redirect (${res.status}); redirects are not followed with auth headers.`);
        writeLine(reply);
        return;
      }
      if (res.status === 202) return;
      const text = await res.text();
      if (!text.trim()) {
        if (!res.ok) writeLine(errorReplyFor(parsed, `ScreenSquire hub returned HTTP ${res.status}.`));
        return;
      }
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        writeLine(errorReplyFor(parsed, `ScreenSquire hub returned non-JSON HTTP ${res.status}: ${text.slice(0, 200)}`));
        return;
      }
      if (data && typeof data === 'object' && !Array.isArray(data) && typeof data.result?.protocolVersion === 'string') {
        protocolVersion = data.result.protocolVersion;
      }
      writeLine(data);
    } catch (err) {
      if (ac.signal.aborted) return;
      const tls = classifyTlsError(err);
      const code = err?.cause?.code ?? err?.code ?? err?.message;
      let message;
      if (err?.noHub) message = err.message;
      else if (tls.isTls) message = tls.message;
      else if (discovery && !isPreConnectError(err)) {
        message = `Connection to ScreenSquire MCP hub dropped after sending the request (${code}); the action may have already run — inspect the page before retrying.`;
      } else message = `Could not reach ScreenSquire MCP hub at ${target} (${code}). Start your Vite dev server or run \`screensquire\` first.`;
      if (discovery) forget(target);
      stderr.write(`[screensquire mcp] ${message}\n`);
      writeLine(errorReplyFor(parsed, message));
    } finally {
      controllers.delete(ac);
    }
  };

  const rl = readline.createInterface({ input: stdin, crlfDelay: Infinity });
  const abortAll = () => {
    for (const ac of controllers) ac.abort();
    rl.close();
  };
  if (registerSignals) {
    process.on('SIGINT', abortAll);
    process.on('SIGTERM', abortAll);
  }

  rl.on('line', (line) => {
    const p = forward(line);
    inFlight.add(p);
    p.finally(() => inFlight.delete(p));
  });

  await new Promise((resolve) => rl.once('close', resolve));

  if (inFlight.size) {
    let timer;
    try {
      await Promise.race([
        Promise.allSettled([...inFlight]),
        new Promise((resolve) => {
          timer = setTimeout(() => {
            for (const ac of controllers) ac.abort();
            resolve();
          }, drainTimeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  if (registerSignals) {
    process.off('SIGINT', abortAll);
    process.off('SIGTERM', abortAll);
  }
}
