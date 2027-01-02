// Preferences and key combinations. Shared by the widget and the hub, which stores them for every project.
export const ACTIONS = {
  screen: 'Screenshot',
  region: 'Region screenshot',
  pick: 'Pick element',
  clip: 'Start or stop a clip',
  flow: 'Start or stop flow recording',
  replay: 'Save instant replay',
  dictate: 'Start or stop voice dictation',
  chat: 'Open or close the chat',
  audit: 'Audit accessibility and layout',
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
  keys: { screen: 'Alt+Shift+KeyS', region: 'Alt+Shift+KeyR', pick: 'Alt+Shift+KeyE', clip: 'Alt+Shift+KeyC', flow: 'Alt+Shift+KeyF', replay: 'Alt+Shift+KeyY', dictate: 'Alt+Shift+KeyD', chat: 'Alt+Shift+KeyK', audit: 'Alt+Shift+KeyA' },
  cleanupModels: {},
  panel: { mode: 'floating', width: 390, height: 600, dockWidth: 440 },
  errorBadge: true, // the badge on the button and the list of runtime problems
  auditAfterTurn: false, // counts new and fixed accessibility and layout issues on the newest `changes` card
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
  if (typeof raw?.auditAfterTurn === 'boolean') out.auditAfterTurn = raw.auditAfterTurn;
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

// ---------- accessibility and layout audit ----------
// Here and not in audit.js, so that the hub can check the arguments of `audit_page` without loading the widget's modules.
export const SEVERITIES = ['serious', 'moderate', 'minor']; // worst first
export const AUDIT_RULES = {
  contrast: { title: 'Low text contrast', severity: 'serious', wcag: '1.4.3' },
  'accessible-name': { title: 'Control without a name', severity: 'serious', wcag: '4.1.2' },
  'form-label': { title: 'Form field without a label', severity: 'serious', wcag: '4.1.2, 3.3.2' },
  'image-alt': { title: 'Image without a text alternative', severity: 'serious', wcag: '1.1.1' },
  clickable: { title: 'Click handler on a non-interactive element', severity: 'serious', wcag: '2.1.1' },
  'duplicate-id': { title: 'Duplicate id', severity: 'moderate', wcag: '4.1.1' }, // minor when nothing refers to the id
  'heading-order': { title: 'Skipped heading level', severity: 'moderate', wcag: '1.3.1' },
  'page-overflow': { title: 'Page scrolls sideways', severity: 'moderate', wcag: '1.4.10' },
  'clipped-text': { title: 'Cut-off text', severity: 'moderate', wcag: null },
  'target-size': { title: 'Small, crowded target', severity: 'minor', wcag: '2.5.8' },
};
export const AUDIT_RULE_IDS = Object.keys(AUDIT_RULES);

// ---------- live-page MCP server ----------
// Kept out of DEFAULT_PREFS on purpose: the user's choice lives in its own file (~/.config/screensquire/mcp.json), so a
// settings reset, a stale tab or an older version writing preferences.json can never widen what agents may do in the page.
export const MCP_MODES = { off: 'Off', 'read-only': 'Read-only', full: 'Full', custom: 'Custom' };
export const MCP_TOOLS = [
  { id: 'get_page_context', tier: 'read', label: 'Page context & state', description: 'URL, viewport, app state, recent actions, and error/request counts' },
  { id: 'get_runtime_problems', tier: 'read', label: 'Runtime errors & requests', description: 'Grouped console errors, exceptions, failed requests, and source-mapped stacks' },
  { id: 'inspect_element', tier: 'read', label: 'Inspect element', description: 'Selector, unique path, component tree, source file:line, props, attributes, and styles' },
  { id: 'query_elements', tier: 'read', label: 'Query visible elements', description: 'Find elements by CSS selector, text, or component name with source locations and unique paths' },
  { id: 'capture_screenshot', tier: 'read', label: 'Capture screenshot', description: 'Take a live screenshot of the viewport, a region, or an element' },
  { id: 'audit_page', tier: 'read', label: 'Audit accessibility & layout', description: 'Low contrast, missing names and labels, sideways scrolling, cut-off text and more, with source locations' },
  { id: 'report_problem', tier: 'read', label: 'Prepare a problem report', description: 'Prepare an issue about ScreenSquire itself, which your agent can submit through your GitHub account when you ask' },
  { id: 'interact_element', tier: 'write', label: 'Interact with elements', description: 'Click, focus, type, select, or press keys on app elements (never ScreenSquire UI)' },
  { id: 'navigate_page', tier: 'write', label: 'Navigate page', description: 'Go to a same-origin URL, reload, or move back/forward in same-origin history' },
  { id: 'scroll_page', tier: 'write', label: 'Scroll page or container', description: 'Scroll the window or a scrollable container to an offset or edge' },
  { id: 'replay_flow', tier: 'write', label: 'Replay recorded flow', description: 'Run a bounded sequence of UI interactions and same-origin navigations while reporting new runtime errors' },
];
export const MCP_TOOL_IDS = MCP_TOOLS.map((t) => t.id);
export const READ_ONLY_MCP_TOOLS = MCP_TOOLS.filter((t) => t.tier === 'read').map((t) => t.id);
export const DEFAULT_MCP_TOOLS = Object.fromEntries(MCP_TOOLS.map((t) => [t.id, t.tier === 'read']));
export const OFF_MCP_TOOLS = Object.fromEntries(MCP_TOOLS.map((t) => [t.id, false]));
export const DEFAULT_MCP = { mode: 'read-only', autoAttach: true, tools: { ...DEFAULT_MCP_TOOLS } };
export const OFF_MCP = { mode: 'off', autoAttach: false, tools: { ...OFF_MCP_TOOLS } };

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

// The tools the user's own choice allows. `tools` only counts in Custom mode, so Full is always all of them.
export function toolsForUserPolicy(policy) {
  const mode = policy?.mode ?? 'read-only';
  if (mode === 'off') return [];
  if (mode === 'full') return [...MCP_TOOL_IDS];
  if (mode === 'custom') return MCP_TOOL_IDS.filter((id) => policy?.tools?.[id] === true);
  if (mode === 'read-only') return [...READ_ONLY_MCP_TOOLS];
  return []; // unknown mode: nothing
}

// The tools a project or plugin layer leaves allowed. Such a layer can only take tools away.
export function allowedToolsByRestriction(layer) {
  if (!layer || (layer.mode === undefined && layer.tools === undefined)) return [...MCP_TOOL_IDS];
  let base;
  if (layer.mode === 'off') base = [];
  else if (layer.mode === 'read-only') base = [...READ_ONLY_MCP_TOOLS];
  else if (layer.mode === 'custom') base = MCP_TOOL_IDS.filter((id) => layer.tools?.[id] === true);
  else if (layer.mode === 'full' || layer.mode === undefined) base = [...MCP_TOOL_IDS];
  else base = [];
  if (layer.mode !== 'custom' && isPlainObject(layer.tools)) base = base.filter((id) => layer.tools[id] !== false);
  return MCP_TOOL_IDS.filter((id) => base.includes(id));
}

const LAYER_NAMES = { project: 'project config', override: 'plugin options' };
function summarizeRestriction(layerName, allowed) {
  const where = LAYER_NAMES[layerName];
  if (!allowed.length) return `Disabled by ${where}`;
  if (allowed.length === READ_ONLY_MCP_TOOLS.length && READ_ONLY_MCP_TOOLS.every((id) => allowed.includes(id))) return `Limited to Read-only by ${where}`;
  return `Restricted to ${allowed.length} ${allowed.length === 1 ? 'tool' : 'tools'} by ${where}`;
}

// The user's choice, intersected with whatever the project and the plugin options allow.
export function resolveEffectiveMcp({ user = DEFAULT_MCP, project = {}, override = {} } = {}) {
  const userTools = toolsForUserPolicy(user);
  const projectList = allowedToolsByRestriction(project);
  const overrideList = allowedToolsByRestriction(override);
  const projectAllowed = new Set(projectList);
  const overrideAllowed = new Set(overrideList);
  const effectiveTools = userTools.filter((id) => projectAllowed.has(id) && overrideAllowed.has(id));
  const effectiveAutoAttach = Boolean(user?.autoAttach) && project?.autoAttach !== false && override?.autoAttach !== false && effectiveTools.length > 0;
  const restrictedTools = {};
  for (const id of MCP_TOOL_IDS) {
    if (!projectAllowed.has(id)) restrictedTools[id] = 'project';
    else if (!overrideAllowed.has(id)) restrictedTools[id] = 'override';
  }
  const autoAttachRestrictedBy = project?.autoAttach === false ? 'project' : override?.autoAttach === false ? 'override' : null;
  let restrictionSummary = null;
  if (projectList.length < MCP_TOOL_IDS.length) restrictionSummary = summarizeRestriction('project', projectList);
  else if (overrideList.length < MCP_TOOL_IDS.length) restrictionSummary = summarizeRestriction('override', overrideList);
  else if (autoAttachRestrictedBy) restrictionSummary = `Auto-attach disabled by ${LAYER_NAMES[autoAttachRestrictedBy]}`;
  return { user, effectiveTools, effectiveAutoAttach, enabled: effectiveTools.length > 0, restrictedTools, autoAttachRestrictedBy, restrictionSummary };
}

export const isMcpToolEnabled = (effective, toolName) => Array.isArray(effective?.effectiveTools) && effective.effectiveTools.includes(toolName);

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
