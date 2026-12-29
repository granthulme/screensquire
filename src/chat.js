// One conversation: its transcript, its agent process and the browser sockets watching it.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AcpAgent } from './acp.js';
import { getInstalledAgents } from './agents.js';
import { dataDir, parseDataUrl, saveCapture } from './captures.js';
import { diffTrees, snapshotTree } from './git.js';
import { buildPrompt } from './prompt.js';
import { stripEnrichedSources } from './sourcemap.js';

const IDLE_MS = 5 * 60_000;
const ID = /^[0-9a-f-]{36}$/;
const QUEUE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_QUEUE = 5;
export const QUEUE_DRAIN_DELAY_MS = 1000; // longer than the widget's VERIFY_SETTLE_MS, so the last turn's card settles first

const thumbsOf = (captures) => captures.map((c) => c.thumb).filter((t) => /^data:image\//.test(t ?? ''));

export class Chat {
  constructor(config, {
    id = randomUUID(), agent = config.agent, items = [], sessionId = null, chosen = {}, at = Date.now(), turns = null, installedCache = {}, resolveContext = null, getMcpServers = null,
    canDrain = () => true, onCapturesSaved = null, queueDrainDelayMs = QUEUE_DRAIN_DELAY_MS,
  } = {}) {
    Object.assign(this, { config, id, agent, items, sessionId, chosen, at, turns, installedCache, resolveContext, getMcpServers, canDrain, onCapturesSaved, queueDrainDelayMs }); // at: when the user last wrote
    this.queue = []; // follow-ups written during a turn; in memory only
    this.queuePaused = false;
    this.queuePauseReason = null; // null, 'stopped', 'error', 'git' or 'stop_reason'
    this.queuePauseDetail = null;
    this.drainTimer = null;
    this.clients = new Set();
    this.permissions = new Map();
    this.notes = []; // what happened outside the chat, told to the agent with the next message
    this.busy = false;
    this.cancelled = false;
    this.lastUsed = Date.now();
  }

  static restore(config, id, turns = null, installedCache = {}, resolveContext = null, getMcpServers = null, queueOptions = {}) {
    if (!ID.test(id ?? '')) return null;
    const file = path.join(config.cwd, '.screensquire', 'chats', `${id}.json`);
    if (!existsSync(file)) return null;
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      saved.at ??= statSync(file).mtimeMs;
      if (!config.agents[saved.agent]) {
        saved.items.push({ type: 'notice', text: `The agent “${saved.agent}” is no longer set up here. A new one continues, and does not remember the messages above.` });
        Object.assign(saved, { agent: config.agent, sessionId: null, chosen: {} });
      }
      for (const it of saved.items) if (it.type === 'permission') it.answer ??= 'cancelled';
      return new Chat(config, { ...saved, turns, installedCache, resolveContext, getMcpServers, ...queueOptions });
    } catch {
      return null;
    }
  }

  get file() {
    return path.join(dataDir(this.config.cwd, 'chats'), `${this.id}.json`);
  }

  save() {
    if (this.deleted) return;
    const { id, agent, items, sessionId, chosen, at } = this;
    writeFileSync(this.file, JSON.stringify({ id, agent, items, sessionId, chosen, at }));
  }

  delete() {
    this.deleted = true;
    this.clearQueue();
    rmSync(this.file, { force: true });
    this.starting?.then(() => this.rest(), () => {});
  }

  undelete() {
    this.deleted = false;
    this.save();
  }

  agentOptions() {
    const { ttlMs, now } = this.installedCache;
    const installed = getInstalledAgents(this.config, { ttlMs, now: now?.() });
    const names = installed.length ? installed : Object.keys(this.config.agents);
    const list = names.map((value) => ({ value, name: this.config.agents[value].label }));
    if (this.agent && this.config.agents[this.agent] && !names.includes(this.agent)) {
      list.push({ value: this.agent, name: `${this.config.agents[this.agent].label} (not installed)` });
    }
    return list;
  }

  snapshot() {
    return {
      t: 'chat',
      id: this.id,
      agent: this.agent,
      agents: this.agentOptions(),
      settings: this.acp?.settings ?? [],
      ready: Boolean(this.ready),
      busy: this.busy,
      items: this.items,
      ...this.queueSummary(),
    };
  }

  broadcast(msg) {
    const data = JSON.stringify(msg);
    for (const ws of this.clients) if (ws.readyState === 1) ws.send(data);
  }

  status() {
    this.broadcast({ t: 'status', busy: this.busy, ready: Boolean(this.ready), settings: this.acp?.settings ?? [] });
  }

  put(i, item) {
    this.items[i] = item;
    this.broadcast({ t: 'item', i, item });
  }

  add(item) {
    this.put(this.items.length, item);
  }

  start() {
    this.starting ??= this.#start().catch((err) => {
      this.starting = null;
      this.acp?.kill();
      throw err;
    });
    return this.starting;
  }

  async #start() {
    const spec = this.config.agents[this.agent];
    const acp = (this.acp = new AcpAgent(spec, this.config.cwd));
    acp.on('update', (u) => this.onUpdate(u));
    acp.on('permission', (p) => this.onPermission(p));
    acp.on('exit', () => {
      if (this.acp !== acp) return;
      this.acp = this.starting = null;
      this.ready = false;
      this.cancelPermissions();
      this.status();
    });
    const had = this.sessionId;
    const { sessionId, resumed } = await acp.open(had, {
      getMcpServers: this.getMcpServers ? (capabilities) => this.getMcpServers(this.id, capabilities) : null,
    });
    if (had && !resumed && this.items.length) {
      this.add({ type: 'notice', text: 'The earlier session could not be resumed, so the agent does not remember the messages above.' });
    }
    this.fresh = !resumed;
    this.sessionId = sessionId;
    // Model first: other settings can depend on it. The project-wide model only fits the default agent (not an auto-substituted one).
    const isDefault = this.agent === this.config.agent && !this.config.autoAgent;
    const wanted = {
      model: spec.model ?? (isDefault ? this.config.model : null),
      mode: spec.mode ?? (isDefault ? this.config.mode : null),
      ...this.chosen,
    };
    for (const [id, value] of Object.entries(wanted)) {
      if (value == null) continue;
      try {
        await acp.set(id, value);
      } catch (err) {
        this.add({ type: 'error', text: `Could not set ${id}: ${err.message}` });
      }
    }
    this.ready = true;
    this.status();
  }

  async set(id, value) {
    await this.start();
    await this.acp.set(id, value);
    this.chosen[id] = value;
    this.status();
  }

  onUpdate(u) {
    const last = this.items.at(-1);
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        const type = u.sessionUpdate === 'agent_message_chunk' ? 'agent' : 'thought';
        const text = u.content?.text ?? '';
        if (!text) return;
        if (last?.type === type) {
          last.text += text;
          this.broadcast({ t: 'append', i: this.items.length - 1, text });
        } else this.add({ type, text });
        break;
      }
      case 'tool_call':
      case 'tool_call_update': {
        const i = this.items.findIndex((x) => x.type === 'tool' && x.id === u.toolCallId);
        const old = i < 0 ? { type: 'tool', id: u.toolCallId, title: 'Tool' } : this.items[i];
        const item = { ...old, title: u.title ?? old.title, status: u.status ?? old.status ?? 'pending' };
        const files = u.locations?.map((l) => path.relative(this.config.cwd, l.path) || l.path);
        if (files?.length) item.files = files;
        this.put(i < 0 ? this.items.length : i, item);
        break;
      }
      case 'plan':
        this.add({ type: 'plan', entries: u.entries.map((e) => ({ text: e.content, status: e.status })) });
        break;
      case 'current_mode_update': {
        const mode = this.acp?.settings?.find((s) => s.id === 'mode');
        if (mode) mode.value = u.currentModeId;
        this.status();
        break;
      }
      case 'config_option_update':
        if (this.acp?.settings) this.acp.applyConfig(u.configOptions);
        this.status();
        break;
    }
  }

  onPermission({ params, respond }) {
    const id = randomUUID();
    const call = params.toolCall ?? {};
    const input = call.rawInput;
    const detail = input?.command ?? (input ? JSON.stringify(input, null, 1) : '');
    const i = this.items.length;
    this.permissions.set(id, { i, respond });
    this.add({
      type: 'permission',
      id,
      title: input?.command ? 'Run this command?' : (call.title ?? 'Permission needed'),
      detail: String(detail).slice(0, 3000),
      options: params.options.map((o) => ({ id: o.optionId, name: o.name, kind: o.kind })),
    });
  }

  answer(id, optionId) {
    const p = this.permissions.get(id);
    if (!p) return;
    const item = this.items[p.i];
    if (!item.options.some((o) => o.id === optionId)) return;
    this.permissions.delete(id);
    p.respond(optionId);
    this.put(p.i, { ...item, answer: optionId });
  }

  cancelPermissions() {
    for (const { i, respond } of this.permissions.values()) {
      respond(null);
      this.put(i, { ...this.items[i], answer: 'cancelled' });
    }
    this.permissions.clear();
  }

  // Source locations are the hub's own. Those the page sent are never saved, not even when resolving fails.
  withSources(capture) {
    const context = capture?.context;
    if (!context || typeof context !== 'object') return capture;
    try {
      if (this.resolveContext) return { ...capture, context: this.resolveContext(context) };
    } catch {
      // saved without locations
    }
    return { ...capture, context: stripEnrichedSources(context) };
  }

  // `queueId`, `queuedDuringTurn` and `preResolved` are for messages from the queue. `onRecorded` runs once the message is in the transcript.
  async prompt(text, rawCaptures, { preResolved = false, queuedDuringTurn = false, queueId = null, onRecorded = null } = {}) {
    if (this.busy) throw new Error('The agent is still working. Stop it first, or wait.');
    this.clearDrainTimer();
    this.busy = true;
    this.cancelled = false;
    this.lastUsed = this.at = Date.now();
    let turn = null;
    let before = null;
    let reachedReady = false;
    let turnFailed = false;
    let stopReason = 'end_turn';
    let userItemAdded = false;
    try {
      const captures = rawCaptures.map((c) => saveCapture(this.config.cwd, preResolved ? c : this.withSources(c)));
      if (queuedDuringTurn) for (const c of captures) c.queuedDuringTurn = true;
      const captureIds = captures.map((c) => c.id);
      this.add({ type: 'user', text, thumbs: thumbsOf(rawCaptures), ...(captureIds.length && { captureIds }), ...(queueId && { queueId }) });
      userItemAdded = true;
      onRecorded?.();
      this.save(); // now, so after a crash, or from another hub, it is still known which captures this chat owns
      this.onCapturesSaved?.(captures.length);
      this.status();
      turn = this.turns?.start(this.id) ?? null;
      before = await snapshotTree(this.config.cwd).catch(() => null);
      if (!this.cancelled) {
        await this.start();
        reachedReady = true;
      }
      if (this.cancelled) this.add({ type: 'notice', text: 'Stopped: cancelled' });
      else {
        const images = this.acp.capabilities.promptCapabilities?.image === true;
        const notes = this.notes.splice(0).map((n) => (typeof n === 'string' ? n : n.text));
        const res = await this.acp.prompt(buildPrompt({ text, captures, first: this.fresh, images, notes }));
        this.fresh = false;
        stopReason = res?.stopReason || 'end_turn';
        if (stopReason !== 'end_turn') this.add({ type: 'notice', text: `Stopped: ${stopReason.replaceAll('_', ' ')}` });
      }
    } catch (err) {
      if (this.cancelled && !reachedReady) this.add({ type: 'notice', text: 'Stopped: cancelled' });
      else {
        turnFailed = true;
        this.add({ type: 'error', text: err.message });
      }
    } finally {
      try {
        if (before) {
          const after = await snapshotTree(before.root);
          const diff = after ? await diffTrees(before.root, before.tree, after.tree) : null;
          if (diff?.files.length) {
            const shared = turn ? this.turns.isShared(turn) : false;
            this.add({
              type: 'changes',
              id: randomUUID(),
              before: before.tree,
              after: after.tree,
              ...diff,
              reverted: [],
              ...(shared && { shared: true }),
            });
          }
        }
      } catch {
        // Never prevent the chat from leaving the busy state.
      } finally {
        if (turn) this.turns.end(turn);
        this.busy = false;
        this.cancelPermissions();
        this.lastUsed = Date.now();
        try {
          this.save();
        } catch (err) {
          turnFailed = true;
          this.add({ type: 'error', text: err?.message || String(err) });
        }
        this.#settleQueue(turnFailed, stopReason);
        this.status(); // last: whoever hears that the turn ended already knows whether the queue goes on
      }
    }
    return { userItemAdded, failed: turnFailed };
  }

  // ---------- follow-up queue ----------
  queueSummary() {
    return {
      queue: this.queue.map(({ id, text, thumbs, captureCount }) => ({ id, text, thumbs, captureCount })),
      queuePaused: this.queuePaused,
      queuePauseReason: this.queuePauseReason,
      queuePauseDetail: this.queuePauseDetail,
    };
  }

  broadcastQueue() {
    this.broadcast({ t: 'queue', ...this.queueSummary() });
  }

  clearDrainTimer() {
    clearTimeout(this.drainTimer);
    this.drainTimer = null;
  }

  #setPause(reason = null, detail = null) {
    this.queuePaused = reason !== null;
    this.queuePauseReason = reason;
    this.queuePauseDetail = detail;
  }

  #pauseQueue(reason, detail = null) {
    this.#setPause(reason, detail);
    this.broadcastQueue();
  }

  // After a turn: the queue goes on by itself only when the turn ended well.
  #settleQueue(turnFailed, stopReason) {
    if (this.deleted) return this.clearQueue();
    if (!this.queue.length) return;
    if (this.cancelled) this.#pauseQueue('stopped');
    else if (turnFailed) this.#pauseQueue('error');
    else if (stopReason !== 'end_turn') this.#pauseQueue('stop_reason', stopReason.replaceAll('_', ' '));
    else if (!this.canDrain()) this.#pauseQueue('git');
    else if (!this.queuePaused) {
      this.clearDrainTimer();
      this.drainTimer = setTimeout(() => {
        this.drainTimer = null;
        void this.drainQueue();
      }, this.queueDrainDelayMs);
      this.drainTimer.unref?.();
    }
  }

  // Everything that can be wrong with a message is found here, while its writer still has it.
  enqueue(text, rawCaptures = [], { id } = {}) {
    if (this.deleted) throw new Error('This chat was deleted.');
    if (!text.trim() && !rawCaptures.length) throw new Error('Write a message or attach something first.');
    if (this.queue.length >= MAX_QUEUE) throw new Error(`Queue is full (up to ${MAX_QUEUE} follow-up messages).`);
    if (id !== undefined && !QUEUE_ID.test(id)) throw new Error('That message has no valid id.');
    if (id !== undefined && this.queue.some((q) => q.id === id)) throw new Error('That message is already in the queue.');
    for (const c of rawCaptures) {
      const { images = [], video } = c ?? {};
      if (!c || !Array.isArray(images)) throw new Error('That attachment is not valid.');
      images.slice(0, 12).forEach(parseDataUrl);
      if (video) parseDataUrl(video);
    }
    const captures = rawCaptures.map((c) => this.withSources(c));
    const item = { id: id ?? randomUUID(), text, rawCaptures: captures, thumbs: thumbsOf(captures), captureCount: captures.length, queuedDuringTurn: Boolean(this.busy), createdAt: Date.now() };
    const hadPausedItems = this.queuePaused && this.queue.length > 0;
    this.queue.push(item);
    if (this.busy) this.#setPause();
    else if (hadPausedItems) {
      // What waited for the user still does.
    } else if (!this.canDrain()) this.#setPause('git');
    else {
      this.#setPause();
      this.clearDrainTimer();
      this.broadcastQueue();
      void this.drainQueue();
      return item.id;
    }
    this.broadcastQueue();
    return item.id;
  }

  #queued(id) {
    const item = this.queue.find((q) => q.id === id);
    if (!item) throw new Error('That message is no longer in the queue.');
    return item;
  }

  editQueued(id, text) {
    const item = this.#queued(id);
    if (!text.trim() && !item.captureCount) throw new Error('A queued message cannot be empty. Remove it instead.');
    item.text = text;
    this.broadcastQueue();
  }

  removeQueued(id) {
    this.queue = this.queue.filter((q) => q.id !== id);
    if (!this.queue.length) return this.clearQueue();
    this.broadcastQueue();
  }

  clearQueue() {
    this.clearDrainTimer();
    this.queue = [];
    this.#setPause();
    this.broadcastQueue();
  }

  #requireRunnable() {
    if (this.busy) throw new Error('The agent is still working. Stop it first, or wait.');
    if (this.deleted) throw new Error('This chat was deleted.');
    if (!this.canDrain()) throw new Error('A git action is still running.');
  }

  resumeQueue() {
    this.#requireRunnable();
    if (!this.queue.length) throw new Error('The queue is empty.');
    this.clearDrainTimer();
    this.#setPause();
    this.broadcastQueue();
    void this.drainQueue();
  }

  sendQueuedNow(id) {
    this.#requireRunnable();
    const item = this.#queued(id);
    this.clearDrainTimer();
    this.queue = this.queue.filter((q) => q !== item);
    if (!this.queue.length) this.#setPause();
    this.broadcast({ t: 'queueStarted', id: item.id, ...this.queueSummary() });
    void this.#runQueuedItem(item);
  }

  async drainQueue() {
    if (this.busy || this.deleted || this.queuePaused || !this.queue.length) return;
    if (!this.canDrain()) return this.#pauseQueue('git');
    const next = this.queue.shift();
    this.broadcast({ t: 'queueStarted', id: next.id, ...this.queueSummary() });
    await this.#runQueuedItem(next);
  }

  // Never rejects. A message that did not make it into the transcript goes back to the front of the queue.
  async #runQueuedItem(item) {
    let recorded = false;
    let failure = null;
    try {
      const { userItemAdded, failed } = await this.prompt(item.text, item.rawCaptures, {
        preResolved: true, queuedDuringTurn: item.queuedDuringTurn, queueId: item.id, onRecorded: () => (recorded = true),
      });
      if (userItemAdded || !failed) return;
    } catch (err) {
      failure = err;
    }
    if (failure) {
      this.busy = false;
      this.add({ type: 'error', text: failure?.message || String(failure) });
    }
    if (!recorded && !this.deleted && !this.queue.some((q) => q.id === item.id)) this.queue.unshift(item);
    if (this.queue.length) this.#setPause('error');
    this.broadcastQueue();
    this.status();
    try {
      this.save();
    } catch {
      // Already told; the disk is still full.
    }
  }

  note(text, key = null) {
    if (key != null) {
      const i = this.notes.findIndex((n) => typeof n === 'object' && n.key === key);
      if (i >= 0) this.notes[i] = { text, key };
      else this.notes.push({ text, key });
    } else {
      this.notes.push({ text, key: null });
    }
  }

  tell(text, note = text) {
    this.add({ type: 'notice', text });
    this.notes.push(note);
    this.save();
  }

  cancel() {
    const drainPending = Boolean(this.drainTimer);
    this.clearDrainTimer();
    if (!this.busy) {
      if (drainPending) this.#pauseQueue('stopped');
      return;
    }
    this.cancelled = true;
    this.cancelPermissions();
    if (this.ready) this.acp.cancel();
    else this.acp?.kill();
  }

  // Frees the agent process; the next message resumes the session.
  releaseIfIdle() {
    if (this.drainTimer || (this.queue.length && !this.queuePaused)) return; // about to go on; a paused queue can wait without the process
    if (this.acp && !this.busy && !this.clients.size && (!this.items.length || Date.now() - this.lastUsed > IDLE_MS)) this.stop();
  }

  // Ends an idle agent at once; opening the chat again resumes the session.
  rest() {
    if (!this.ready || this.busy) return;
    const { acp } = this;
    this.acp = this.starting = null;
    this.ready = false;
    acp.kill();
  }

  stop() {
    this.clearDrainTimer();
    this.acp?.kill();
  }
}
