// One conversation: its transcript, its agent process and the browser sockets watching it.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { redactText } from '../widget/redact.js';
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

// ---------- what is kept with a card about checking its result ----------
export const MAX_VERIFY_PERSIST_BYTES = 16 * 1024;
export const MAX_BASELINE_HASHES = 200;
const MAX_ATTACHED_HASHES = 10;
const TARGET_KINDS = ['picked element', 'screenshot of a selected region', 'screenshot'];
const WATCH_TOKEN = /^[0-9a-f-]{36}$/i;
const HASH = /^[0-9a-f]{16}$/;
const HEALTH_STATES = ['clean', 'errors', 'resolved', 'unchecked'];
const STORAGE_CUT = '\n… [truncated for storage]';

const cleanHashes = (raw, max) => (Array.isArray(raw) ? [...new Set(raw.filter((x) => typeof x === 'string' && HASH.test(x)))].slice(-max) : []);
const cleanToken = (raw) => (typeof raw === 'string' && WATCH_TOKEN.test(raw) ? raw : null);
const isText = (v, max) => typeof v === 'string' && v.trim() !== '' && v.length <= max;
const areNumbers = (...list) => list.every((v) => typeof v === 'number' && Number.isFinite(v));
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

// What to capture again, or null if anything about it is out of bounds. The Before image is looked up here: the page says only
// which of its captures it is.
function cleanTarget(raw, savedCaptures) {
  if (!isObject(raw) || !TARGET_KINDS.includes(raw.kind)) return null;
  if (typeof raw.name !== 'string' || raw.name.trim().length > 40) return null;
  if (!Number.isInteger(raw.captureIndex) || raw.captureIndex < 0 || raw.captureIndex >= savedCaptures.length) return null;
  const capture = savedCaptures[raw.captureIndex];
  const out = { kind: raw.kind, name: raw.name.trim(), annotated: raw.annotated === true };
  const optional = (key, isValid, copy = (v) => v) => {
    if (raw[key] == null) return true;
    if (!isValid(raw[key])) return false;
    out[key] = copy(raw[key]);
    return true;
  };
  const isRect = (r) => isObject(r) && areNumbers(r.x, r.y, r.width, r.height);
  let ok = true;
  if (raw.kind === 'picked element') {
    ok = optional('selectorSteps', (v) => Array.isArray(v) && v.length >= 1 && v.length <= 12 && v.every((s) => isText(s, 300)), (v) => [...v])
      && optional('tag', (v) => isText(v, 32))
      && optional('savedBox', (v) => Array.isArray(v) && v.length === 4 && areNumbers(...v), (v) => [...v])
      && optional('savedViewport', (v) => isObject(v) && areNumbers(v.width, v.height) && v.width > 0 && v.height > 0, ({ width, height }) => ({ width, height }));
  } else if (raw.kind === 'screenshot of a selected region') {
    ok = isRect(raw.region) && raw.region.width > 0 && raw.region.height > 0
      && optional('region', isRect, ({ x, y, width, height }) => ({ x, y, width, height }))
      && ['scrollX', 'scrollY', 'viewportWidth', 'viewportHeight'].every((key) => optional(key, (v) => areNumbers(v)));
  }
  const isFraction = (v) => areNumbers(v) && v >= 0 && v <= 1;
  ok &&= optional('redactions',
    (v) => Array.isArray(v) && v.length <= 50 && v.every((r) => isObject(r) && ['solid', 'blur'].includes(r.style) && [r.x, r.y, r.width, r.height].every(isFraction)),
    (v) => v.map(({ style, x, y, width, height }) => ({ style, x, y, width, height })));
  ok &&= optional('maskTyped', (v) => typeof v === 'boolean');
  ok &&= optional('pageOnly', (v) => typeof v === 'boolean');
  // Without the places of its redactions, a new capture would be attached with what the user had hidden.
  if (!ok || (capture.context?.annotations?.tools?.redact > 0 && !out.redactions?.length)) return null;
  const { beforeImageIndex: index } = raw;
  const file = capture.images?.[Number.isInteger(index) && index >= 0 && index < capture.images.length ? index : 0]?.file;
  return { ...out, beforeCaptureId: file ? capture.id : null, beforeImageFile: file ? path.posix.basename(file) : null };
}

const EMPTY_VERIFY = {
  target: null, turnStartedAt: null, lastChangedAt: null, watchToken: null, hasBaseline: false, baselineHashes: [], attachedHashes: [],
  health: null, checks: null, healthStale: false, healthStaleReason: null, checksStale: false, checksStaleReason: null,
};

export function sanitizeVerifyMeta(raw, savedCaptures = [], { turnStartedAt = Date.now() } = {}) {
  return {
    ...EMPTY_VERIFY,
    target: cleanTarget(raw?.target, savedCaptures),
    turnStartedAt,
    lastChangedAt: turnStartedAt,
    watchToken: cleanToken(raw?.watchToken),
    hasBaseline: Array.isArray(raw?.baselineHashes),
    baselineHashes: cleanHashes(raw?.baselineHashes, MAX_BASELINE_HASHES),
    attachedHashes: cleanHashes(raw?.attachedHashes, MAX_ATTACHED_HASHES),
  };
}

// The result of watching the page, as the page reports it. Null when it makes no sense.
export function sanitizeHealth(raw) {
  if (!isObject(raw) || !HEALTH_STATES.includes(raw.status)) return null;
  const out = { status: raw.status };
  for (const key of ['newCount', 'recurringCount', 'knownCount']) {
    const n = raw[key] ?? 0;
    if (!Number.isInteger(n) || n < 0 || n > 100) return null;
    out[key] = n;
  }
  out.allBeforeCard = raw.allBeforeCard === true;
  out.hasBaseline = raw.hasBaseline === true;
  if (raw.summaryProblems !== undefined) {
    if (!Array.isArray(raw.summaryProblems) || raw.summaryProblems.length > 10) return null;
    out.summaryProblems = raw.summaryProblems.filter((s) => typeof s === 'string').map((s) => redactText(s).slice(0, 200));
  }
  return out;
}

const sizeOf = (verify) => Buffer.byteLength(JSON.stringify(verify), 'utf8');

function fitVerify(given) {
  let verify = given;
  const over = () => sizeOf(verify) - MAX_VERIFY_PERSIST_BYTES;
  const results = () => verify.checks?.results ?? [];
  const cutOutputs = (share) => {
    const cut = (output) => {
      const text = output.endsWith(STORAGE_CUT) ? output.slice(0, -STORAGE_CUT.length) : output;
      const keep = Math.max(0, Math.floor(text.length * share) - STORAGE_CUT.length);
      return (keep ? text.slice(-keep) : '') + STORAGE_CUT;
    };
    verify = { ...verify, checks: { ...verify.checks, results: results().map((r) => (r.output ? { ...r, output: cut(r.output) } : r)) } };
  };
  // Several rounds, as how many bytes a character takes differs.
  for (let round = 0; round < 12 && over() > 0 && results().some((r) => r.output); round++) {
    const total = results().reduce((n, r) => n + Buffer.byteLength(JSON.stringify(r.output ?? ''), 'utf8'), 0);
    cutOutputs(Math.max(0, Math.min(0.95, 1 - over() / total)));
  }
  while (over() > 0 && verify.health?.summaryProblems?.length) verify = { ...verify, health: { ...verify.health, summaryProblems: verify.health.summaryProblems.slice(0, -1) } };
  while (over() > 0 && verify.baselineHashes?.length) verify = { ...verify, baselineHashes: verify.baselineHashes.slice(Math.ceil(verify.baselineHashes.length / 4)) };
  if (over() > 0) verify = { ...verify, target: null };
  return verify;
}

// Runs with every change to a card's `verify`. Returns the indexes of the cards it has changed.
export function enforceVerifyStorageBudget(items) {
  const cards = items.flatMap((x, i) => (x?.type === 'changes' && x.verify ? [i] : []));
  const newest = items.findLastIndex((x) => x?.type === 'changes');
  const newestChecked = cards.findLast((i) => items[i].verify.checks);
  const changed = [];
  for (const i of cards) {
    let { verify } = items[i];
    if (i !== newest && (verify.baselineHashes?.length || verify.attachedHashes?.length)) verify = { ...verify, baselineHashes: [], attachedHashes: [] };
    const keepsOutput = (r) => i === newestChecked && ['failed', 'timeout', 'error'].includes(r.status);
    if (verify.checks?.results?.some((r) => r.output && !keepsOutput(r))) {
      const results = verify.checks.results.map((r) => {
        const { output, ...rest } = r;
        return keepsOutput(r) ? r : rest;
      });
      verify = { ...verify, checks: { ...verify.checks, results } };
    }
    if (sizeOf(verify) > MAX_VERIFY_PERSIST_BYTES) verify = fitVerify(verify);
    if (verify === items[i].verify) continue;
    items[i] = { ...items[i], verify };
    changed.push(i);
  }
  return changed;
}

export class Chat {
  constructor(config, {
    id = randomUUID(), agent = config.agent, items = [], sessionId = null, chosen = {}, at = Date.now(), turns = null, installedCache = {}, resolveContext = null, getMcpServers = null,
    canDrain = () => true, onCapturesSaved = null, onFilesChanged = null, beforeTurn = null, afterTurn = null, queueDrainDelayMs = QUEUE_DRAIN_DELAY_MS,
  } = {}) {
    Object.assign(this, { config, id, agent, items, sessionId, chosen, at, turns, installedCache, resolveContext, getMcpServers, canDrain, onCapturesSaved, onFilesChanged, beforeTurn, afterTurn, queueDrainDelayMs }); // at: when the user last wrote
    this.turnVerify = null; // { queueId, verify } of the turn under way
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
  async prompt(text, rawCaptures, { preResolved = false, queuedDuringTurn = false, queueId = null, onRecorded = null, verifyMeta = null } = {}) {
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
    let changesItem = null;
    const turnStartedAt = Date.now();
    this.turnVerify = null;
    try {
      const captures = rawCaptures.map((c) => saveCapture(this.config.cwd, preResolved ? c : this.withSources(c)));
      if (queuedDuringTurn) for (const c of captures) c.queuedDuringTurn = true;
      this.turnVerify = { queueId, verify: sanitizeVerifyMeta(verifyMeta, captures, { turnStartedAt }) };
      const captureIds = captures.map((c) => c.id);
      this.add({ type: 'user', text, thumbs: thumbsOf(rawCaptures), ...(captureIds.length && { captureIds }), ...(queueId && { queueId }) });
      userItemAdded = true;
      onRecorded?.();
      this.save(); // now, so after a crash, or from another hub, it is still known which captures this chat owns
      this.onCapturesSaved?.(captures.length);
      this.status();
      turn = this.turns?.start(this.id) ?? null;
      await this.beforeTurn?.(this); // nothing else may still be writing to the project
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
            this.onFilesChanged?.(diff.files, before.root);
            changesItem = {
              type: 'changes',
              id: randomUUID(),
              before: before.tree,
              after: after.tree,
              ...diff,
              reverted: [],
              ...(shared && { shared: true }),
              verify: { ...(this.turnVerify?.verify ?? sanitizeVerifyMeta(null, [], { turnStartedAt })), lastChangedAt: Date.now() },
            };
            this.add(changesItem);
            this.#supersedeCards();
          }
        }
      } catch {
        // Never prevent the chat from leaving the busy state.
      } finally {
        if (turn) this.turns.end(turn);
        this.busy = false;
        this.turnVerify = null;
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
        const drainPending = Boolean(this.drainTimer) || (this.queue.length > 0 && !this.queuePaused);
        this.afterTurn?.(this, { changesItem, turnFailed, cancelled: this.cancelled, stopReason, drainPending });
      }
    }
    return { userItemAdded, failed: turnFailed };
  }

  // ---------- checking a turn's result ----------
  broadcastVerify(indexes) {
    for (const i of new Set(indexes)) {
      const { id, verify } = this.items[i];
      this.broadcast({ t: 'verifySynced', chatId: this.id, itemId: id, verify });
    }
  }

  // Changes what is known about a card's result. The clients update the card in place, so open editors survive.
  putVerify(i, change) {
    this.items[i] = { ...this.items[i], verify: { ...EMPTY_VERIFY, ...this.items[i].verify, ...change } };
    this.broadcastVerify([i, ...enforceVerifyStorageBudget(this.items)]);
  }

  // A new card has come: what was found out about the earlier ones is no longer about the current files.
  #supersedeCards() {
    const newest = this.items.length - 1;
    const changed = [];
    this.items.forEach((it, i) => {
      if (it.type !== 'changes' || i === newest || !(it.verify?.health || it.verify?.checks)) return;
      const { health, checks } = it.verify;
      this.items[i] = { ...it, verify: {
        ...it.verify,
        ...(health && { healthStale: true, healthStaleReason: 'later-turn' }),
        ...(checks && { checksStale: true, checksStaleReason: 'later-turn' }),
      } };
      changed.push(i);
    });
    this.broadcastVerify([...changed, ...enforceVerifyStorageBudget(this.items)]);
  }

  // After an edit or a revert from the card. `fields` are what that changed about the card itself. The item is read here, after
  // the disk was written, as its `verify` may have changed in the meantime.
  putEdited(itemId, reason, fieldsOf) {
    const i = this.items.findIndex((x) => x?.type === 'changes' && x.id === itemId);
    if (i < 0) return;
    const latest = this.items[i];
    const { verify } = latest;
    const next = { ...latest, ...fieldsOf(latest) };
    if (verify) {
      next.verify = {
        ...verify,
        lastChangedAt: Date.now(),
        ...((verify.health || verify.watchToken) && verify.healthStaleReason !== 'later-turn' && { healthStale: true, healthStaleReason: reason }),
        ...(verify.checks && verify.checksStaleReason !== 'later-turn' && { checksStale: true, checksStaleReason: reason }),
      };
    }
    this.items[i] = next;
    const others = enforceVerifyStorageBudget(this.items);
    this.put(i, this.items[i]);
    this.broadcastVerify(others.filter((j) => j !== i));
    this.save();
  }

  // Only for the newest card, with nothing said since. Anything else comes too late and is ignored.
  updateHealth(itemId, watchToken, rawHealth) {
    const i = this.items.findLastIndex((x) => x?.type === 'changes');
    const item = this.items[i];
    if (!item || item.id !== itemId || this.items.slice(i + 1).some((x) => x.type === 'user')) return false;
    if (item.verify?.watchToken && item.verify.watchToken !== watchToken) return false;
    const health = sanitizeHealth(rawHealth);
    if (!health) return false;
    this.putVerify(i, { health, healthStale: false, healthStaleReason: null });
    this.save();
    return true;
  }

  // A queued message has begun: what its page has seen go wrong while it waited is not new.
  updateTurnBaseline(queueId, watchToken, rawHashes) {
    const turn = this.turnVerify;
    if (!turn || !queueId || turn.queueId !== queueId || !turn.verify.watchToken || turn.verify.watchToken !== watchToken || !Array.isArray(rawHashes)) return;
    Object.assign(turn.verify, { baselineHashes: cleanHashes(rawHashes, MAX_BASELINE_HASHES), hasBaseline: true });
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
  enqueue(text, rawCaptures = [], { id, verifyMeta = null } = {}) {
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
    const item = { id: id ?? randomUUID(), text, rawCaptures: captures, thumbs: thumbsOf(captures), captureCount: captures.length, queuedDuringTurn: Boolean(this.busy), createdAt: Date.now(), verifyMeta };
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
        preResolved: true, queuedDuringTurn: item.queuedDuringTurn, queueId: item.id, onRecorded: () => (recorded = true), verifyMeta: item.verifyMeta,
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
