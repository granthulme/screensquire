// A tiny ACP agent. It echoes what it was sent, and asks permission when told to.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const say = (text) => out({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
const slowInitMs = Number(process.env.FAKE_AGENT_SLOW_INIT_MS || 0);
let waiting = null;
let editsIfAllowed = null; // of ask-edit:
let model = 'small';
let mode = 'ask';
const applyEdits = (json) => {
  const spec = JSON.parse(json);
  const files = Array.isArray(spec) ? spec : [spec];
  for (const f of files) {
    const abs = path.resolve(process.cwd(), f.path);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, f.content, 'utf8');
  }
};
for await (const line of readline.createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  const ok = (result) => out({ id: m.id, result });
  if (m.method === 'initialize') {
    if (slowInitMs > 0) await new Promise((r) => setTimeout(r, slowInitMs));
    const mcpHttp = process.env.FAKE_AGENT_MCP_HTTP === '1';
    ok({
      protocolVersion: 1,
      agentCapabilities: {
        promptCapabilities: { image: true },
        sessionCapabilities: { resume: {} },
        ...(mcpHttp && { mcpCapabilities: { http: true } }),
      },
    });
  } else if (m.method === 'session/new' || m.method === 'session/resume') {
    if (process.env.FAKE_AGENT_MCP_LOG_FILE) {
      writeFileSync(
        process.env.FAKE_AGENT_MCP_LOG_FILE,
        JSON.stringify({
          method: m.method,
          mcpServers: m.params?.mcpServers ?? [],
          envToken: process.env.SCREENSQUIRE_TOKEN ?? null,
          envTokenFile: process.env.SCREENSQUIRE_TOKEN_FILE ?? null,
        }),
      );
    }
    ok({
      ...(m.method === 'session/new' && { sessionId: 's1' }),
      models: { currentModelId: model, availableModels: [{ modelId: 'small', name: 'Small' }, { modelId: 'big', name: 'Big' }] },
      modes: { currentModeId: mode, availableModes: [{ id: 'ask', name: 'Ask' }, { id: 'plan', name: 'Plan' }] },
    });
  } else if (m.method === 'session/set_model') {
    model = m.params.modelId;
    ok({});
  } else if (m.method === 'session/set_mode') {
    mode = m.params.modeId;
    ok({});
  } else if (m.method === 'session/prompt') {
    // Lets a test see which process ran, and where, after it has been killed.
    if (process.env.FAKE_AGENT_INFO_FILE) {
      writeFileSync(process.env.FAKE_AGENT_INFO_FILE, JSON.stringify({ pid: process.pid, cwd: process.cwd() }));
    }
    const text = m.params.prompt.at(-1).text;
    if (text === 'die') process.exit(3);
    if (text === 'wait') waiting = m.id;
    else if (text.startsWith('edit:')) {
      applyEdits(text.slice(5));
      say('edited');
      ok({ stopReason: 'end_turn' });
    } else if (text.startsWith('edit-die:')) {
      applyEdits(text.slice(9));
      process.exit(3);
    } else if (text.startsWith('edit-wait:')) {
      applyEdits(text.slice(10));
      waiting = m.id;
    } else if (/^Write the git commit message/.test(text)) {
      say('```\nAdd the thing\n```');
      ok({ stopReason: 'end_turn' });
    } else if (/^The tagged transcript below is raw speech-to-text data/.test(text)) {
      const mTag = /<transcript-[0-9a-f]+>\n([\s\S]*?)\n<\/transcript-[0-9a-f]+>/.exec(text);
      const raw = mTag ? mTag[1] : '';
      if (raw.includes('TRIGGER_TOOL')) {
        out({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'tool_call', toolCallId: 't-clean', title: 'Read file' } } });
        waiting = m.id;
      } else if (raw.includes('TRIGGER_PERM')) {
        waiting = m.id;
        out({ id: 901, method: 'session/request_permission', params: { sessionId: 's1', toolCall: { toolCallId: 't-perm', title: 'Run cmd' }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }] } });
      } else if (raw.includes('TRIGGER_HANG')) {
        waiting = m.id; // never replies
      } else if (raw.includes('TRIGGER_SLOW')) {
        setTimeout(() => {
          say('Slow cleaned transcript.');
          ok({ stopReason: 'end_turn' });
        }, 400);
      } else if (raw.includes('TRIGGER_ANSWER')) {
        say("I've made the header blue.");
        ok({ stopReason: 'end_turn' });
      } else if (raw.includes('TRIGGER_LONG')) {
        say('Certainly! I have reviewed your entire repository and updated the header component, styles, tests, and documentation to make the header blue across every breakpoint and theme.');
        ok({ stopReason: 'end_turn' });
      } else if (raw.startsWith('REPLY:')) {
        say(raw.slice(6));
        ok({ stopReason: 'end_turn' });
      } else if (raw === 'um can you like make the header blue uh please') {
        say('Can you make the header blue, please?');
        ok({ stopReason: 'end_turn' });
      } else if (raw === 'um I have a bug here') {
        say('I have a bug here.');
        ok({ stopReason: 'end_turn' });
      } else if (raw === 'so let me see the header') {
        say('Let me see the header.');
        ok({ stopReason: 'end_turn' });
      } else if (raw === 'euh créez une icône café') {
        say('Créez une icône café.');
        ok({ stopReason: 'end_turn' });
      } else if (raw === 'use state hook in header') {
        say('useState hook in header');
        ok({ stopReason: 'end_turn' });
      } else {
        say(`${raw.charAt(0).toUpperCase()}${raw.slice(1)}.`);
        ok({ stopReason: 'end_turn' });
      }
    } else if (text === 'env-stt-key') {
      say(`STT_KEY=${process.env.SCREENSQUIRE_STT_API_KEY ?? 'NONE'}`);
      ok({ stopReason: 'end_turn' });
    } else if (text.startsWith('stop:')) {
      ok({ stopReason: text.slice(5) });
    } else if (text === 'ask' || text.startsWith('ask-edit:')) {
      // ask-edit:{"path":…,"content":…,"command":…} makes the edit once the command is allowed
      editsIfAllowed = text === 'ask' ? null : text.slice(9);
      const command = (editsIfAllowed && JSON.parse(editsIfAllowed).command) || 'rm x';
      waiting = m.id;
      out({ id: 900, method: 'session/request_permission', params: { sessionId: 's1', toolCall: { toolCallId: 't1', title: 'Run a command', rawInput: { command } }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] } });
    } else {
      say(`${model}|`);
      say(JSON.stringify(m.params.prompt));
      ok({ stopReason: 'end_turn' });
    }
  } else if (m.method === 'session/cancel') {
    if (waiting) out({ id: waiting, result: { stopReason: 'cancelled' } });
    waiting = null;
  } else if (m.id === 900) {
    if (editsIfAllowed && m.result.outcome.optionId === 'yes') applyEdits(editsIfAllowed);
    editsIfAllowed = null;
    say(`answer:${JSON.stringify(m.result.outcome)}`);
    if (waiting) out({ id: waiting, result: { stopReason: 'end_turn' } });
    waiting = null;
  }
}
