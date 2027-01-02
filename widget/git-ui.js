// What a turn changed, and git: the change cards with their hunk editor and revert, the branch bar, and its sheets.
import { applyHunkEdit, extractHunkForEdit, hunkNewSideText } from './diff.js';
import { h, icon, plural } from './dom.js';
import { createVerifyBar } from './verify.js';

export function createGitUi({
  state, shadow, log, chatBox, repoBar,
  isConnected, post, button, pick, flash, renderItem,
  getVerifyEntry, syncVerifyCard,
  onVerifyAttachErrors, onVerifyAttachAudit, onVerifyCompare, onVerifyRecapture, onRunChecks, onCancelChecks, onAttachChecks,
}) {
  const diffUi = new Map(); // `${chatId}:${itemId}` -> { expanded, editors, saved, cardError, reverting }
  const pendingFileReqs = new Map(); // requestId -> { chatId, itemId, path, hunkIndex, kind }
  const HUNK_GONE = 'This hunk no longer exists.';
  let fileReqSeq = 0;
  const nextFileReqId = () => `f-${++fileReqSeq}-${Date.now()}`;
  const uiFor = (chatId, itemId) => {
    const key = `${chatId ?? ''}:${itemId}`;
    let u = diffUi.get(key);
    if (!u) {
      u = { expanded: new Set(), editors: new Map(), saved: new Map(), cardError: null, reverting: new Set() };
      diffUi.set(key, u);
    }
    return u;
  };

  // The hub's answers to reading, saving and reverting files.
  function handleFileMessage(m) {
    if (m.t === 'fileData') {
      const req = pendingFileReqs.get(m.requestId);
      pendingFileReqs.delete(m.requestId);
      if (!req) return;
      const u = uiFor(req.chatId, req.itemId);
      const item = state.chat === req.chatId ? state.items.find((x) => x.type === 'changes' && x.id === req.itemId) : null;
      const file = item?.files?.find((f) => f.path === m.path);
      if (!item || !file) return;
      const hunk = file.hunks?.[req.hunkIndex];
      if (!hunk) {
        const ed = u.editors.get(m.path);
        if (!ed) u.cardError = `${m.path}: ${HUNK_GONE}`;
        else if (!ed.saving) Object.assign(ed, { conflict: true, error: HUNK_GONE });
        rerenderChangeCard(req.itemId);
        return;
      }
      const extracted = extractHunkForEdit(m.content, hunk);
      if (!extracted.ok) {
        u.editors.delete(m.path);
        u.cardError = `${m.path}: Changed since this turn — reload or edit in your IDE.`;
        rerenderChangeCard(req.itemId);
        return;
      }
      u.cardError = null;
      u.saved.delete(m.path);
      u.editors.set(m.path, {
        hunkIndex: req.hunkIndex,
        originalHunkText: extracted.text,
        fileContent: m.content,
        fileHash: m.hash,
        draftText: extracted.text,
        loading: false,
        saving: false,
        error: null,
        conflict: false,
      });
      u.expanded.add(m.path);
      rerenderChangeCard(req.itemId, m.path);
    } else if (m.t === 'fileSaved') {
      const req = pendingFileReqs.get(m.requestId);
      pendingFileReqs.delete(m.requestId);
      const chatId = req?.chatId ?? state.chat;
      const itemId = m.itemId ?? req?.itemId;
      if (!itemId) return;
      const u = uiFor(chatId, itemId);
      u.editors.delete(m.path);
      u.cardError = null;
      u.saved.set(m.path, 'Saved');
      if (chatId === state.chat) rerenderChangeCard(itemId);
    } else if (m.t === 'revertDone') {
      const req = pendingFileReqs.get(m.requestId);
      pendingFileReqs.delete(m.requestId);
      const chatId = req?.chatId ?? state.chat;
      const itemId = m.itemId ?? req?.itemId;
      if (!itemId) return;
      const u = uiFor(chatId, itemId);
      u.reverting.delete('*');
      for (const p of m.paths ?? []) {
        u.reverting.delete(p);
        u.editors.delete(p);
        u.saved.delete(p);
      }
      u.cardError = null;
      if (chatId === state.chat) rerenderChangeCard(itemId);
    } else if (m.t === 'fileError') {
      const req = pendingFileReqs.get(m.requestId);
      pendingFileReqs.delete(m.requestId);
      const chatId = req?.chatId ?? state.chat;
      const itemId = m.itemId ?? req?.itemId;
      if (!itemId) return flash(m.text);
      const u = uiFor(chatId, itemId);
      if (req?.kind === 'revert') {
        u.reverting.delete('*');
        if (m.path) u.reverting.delete(m.path);
        else u.reverting.clear();
        u.cardError = m.text;
      } else if (m.path && u.editors.has(m.path)) {
        const ed = u.editors.get(m.path);
        ed.saving = false;
        ed.loading = false;
        ed.error = m.text;
        ed.conflict = m.code === 'conflict';
      } else {
        u.cardError = m.text;
      }
      if (chatId === state.chat) rerenderChangeCard(itemId);
    }
  }

  // What was under way when the connection went is over, and says so.
  function onDisconnect() {
    if (sheet?.go.disabled) sheet.done('The connection was lost. Check the branch and log before trying again.');
    const affected = new Set();
    for (const [reqId, req] of pendingFileReqs) {
      pendingFileReqs.delete(reqId);
      const u = diffUi.get(`${req.chatId}:${req.itemId}`);
      if (!u) continue;
      if (req.kind === 'revert') {
        u.reverting.clear();
        u.cardError = 'Connection lost. Try again when reconnected.';
      } else {
        const ed = u.editors.get(req.path);
        if (ed) {
          ed.saving = false;
          ed.loading = false;
          ed.error = 'Connection lost. Try again when reconnected.';
        } else {
          u.cardError = 'Connection lost. Try again when reconnected.';
        }
      }
      if (req.chatId === state.chat) affected.add(req.itemId);
    }
    for (const id of affected) rerenderChangeCard(id);
  }

  function replaceItemPreservingFocus(index, item, focusEditPath = null) {
    const oldEl = log.children[index];
    let savedFocus = null;
    const active = shadow.activeElement;
    if (oldEl && active?.tagName === 'TEXTAREA' && active.dataset.editPath && oldEl.contains(active)) {
      savedFocus = {
        path: active.dataset.editPath,
        start: active.selectionStart,
        end: active.selectionEnd,
        scrollTop: active.scrollTop,
      };
    }
    const verifyAction = oldEl?.contains(active) ? active.dataset.verifyAction : null;
    const nextEl = renderItem(item);
    if (oldEl) oldEl.replaceWith(nextEl);
    else log.append(nextEl);
    if (verifyAction) nextEl.querySelector(`button[data-verify-action="${verifyAction}"]:not(:disabled)`)?.focus({ preventScroll: true });
    const targetPath = focusEditPath ?? savedFocus?.path;
    if (targetPath) {
      const ta = [...nextEl.querySelectorAll('textarea[data-edit-path]')].find((el) => el.dataset.editPath === targetPath);
      if (ta) {
        ta.focus({ preventScroll: true });
        if (savedFocus && savedFocus.path === targetPath) {
          ta.setSelectionRange(savedFocus.start, savedFocus.end);
          ta.scrollTop = savedFocus.scrollTop;
        }
      }
    }
  }

  function rerenderChangeCard(itemId, focusEditPath = null) {
    const i = state.items.findIndex((x) => x.type === 'changes' && x.id === itemId);
    if (i < 0) return;
    replaceItemPreservingFocus(i, state.items[i], focusEditPath);
  }

  function syncChangeCards() {
    const off = state.busy || !isConnected();
    for (const card of log.querySelectorAll('.changes[data-item-id]')) {
      const itemId = card.dataset.itemId;
      const item = state.items.find((x) => x.type === 'changes' && x.id === itemId);
      if (!item) continue;
      const u = uiFor(state.chat, itemId);
      for (const btn of card.querySelectorAll('button[data-changes-action]')) {
        const action = btn.dataset.changesAction;
        const p = btn.dataset.path;
        if (action === 'revert-all') {
          const anyLeft = item.files.some((f) => !f.submodule && !(item.reverted ?? []).includes(f.path));
          btn.disabled = off || item.shared || item.filesTruncated || u.reverting.size > 0 || u.editors.size > 0 || !anyLeft;
        } else if (action === 'revert-file') {
          const isRev = (item.reverted ?? []).includes(p);
          btn.disabled = off || item.shared || isRev || u.reverting.has('*') || u.reverting.has(p) || u.editors.has(p);
        } else if (action === 'edit-hunk') {
          btn.disabled = off || u.reverting.has('*') || u.reverting.has(p) || u.editors.has(p);
        } else if (action === 'save-hunk') {
          const ed = u.editors.get(p);
          btn.disabled = off || !ed || ed.saving || ed.conflict;
        } else if (action === 'reload-hunk') {
          btn.disabled = off;
        }
      }
      syncVerifyCard(itemId);
    }
  }

  function requestHunkEdit(item, filePath, hunkIndex) {
    const u = uiFor(state.chat, item.id);
    const requestId = nextFileReqId();
    pendingFileReqs.set(requestId, { chatId: state.chat, itemId: item.id, path: filePath, hunkIndex, kind: 'read' });
    u.cardError = null;
    if (!post({ t: 'fileRead', requestId, itemId: item.id, path: filePath })) {
      pendingFileReqs.delete(requestId);
      u.cardError = 'Not connected to the ScreenSquire hub.';
      rerenderChangeCard(item.id);
    }
  }

  function saveHunkEdit(item, file, ed) {
    const hunk = file.hunks[ed.hunkIndex];
    if (!hunk) return;
    const spliced = applyHunkEdit(ed.fileContent, hunk, ed.draftText);
    if (!spliced.ok) {
      ed.conflict = true;
      ed.error = 'This hunk changed — copy your text or Reload/Cancel.';
      rerenderChangeCard(item.id);
      return;
    }
    const requestId = nextFileReqId();
    ed.saving = true;
    ed.error = null;
    pendingFileReqs.set(requestId, { chatId: state.chat, itemId: item.id, path: file.path, hunkIndex: ed.hunkIndex, kind: 'write' });
    if (!post({ t: 'fileWrite', requestId, itemId: item.id, path: file.path, content: spliced.content, hash: ed.fileHash })) {
      pendingFileReqs.delete(requestId);
      ed.saving = false;
      ed.error = 'Not connected to the ScreenSquire hub.';
      rerenderChangeCard(item.id);
      return;
    }
    rerenderChangeCard(item.id);
  }

  function requestRevert(item, paths) {
    const u = uiFor(state.chat, item.id);
    const requestId = nextFileReqId();
    u.cardError = null;
    if (paths) paths.forEach((p) => u.reverting.add(p));
    else u.reverting.add('*');
    pendingFileReqs.set(requestId, { chatId: state.chat, itemId: item.id, path: paths?.length === 1 ? paths[0] : undefined, kind: 'revert' });
    const msg = paths ? { t: 'revertTurn', requestId, itemId: item.id, paths } : { t: 'revertTurn', requestId, itemId: item.id };
    if (!post(msg)) {
      pendingFileReqs.delete(requestId);
      u.reverting.clear();
      u.cardError = 'Not connected to the ScreenSquire hub.';
    }
    rerenderChangeCard(item.id);
  }

  function renderHunkEditor(item, file, ed, { canReload }) {
    const off = state.busy || !isConnected();
    const cancel = () => {
      uiFor(state.chat, item.id).editors.delete(file.path);
      rerenderChangeCard(item.id);
    };
    const ta = h('textarea', {
      value: ed.draftText,
      'aria-label': `Edit ${file.path} hunk ${ed.hunkIndex + 1}`,
      oninput: () => {
        ed.draftText = ta.value;
      },
      onkeydown: (e) => {
        if ((e.metaKey || e.ctrlKey) && (e.key === 'Enter' || e.key.toLowerCase() === 's')) {
          e.preventDefault();
          if (!ed.saving && !ed.conflict) saveHunkEdit(item, file, ed);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          cancel();
        }
      },
    });
    ta.dataset.editPath = file.path;
    const saveBtn = h('button', {
      type: 'button',
      className: 'btn main',
      textContent: ed.saving ? 'Saving…' : 'Save',
      disabled: off || ed.saving || ed.conflict,
      onclick: () => saveHunkEdit(item, file, ed),
    });
    saveBtn.dataset.changesAction = 'save-hunk';
    saveBtn.dataset.path = file.path;
    const cancelBtn = h('button', { type: 'button', className: 'btn', textContent: 'Cancel', onclick: cancel });
    let reloadBtn = null;
    if (ed.conflict && canReload) {
      reloadBtn = h('button', {
        type: 'button',
        className: 'btn',
        textContent: 'Reload',
        disabled: off,
        onclick: () => requestHunkEdit(item, file.path, ed.hunkIndex),
      });
      reloadBtn.dataset.changesAction = 'reload-hunk';
      reloadBtn.dataset.path = file.path;
    }
    return h('div', { className: 'chg-edit' },
      ta,
      ed.error ? h('div', { className: 'error', role: 'alert', textContent: ed.error }) : null,
      h('div', { className: 'row' }, saveBtn, reloadBtn, cancelBtn));
  }

  function renderChanges(item) {
    const u = uiFor(state.chat, item.id);
    const off = state.busy || !isConnected();
    const revertedSet = new Set(item.reverted ?? []);
    const totalFiles = item.totalFiles ?? item.files.length;
    const totalAdd = item.totalAdditions ?? item.files.reduce((a, f) => a + (f.additions ?? 0), 0);
    const totalDel = item.totalDeletions ?? item.files.reduce((a, f) => a + (f.deletions ?? 0), 0);
    const anyRevertible = item.files.some((f) => !f.submodule && !revertedSet.has(f.path));

    const revertAllBtn = h('button', {
      type: 'button',
      className: 'btn',
      textContent: u.reverting.has('*') ? 'Reverting…' : 'Revert all',
      disabled: off || item.shared || item.filesTruncated || u.reverting.size > 0 || u.editors.size > 0 || !anyRevertible,
      onclick: () => requestRevert(item, null),
    });
    revertAllBtn.dataset.changesAction = 'revert-all';

    const fileRows = item.files.map((file) => {
      const isReverted = revertedSet.has(file.path);
      const ed = u.editors.get(file.path);
      const canEdit = !file.risky && !file.binary && !file.symlink && !file.submodule && !file.truncated && file.status !== 'D' && !isReverted;
      // Not while saving: the updated card arrives before `fileSaved`, and the user's own edit is no conflict.
      if (ed && !ed.saving) {
        const curHunk = file.hunks?.[ed.hunkIndex];
        let problem = null;
        if (!curHunk) problem = `${HUNK_GONE} Copy your text, then Cancel.`;
        else if (!canEdit) problem = 'This file can no longer be edited here. Copy your text, then Cancel.';
        else if (hunkNewSideText(curHunk) !== ed.originalHunkText) problem = 'This hunk changed — copy your text or Reload/Cancel.';
        if (problem) Object.assign(ed, { conflict: true, error: problem });
      }

      const savedLabel = u.saved.get(file.path);
      const tag = isReverted
        ? h('span', { className: 'chg-tag', textContent: 'reverted' })
        : savedLabel
          ? h('span', { className: 'chg-tag ok', textContent: savedLabel })
          : file.risky
            ? h('span', { className: 'chg-tag', textContent: 'secret' })
            : file.submodule
              ? h('span', { className: 'chg-tag', textContent: 'Submodule: not reverted' })
              : file.binary
                ? h('span', { className: 'chg-tag', textContent: 'binary' })
                : h('span', { className: 'changes-counts' },
                    file.additions ? h('span', { className: 'c-add', textContent: `+${file.additions}` }) : null,
                    file.deletions ? h('span', { className: 'c-del', textContent: `−${file.deletions}` }) : null);

      let revertFileBtn = null;
      if (!item.shared && !file.submodule && !isReverted) {
        revertFileBtn = h('button', {
          type: 'button',
          className: 'btn',
          textContent: u.reverting.has(file.path) ? 'Reverting…' : 'Revert',
          disabled: off || u.reverting.has('*') || u.reverting.has(file.path) || u.editors.has(file.path),
          onclick: (e) => {
            e.preventDefault();
            e.stopPropagation();
            requestRevert(item, [file.path]);
          },
        });
        revertFileBtn.dataset.changesAction = 'revert-file';
        revertFileBtn.dataset.path = file.path;
      }

      const bodyNodes = [];
      let editorShown = false;
      if (file.risky) bodyNodes.push(h('div', { className: 'chg-msg', textContent: 'Diff hidden because this file may contain secrets.' }));
      else if (file.submodule) bodyNodes.push(h('div', { className: 'chg-msg', textContent: 'Submodule: not reverted.' }));
      else if (file.binary) bodyNodes.push(h('div', { className: 'chg-msg', textContent: 'Binary file — diff not shown.' }));
      else if (!file.hunks?.length && !file.truncated) bodyNodes.push(h('div', { className: 'chg-msg', textContent: 'No text changes.' }));
      else {
        file.hunks.forEach((hunk, hunkIdx) => {
          const isEditingThis = ed && ed.hunkIndex === hunkIdx;
          let editBtn = null;
          if (canEdit && !isEditingThis) {
            editBtn = h('button', {
              type: 'button',
              className: 'btn',
              textContent: 'Edit',
              disabled: off || u.reverting.has('*') || u.reverting.has(file.path) || u.editors.has(file.path),
              onclick: () => requestHunkEdit(item, file.path, hunkIdx),
            });
            editBtn.dataset.changesAction = 'edit-hunk';
            editBtn.dataset.path = file.path;
          }
          const hunkHead = h('div', { className: 'chg-hunk-head' }, h('span', { textContent: hunk.header, title: hunk.header }), editBtn);

          let hunkContent;
          if (isEditingThis) {
            hunkContent = renderHunkEditor(item, file, ed, { canReload: canEdit });
            editorShown = true;
          } else {
            hunkContent = h('pre', { className: 'chg-lines' }, ...hunk.lines.map((l) =>
              h('div', {
                className: l.kind === '+' ? 'l-add' : l.kind === '-' ? 'l-del' : '',
                textContent: `${l.kind}${l.text}`,
              })));
          }
          bodyNodes.push(h('div', { className: 'chg-hunk' }, hunkHead, hunkContent));
        });
        if (file.truncated) {
          bodyNodes.push(h('div', { className: 'chg-msg', textContent: 'Diff truncated — open in your editor to view or edit the full file.' }));
        }
      }
      // Its hunk is gone, but the draft must stay visible and closable.
      if (ed && !editorShown) bodyNodes.push(renderHunkEditor(item, file, ed, { canReload: false }));

      const details = h('details', {
        className: 'chg-file',
        open: u.expanded.has(file.path),
        ontoggle: () => {
          if (details.open) u.expanded.add(file.path);
          else u.expanded.delete(file.path);
        },
      },
      h('summary', {},
        h('span', { className: 'chg-st', textContent: file.status }),
        h('span', { className: 'chg-path', textContent: file.path, title: file.path }),
        tag,
        revertFileBtn),
      h('div', { className: 'chg-body' }, ...bodyNodes));
      return details;
    });

    const v = getVerifyEntry(state.chat, item.id);
    const moreCount = item.filesTruncated ? totalFiles - item.files.length : 0;
    const card = h('div', { className: 'changes' },
      h('div', { className: 'changes-head' },
        h('strong', { textContent: `${totalFiles} ${totalFiles === 1 ? 'file' : 'files'} changed` }),
        h('span', { className: 'changes-counts' },
          totalAdd ? h('span', { className: 'c-add', textContent: `+${totalAdd}` }) : null,
          totalDel ? h('span', { className: 'c-del', textContent: `−${totalDel}` }) : null),
        revertAllBtn),
      v ? createVerifyBar(v, {
        onAttachErrors: () => onVerifyAttachErrors(item, v),
        onAttachAudit: () => onVerifyAttachAudit(item, v),
        onCompare: () => onVerifyCompare(item, v),
        onRecapture: () => onVerifyRecapture(item, v),
        onRunChecks: () => onRunChecks(item, v),
        onCancelChecks: () => onCancelChecks(item),
        onAttachChecks: () => onAttachChecks(item, v),
      }, { off, availableChecks: state.checks }) : null,
      item.shared ? h('div', { className: 'changes-note', textContent: 'Includes changes from another chat — revert disabled.' }) : null,
      u.cardError ? h('div', { className: 'changes-err', role: 'alert', textContent: u.cardError }) : null,
      ...fileRows,
      moreCount > 0 ? h('div', { className: 'changes-note', textContent: `and ${moreCount} more ${moreCount === 1 ? 'file' : 'files'} — Revert all is disabled when the list is incomplete.` }) : null);
    card.dataset.itemId = item.id;
    return card;
  }

  // ---------- git ----------
  let sheet = null; // the open branch or commit form
  function renderRepo() {
    const { repo } = state;
    repoBar.hidden = !repo;
    if (!repo) return;
    const off = state.busy || !isConnected();
    const options = repo.branches.map((b) => ({ value: b.name, name: b.usedIn ? `${b.name} (open in ${b.usedIn})` : b.name }));
    if (!repo.branches.some((b) => b.name === repo.branch)) options.unshift({ value: '', name: repo.branch ?? 'No branch' });
    options.push({ value: '+', name: 'New branch…' }); // recognised by position, since "+" is a legal branch name
    const menu = pick('Branch', options, repo.branches.some((b) => b.name === repo.branch) ? repo.branch : '', (name) => {
      if (menu.selectedIndex === options.length - 1) {
        menu.value = repo.branch ?? '';
        return newBranch();
      }
      if (post({ t: 'branch', name })) menu.disabled = true;
    }, off);
    repo.branches.forEach((b, i) => {
      if (b.usedIn) menu.options[i + options.length - 1 - repo.branches.length].disabled = true;
    });
    const n = repo.files.length;
    const canPush = Boolean(repo.remote && repo.ahead);
    const target = repo.remoteLabel ?? (repo.remote ? `${repo.remote}/${repo.branch ?? ''}` : repo.branch);
    const aheadNote = canPush && n ? ` (${plural(repo.ahead, 'commit')} ready to push)` : '';
    const commitTitle = !repo.branch ? 'No branch is checked out'
      : !repo.remote ? `Commit locally on ${repo.branch}`
        : n || !canPush ? `Commit or push to ${target}${aheadNote}` : `Push ${plural(repo.ahead, 'commit')} to ${target}`;
    const commit = h('button', { type: 'button', className: 'btn', disabled: off || !repo.branch || (!n && !canPush), title: commitTitle, onclick: openCommit },
      icon('commit'), n || !canPush ? `Commit${n ? ` (${n})` : ''}` : `Push (${repo.ahead})`);
    repoBar.replaceChildren(menu, commit);
  }

  function openSheet(title, submitText, onsubmit, ...content) {
    sheet?.close();
    const problem = h('p', { className: 'error', role: 'alert', hidden: true });
    const go = h('button', { type: 'submit', className: 'btn main', textContent: submitText });
    const form = h('form', {
      className: 'sheet',
      onsubmit: (e) => {
        e.preventDefault();
        problem.hidden = true;
        if (go.disabled) return;
        if (!onsubmit()) return me.done('Not connected to the hub.');
        go.disabled = true;
        me.step('Working…');
      },
    }, h('header', {}, title, button('close', 'Close', () => me.close())), ...content, problem, go);
    const me = {
      go,
      label: submitText,
      step: (text) => (go.textContent = text),
      close: () => {
        form.remove();
        if (sheet === me) sheet = null;
      },
      done: (error) => {
        if (!error) return me.close();
        problem.textContent = error;
        problem.hidden = false;
        go.disabled = false;
        go.textContent = me.label;
      },
    };
    sheet = me;
    chatBox.append(form);
    return me;
  }

  function newBranch() {
    const field = h('input', { type: 'text', required: true, 'aria-label': 'New branch name', placeholder: 'new-branch-name', autocomplete: 'off', spellcheck: false });
    openSheet('New branch', 'Create and switch', () => post({ t: 'branch', name: field.value.trim(), create: true }),
      h('p', { textContent: `Starts from ${state.repo.branch ?? 'the current commit'}. Uncommitted changes come along.` }), field, h('div', { style: 'flex:1' }));
    field.focus();
  }

  function openCommit() {
    const { repo } = state;
    const word = (s) => (s === '??' || s.includes('A') ? 'new' : s.includes('D') ? 'deleted' : s.includes('U') ? 'conflict' : 'changed');
    const boxes = repo.files.map((f) => h('input', { type: 'checkbox', checked: !f.risky, value: f.path, onchange: () => update() }));
    const list = h('div', { className: 'files' }, ...repo.files.map((f, i) => h('label', {}, boxes[i], f.path, h('span', { textContent: f.risky ? 'may hold secrets' : word(f.status) }))));
    const message = h('textarea', { 'aria-label': 'Commit message', placeholder: 'Message (leave empty and AI writes it)' });
    const chosen = () => boxes.filter((b) => b.checked).map((b) => b.value);
    const upstream = `${repo.remote}/${repo.branch}`;
    const pushBox = boxes.length && repo.remote ? h('input', { type: 'checkbox', checked: true, onchange: () => update() }) : null;
    const aheadNote = pushBox && repo.ahead > 0 ? h('p', { className: 'commit-note' }) : null;
    const wantsPush = () => Boolean(repo.remote && (pushBox ? pushBox.checked : true));
    const content = boxes.length
      ? [list, message,
        pushBox
          ? h('label', { className: 'field-check' }, pushBox, `Push to ${upstream}`)
          : h('p', { className: 'commit-note', textContent: 'No remote configured. Commits stay local.' }),
        ...(aheadNote ? [aheadNote] : [])]
      : [h('p', { style: 'flex:1', textContent: `Everything is committed. ${repo.ahead === 1 ? '1 commit has' : `${repo.ahead} commits have`} not been pushed to ${repo.remote} yet.` })];
    const me = openSheet(repo.remote ? `Commit to ${repo.remoteLabel ?? upstream}` : `Commit on ${repo.branch}`, '',
      () => post({ t: 'commit', paths: chosen(), message: message.value, push: wantsPush() }), ...content);
    function update() {
      const n = chosen().length;
      const filesWord = plural(n, 'file');
      const wantPush = wantsPush();
      const canPush = wantPush && repo.ahead > 0;
      if (aheadNote) {
        aheadNote.hidden = !wantPush;
        aheadNote.textContent = `${plural(repo.ahead, 'earlier commit')} ${n > 0 ? 'will also be pushed' : 'ready to push'}.`;
      }
      if (n > 0) me.label = wantPush ? `Commit ${filesWord} and push to ${upstream}` : `Commit ${filesWord} on ${repo.branch}`;
      else me.label = canPush ? `Push ${plural(repo.ahead, 'commit')} to ${upstream}` : 'Select files to commit';
      me.go.textContent = me.label;
      me.go.disabled = !n && !canPush;
    }
    update();
    (boxes.length ? message : me.go).focus();
  }

  function handleGitDone(error) {
    if (sheet) sheet.done(error);
    else if (error) {
      flash(error);
      renderRepo(); // the branch menu goes back to the real branch
    }
  }

  return {
    renderChanges, renderRepo, syncChangeCards, rerenderChangeCard, replaceItemPreservingFocus,
    openSheet, hasOpenSheet: () => Boolean(sheet), closeSheet: () => sheet?.close(),
    handleFileMessage, handleGitStep: (text) => sheet?.step(text), handleGitDone, onDisconnect,
  };
}
