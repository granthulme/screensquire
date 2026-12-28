// Preferences and key combinations. Shared by the widget and the hub, which stores them for every project.
export const ACTIONS = {
  screen: 'Screenshot',
  region: 'Region screenshot',
  pick: 'Pick element',
  clip: 'Start or stop a clip',
  dictate: 'Start or stop voice dictation',
  chat: 'Open or close the chat',
};
export const THEMES = { system: 'System', light: 'Light', dark: 'Dark' };
export const PANEL_MODES = { floating: 'Floating', 'dock-left': 'Dock left', 'dock-right': 'Dock right' };
export const PANEL_BOUNDS = { minWidth: 360, maxWidth: 720, minHeight: 360, maxHeight: 1000 };
export const ENTER_KEYS = ['Enter', 'Shift+Enter', 'Mod+Enter', 'Alt+Enter']; // Mod is Cmd on a Mac, Ctrl elsewhere

// Alt+Shift with a letter is free in Chrome, Edge and Firefox, and rarely used by web apps.
export const DEFAULT_PREFS = {
  theme: 'system',
  send: 'Enter',
  newline: 'Shift+Enter',
  keys: { screen: 'Alt+Shift+KeyS', region: 'Alt+Shift+KeyR', pick: 'Alt+Shift+KeyE',clip: 'Alt+Shift+KeyC', dictate: 'Alt+Shift+KeyD', chat: 'Alt+Shift+KeyK' },
  cleanupModels: {},
  panel: { mode: 'floating', width: 390, height: 600, dockWidth: 440 },
  errorBadge: true, // the badge on the button and the list of runtime problems
};

const COMBO = /^(Ctrl\+)?(Alt\+)?(Shift\+)?(Meta\+)?[A-Z][A-Za-z0-9]{0,24}$/;
const AGENT_KEY = /^[A-Za-z0-9._-]{1,64}$/;

export const clampInt = (value, min, max, fallback) =>
  (typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback);

// Keeps what is valid and fills the rest with defaults. An empty key means the shortcut is off.
export function cleanPrefs(raw) {
  const out = { ...DEFAULT_PREFS, keys: { ...DEFAULT_PREFS.keys }, cleanupModels: {}, panel: { ...DEFAULT_PREFS.panel } };
  if (Object.hasOwn(THEMES, raw?.theme ?? '')) out.theme = raw.theme;
  if (typeof raw?.errorBadge === 'boolean') out.errorBadge = raw.errorBadge;
  if (ENTER_KEYS.includes(raw?.send) && ENTER_KEYS.includes(raw?.newline) && raw.send !== raw.newline) {
    out.send = raw.send;
    out.newline = raw.newline;
  }
  for (const id of Object.keys(ACTIONS)) {
    const combo = raw?.keys?.[id];
    if (combo === '' || (typeof combo === 'string' && COMBO.test(combo))) out.keys[id] = combo;
  }
  // An action newer than the saved file must not take over a combination the user already gave to another.
  for (const id of Object.keys(ACTIONS)) {
    if (raw?.keys?.[id] === undefined && Object.keys(ACTIONS).some((k) => k !== id && out.keys[k] === DEFAULT_PREFS.keys[id])) out.keys[id] = '';
  }
  if (raw?.cleanupModels && typeof raw.cleanupModels === 'object' && !Array.isArray(raw.cleanupModels)) {
    let count = 0;
    for (const [agent, model] of Object.entries(raw.cleanupModels)) {
      if (count >= 50) break;
      if (!AGENT_KEY.test(agent) || typeof model !== 'string') continue;
      const trimmed = model.trim();
      if (!trimmed || trimmed.length > 128) continue;
      out.cleanupModels[agent] = trimmed;
      count++;
    }
  }
  const panel = raw?.panel;
  if (panel && typeof panel === 'object' && !Array.isArray(panel)) {
    const { minWidth, maxWidth, minHeight, maxHeight } = PANEL_BOUNDS;
    if (typeof panel.mode === 'string' && Object.hasOwn(PANEL_MODES, panel.mode)) out.panel.mode = panel.mode;
    out.panel.width = clampInt(panel.width, minWidth, maxWidth, out.panel.width);
    out.panel.height = clampInt(panel.height, minHeight, maxHeight, out.panel.height);
    out.panel.dockWidth = clampInt(panel.dockWidth, minWidth, maxWidth, out.panel.dockWidth);
  }
  return out;
}

// Uses the physical key, because Alt changes the typed character on a Mac.
export function comboOf(e) {
  if (!e.code || /^(Control|Alt|Shift|Meta|OS)/.test(e.code) || e.getModifierState?.('AltGraph')) return null;
  return [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Meta', e.code].filter(Boolean).join('+');
}
// A shortcut must not swallow ordinary typing.
export const isUsable = (combo) => /(Ctrl|Alt|Meta)\+/.test(combo) || /^(Shift\+)?F\d+$/.test(combo);

export function enterCombo(e, mac) {
  const mod = mac ? e.metaKey : e.ctrlKey;
  return [mod && 'Mod', e.altKey && 'Alt', e.shiftKey && 'Shift', 'Enter'].filter(Boolean).join('+');
}

const MAC = { Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Meta: '⌘', Mod: '⌘' };
const NAMES = { Mod: 'Ctrl', Meta: 'Super', BracketLeft: '[', BracketRight: ']', Comma: ',', Period: '.', Slash: '/', Backslash: '\\', Semicolon: ';', Quote: "'", Backquote: '`', Minus: '-', Equal: '=' };
export const keyLabels = (combo, mac) =>
  combo.split('+').filter(Boolean).map((k) => (mac && MAC[k]) || NAMES[k] || k.replace(/^(Key|Digit)(?=.$)/, '').replace(/^Arrow(?=.)/, ''));
