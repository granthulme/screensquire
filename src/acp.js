// Minimal ACP v1 client: newline-delimited JSON-RPC over an agent's stdio.
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

const live = new Set();
process.on('exit', () => live.forEach((a) => a.kill()));

// Set by a surrounding Claude Code session; they make a child Claude refuse to start or misreport itself.
export const NESTED_VARS = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CODE_SESSION_ID'];
// Never expose STT or ScreenSquire hub auth secrets to child agent processes, nor bind a `next dev` they start to this hub.
export const SECRET_VARS = [
  'SCREENSQUIRE_STT_API_KEY', 'SCREENSQUIRE_TOKEN', 'SCREENSQUIRE_TOKEN_FILE',
  'SCREENSQUIRE_NEXT_HUB_URL', 'SCREENSQUIRE_NEXT_HUB_PROJECT', 'NEXT_PUBLIC_SCREENSQUIRE_URL',
];

export class ToolUseBlockedError extends Error {
  constructor(message = 'Agent attempted to use a tool during a read-only pass.') {
    super(message);
    this.code = 'tool_use_blocked';
  }
}

// Events: 'update' (session update), 'permission' ({ params, respond }), 'exit' (message)
export class AcpAgent extends EventEmitter {
  constructor(spec, cwd) {
    super();
    this.cwd = cwd;
    this.pending = new Map();
    this.nextId = 1;
    this.stderr = '';
    this.closed = false;
    const env = { ...process.env, ...spec.env };
    for (const k of NESTED_VARS) delete env[k];
    for (const k of SECRET_VARS) delete env[k];
    const win = process.platform === 'win32';
    // Own process group, so that npx and the agent below it stop together.
    this.proc = spawn(spec.command, spec.args, { cwd, env, stdio: 'pipe', detached: !win, shell: win });
    live.add(this);
    this.proc.on('error', (err) => {
      this.onClose(err.code === 'ENOENT' ? `"${spec.command}" is not installed or not on PATH` : err.message);
    });
    this.proc.on('close', (code) => {
      const tail = this.stderr.trim().split('\n').slice(-4).join('\n');
      this.onClose(`Agent process ended (code ${code})${tail ? `:\n${tail}` : ''}`);
    });
    this.proc.stdin.on('error', () => {}); // reported through 'close'
    this.proc.stderr.setEncoding('utf8').on('data', (d) => (this.stderr = (this.stderr + d).slice(-4000)));
    let buf = '';
    this.proc.stdout.setEncoding('utf8').on('data', (d) => {
      buf += d;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue; // stray log output
        }
        this.onMessage(msg);
      }
    });
  }

  onClose(reason) {
    if (this.closed) return;
    this.closed = true;
    live.delete(this);
    for (const { reject } of this.pending.values()) reject(new Error(reason));
    this.pending.clear();
    this.emit('exit', reason);
  }

  send(msg) {
    if (!this.closed) this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  }

  request(method, params) {
    if (this.closed) return Promise.reject(new Error('Agent process is not running'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  onMessage(msg) {
    if (msg.method === undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        const detail = msg.error.data?.details ?? msg.error.data?.message;
        p.reject(new Error(msg.error.message + (detail ? `: ${detail}` : '')));
      } else p.resolve(msg.result);
    } else if (msg.method === 'session/update') {
      this.emit('update', msg.params.update);
    } else if (msg.method === 'session/request_permission') {
      let answered = false;
      this.emit('permission', {
        params: msg.params,
        respond: (optionId) => {
          if (answered) return;
          answered = true;
          const outcome = optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
          this.send({ id: msg.id, result: { outcome } });
        },
      });
    } else if (msg.id !== undefined) {
      this.send({ id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
    }
  }

  // Starts a session, or resumes `sessionId` where the agent supports it.
  async open(sessionId, { getMcpServers = null } = {}) {
    const init = await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'screensquire', version: '0.1.0' },
    });
    this.capabilities = init.agentCapabilities ?? {};
    const mcpServers = (typeof getMcpServers === 'function' ? getMcpServers(this.capabilities) : null) ?? [];
    const params = { cwd: this.cwd, mcpServers };
    let resumed = false;
    let res;
    if (sessionId && this.capabilities.sessionCapabilities?.resume) {
      try {
        res = (await this.request('session/resume', { ...params, sessionId })) ?? {};
        res.sessionId = sessionId;
        resumed = true;
      } catch (err) {
        if (this.closed) throw err; // otherwise the old session is gone: start a new one
      }
    }
    res ??= await this.request('session/new', params);
    this.sessionId = res.sessionId;
    this.settings = readSettings(res);
    return { sessionId: this.sessionId, resumed };
  }

  prompt(blocks) {
    return this.request('session/prompt', { sessionId: this.sessionId, prompt: blocks });
  }

  cancel() {
    this.send({ method: 'session/cancel', params: { sessionId: this.sessionId } });
  }

  // `id` is a key of this.settings. Agents differ in how each one is changed.
  async set(id, value) {
    const setting = this.settings.find((s) => s.id === id);
    if (!setting) throw new Error(`This agent has no "${id}" setting`);
    if (!setting.options.some((o) => o.value === value)) {
      throw new Error(`"${value}" is not a ${id} this agent offers. Options: ${setting.options.map((o) => o.value).join(', ')}`);
    }
    const sessionId = this.sessionId;
    if (setting.via === 'config') {
      const res = await this.request('session/set_config_option', { sessionId, configId: setting.configId, value });
      if (res?.configOptions) return this.applyConfig(res.configOptions);
    } else if (setting.via === 'model') {
      await this.request('session/set_model', { sessionId, modelId: value });
    } else {
      await this.request('session/set_mode', { sessionId, modeId: value });
    }
    setting.value = value;
  }

  applyConfig(configOptions) {
    const fresh = readSettings({ configOptions });
    const ids = new Set(fresh.map((s) => s.id));
    this.settings = [...fresh, ...this.settings.filter((s) => s.via !== 'config' && !ids.has(s.id))];
  }
}

// Normalises the three ways agents describe model / mode / effort into one list.
export function readSettings({ configOptions, models, modes }) {
  const out = [];
  for (const o of configOptions ?? []) {
    if (o.type !== 'select') continue;
    const options = o.options.flatMap((x) => x.options ?? [x]).map((x) => ({ value: x.value, name: x.name }));
    out.push({ id: o.category === 'model' || o.category === 'mode' ? o.category : o.id, configId: o.id, via: 'config', name: o.name, value: o.currentValue, options });
  }
  const has = (id) => out.some((s) => s.id === id);
  if (models && !has('model')) {
    out.push({ id: 'model', via: 'model', name: 'Model', value: models.currentModelId, options: models.availableModels.map((m) => ({ value: m.modelId, name: m.name })) });
  }
  if (modes && !has('mode')) {
    out.push({ id: 'mode', via: 'mode', name: 'Mode', value: modes.currentModeId, options: modes.availableModes.map((m) => ({ value: m.id, name: m.name })) });
  }
  return out;
}

AcpAgent.prototype.kill = function () {
  if (this.closed || !this.proc.pid) return;
  try {
    if (process.platform === 'win32') this.proc.kill();
    else process.kill(-this.proc.pid, 'SIGTERM');
  } catch {
    // already gone
  }
};

export async function askOnce(
  spec,
  { cwd, model = null, ignoreUnknownModel = false, text, timeoutMs = 120_000, signal, onTool = 'reset' },
) {
  if (signal?.aborted) throw new Error('Aborted');
  const acp = new AcpAgent(spec, cwd);
  let reply = '';
  let blockedErr = null;
  let modelFallback = false;

  const abortWith = (err) => {
    if (!blockedErr) blockedErr = err;
    acp.kill();
  };
  const onAbort = () => abortWith(new Error('Aborted'));
  signal?.addEventListener('abort', onAbort, { once: true });

  acp.on('update', (u) => {
    if (u.sessionUpdate === 'agent_message_chunk') {
      reply += u.content?.text ?? '';
    } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      if (onTool === 'abort') abortWith(new ToolUseBlockedError());
      else if (u.sessionUpdate === 'tool_call') reply = '';
    }
  });
  acp.on('permission', ({ respond }) => {
    respond(null);
    if (onTool === 'abort') abortWith(new ToolUseBlockedError('Agent requested permission during a read-only pass.'));
  });

  const timer = setTimeout(() => abortWith(new Error('Timed out')), timeoutMs);
  try {
    await acp.open();
    if (blockedErr) throw blockedErr;
    const mode = acp.settings.find((s) => s.id === 'mode')?.options.find((o) => /^(plan|read-?only)$/i.test(o.value));
    if (model) {
      const modelSetting = acp.settings.find((s) => s.id === 'model');
      const offered = modelSetting?.options.some((o) => o.value === model);
      if (offered) await acp.set('model', model);
      else if (ignoreUnknownModel) modelFallback = true;
      else await acp.set('model', model);
    }
    if (mode) await acp.set('mode', mode.value);
    const res = await acp.prompt([{ type: 'text', text }]);
    if (blockedErr) throw blockedErr;
    return { text: reply, stopReason: res?.stopReason, modelFallback };
  } catch (err) {
    throw blockedErr ?? err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    acp.kill();
  }
}
