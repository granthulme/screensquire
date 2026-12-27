// The project's saved chats, newest first, for the history panel.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const cache = new Map(); // file -> what the list needs from it, so only changed chats are read again

function describe({ id, agent, items, at }) {
  const said = items.filter((x) => x.type === 'user');
  if (!said.length) return null;
  const title = said.find((x) => x.text?.trim())?.text.trim().replace(/\s+/g, ' ').slice(0, 120) ?? 'Captures without a message';
  const text = items.filter((x) => x.type === 'user' || x.type === 'agent').map((x) => x.text).join('\n').toLowerCase();
  return { id, agent, title, at, text };
}

function readSaved(file) {
  const { mtimeMs } = statSync(file);
  const known = cache.get(file);
  if (known?.mtimeMs === mtimeMs) return known.chat;
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  const chat = describe({ ...saved, at: saved.at ?? mtimeMs });
  cache.set(file, { mtimeMs, chat });
  return chat;
}

// `open` holds the chats in memory, which can be ahead of their files.
export function listChats(config, open, query = '') {
  const found = new Map();
  const dir = path.join(config.cwd, '.screensquire', 'chats');
  for (const name of existsSync(dir) ? readdirSync(dir) : []) {
    if (!name.endsWith('.json')) continue;
    try {
      const chat = readSaved(path.join(dir, name));
      if (chat) found.set(chat.id, chat);
    } catch {
      // half-written or damaged: leave it out
    }
  }
  for (const c of open.values()) {
    const chat = describe(c);
    if (chat) found.set(c.id, { ...chat, state: c.permissions.size ? 'asking' : c.busy ? 'working' : undefined });
  }
  const q = query.trim().toLowerCase();
  return [...found.values()]
    .filter((c) => c.text.includes(q))
    .sort((a, b) => b.at - a.at)
    .map(({ text, agent, ...c }) => ({ ...c, agent: config.agents[agent]?.label ?? agent }));
}
