// A tiny ACP agent. It echoes what it was sent, and asks permission when told to.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const say = (text) => out({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
const slowInitMs = Number(process.env.FAKE_AGENT_SLOW_INIT_MS || 0);
let waiting = null;
let model = 'small';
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
    ok({ protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true }, sessionCapabilities: { resume: {} } } });
  } else if (m.method === 'session/new' || m.method === 'session/resume') {
    ok({ ...(m.method === 'session/new' && { sessionId: 's1' }), models: { currentModelId: model, availableModels: [{ modelId: 'small', name: 'Small' }, { modelId: 'big', name: 'Big' }] } });
  } else if (m.method === 'session/set_model') {
    model = m.params.modelId;
    ok({});
  } else if (m.method === 'session/prompt') {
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
    } else if (text === 'ask') {
      waiting = m.id;
      out({ id: 900, method: 'session/request_permission', params: { sessionId: 's1', toolCall: { toolCallId: 't1', title: 'Run a command', rawInput: { command: 'rm x' } }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] } });
    } else {
      say(`${model}|`);
      say(JSON.stringify(m.params.prompt));
      ok({ stopReason: 'end_turn' });
    }
  } else if (m.method === 'session/cancel') {
    if (waiting) out({ id: waiting, result: { stopReason: 'cancelled' } });
    waiting = null;
  } else if (m.id === 900) {
    say(`answer:${JSON.stringify(m.result.outcome)}`);
    if (waiting) out({ id: waiting, result: { stopReason: 'end_turn' } });
    waiting = null;
  }
}
