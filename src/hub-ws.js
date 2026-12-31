// The hub over WebSocket: the handshake, presence and chat sockets, what the page asks for, and the git actions.
import { randomUUID } from 'node:crypto';
import { OFF_MCP, OFF_MCP_TOOLS } from '../widget/prefs.js';
import { Chat } from './chat.js';
import {
  publicChecks,
  publicDictation,
  readUserDictation,
  readUserMcp,
  urlOrigin,
  validateDictationLayer,
  validateMcpLayer,
  writePrefs,
  writeUserDictation,
  writeUserMcp,
} from './config.js';
import { askForMessage, commitAndPush, GitOpError, readFileForEdit, readRepo, revertPaths, sanitizeGitError, switchBranch, writeFileEdit } from './git.js';
import { listChats } from './history.js';
import { RECORDER_DETAIL_CAP, originOf } from './sourcemap.js';

// Without `root`: the page has no need for a local path.
export const publicRepo = (repo) => repo && {
  branch: repo.branch,
  branches: repo.branches,
  remote: repo.remote,
  github: repo.github,
  provider: repo.provider,
  providerLabel: repo.providerLabel,
  remoteLabel: repo.remoteLabel,
  files: repo.files,
  ahead: repo.ahead,
};

export function createHubWs({
  config, base, prefsAt, dictationAt, mcpAt, wss, chats, allSockets, chatSockets, socketMeta, turns, installedCache,
  sourceResolver, resolveContext, attachAppStates, goodToken, allowed, getEffectiveDictation,
  mcp, storage, openChat, deleteChat, undeleteChat, broadcastChat, broadcastAll, queueOptions, checkRunner, anyChatBusy,
  hubInstanceId, serverLogs,
}) {
  // One git action at a time, and never while an agent is editing.
  let gitBusy = false;
  async function withGitLock(run) {
    if (gitBusy) throw new GitOpError('busy', 'Another git action is still running.');
    if (anyChatBusy()) throw new GitOpError('busy', 'The agent is still working. Stop it first, or wait.');
    gitBusy = true; // before waiting for the checks, so that no other can start in between
    try {
      await checkRunner.cancelAllAndWait();
      return await run();
    } finally {
      gitBusy = false;
      const repo = await readRepo(config.cwd).catch(() => null);
      broadcastChat({ t: 'git', repo: publicRepo(repo) });
    }
  }
  async function gitAction(ws, run) {
    const done = (error) => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'gitDone', error }));
    try {
      await withGitLock(run);
      done();
    } catch (err) {
      done(await sanitizeGitError(config.cwd, err));
    }
  }

  // Throws when the checks cannot start. Their progress goes to everyone in the chat; how they ended is kept with the card.
  function startChecksForItem(chat, itemId, checkIds) {
    findChangesItem(chat, itemId);
    checkRunner.start({
      chatId: chat.id, itemId, checkIds,
      onUpdate: (checks) => {
        const i = checks.status === 'running' ? -1 : chat.items.findIndex((x) => x?.type === 'changes' && x.id === itemId);
        if (i >= 0) {
          chat.putVerify(i, { checks, ...(checks.status !== 'cancelled' && { checksStale: false, checksStaleReason: null }) });
          chat.save();
        }
        chat.broadcast({ t: 'checksUpdate', chatId: chat.id, itemId, checks: i >= 0 ? chat.items[i].verify.checks : checks });
      },
    });
  }

  function findChangesItem(chat, itemId) {
    const i = chat.items.findIndex((x) => x?.type === 'changes' && x?.id === itemId);
    if (i < 0) throw new GitOpError('not_found', 'That diff card was not found.');
    return { i, item: chat.items[i] };
  }

  function requireEditableFile(item, relPath) {
    const fileIdx = item.files.findIndex((f) => f.path === relPath);
    if (fileIdx < 0) throw new GitOpError('unsupported', 'That file is not part of this turn.');
    const file = item.files[fileIdx];
    if (file.risky || file.binary || file.symlink || file.submodule || file.truncated || file.status === 'D' || (item.reverted ?? []).includes(relPath)) {
      throw new GitOpError('unsupported', 'This file cannot be edited inline.');
    }
    return { fileIdx, file };
  }

  function readTurnFile(chat, itemId, relPath) {
    const { item } = findChangesItem(chat, itemId);
    requireEditableFile(item, relPath);
    return readFileForEdit(config.cwd, relPath, { before: item.before, after: item.after });
  }

  async function writeTurnFile(chat, itemId, relPath, { content, hash }) {
    const { item } = findChangesItem(chat, itemId);
    requireEditableFile(item, relPath);
    const res = await writeFileEdit(config.cwd, relPath, {
      content: String(content ?? ''),
      expectedHash: String(hash ?? ''),
      before: item.before,
      after: item.after,
    });
    queueOptions.onFilesChanged?.([res.file]);
    chat.putEdited(itemId, 'edited', (latest) => {
      const oldFile = latest.files.find((f) => f.path === relPath) ?? res.file;
      return {
        after: res.after,
        files: latest.files.map((f) => (f.path === relPath ? res.file : f)),
        totalAdditions: (latest.totalAdditions ?? 0) + (res.file.additions - oldFile.additions),
        totalDeletions: (latest.totalDeletions ?? 0) + (res.file.deletions - oldFile.deletions),
      };
    });
    const noteText = `Edited \`${relPath}\` from the diff preview.`;
    chat.note(noteText, `edit:${relPath}`);
    for (const c of chats.values()) if (c !== chat && c.items.length) c.note(noteText, `edit:${relPath}`);
    return res;
  }

  // Without `wanted`, reverts every file of the turn that can be.
  async function revertTurn(chat, itemId, wanted) {
    const { item } = findChangesItem(chat, itemId);
    if (item.shared) throw new GitOpError('unsupported', 'This turn overlapped with another chat, so revert is disabled.');
    const already = new Set(item.reverted ?? []);
    let paths;
    if (Array.isArray(wanted)) {
      paths = [...new Set(wanted.map(String))];
      for (const p of paths) {
        const entry = item.files.find((f) => f.path === p);
        if (!entry) throw new GitOpError('unsupported', `"${p}" is not part of this turn.`);
        if (entry.submodule) throw new GitOpError('unsupported', `Submodule "${p}" cannot be reverted automatically.`);
        if (already.has(p)) throw new GitOpError('unsupported', `"${p}" was already reverted.`);
      }
    } else {
      if (item.filesTruncated) {
        throw new GitOpError('unsupported', 'Too many files changed in this turn to revert all at once. Revert individual files or use git.');
      }
      paths = item.files.filter((f) => !f.submodule && !already.has(f.path)).map((f) => f.path);
    }
    if (!paths.length) throw new GitOpError('unsupported', 'There is nothing left to revert.');
    const statuses = new Map(item.files.map((f) => [f.path, f.status]));
    await revertPaths(config.cwd, { before: item.before, after: item.after, paths, statuses });
    queueOptions.onFilesChanged?.(paths.map((p) => ({ path: p })));
    chat.putEdited(itemId, 'reverted', (latest) => ({ reverted: [...new Set([...(latest.reverted ?? []), ...paths])] }));
    const msg = paths.length === 1
      ? `Reverted \`${paths[0]}\` to before that turn.`
      : `Reverted ${paths.length} files to before that turn: ${paths.map((p) => `\`${p}\``).join(', ')}.`;
    chat.tell(msg);
    for (const c of chats.values()) if (c !== chat && c.items.length) c.tell(msg);
    return paths;
  }

  async function changeBranch(chat, name, create) {
    const changed = await switchBranch(config.cwd, name, create);
    const extra = changed ? ` ${changed} uncommitted ${changed === 1 ? 'change' : 'changes'} came along.` : '';
    const text = `${create ? 'Created and switched to' : 'Switched to'} branch \`${name}\`.${extra}`;
    chat.tell(text);
    for (const c of chats.values()) if (c !== chat && c.items.length) c.tell(text);
  }

  async function commit(ws, chat, { paths, message, push }) {
    const model = chat.acp?.settings?.find((s) => s.id === 'model')?.value ?? chat.chosen.model;
    const r = await commitAndPush(config.cwd, {
      paths: (Array.isArray(paths) ? paths : []).map(String),
      message: String(message ?? ''),
      push: typeof push === 'boolean' ? push : undefined,
      writeMessage: (changes) => askForMessage(config.agents[chat.agent], config.cwd, model, changes),
      onStep: (text) => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'gitStep', text })),
    });
    const what = r.committed ? `Committed \`${r.sha.slice(0, 7)}\`` : 'Pushed';
    const body = r.committed && r.message ? `\n${r.message}` : '';
    if (r.pushError) {
      chat.tell(r.committed ? `${what} on \`${r.branch}\`, but it was not pushed.${body}` : `\`${r.branch}\` could not be pushed.`);
      return chat.add({ type: 'error', text: `Push failed: ${r.pushError}` });
    }
    if (!r.pushed) return chat.tell(`${what} on \`${r.branch}\`.${body}`);
    const link = r.url ? ` [View on ${r.providerLabel ?? 'remote'}](${r.url})` : '';
    chat.tell(`${what}${r.committed ? ' and pushed' : ''} to \`${r.remote}/${r.branch}\`.${link}${body}`);
  }

  // Always an answer, whatever was sent.
  function resolveForWidget(m) {
    const isId = (v) => typeof v === 'string' || typeof v === 'number';
    const pageOrigin = typeof m.origin === 'string' ? originOf(m.origin) : null;
    const reply = { t: 'sourceResolved', reqId: isId(m.reqId) ? m.reqId : null };
    if (m.source !== undefined) reply.source = sourceResolver.resolveSource(m.source, { pageOrigin });
    if (Array.isArray(m.stacks)) {
      reply.stacks = m.stacks.slice(0, 10).map((s) => {
        const { mapped, primary } = sourceResolver.resolveStack(s?.text, { pageOrigin, inputCap: RECORDER_DETAIL_CAP });
        return { id: isId(s?.id) ? s.id : '', mapped, primary };
      });
    }
    return reply;
  }

  // Protocol-level WS ping to distinguish a live (possibly JS-busy) tab from a dead socket.
  function probeExistingSocketAlive(existingWs, timeoutMs = 500) {
    if (existingWs.readyState !== 1) return Promise.resolve('closed');
    return new Promise((resolve) => {
      let done = false;
      const finish = (outcome) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        existingWs.off('pong', onPong);
        existingWs.off('close', onClose);
        resolve(outcome);
      };
      const onPong = () => finish('pong');
      const onClose = () => finish('closed');
      const t = setTimeout(() => finish('timeout'), timeoutMs);
      existingWs.once('pong', onPong);
      existingWs.once('close', onClose);
      try {
        existingWs.ping();
      } catch {
        finish('closed');
      }
    });
  }

  function onSocket(ws) {
    let chat = null;
    let authed = false;
    let handshaking = false;
    const bufferedMessages = [];
    const fail = (text) => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'error', text }));
    const requireChat = () => {
      if (!chat) throw new Error('No chat is joined on this connection.');
      return chat;
    };
    const join = (next) => {
      const last = chat;
      last?.clients.delete(ws);
      if (last !== next && !last?.clients.size) last?.rest(); // or every chat looked at would keep an agent running
      chat = next;
      chat.clients.add(ws);
      chatSockets.add(ws);
      const meta = socketMeta.get(ws);
      if (meta) {
        meta.chatId = chat.id;
        meta.lastActiveAt = Date.now();
      }
      ws.send(
        JSON.stringify({
          ...chat.snapshot(),
          dictation: publicDictation(getEffectiveDictation()),
          ...(meta?.pageId && { pageId: meta.pageId }),
          serverNow: Date.now(),
          mcp: mcp.publicMcpState(),
          checks: publicChecks(config),
          hubInstanceId,
          serverErrors: serverLogs.recent(),
        }),
      );
      const running = checkRunner.active();
      if (running?.chatId === chat.id) ws.send(JSON.stringify({ t: 'checksUpdate', ...running }));
      if (!chat.busy) chat.start().catch((err) => chat.busy || chat.add({ type: 'error', text: err.message }));
    };
    const timer = setTimeout(() => {
      if (!authed && !handshaking) ws.close(4401, 'No token');
    }, 5000);

    ws.on('close', () => {
      clearTimeout(timer);
      allSockets.delete(ws);
      chatSockets.delete(ws);
      chat?.clients.delete(ws);
      const meta = socketMeta.get(ws);
      socketMeta.delete(ws);
      mcp.handleSocketClosed(ws, meta);
    });
    ws.on('error', () => {});

    async function handleSocketMessage(raw) {
      try {
        const m = JSON.parse(raw);
        if (!authed) {
          if (m.t !== 'hello' || !goodToken(m.token)) return ws.close(4401, 'Wrong token');
          handshaking = true;
          let assignedPageId = null;
          let hasMcpPage = false;
          try {
            if (m.page && typeof m.page === 'object' && m.page.mcp === 1) {
              hasMcpPage = true;
              const requestedId = typeof m.page.pageId === 'string' && m.page.pageId.trim() ? m.page.pageId.trim().slice(0, 128) : randomUUID();
              const existingWs = [...allSockets].find((s) => s !== ws && socketMeta.get(s)?.pageId === requestedId);
              if (!existingWs) {
                assignedPageId = requestedId;
              } else if (existingWs.readyState !== 1) {
                socketMeta.delete(existingWs);
                assignedPageId = requestedId;
              } else {
                const outcome = await probeExistingSocketAlive(existingWs, 500);
                const existingMeta = socketMeta.get(existingWs);
                if (outcome === 'closed' || existingWs.readyState !== 1) {
                  socketMeta.delete(existingWs);
                  assignedPageId = requestedId;
                } else if (outcome === 'pong') {
                  if (existingMeta) {
                    existingMeta.missedPings = 0;
                    existingMeta.firstMissedAt = 0;
                  }
                  assignedPageId = randomUUID();
                } else {
                  // Timed out on 500ms ping: never kill a potentially healthy/throttled tab on a single miss.
                  const alreadyDead =
                    existingMeta && existingMeta.missedPings >= 1 && existingMeta.firstMissedAt && Date.now() - existingMeta.firstMissedAt > 5000;
                  if (alreadyDead) {
                    socketMeta.delete(existingWs);
                    try {
                      existingWs.terminate();
                    } catch {
                      // ignore
                    }
                    assignedPageId = requestedId;
                  } else {
                    if (existingMeta) {
                      existingMeta.missedPings = (existingMeta.missedPings ?? 0) + 1;
                      existingMeta.firstMissedAt ||= Date.now();
                    }
                    assignedPageId = randomUUID();
                  }
                }
              }
            }

            if (ws.readyState !== 1) return;
            authed = true;
            clearTimeout(timer);
            allSockets.add(ws);

            if (hasMcpPage) {
              const p = m.page;
              const visibilityState = typeof p.visibilityState === 'string' ? p.visibilityState : p.visible === false ? 'hidden' : 'visible';
              socketMeta.set(ws, {
                pageId: assignedPageId,
                chatId: null,
                url: typeof p.url === 'string' ? p.url.slice(0, 2000) : '',
                title: typeof p.title === 'string' ? p.title.slice(0, 500) : '',
                visible: visibilityState === 'visible',
                visibilityState,
                focused: Boolean(p.focused),
                mcp: true,
                lastActiveAt: Date.now(),
                missedPings: 0,
                firstMissedAt: 0,
              });
              mcp.handleReconnectGrace(assignedPageId, ws);
              broadcastAll({ t: 'mcp', mcp: mcp.publicMcpState() });
            }

            if (m.join === false) {
              ws.send(
                JSON.stringify({
                  t: 'presence',
                  pageId: assignedPageId,
                  serverNow: Date.now(),
                  mcp: mcp.publicMcpState(),
                }),
              );
            } else {
              join(openChat(m.chat));
            }
          } finally {
            handshaking = false;
          }
          while (bufferedMessages.length && ws.readyState === 1) {
            await handleSocketMessage(bufferedMessages.shift());
          }
          return;
        }

        if (m.t === 'joinChat') {
          join(openChat(m.chat));
        } else if (m.t === 'tabMeta') {
          const meta = socketMeta.get(ws);
          if (meta) {
            const prevUrl = meta.url;
            if (typeof m.url === 'string') meta.url = m.url.slice(0, 2000);
            if (typeof m.title === 'string') meta.title = m.title.slice(0, 500);
            if (typeof m.visibilityState === 'string') {
              meta.visibilityState = m.visibilityState;
              meta.visible = m.visibilityState === 'visible';
            } else if (typeof m.visible === 'boolean') {
              meta.visible = m.visible;
              meta.visibilityState = m.visible ? 'visible' : 'hidden';
            }
            if (typeof m.focused === 'boolean') meta.focused = m.focused;
            meta.lastActiveAt = Date.now();
            mcp.notifyTabNavigation(meta, prevUrl);
          }
        } else if (m.t === 'mcpResult') {
          mcp.handleMcpResult(ws, m);
        } else if (m.t === 'mcpStepAck') {
          mcp.handleMcpStepAck(ws, m);
        } else if (m.t === 'mcpPong') {
          mcp.handleMcpPong(ws, m);
        } else if (m.t === 'mcpConfig') {
          try {
            const incoming = m.config && typeof m.config === 'object' ? m.config : {};
            const patch = validateMcpLayer(incoming, 'mcp settings', { requireCustomTools: false });
            const existing = readUserMcp(mcpAt);
            const base = existing.damaged ? { ...OFF_MCP, tools: { ...OFF_MCP_TOOLS } } : existing;
            const nextUser = {
              mode: patch.mode ?? base.mode,
              autoAttach: patch.autoAttach ?? base.autoAttach,
              tools: patch.tools ? { ...OFF_MCP_TOOLS, ...base.tools, ...patch.tools } : { ...OFF_MCP_TOOLS, ...base.tools },
            };
            writeUserMcp(mcpAt, nextUser);
            mcp.ensureMcpWatcher();
            const eff = mcp.getEffectiveMcp({ silent: true });
            const saved = mcp.publicMcpState(eff);
            ws.send(JSON.stringify({ t: 'mcpConfigSaved', mcp: saved }));
            broadcastAll({ t: 'mcp', mcp: saved });
          } catch (err) {
            ws.send(JSON.stringify({ t: 'mcpConfigError', error: err.message }));
          }
        } else if (m.t === 'new') join(openChat(null, m.agent ?? requireChat().agent));
        else if (m.t === 'history') ws.send(JSON.stringify({ t: 'history', query: m.query, chats: listChats(config, chats, String(m.query ?? '')) }));
        else if (m.t === 'open') {
          if (!chats.has(m.id) && !Chat.restore(config, m.id, turns, installedCache, resolveContext, mcp.buildAcpMcpServers, queueOptions)) {
            throw new Error('That chat is no longer there.');
          }
          join(openChat(m.id));
        } else if (m.t === 'delete') deleteChat(m.id);
        else if (m.t === 'undelete') undeleteChat(m.id);
        else if (m.t === 'prompt') {
          const activeChat = requireChat();
          if (gitBusy) throw new Error('A git action is still running. Send again when it is done.');
          const captures = (m.captures ?? []).slice(0, 10);
          attachAppStates(captures);
          await activeChat.prompt(String(m.text ?? ''), captures, { verifyMeta: m.verifyMeta });
          if (captures.length) storage.scheduleCapturePrune();
        } else if (m.t === 'queue') {
          // An answer of its own, with the id: the page then gives the message back to its writer.
          try {
            const activeChat = requireChat();
            const captures = (m.captures ?? []).slice(0, 10);
            attachAppStates(captures);
            activeChat.enqueue(String(m.text ?? ''), captures, { id: typeof m.id === 'string' ? m.id : undefined, verifyMeta: m.verifyMeta });
          } catch (err) {
            ws.send(JSON.stringify({ t: 'queueError', id: m.id, text: err.message }));
          }
        } else if (m.t === 'queueEdit') requireChat().editQueued(m.id, String(m.text ?? ''));
        else if (m.t === 'queueRemove') requireChat().removeQueued(m.id);
        else if (m.t === 'queueClear') requireChat().clearQueue();
        else if (m.t === 'queueResume') requireChat().resumeQueue();
        else if (m.t === 'queueSendNow') requireChat().sendQueuedNow(m.id);
        else if (m.t === 'queueBaseline') requireChat().updateTurnBaseline(m.queueId, m.watchToken, m.baselineHashes);
        else if (m.t === 'verifyUpdate') requireChat().updateHealth(m.itemId, m.watchToken, m.health);
        else if (m.t === 'runChecks') {
          const activeChat = requireChat();
          if (anyChatBusy() || gitBusy) throw new Error('Wait for the current turn or git action to finish before running checks.');
          startChecksForItem(activeChat, String(m.itemId ?? ''), m.checkIds);
        } else if (m.t === 'cancelChecks') {
          requireChat();
          checkRunner.cancel(String(m.itemId ?? ''));
        } else if (m.t === 'cancel') requireChat().cancel();
        else if (m.t === 'answer') requireChat().answer(m.id, m.option);
        else if (m.t === 'set') await requireChat().set(m.id, m.value);
        else if (m.t === 'prefs') broadcastAll({ t: 'prefs', prefs: writePrefs(prefsAt, m.prefs) });
        else if (m.t === 'dictationConfig') {
          try {
            const incoming = m.config && typeof m.config === 'object' ? m.config : {};
            const current = getEffectiveDictation();
            const locked = current.locked ?? {};
            const existingUser = readUserDictation(dictationAt);
            const nextUser = { ...existingUser, ...(existingUser.apiKeys && { apiKeys: { ...existingUser.apiKeys } }) };
            const toValidate = {};
            for (const f of ['url', 'model', 'language', 'cleanup']) {
              if (!locked[f] && incoming[f] !== undefined) toValidate[f] = incoming[f];
            }
            const validated = validateDictationLayer(toValidate, 'dictation setup');
            for (const [k, v] of Object.entries(validated)) {
              if (k === 'url' && v === null) delete nextUser.url;
              else nextUser[k] = v;
            }
            const effectiveUrl = locked.url ? current.url : (nextUser.url ?? null);
            const effectiveOrigin = urlOrigin(effectiveUrl);
            if (!locked.apiKey) {
              if (incoming.clearApiKey === true) {
                if (effectiveOrigin && nextUser.apiKeys) {
                  delete nextUser.apiKeys[effectiveOrigin];
                  if (!Object.keys(nextUser.apiKeys).length) delete nextUser.apiKeys;
                }
              } else if (typeof incoming.apiKey === 'string' && incoming.apiKey.trim()) {
                if (!effectiveOrigin) throw new Error('Set a speech server URL before saving an API key.');
                nextUser.apiKeys ??= {};
                nextUser.apiKeys[effectiveOrigin] = incoming.apiKey.trim();
              }
            }
            writeUserDictation(dictationAt, nextUser);
            const dictation = publicDictation(getEffectiveDictation());
            ws.send(JSON.stringify({ t: 'dictationConfigSaved', dictation }));
            broadcastChat({ t: 'dictation', dictation });
          } catch (err) {
            ws.send(JSON.stringify({ t: 'dictationConfigError', error: err.message }));
          }
        } else if (m.t === 'git') ws.send(JSON.stringify({ t: 'git', repo: publicRepo(await readRepo(config.cwd)), agents: requireChat().agentOptions() }));
        else if (m.t === 'diagnostics') ws.send(JSON.stringify({ t: 'diagnostics', diagnostics: await storage.buildDiagnostics() }));
        else if (m.t === 'pruneCaptures') {
          let reply; // always sent, or the button would stay disabled
          try {
            const result = storage.runCapturePrune({ force: true });
            reply = { result, diagnostics: await storage.buildDiagnostics() };
          } catch (err) {
            reply = { error: err.message, diagnostics: await storage.buildDiagnostics().catch(() => null) };
          }
          ws.send(JSON.stringify({ t: 'capturesPruned', ...reply }));
        } else if (m.t === 'resolveSource') ws.send(JSON.stringify(resolveForWidget(m)));
        else if (m.t === 'branch') await gitAction(ws, () => changeBranch(requireChat(), String(m.name ?? ''), m.create === true));
        else if (m.t === 'commit') await gitAction(ws, () => commit(ws, requireChat(), m));
        else if (m.t === 'fileRead' || m.t === 'fileWrite' || m.t === 'revertTurn') {
          const activeChat = requireChat();
          const requestId = m.requestId;
          const itemId = String(m.itemId ?? '');
          const relPath = m.path !== undefined ? String(m.path) : undefined;
          const send = (payload) => ws.readyState === 1 && ws.send(JSON.stringify(payload));
          try {
            // `activeChat` is passed as it is now: join() can move this socket to another chat before these finish.
            if (m.t === 'fileRead') {
              const { content, hash } = await readTurnFile(activeChat, itemId, relPath);
              send({ t: 'fileData', requestId, itemId, path: relPath, content, hash });
            } else if (m.t === 'fileWrite') {
              const { hash } = await withGitLock(() => writeTurnFile(activeChat, itemId, relPath, m));
              send({ t: 'fileSaved', requestId, itemId, path: relPath, hash });
            } else {
              const paths = await withGitLock(() => revertTurn(activeChat, itemId, m.paths));
              send({ t: 'revertDone', requestId, itemId, paths });
            }
          } catch (err) {
            send({ t: 'fileError', requestId, itemId, path: relPath, code: err.code ?? 'error', text: await sanitizeGitError(config.cwd, err) });
          }
        }
      } catch (err) {
        fail(await sanitizeGitError(config.cwd, err));
        if (chat) ws.send(JSON.stringify({ t: 'status', busy: chat.busy, ready: Boolean(chat.ready), settings: chat.acp?.settings ?? [] }));
      }
    }

    ws.on('message', (raw) => {
      if (handshaking) {
        bufferedMessages.push(raw);
        return;
      }
      handleSocketMessage(raw);
    });
  }

  function upgrade(req, socket, head) {
    if (new URL(req.url, 'http://x').pathname !== `${base}/ws`) return false;
    if (!allowed(req)) socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    else wss.handleUpgrade(req, socket, head, onSocket);
    return true;
  }

  return { upgrade, isGitBusy: () => gitBusy, startChecksForItem };
}
