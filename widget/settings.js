// The settings and MCP setup sheets, and the help tips their forms share with the speech server's.
import { copyText, h, icon, plural } from './dom.js';
import { effectiveDimensions, viewport } from './layout.js';
import { ACTIONS, DEFAULT_MCP, DEFAULT_PREFS, ENTER_KEYS, MCP_MODES, MCP_TOOLS, PANEL_MODES, THEMES, isUsable, keyLabels, resolveEffectiveMcp } from './prefs.js';
import { buildIssue, describeBrowser } from './report.js';

function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB'];
  let n = bytes;
  let u = 0;
  while (n >= 1024 && u < units.length - 1) {
    n /= 1024;
    u++;
  }
  return `${u && n < 10 ? n.toFixed(1) : Math.round(n)} ${units[u]}`;
}

function describePrune(r) {
  if (r.skippedReason === 'unsafe_path') return 'Pruning skipped: .screensquire/captures is not a real directory.';
  if (r.skippedReason === 'unreadable') return 'Pruning skipped: could not read .screensquire/captures.';
  if (r.removedCount > 0) {
    const failed = r.failedCount > 0 ? ` Could not remove ${plural(r.failedCount, 'capture')}.` : '';
    const kept = r.overLimit && r.protectedCount > 0 ? ` Still over the limit: ${plural(r.protectedCount, 'capture')} protected.` : '';
    return `Removed ${plural(r.removedCount, 'capture')} (${formatBytes(r.freedBytes)} freed).${failed}${kept}`;
  }
  if (r.failedCount > 0) return `Could not remove ${plural(r.failedCount, 'capture')}.`;
  if (r.overLimit) return `At limit (${plural(r.protectedCount, 'capture')} protected by active chats, Undo, or because they are less than 5 minutes old).`;
  return 'Nothing to prune.';
}

let helpTipSeq = 0;
export function createHelpTips(container) {
  const openTips = new Set();
  const closeTips = (except = null) => {
    for (const wrap of [...openTips]) {
      if (wrap === except) continue;
      delete wrap.dataset.open;
      wrap.querySelector('.help-btn')?.setAttribute('aria-expanded', 'false');
      openTips.delete(wrap);
    }
  };
  container.addEventListener('click', (e) => {
    if (!e.composedPath().some((n) => n?.classList?.contains?.('help-wrap'))) closeTips();
  });
  container.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && openTips.size) {
      e.preventDefault();
      e.stopPropagation();
      closeTips();
    }
  });
  const helpTip = (label, paragraphs) => {
    const tipId = `ss-tip-${++helpTipSeq}`;
    const btn = h('button', {
      type: 'button',
      className: 'help-btn',
      'aria-label': `Help: ${label}`,
      'aria-describedby': tipId,
      'aria-expanded': 'false',
      onclick: (e) => {
        e.stopPropagation();
        const isOpen = 'open' in wrap.dataset;
        closeTips(isOpen ? null : wrap);
        if (isOpen) {
          delete wrap.dataset.open;
          btn.setAttribute('aria-expanded', 'false');
          openTips.delete(wrap);
        } else {
          wrap.dataset.open = '';
          btn.setAttribute('aria-expanded', 'true');
          openTips.add(wrap);
        }
      },
    }, icon('help'));
    const tip = h('div', { id: tipId, role: 'tooltip', className: 'tooltip' },
      h('div', { className: 'tooltip-box' }, ...paragraphs.map((parts) => h('p', {}, ...parts))));
    const wrap = h('span', { className: 'help-wrap' }, btn, tip);
    return wrap;
  };
  return { helpTip, closeTips, openTips };
}

// `mic` is { getState, select, refresh, probe }.
export function createSettingsUi({
  BASE, MAC, companion, host, shadow, main, chatBox, state,
  getPrefs, savePrefs, isConnected, post, getTokenValue, getPageId,
  getListening, setListening, button, pick, kbd, refocus,
  mic, onOpenDictationSetup, onBeforeOpenSettings, onBeforeOpenMcpSetup,
}) {
  let settings = null; // the open settings sheet
  let mcpSheet = null;

  function mcpStateOrDefault() {
    if (state.mcp) return state.mcp;
    return { ...resolveEffectiveMcp({ user: DEFAULT_MCP }), endpoint: new URL('mcp', BASE).href, connectedPages: companion ? 0 : 1, damaged: false };
  }

  function openSettings() {
    onBeforeOpenSettings();
    mcpSheet?.close();
    settings?.close();
    const sizeText = h('span', { 'data-panel-size': '' });
    const resetSizeBtn = h('button', {
      type: 'button', className: 'btn', 'data-id': 'reset-size', textContent: 'Reset size',
      onclick: () => savePrefs({ panel: { ...DEFAULT_PREFS.panel, mode: getPrefs().panel.mode } }),
    });
    const formatSize = (eff, mode) => (mode === 'floating' ? `${eff.width} × ${eff.height} px` : `${eff.width} px wide`);
    const isDefaultSize = (p) => ['width', 'height', 'dockWidth'].every((k) => p[k] === DEFAULT_PREFS.panel[k]);
    let note = '';
    let pruning = false;
    let pruneNote = null; // { text, bad }
    const prune = () => {
      pruning = post({ t: 'pruneCaptures' });
      pruneNote = pruning ? null : { text: 'Not connected to the ScreenSquire hub.', bad: true };
      me.draw();
    };
    const finishPrune = (next) => {
      pruning = false;
      pruneNote = next;
      me.draw();
      refocus(body.querySelector('[data-id="prune"]'));
    };
    const diagnosticsRows = () => {
      const d = state.diagnostics;
      if (!d) return [h('p', { textContent: isConnected() ? 'Loading…' : 'Not connected to the ScreenSquire hub.' })];
      const c = d.captures;
      const stored = c.unsafePath ? '.screensquire/captures is not a real directory.'
        : c.unreadable ? 'Could not read .screensquire/captures.'
          : `${plural(c.count, 'capture')} (${formatBytes(c.bytes)})`;
      const installed = d.agents.filter((a) => a.installed);
      return [
        row(stored, h('button', { type: 'button', className: 'btn', 'data-id': 'prune', disabled: pruning, textContent: 'Prune now', title: 'Remove captures beyond the limits', onclick: prune })),
        h('p', { role: 'status', textContent: pruning ? 'Pruning…' : (pruneNote?.text ?? ''), style: pruneNote?.bad ? 'color:var(--bad)' : '', hidden: !pruning && !pruneNote }),
        row('Agents', h('span', { textContent: `${installed.length}/${d.agents.length} installed` })),
        ...(installed.length ? [h('p', { textContent: installed.map((a) => a.label).join(', ') })] : []),
        ...(d.mcp ? [row('MCP server', h('span', { textContent: d.mcp.enabled ? `${plural(d.mcp.effectiveToolsCount, 'tool')} · ${plural(d.mcp.connectedPages, 'page')}` : 'Off' }))] : []),
        row('Hub', h('span', { textContent: `v${d.version} · Node ${d.node}` })),
      ];
    };
    const body = h('div', { className: 'settings' });
    const el = h('div', { className: 'sheet' }, h('header', {}, 'Settings', button('close', 'Close', () => me.close())), body);
    const { helpTip, closeTips } = createHelpTips(el);
    let customToolsOpen = false;
    const row = (name, control) => h('div', { className: 'set' }, h('span', { textContent: name }), control);
    const enterPick = (name, id, other) => {
      const options = ENTER_KEYS.map((value) => ({ value, name: keyLabels(value, MAC).join(' + ') }));
      // Choosing the key the other one has swaps them.
      return row(name, pick(name, options, getPrefs()[id], (v) => savePrefs({ [id]: v, ...(v === getPrefs()[other] && { [other]: getPrefs()[id] }) })));
    };
    const listen = (id) => {
      note = '';
      const onKeys = (combo) => {
        if (combo === 'Escape') setListening(null);
        else if (combo === 'Backspace' || combo === 'Delete') {
          setListening(null);
          return savePrefs({ keys: { ...getPrefs().keys, [id]: '' } });
        } else {
          const taken = Object.keys(ACTIONS).find((k) => k !== id && getPrefs().keys[k] === combo);
          if (taken) note = `That is already used for “${ACTIONS[taken]}”.`;
          else if (!isUsable(combo) || /(^|\+)(Enter|NumpadEnter)$/.test(combo)) note = `Add ${MAC ? '⌃, ⌥ or ⌘' : 'Ctrl or Alt'}, so the shortcut does not get in the way of typing.`;
          else {
            setListening(null);
            note = '';
            return savePrefs({ keys: { ...getPrefs().keys, [id]: combo } });
          }
        }
        me.draw();
      };
      onKeys.id = id;
      setListening(onKeys);
      me.draw();
    };
    const me = {
      close: () => {
        setListening(null);
        settings = null;
        el.remove();
      },
      pruned: ({ result, error }) => finishPrune(error ? { text: error, bad: true } : { text: describePrune(result) }),
      lost: () => pruning && finishPrune({ text: 'Connection lost. Try again when reconnected.', bad: true }),
      // Runs on every step of a resize, so it must not redraw the sheet.
      updateSize: (effective, mode, panelPrefs) => {
        sizeText.textContent = formatSize(effective, mode);
        resetSizeBtn.disabled = isDefaultSize(panelPrefs);
      },
      draw: () => {
        const focused = shadow.activeElement?.getAttribute('aria-label');
        const keyRow = (id) => {
          const on = getListening()?.id === id;
          const combo = getPrefs().keys[id];
          return row(ACTIONS[id], h('button', {
            type: 'button', className: on ? 'key listen' : 'key', 'aria-label': `${ACTIONS[id]}: ${on ? 'press the new keys' : combo ? keyLabels(combo, MAC).join(' ') : 'off'}`, 'data-id': id,
            onclick: () => (on ? (setListening(null), me.draw()) : listen(id)),
          }, on ? 'Press keys…' : combo ? kbd(combo) : 'Off'));
        };
        const active = shadow.activeElement?.dataset.id;
        const modelSetting = state.settings.find((s) => s.id === 'model');
        const modelOptions = [{ value: '', name: 'Agent default' }, ...(modelSetting?.options ?? [])];
        const savedCleanup = state.agent ? (getPrefs().cleanupModels?.[state.agent] ?? '') : '';
        const effectiveCleanup = modelOptions.some((o) => o.value === savedCleanup) ? savedCleanup : '';
        const cleanupSelect = pick('Dictation cleanup model', modelOptions, effectiveCleanup, (v) => {
          if (!state.agent) return;
          const nextModels = { ...(getPrefs().cleanupModels ?? {}) };
          if (v) nextModels[state.agent] = v;
          else delete nextModels[state.agent];
          savePrefs({ cleanupModels: nextModels });
        }, !state.agent || !modelSetting?.options?.length);
        const speechLabel = state.dictation?.url ? state.dictation.url : 'Not configured';
        const { devices, selectedId, permGranted } = mic.getState();
        const micOptions = [{ value: '', name: 'System default' }, ...devices.map((d) => ({ value: d.id, name: d.label }))];
        if (selectedId && !micOptions.some((o) => o.value === selectedId)) {
          micOptions.push({ value: selectedId, name: 'Saved microphone (unavailable)' });
        }
        const micSelect = pick('Microphone', micOptions, selectedId, (v) => mic.select(v));
        const canDetectMics = !permGranted && window.isSecureContext && Boolean(navigator.mediaDevices?.getUserMedia);
        me.updateSize(effectiveDimensions(getPrefs().panel, viewport(main)), getPrefs().panel.mode, getPrefs().panel);
        const panelRows = companion || host.ownerDocument !== document ? [] : [
          row('Panel layout', h('div', { className: 'seg', role: 'group', 'aria-label': 'Panel layout' }, ...Object.entries(PANEL_MODES).map(([mode, name]) =>
            h('button', { type: 'button', textContent: name, 'aria-label': name, 'aria-pressed': String(getPrefs().panel.mode === mode), onclick: () => savePrefs({ panel: { ...getPrefs().panel, mode } }) })))),
          row('Panel size', h('div', { className: 'row', style: 'align-items:center' }, sizeText, resetSizeBtn)),
        ];
        body.replaceChildren(
          h('h3', { textContent: 'Appearance' }),
          row('Theme', h('div', { className: 'seg', role: 'group', 'aria-label': 'Theme' }, ...Object.entries(THEMES).map(([value, name]) =>
            h('button', { type: 'button', textContent: name, 'aria-label': `${name} theme`, 'aria-pressed': String(getPrefs().theme === value), onclick: () => savePrefs({ theme: value }) })))),
          ...panelRows,
          ...(companion ? [] : [h('label', { className: 'field-check' }, h('input', {
            type: 'checkbox', 'aria-label': 'Show runtime error badge', checked: getPrefs().errorBadge !== false, onchange: (e) => savePrefs({ errorBadge: e.target.checked }),
          }), 'Show runtime error badge'), h('label', { className: 'field-check' }, h('input', {
            type: 'checkbox', 'aria-label': 'Check accessibility and layout after each turn', checked: getPrefs().auditAfterTurn === true, onchange: (e) => savePrefs({ auditAfterTurn: e.target.checked }),
          }), 'Check accessibility and layout after each turn')]),
          h('h3', { textContent: 'Message box' }),
          enterPick('Send', 'send', 'newline'),
          enterPick('New line', 'newline', 'send'),
          h('h3', { textContent: 'Dictation' }),
          row('Microphone', micSelect),
          ...(canDetectMics ? [row('Available devices', h('button', { type: 'button', className: 'btn', 'data-id': 'detect-mics', textContent: 'Detect microphones…', onclick: () => mic.probe()}))] : []),
          row('Speech server', h('button', { type: 'button', className: 'btn', title: speechLabel, textContent: state.dictation?.url ? 'Configure…' : 'Set up…', onclick: () => {
            me.close();
            onOpenDictationSetup();
          } })),
          row('Cleanup model', cleanupSelect),
          ...(!modelSetting?.options?.length ? [h('p', { textContent: 'Cleanup model choices appear once the active agent reports its models.' })] : []),
          ...(() => {
            const mcp = mcpStateOrDefault();
            const user = mcp.user ?? DEFAULT_MCP;
            const effSet = new Set(mcp.effectiveTools ?? []);
            const restrictedTools = mcp.restrictedTools ?? {};
            const capLabel = (by) => (by === 'override' ? '(off by plugin options)' : '(off by project config)');
            const mcpHelp = helpTip('MCP server', [
              [h('strong', { textContent: 'Why set it up: ' }), 'Gives coding agents live access to this running, authenticated browser tab — DOM, React/Vue/Svelte source file:line, runtime errors, live screenshots, and optional interactions — without spinning up a separate headless browser.'],
              [h('strong', { textContent: 'Built-in chats: ' }), 'With Auto-attach enabled, ScreenSquire automatically attaches its live MCP server (', h('code', { textContent: 'screensquire-live' }), ') to new chat sessions.'],
              [h('strong', { textContent: 'External clients: ' }), 'Click ', h('strong', { textContent: 'Setup…' }), ' to copy Stdio or Streamable HTTP config for Claude Code, Antigravity, Cursor, or Codex. Your setting is stored in ', h('code', { textContent: '~/.config/screensquire/mcp.json' }), '; project config can only restrict access, never raise it.'],
            ]);
            const modeButtons = Object.entries(MCP_MODES).map(([mode, label]) =>
              h('button', {
                type: 'button',
                textContent: label,
                'aria-label': `MCP access: ${label}`,
                'aria-pressed': String(user.mode === mode),
                'data-id': `mcp-mode-${mode}`,
                onclick: () => {
                  closeTips();
                  post({ t: 'mcpConfig', config: { mode } });
                },
              }),
            );
            const summaryText = !mcp.enabled
              ? (mcp.restrictionSummary ? `0 tools enabled (${mcp.restrictionSummary}).` : 'MCP server is off — no tools are exposed.')
              : `${plural(effSet.size, 'tool')} enabled${mcp.restrictionSummary ? ` (${mcp.restrictionSummary})` : ''}.`;
            const renderToolGroup = (title, tier) => {
              const list = MCP_TOOLS.filter((t) => t.tier === tier);
              return [
                h('div', { className: 'mcp-tools-group', textContent: title }),
                ...list.map((tool) => {
                  const isChecked = user.mode === 'custom'
                    ? Boolean(user.tools?.[tool.id])
                    : user.mode === 'full' || (user.mode === 'read-only' && tool.tier === 'read');
                  const cappedBy = restrictedTools[tool.id];
                  const cb = h('input', {
                    type: 'checkbox',
                    'data-id': `mcp-tool-${tool.id}`,
                    'aria-label': tool.label,
                    checked: isChecked,
                    onchange: (e) => {
                      const baseTools = user.mode === 'custom'
                        ? { ...(user.tools ?? {}) }
                        : Object.fromEntries(MCP_TOOLS.map((t) => [t.id, user.mode === 'full' || (user.mode === 'read-only' && t.tier === 'read')]));
                      baseTools[tool.id] = e.target.checked;
                      post({ t: 'mcpConfig', config: { mode: 'custom', tools: baseTools } });
                    },
                  });
                  return h('label', { className: 'mcp-tool-row' },
                    cb,
                    h('span', { className: 'mcp-tool-meta' },
                      h('span', {}, tool.label, cappedBy ? ' ' : null, cappedBy ? h('span', { className: 'mcp-tool-cap', textContent: capLabel(cappedBy) }) : null),
                      h('span', { className: 'mcp-tool-desc', textContent: tool.description }),
                    ),
                  );
                }),
              ];
            };
            const toolsBox = h('div', { className: 'mcp-tools' },
              ...renderToolGroup('Read-only tools', 'read'),
              ...renderToolGroup('Interactive tools', 'write'),
            );
            const toolsSection = user.mode === 'off'
              ? null
              : user.mode === 'custom'
                ? toolsBox
                : h('details', {
                    className: 'mcp-details',
                    open: customToolsOpen,
                    ontoggle: (e) => { customToolsOpen = e.target.open; },
                  }, h('summary', { textContent: 'Customize individual tools' }), toolsBox);
            const autoAttachCap = mcp.autoAttachRestrictedBy ? ` ${capLabel(mcp.autoAttachRestrictedBy)}` : '';
            return [
              h('div', { className: 'field-head' }, h('h3', { textContent: 'MCP server' }), mcpHelp),
              mcp.damaged ? h('div', { className: 'mcp-banner bad', role: 'alert', textContent: '~/.config/screensquire/mcp.json could not be read — MCP defaulted to Off until you choose a mode.' }) : null,
              mcp.restrictionSummary ? h('div', { className: 'mcp-banner', 'data-mcp-restriction': '', textContent: mcp.restrictionSummary }) : null,
              row('Access', h('div', { className: 'seg', role: 'group', 'aria-label': 'MCP access level' }, ...modeButtons)),
              h('p', { 'data-mcp-summary': '', textContent: summaryText }),
              toolsSection,
              h('label', { className: 'field-check' },
                h('input', {
                  type: 'checkbox',
                  'data-id': 'mcp-auto-attach',
                  'aria-label': 'Auto-attach to ScreenSquire chats',
                  checked: Boolean(user.autoAttach),
                  onchange: (e) => post({ t: 'mcpConfig', config: { autoAttach: e.target.checked } }),
                }),
                'Auto-attach to ScreenSquire chats',
                autoAttachCap ? h('span', { className: 'mcp-tool-cap', textContent: autoAttachCap }) : null,
              ),
              h('p', { textContent: 'Restrictions take effect immediately; newly enabled tools appear in new chat sessions.' }),
              row('External clients', h('button', {
                type: 'button',
                className: 'btn',
                'data-id': 'mcp-setup',
                textContent: 'Setup…',
                onclick: () => {
                  me.close();
                  openMcpSetup();
                },
              })),
            ].filter(Boolean);
          })(),
          h('h3', { textContent: 'Shortcuts' }),
          ...Object.keys(ACTIONS).filter((id) => !companion || !['chat', 'pick', 'flow', 'replay', 'audit'].includes(id)).map(keyRow),
          h('p', { role: 'status', textContent: note || (getListening() ? 'Backspace turns it off. Esc cancels.' : 'Select a shortcut to change it.') }),
          h('div', { style: 'margin-top:8px' }, h('button', { type: 'button', className: 'btn', textContent: 'Reset to defaults', onclick: () => {
            setListening(null);
            note = '';
            savePrefs(DEFAULT_PREFS);
          } })),
          h('h3', { textContent: 'Diagnostics' }),
          ...diagnosticsRows(),
          row('Problem with ScreenSquire?', h('a', {
            className: 'btn', 'data-id': 'report', target: '_blank', rel: 'noreferrer', textContent: 'Report a problem',
            href: buildIssue({ environment: { screensquire: state.diagnostics?.version, node: state.diagnostics?.node, browser: describeBrowser(navigator.userAgent) } }).url,
          })),
          h('p', { textContent: 'Opens a new issue on GitHub with the versions of ScreenSquire, Node and your browser filled in. Issues are public, so leave out secrets and private details.' }),
        );
        const again = active ? `[data-id="${active}"]` : focused ? `[aria-label="${CSS.escape(focused)}"]` : null;
        if (again) body.querySelector(again)?.focus();
      },
    };
    settings = me;
    chatBox.append(el);
    post({ t: 'diagnostics' });
    mic.refresh().then(() => settings === me && me.draw());
    me.draw();
    body.querySelector('button').focus();
  }

  function openMcpSetup() {
    onBeforeOpenMcpSetup();
    mcpSheet?.close();

    let transport = 'stdio';
    let testing = false;
    let testResult = null;
    let testAbort = null;
    let testSeq = 0;

    const sheetEl = h('div', { className: 'sheet' });
    const { helpTip, closeTips } = createHelpTips(sheetEl);
    const body = h('div', { className: 'mcp-sheet-body' });
    const testBtn = h('button', { type: 'button', className: 'btn main', 'data-id': 'mcp-test', textContent: 'Test MCP server', onclick: () => runTest() });
    const backBtn = h('button', {
      type: 'button',
      className: 'btn',
      textContent: 'Back to Settings',
      onclick: () => {
        me.close();
        openSettings();
      },
    });

    const makeCopySnippet = (label, codeText, btnLabel) => {
      const pre = h('pre', { textContent: codeText });
      const msg = h('span', { className: 'preview-copy-msg', role: 'status' });
      let timer;
      const btn = h('button', {
        type: 'button',
        className: 'btn',
        textContent: btnLabel,
        onclick: async () => {
          msg.textContent = (await copyText(codeText, pre)) ? 'Copied' : 'Press Ctrl/Cmd+C';
          clearTimeout(timer);
          timer = setTimeout(() => { msg.textContent = ''; }, 1800);
        },
      });
      return h('div', { className: 'mcp-snippet' },
        h('div', { className: 'mcp-snippet-head' }, h('span', { textContent: label }), h('span', { className: 'mcp-snippet-actions' }, msg, btn)),
        pre,
      );
    };

    const runTest = async () => {
      const [token, pageId] = [getTokenValue(), getPageId()];
      if (!token) {
        testResult = { ok: false, message: 'Not connected to the ScreenSquire hub.' };
        me.draw();
        return;
      }
      testAbort?.abort();
      const seq = ++testSeq;
      const ac = (testAbort = new AbortController());
      testing = true;
      testResult = null;
      me.draw();
      try {
        const res = await fetch(new URL('api/mcp/test', BASE), {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({ ...(pageId && { pageId }) }),
          signal: ac.signal,
        });
        const data = await res.json().catch(() => null);
        if (seq !== testSeq) return;
        testResult = data ?? { ok: false, message: `Test failed (HTTP ${res.status}).` };
      } catch {
        if (seq !== testSeq) return;
        testResult = { ok: false, message: 'Could not reach the ScreenSquire hub.' };
      } finally {
        if (seq === testSeq) {
          testing = false;
          testAbort = null;
          me.draw();
          refocus(testBtn);
        }
      }
    };

    const renderTestStatus = () => {
      if (testing) return h('p', { className: 'dict-status', role: 'status', textContent: 'Testing MCP server…', style: 'color:var(--dim)' });
      if (!testResult) return null;
      const steps = testResult.steps;
      const stepLine = (name, s) => {
        if (!s) return null;
        const cls = s.ok ? 'mcp-step-ok' : 'mcp-step-bad';
        const detail = s.detail ? ` — ${s.detail}` : '';
        return h('div', { className: cls, textContent: `${s.ok ? '✓' : '✕'} ${name}${detail}` });
      };
      return h('div', { 'data-mcp-test-result': '' },
        h('p', {
          className: 'dict-status',
          role: 'status',
          textContent: testResult.message || (testResult.ok ? 'MCP server test passed.' : 'MCP server test failed.'),
          style: `color:var(${testResult.ok ? '--add' : '--bad'})`,
        }),
        steps ? h('div', { className: 'mcp-steps' },
          stepLine('Endpoint', steps.endpoint),
          stepLine('Tools', steps.tools),
          stepLine('Live page', steps.page),
        ) : null,
      );
    };

    const setupHelp = helpTip('Client configuration', [
      [h('strong', { textContent: 'Stdio (recommended): ' }), 'Runs ', h('code', { textContent: 'screensquire mcp' }), ' locally and reads your token from ', h('code', { textContent: '~/.config/screensquire/token' }), ', so no secrets ever go into ', h('code', { textContent: '.mcp.json' }), '. Use server name ', h('code', { textContent: 'screensquire' }), ' (built-in auto-attach uses ', h('code', { textContent: 'screensquire-live' }), ' to avoid collisions).'],
      [h('strong', { textContent: 'Without --url: ' }), h('code', { textContent: 'npx -y screensquire mcp' }), ' finds the running Vite, Next.js, proxy or standalone hub of the project folder it is started in.'],
      [h('strong', { textContent: 'Streamable HTTP: ' }), 'Connect directly to the endpoint URL with ', h('code', { textContent: 'Authorization: Bearer <token>' }), ' (run ', h('code', { textContent: 'screensquire token' }), ' to print it).'],
      [h('strong', { textContent: 'Self-signed HTTPS: ' }), 'Set ', h('code', { textContent: 'NODE_EXTRA_CA_CERTS=/path/to/ca.pem' }), ' in the environment before starting ScreenSquire and your MCP client/agent.'],
      [h('strong', { textContent: 'Panel-closed presence: ' }), 'When MCP is enabled, open app tabs stay reachable to external MCP clients even while the chat panel is closed.'],
    ]);

    const me = {
      close: () => {
        testAbort?.abort();
        mcpSheet = null;
        sheetEl.remove();
      },
      lost: () => {
        if (testing) {
          testing = false;
          testResult = { ok: false, message: 'Connection lost. Try again when reconnected.' };
          me.draw();
        }
      },
      draw: () => {
        const mcp = mcpStateOrDefault();
        const endpoint = mcp.endpoint ?? new URL('mcp', BASE).href;
        let remoteEndpoint = false;
        try {
          const hostName = new URL(endpoint).hostname.toLowerCase();
          remoteEndpoint = hostName !== '127.0.0.1' && hostName !== 'localhost' && !hostName.endsWith('.localhost') && hostName !== '[::1]';
        } catch {
          remoteEndpoint = false;
        }
        const stdioArgs = ['-y', 'screensquire', 'mcp', '--url', endpoint, ...(remoteEndpoint ? ['--allow-remote'] : [])];
        const stdioJson = JSON.stringify(
          {
            mcpServers: {
              screensquire: {
                command: 'npx',
                args: stdioArgs,
              },
            },
          },
          null,
          2,
        );
        const claudeCmd = `claude mcp add screensquire -- npx ${stdioArgs.join(' ')}`;
        const httpJson = JSON.stringify(
          {
            mcpServers: {
              screensquire: {
                type: 'http',
                url: endpoint,
                headers: {
                  Authorization: 'Bearer <run: screensquire token>',
                },
              },
            },
          },
          null,
          2,
        );

        testBtn.disabled = testing;
        body.replaceChildren(
          h('div', { className: 'mcp-status-row' },
            h('span', { className: `mcp-badge ${mcp.enabled ? 'on' : 'off'}`, textContent: mcp.enabled ? 'Enabled' : 'Disabled' }),
            h('span', { textContent: `${plural((mcp.effectiveTools ?? []).length, 'tool')} · ${plural(mcp.connectedPages ?? 0, 'live page')}` }),
          ),
          h('small', { style: 'color:var(--dim);overflow-wrap:anywhere', textContent: `Endpoint: ${endpoint}` }),
          h('div', { className: 'field-head' }, h('strong', { style: 'font-size:13px', textContent: 'Client configuration' }), setupHelp),
          h('div', { className: 'seg', role: 'group', 'aria-label': 'MCP transport' },
            h('button', {
              type: 'button',
              textContent: 'Stdio (recommended)',
              'aria-pressed': String(transport === 'stdio'),
              onclick: () => {
                closeTips();
                transport = 'stdio';
                me.draw();
              },
            }),
            h('button', {
              type: 'button',
              textContent: 'HTTP (Streamable)',
              'aria-pressed': String(transport === 'http'),
              onclick: () => {
                closeTips();
                transport = 'http';
                me.draw();
              },
            }),
          ),
          ...(transport === 'stdio'
            ? [
                ...(remoteEndpoint ? [h('small', { style: 'color:var(--dim)', textContent: 'Non-loopback hub address detected — --allow-remote is included for the stdio bridge.' })] : []),
                makeCopySnippet('.mcp.json (no secrets stored)', stdioJson, 'Copy JSON'),
                makeCopySnippet('Claude Code CLI', claudeCmd, 'Copy command'),
              ]
            : [
                makeCopySnippet('Streamable HTTP endpoint', endpoint, 'Copy URL'),
                makeCopySnippet('HTTP client config (run `screensquire token` for Bearer value)', httpJson, 'Copy JSON'),
              ]),
          renderTestStatus(),
        );
      },
    };

    sheetEl.append(
      h('header', {}, 'MCP server setup', button('close', 'Close', () => me.close())),
      body,
      h('div', { className: 'row', style: 'margin-top:auto' }, testBtn, backBtn),
    );
    mcpSheet = me;
    chatBox.append(sheetEl);
    me.draw();
    testBtn.focus();
  }

  return {
    openSettings, openMcpSetup,
    isSettingsOpen: () => Boolean(settings),
    drawSettings: () => settings?.draw(),
    drawMcpSheet: () => mcpSheet?.draw(),
    handlePruned: (m) => settings?.pruned(m),
    updateSize: (effective, mode, panelPrefs) => settings?.updateSize(effective, mode, panelPrefs),
    onDisconnect: () => {
      mcpSheet?.lost();
      settings?.lost();
    },
    closeAll: () => {
      settings?.close();
      mcpSheet?.close();
    },
  };
}
