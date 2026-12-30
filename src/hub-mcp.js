// MCP in the hub: the user's policy, the way from a tool call to a live page and back, and the self-test.
import { randomUUID } from 'node:crypto';
import { existsSync, watch } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveEffectiveMcpConfig, tokenFile } from './config.js';
import { DEFAULT_PROTOCOL, MCP_STEP_TIMEOUT_MS, classifyTlsError, createMcpServer } from './mcp.js';

const CLI_PATH = fileURLToPath(new URL('../bin/cli.js', import.meta.url));

export function createHubMcp({
  config, mcpAt, token, tokenIsFromFile, isLoopback, packageVersion,
  allSockets, socketMeta, appStates, sourceResolver,
  mcpEndpointUrl, mcpReconnectGraceMs, mcpCallBudgetMs,
  broadcastAll, isClosed, quietly, getServerErrorGroups,
}) {
  const recentlyDisconnected = new Map(); // pageId -> { pageId, chatId, url, title, visible, visibilityState, focused, lastActiveAt, disconnectedAt, timer, waiters }
  const pendingMcpCalls = new Map(); // reqId -> { ws, pageId, resolve, reject, timer }
  const pendingMcpPings = new Map(); // reqId -> { ws, resolve, reject, timer }
  const pageWriteQueues = new Map(); // pageId -> Promise
  const tabMetaWaiters = new Map(); // pageId -> Set<{ fromUrl, resolve }>

  const countLiveMcpPages = () => {
    let n = 0;
    for (const ws of allSockets) {
      if (ws.readyState === 1 && socketMeta.get(ws)?.mcp) n++;
    }
    return n;
  };

  let lastEffectiveMcpKey = null;
  const publicMcpState = (eff) => {
    const policy = eff ?? getEffectiveMcp();
    return {
      ...policy,
      endpoint: mcpEndpointUrl(),
      connectedPages: countLiveMcpPages(),
    };
  };

  function getEffectiveMcp({ silent = false } = {}) {
    const eff = resolveEffectiveMcpConfig(config, mcpAt);
    const key = JSON.stringify(eff);
    if (lastEffectiveMcpKey !== null && key !== lastEffectiveMcpKey) {
      lastEffectiveMcpKey = key;
      if (!silent) broadcastAll({ t: 'mcp', mcp: publicMcpState(eff) });
    } else if (lastEffectiveMcpKey === null) {
      lastEffectiveMcpKey = key;
    }
    return eff;
  }

  // Watch mcp.json directory so external edits (another hub or manual edit) push live updates.
  let mcpWatcher = null;
  let mcpWatchTimer = null;
  function ensureMcpWatcher() {
    if (isClosed() || mcpWatcher) return;
    const dir = path.dirname(mcpAt);
    const baseName = path.basename(mcpAt);
    if (!existsSync(dir)) return;
    quietly(() => {
      mcpWatcher = watch(dir, (_ev, name) => {
        if (name && name !== baseName && !String(name).startsWith(`${baseName}.`)) return;
        clearTimeout(mcpWatchTimer);
        mcpWatchTimer = setTimeout(() => {
          if (!isClosed()) quietly(() => getEffectiveMcp());
        }, 40);
        mcpWatchTimer.unref();
      });
      mcpWatcher.on('error', () => {});
      mcpWatcher.unref?.();
    });
  }
  getEffectiveMcp({ silent: true });
  ensureMcpWatcher();

  // ---------- MCP live-page routing, budgets & serialization ----------
  function findLiveSocketByPageId(pageId) {
    for (const ws of allSockets) {
      if (ws.readyState === 1 && socketMeta.get(ws)?.mcp && socketMeta.get(ws).pageId === pageId) return ws;
    }
    return null;
  }

  function getMcpCandidates() {
    const list = [];
    const liveIds = new Set();
    for (const ws of allSockets) {
      if (ws.readyState !== 1) continue;
      const meta = socketMeta.get(ws);
      if (!meta?.mcp) continue;
      liveIds.add(meta.pageId);
      list.push({
        pageId: meta.pageId,
        chatId: meta.chatId ?? null,
        url: meta.url ?? '',
        title: meta.title ?? '',
        visible: Boolean(meta.visible),
        visibilityState: meta.visibilityState ?? (meta.visible ? 'visible' : 'hidden'),
        focused: Boolean(meta.focused),
        lastActiveAt: meta.lastActiveAt ?? 0,
        status: 'live',
        ws,
      });
    }
    const now = Date.now();
    for (const [pageId, entry] of recentlyDisconnected.entries()) {
      if (liveIds.has(pageId)) continue;
      if (now - entry.disconnectedAt >= mcpReconnectGraceMs) continue;
      list.push({
        pageId,
        chatId: entry.chatId ?? null,
        url: entry.url ?? '',
        title: entry.title ?? '',
        visible: Boolean(entry.visible),
        visibilityState: entry.visibilityState ?? (entry.visible ? 'visible' : 'hidden'),
        focused: Boolean(entry.focused),
        lastActiveAt: entry.lastActiveAt ?? 0,
        status: 'reconnecting',
        entry,
      });
    }
    return list;
  }

  const sortCandidatesByActivity = (list) =>
    [...list].sort((a, b) => Number(b.focused) - Number(a.focused) || Number(b.visible) - Number(a.visible) || b.lastActiveAt - a.lastActiveAt);

  const briefCandidates = (list) =>
    list.map(({ pageId, url, title, visible, status }) => ({ pageId, url, title, visible, status }));

  function formatCandidatesError(message, list) {
    return `${message}\nAvailable pages: ${JSON.stringify(briefCandidates(list))}`;
  }

  function waitForReconnect(pageId, maxWaitMs) {
    const live = findLiveSocketByPageId(pageId);
    if (live) return Promise.resolve(live);
    if (maxWaitMs <= 0) return Promise.resolve(null);
    const entry = recentlyDisconnected.get(pageId);
    if (!entry) return Promise.resolve(null);
    return new Promise((resolve) => {
      const done = (ws) => {
        clearTimeout(t);
        entry.waiters.delete(done);
        resolve(ws ?? null);
      };
      const t = setTimeout(() => done(null), maxWaitMs);
      entry.waiters.add(done);
    });
  }

  function waitForTabNavigation(pageId, fromUrl, action, maxWaitMs) {
    if (maxWaitMs <= 0) return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (page) => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        const set = tabMetaWaiters.get(pageId);
        if (set) {
          set.delete(metaWaiter);
          if (!set.size) tabMetaWaiters.delete(pageId);
        }
        const disc = recentlyDisconnected.get(pageId);
        disc?.waiters.delete(onReconnect);
        if (liveWs) liveWs.off('close', onDisconnect);
        resolve(page);
      };
      const t = setTimeout(() => finish(null), maxWaitMs);
      const pageFromWs = (ws) => {
        const meta = socketMeta.get(ws);
        return meta
          ? { pageId: meta.pageId, url: meta.url, title: meta.title, visible: meta.visible, visibilityState: meta.visibilityState }
          : null;
      };
      const onReconnect = (ws) => {
        if (ws && ws.readyState === 1) finish(pageFromWs(ws));
      };
      const onDisconnect = () => {
        const entry = recentlyDisconnected.get(pageId);
        if (entry) entry.waiters.add(onReconnect);
      };
      const metaWaiter = {
        fromUrl,
        resolve: (page) => {
          if (action !== 'reload') finish(page);
        },
      };
      if (!tabMetaWaiters.has(pageId)) tabMetaWaiters.set(pageId, new Set());
      tabMetaWaiters.get(pageId).add(metaWaiter);

      const liveWs = findLiveSocketByPageId(pageId);
      if (liveWs) {
        liveWs.once('close', onDisconnect);
      } else {
        const entry = recentlyDisconnected.get(pageId);
        if (entry) entry.waiters.add(onReconnect);
      }
    });
  }

  function sendMcpCallToSocket(ws, pageId, { tool, args, tier, effectiveTools, callDeadline }) {
    const stepCap = tool === 'capture_screenshot' ? MCP_STEP_TIMEOUT_MS.screenshot : MCP_STEP_TIMEOUT_MS.default;
    const stepMs = Math.min(stepCap, callDeadline - Date.now());
    if (stepMs <= 0) {
      const err = new Error(
        tier === 'write'
          ? 'Timed out before dispatching interactive tool; the action did not run.'
          : 'MCP tool call timed out.',
      );
      err.code = 'timeout';
      return Promise.reject(err);
    }
    const reqId = randomUUID();
    const expiresAt = Date.now() + stepMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingMcpCalls.delete(reqId);
        if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'mcpCancel', reqId }));
        const meta = socketMeta.get(ws);
        const hiddenHint = meta?.visibilityState === 'hidden' ? ' The target tab is currently in the background (hidden), which may throttle timers/rendering.' : '';
        const msg =
          tier === 'write'
            ? `The action timed out and may have already run in the page; inspect the page before retrying.${hiddenHint}`
            : `Tool "${tool}" timed out after ${Math.round(stepMs)}ms.${hiddenHint}`;
        const err = new Error(msg);
        err.code = 'timeout';
        reject(err);
      }, stepMs);
      pendingMcpCalls.set(reqId, { ws, pageId, resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ t: 'mcpCall', reqId, tool, args, effectiveTools, expiresAt }));
      } catch (sendErr) {
        clearTimeout(timer);
        pendingMcpCalls.delete(reqId);
        reject(sendErr);
      }
    });
  }

  async function invokePage({ chatId = null, pageId = null, tool, args, tier = 'read', effectiveTools = [] }) {
    const callDeadline = Date.now() + mcpCallBudgetMs;
    const rem = () => callDeadline - Date.now();
    const candidates = getMcpCandidates();

    const makeNoPage = () => {
      const err = new Error('No live browser page is connected to ScreenSquire. Open your app in a browser tab with ScreenSquire loaded.');
      err.code = 'no_page';
      return err;
    };

    let orderedTargets = [];
    if (pageId) {
      const match = candidates.find((c) => c.pageId === pageId);
      if (!match) {
        if (!candidates.length) throw makeNoPage();
        throw new Error(formatCandidatesError(`No connected or reconnecting page with pageId "${pageId}".`, candidates));
      }
      orderedTargets = [match];
    } else if (chatId) {
      const matching = candidates.filter((c) => c.chatId === chatId);
      if (matching.length === 1) {
        orderedTargets = [matching[0]];
      } else if (matching.length > 1) {
        if (tier === 'write') {
          throw new Error(formatCandidatesError('Multiple browser tabs are connected to this chat; specify pageId for interactive tools.', matching));
        }
        orderedTargets = sortCandidatesByActivity(matching);
      } else {
        if (!candidates.length) throw makeNoPage();
        if (tier === 'write') {
          throw new Error(formatCandidatesError('This chat\'s browser tab is not connected; specify pageId to run an interactive tool on another tab.', candidates));
        }
        orderedTargets = sortCandidatesByActivity(candidates);
      }
    } else {
      if (!candidates.length) throw makeNoPage();
      if (candidates.length === 1) {
        orderedTargets = [candidates[0]];
      } else {
        if (tier === 'write') {
          throw new Error(formatCandidatesError('Multiple browser tabs are connected or reconnecting; specify pageId for interactive tools.', candidates));
        }
        orderedTargets = sortCandidatesByActivity(candidates);
      }
    }

    // Resolve the chosen target candidate to a live WebSocket, respecting grace & call budget.
    let targetWs = null;
    let targetPageId = null;
    for (const cand of orderedTargets) {
      if (cand.status === 'live' && cand.ws.readyState === 1) {
        targetWs = cand.ws;
        targetPageId = cand.pageId;
        break;
      }
      if (cand.status === 'reconnecting') {
        const graceRem = Math.max(0, mcpReconnectGraceMs - (Date.now() - cand.entry.disconnectedAt));
        const waitMs = Math.min(graceRem, Math.max(0, rem()));
        const reconnected = await waitForReconnect(cand.pageId, waitMs);
        if (reconnected && reconnected.readyState === 1) {
          targetWs = reconnected;
          targetPageId = cand.pageId;
          break;
        }
      }
      if (pageId || tier === 'write') break;
    }

    if (!targetWs || !targetPageId) {
      throw new Error(
        pageId
          ? `Page "${pageId}" did not reconnect within the grace window.`
          : 'Target browser tab is reloading and did not reconnect in time.',
      );
    }

    const executeOnTarget = async () => {
      const checkFreshTools = () => {
        const fresh = getEffectiveMcp();
        if (!fresh.effectiveTools.includes(tool)) {
          throw new Error(
            fresh.enabled
              ? `Tool "${tool}" is disabled by current ScreenSquire MCP settings. Enable it in Settings → MCP server.`
              : 'ScreenSquire MCP server is disabled in Settings (or restricted by project config). Enable it in Settings → MCP server.',
          );
        }
        return fresh.effectiveTools;
      };
      let freshTools = checkFreshTools();
      let ws = findLiveSocketByPageId(targetPageId) ?? targetWs;
      if (ws.readyState !== 1) {
        if (tier === 'write') {
          throw new Error('Target page disconnected before running interactive tool; the action did not run.');
        }
        const reconnected = await waitForReconnect(targetPageId, Math.min(mcpReconnectGraceMs, Math.max(0, rem())));
        if (!reconnected) throw new Error('Target page disconnected before running tool.');
        ws = reconnected;
        freshTools = checkFreshTools();
      }

      if (tool === 'navigate_page') {
        const metaBefore = socketMeta.get(ws);
        const fromUrl = metaBefore?.url ?? '';
        const navWaitPromise = waitForTabNavigation(targetPageId, fromUrl, args.action, Math.min(mcpReconnectGraceMs, Math.max(0, rem())));
        const res = await sendMcpCallToSocket(ws, targetPageId, { tool, args, tier, effectiveTools: freshTools, callDeadline });
        if (!res?.navigating) return res;
        const settledPage = await navWaitPromise;
        if (settledPage) {
          return { ok: true, status: 'navigated', action: args.action, page: settledPage };
        }
        const liveNow = findLiveSocketByPageId(targetPageId);
        const curMeta = liveNow ? socketMeta.get(liveNow) : null;
        const fallbackPage = curMeta
          ? { pageId: curMeta.pageId, url: curMeta.url, title: curMeta.title, visible: curMeta.visible, visibilityState: curMeta.visibilityState }
          : res.page;
        return { ok: true, status: 'navigating', action: args.action, page: fallbackPage, note: 'Navigation initiated; page is still loading.' };
      }

      try {
        const result = await sendMcpCallToSocket(ws, targetPageId, { tool, args, tier, effectiveTools: freshTools, callDeadline });
        if (tool === 'get_page_context' && !pageId && !chatId && candidates.length > 1) {
          const others = briefCandidates(getMcpCandidates().filter((c) => c.pageId !== targetPageId));
          if (others.length) result.otherPages = others;
        }
        return result;
      } catch (err) {
        if (err?.code === 'disconnected') {
          if (tier === 'write') {
            throw new Error('Page disconnected while running interactive tool; the action may have run—inspect the page before retrying.');
          }
          // Safe single retry for read-only tools when the same pageId reconnects within the remaining budget.
          const waitMs = Math.min(mcpReconnectGraceMs, Math.max(0, rem()));
          const reconnected = await waitForReconnect(targetPageId, waitMs);
          if (reconnected && reconnected.readyState === 1 && rem() > 50) {
            const retryTools = checkFreshTools();
            const retryResult = await sendMcpCallToSocket(reconnected, targetPageId, { tool, args, tier, effectiveTools: retryTools, callDeadline });
            if (tool === 'get_page_context' && !pageId && !chatId && candidates.length > 1) {
              const others = briefCandidates(getMcpCandidates().filter((c) => c.pageId !== targetPageId));
              if (others.length) retryResult.otherPages = others;
            }
            return retryResult;
          }
        }
        throw err;
      }
    };

    if (tier !== 'write') return executeOnTarget();

    // Per-page interactive serialization with immediate queue-deadline expiry.
    const MIN_QUEUE_DISPATCH_MS = 50;
    const prev = pageWriteQueues.get(targetPageId) ?? Promise.resolve();
    let expiredInQueue = false;
    const waitTurn = new Promise((resolve, reject) => {
      const waitMs = Math.max(0, rem() - MIN_QUEUE_DISPATCH_MS);
      if (waitMs <= 0) {
        expiredInQueue = true;
        return reject(new Error('Timed out waiting in page queue; the action did not run.'));
      }
      const qTimer = setTimeout(() => {
        expiredInQueue = true;
        reject(new Error('Timed out waiting in page queue; the action did not run.'));
      }, waitMs);
      prev.finally(() => {
        clearTimeout(qTimer);
        if (!expiredInQueue) resolve();
      });
    });
    const runQueued = waitTurn.then(() => {
      if (expiredInQueue || rem() < MIN_QUEUE_DISPATCH_MS) {
        throw new Error('Timed out waiting in page queue; the action did not run.');
      }
      return executeOnTarget();
    });
    const tail = prev.finally(() => (expiredInQueue ? undefined : runQueued.catch(() => {})));
    pageWriteQueues.set(targetPageId, tail);
    tail.finally(() => {
      if (pageWriteQueues.get(targetPageId) === tail) pageWriteQueues.delete(targetPageId);
    });
    return runQueued;
  }

  const mcpServer = createMcpServer({
    version: packageVersion,
    getPolicy: () => getEffectiveMcp(),
    invokePage,
    getFallbackState: () => (Object.keys(appStates).length ? appStates : null),
    getServerErrorGroups,
    sourceResolver,
  });

  function buildAcpMcpServers(chatId, capabilities) {
    const eff = getEffectiveMcp();
    const endpoint = mcpEndpointUrl();
    if (!eff.enabled || !eff.effectiveAutoAttach || !endpoint) return [];
    if (capabilities?.mcpCapabilities?.http === true) {
      return [
        {
          type: 'http',
          name: 'screensquire-live',
          url: endpoint,
          headers: [
            { name: 'Authorization', value: `Bearer ${token}` },
            { name: 'X-ScreenSquire-Chat', value: chatId },
          ],
        },
      ];
    }
    const env =
      tokenIsFromFile && existsSync(tokenFile())
        ? [{ name: 'SCREENSQUIRE_TOKEN_FILE', value: tokenFile() }]
        : [{ name: 'SCREENSQUIRE_TOKEN', value: token }];
    let remoteEndpoint = false;
    try {
      remoteEndpoint = !isLoopback(new URL(endpoint).hostname.toLowerCase());
    } catch {
      remoteEndpoint = false;
    }
    return [
      {
        name: 'screensquire-live',
        command: process.execPath,
        args: [CLI_PATH, 'mcp', '--url', endpoint, '--chat', chatId, ...(remoteEndpoint ? ['--allow-remote'] : [])],
        env,
      },
    ];
  }

  async function runMcpSelfTest(body = {}) {
    const endpoint = mcpEndpointUrl();
    const liveCount = countLiveMcpPages();
    if (!endpoint) {
      return {
        ok: false,
        endpoint: null,
        steps: {
          endpoint: { ok: false, detail: 'MCP endpoint URL is not available yet.' },
          tools: { ok: false, count: 0 },
          page: { ok: false, count: liveCount, detail: liveCount ? 'Skipped' : 'No live page connected.' },
        },
        message: 'MCP endpoint URL is not available yet.',
      };
    }

    const postMcp = async (payload, extraHeaders = {}) => {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: `Bearer ${token}`,
          ...extraHeaders,
        },
        body: JSON.stringify(payload),
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      });
      if (res.status >= 300 && res.status < 400) {
        throw new Error(`MCP endpoint returned unexpected redirect (${res.status}).`);
      }
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      return { status: res.status, ok: res.ok, data, text };
    };

    let negotiated = DEFAULT_PROTOCOL;
    try {
      const init = await postMcp({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: DEFAULT_PROTOCOL,
          capabilities: {},
          clientInfo: { name: 'screensquire-test', version: packageVersion },
        },
      });
      if (!init.ok || !init.data?.result?.protocolVersion) {
        const detail = init.data?.error?.message ?? `HTTP ${init.status}`;
        return {
          ok: false,
          endpoint,
          steps: {
            endpoint: { ok: false, detail },
            tools: { ok: false, count: 0 },
            page: { ok: false, count: liveCount },
          },
          message: `MCP endpoint check failed: ${detail}`,
        };
      }
      negotiated = init.data.result.protocolVersion;
    } catch (err) {
      const tls = classifyTlsError(err);
      if (tls.isTls) {
        return {
          ok: false,
          code: 'tls_untrusted',
          endpoint,
          steps: {
            endpoint: { ok: false, code: tls.code, detail: tls.message },
            tools: { ok: false, count: 0 },
            page: { ok: false, count: liveCount },
          },
          message: tls.message,
        };
      }
      const detail = err?.cause?.code ?? err?.code ?? err?.message ?? 'Request failed';
      return {
        ok: false,
        endpoint,
        steps: {
          endpoint: { ok: false, detail: String(detail) },
          tools: { ok: false, count: 0 },
          page: { ok: false, count: liveCount },
        },
        message: `Could not reach MCP endpoint: ${detail}`,
      };
    }

    let toolsStep = { ok: false, count: 0, detail: '' };
    try {
      const list = await postMcp(
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        { 'mcp-protocol-version': negotiated },
      );
      const tools = Array.isArray(list.data?.result?.tools) ? list.data.result.tools : [];
      toolsStep = {
        ok: list.ok && tools.length > 0,
        count: tools.length,
        detail: tools.length > 0 ? `${tools.length} ${tools.length === 1 ? 'tool' : 'tools'} enabled` : 'No tools enabled (MCP is Off or restricted)',
      };
    } catch (err) {
      toolsStep = { ok: false, count: 0, detail: err?.message ?? 'tools/list failed' };
    }

    const preferredId = typeof body?.pageId === 'string' ? body.pageId : null;
    const targetWs = (preferredId && findLiveSocketByPageId(preferredId)) || [...allSockets].find((s) => s.readyState === 1 && socketMeta.get(s)?.mcp) || null;
    let pageStep;
    if (!targetWs) {
      pageStep = { ok: false, count: 0, detail: 'No live browser page connected.' };
    } else {
      const reqId = randomUUID();
      pageStep = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          pendingMcpPings.delete(reqId);
          resolve({ ok: false, count: countLiveMcpPages(), detail: 'Live page did not respond to ping within 2s.' });
        }, 2000);
        pendingMcpPings.set(reqId, {
          ws: targetWs,
          timer,
          resolve: (page) => {
            clearTimeout(timer);
            pendingMcpPings.delete(reqId);
            resolve({ ok: true, count: countLiveMcpPages(), page, detail: 'Live page responded.' });
          },
          reject: (err) => {
            clearTimeout(timer);
            pendingMcpPings.delete(reqId);
            resolve({ ok: false, count: countLiveMcpPages(), detail: err?.message ?? 'Live page disconnected.' });
          },
        });
        try {
          targetWs.send(JSON.stringify({ t: 'mcpPing', reqId, serverNow: Date.now() }));
        } catch (err) {
          clearTimeout(timer);
          pendingMcpPings.delete(reqId);
          resolve({ ok: false, count: countLiveMcpPages(), detail: err?.message ?? 'Failed to ping page.' });
        }
      });
    }

    const ok = Boolean(toolsStep.ok && pageStep.ok);
    const message = ok
      ? `MCP server is working (${toolsStep.count} tools enabled, ${pageStep.count} live ${pageStep.count === 1 ? 'page' : 'pages'}).`
      : !toolsStep.ok
        ? `MCP endpoint responded, but ${toolsStep.detail}.`
        : `MCP endpoint responded (${toolsStep.count} tools), but ${pageStep.detail}`;

    return {
      ok,
      endpoint,
      steps: {
        endpoint: { ok: true, protocolVersion: negotiated, detail: `Reachable (${negotiated})` },
        tools: toolsStep,
        page: pageStep,
      },
      message,
    };
  }

  // ---------- what the sockets report ----------
  // The page is back: whoever waited for it gets its new socket.
  function handleReconnectGrace(pageId, ws) {
    const grace = recentlyDisconnected.get(pageId);
    if (!grace) return;
    clearTimeout(grace.timer);
    recentlyDisconnected.delete(pageId);
    for (const fn of [...grace.waiters]) fn(ws);
  }

  function notifyTabNavigation(meta, prevUrl) {
    if (meta.url === prevUrl) return;
    const waiters = tabMetaWaiters.get(meta.pageId);
    if (!waiters) return;
    const page = {
      pageId: meta.pageId,
      url: meta.url,
      title: meta.title,
      visible: meta.visible,
      visibilityState: meta.visibilityState,
    };
    for (const w of [...waiters]) {
      if (meta.url !== w.fromUrl) w.resolve(page);
    }
  }

  function handleMcpResult(ws, m) {
    const pending = pendingMcpCalls.get(m.reqId);
    if (pending && pending.ws === ws) {
      clearTimeout(pending.timer);
      pendingMcpCalls.delete(m.reqId);
      if (m.ok) pending.resolve(m.result);
      else pending.reject(new Error(typeof m.error === 'string' && m.error ? m.error : 'MCP tool failed in browser.'));
    }
  }

  function handleMcpPong(ws, m) {
    const pending = pendingMcpPings.get(m.reqId);
    if (pending && pending.ws === ws) {
      pending.resolve(m.page ?? null);
    }
  }

  // `meta` is what was known of the page. The socket is no longer in `allSockets`.
  function handleSocketClosed(ws, meta) {
    for (const [reqId, pending] of pendingMcpCalls.entries()) {
      if (pending.ws !== ws) continue;
      clearTimeout(pending.timer);
      pendingMcpCalls.delete(reqId);
      const err = new Error('Browser page disconnected.');
      err.code = 'disconnected';
      pending.reject(err);
    }
    for (const [reqId, pending] of pendingMcpPings.entries()) {
      if (pending.ws !== ws) continue;
      clearTimeout(pending.timer);
      pendingMcpPings.delete(reqId);
      pending.reject(new Error('Browser page disconnected.'));
    }

    if (meta?.mcp && meta.pageId && !isClosed()) {
      const existingGrace = recentlyDisconnected.get(meta.pageId);
      if (existingGrace) clearTimeout(existingGrace.timer);
      const entry = {
        pageId: meta.pageId,
        chatId: meta.chatId ?? null,
        url: meta.url ?? '',
        title: meta.title ?? '',
        visible: Boolean(meta.visible),
        visibilityState: meta.visibilityState ?? 'hidden',
        focused: Boolean(meta.focused),
        lastActiveAt: meta.lastActiveAt ?? Date.now(),
        disconnectedAt: Date.now(),
        waiters: existingGrace?.waiters ?? new Set(),
        timer: null,
      };
      entry.timer = setTimeout(() => {
        if (recentlyDisconnected.get(meta.pageId) === entry) {
          recentlyDisconnected.delete(meta.pageId);
          for (const fn of [...entry.waiters]) fn(null);
        }
      }, mcpReconnectGraceMs);
      entry.timer.unref?.();
      recentlyDisconnected.set(meta.pageId, entry);
      broadcastAll({ t: 'mcp', mcp: publicMcpState() });
    }
  }

  function close() {
    clearTimeout(mcpWatchTimer);
    if (mcpWatcher) {
      quietly(() => mcpWatcher.close());
      mcpWatcher = null;
    }
    for (const entry of recentlyDisconnected.values()) {
      clearTimeout(entry.timer);
      for (const fn of [...entry.waiters]) fn(null);
    }
    recentlyDisconnected.clear();
    for (const pending of pendingMcpCalls.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Hub closed.'));
    }
    pendingMcpCalls.clear();
    for (const pending of pendingMcpPings.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Hub closed.'));
    }
    pendingMcpPings.clear();
  }

  return {
    mcpServer,
    countLiveMcpPages,
    publicMcpState,
    getEffectiveMcp,
    ensureMcpWatcher,
    buildAcpMcpServers,
    runMcpSelfTest,
    handleReconnectGrace,
    notifyTabNavigation,
    handleMcpResult,
    handleMcpPong,
    handleSocketClosed,
    close,
  };
}
