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

export async function runMcpStdio({
  url,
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
    try {
      const headers = {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${token}`,
        ...(chatId ? { 'x-screensquire-chat': chatId } : {}),
        ...(protocolVersion ? { 'mcp-protocol-version': protocolVersion } : {}),
      };
      const res = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: trimmed,
        redirect: 'manual',
        signal: ac.signal,
      });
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
      const message = tls.isTls
        ? tls.message
        : `Could not reach ScreenSquire MCP hub at ${url} (${err?.cause?.code ?? err?.code ?? err?.message}). Start your Vite dev server or run \`screensquire\` first.`;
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
