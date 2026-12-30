// Dictation: the speech server's setup sheet, the microphones, recording, and what becomes of a transcript.
import { h, icon } from './dom.js';
import { createHelpTips } from './settings.js';

export function createDictationUi({
  BASE, host, shadow, main, chatBox, input, micBtn, dictBar, origBar,
  state, load, keep, isConnected, post, getTokenValue,
  button, refocus, flash, updateSendBtn, setOpen, onSettingsDraw,
}) {
  let dictationSheet = null;
  function openDictationSetup() {
    dictationSheet?.close();
    const d = state.dictation ?? { url: null, model: 'whisper-large-v3', language: 'en', cleanup: true, hasKey: false, locked: {} };
    const locked = d.locked ?? {};
    const lockNote = (src) => (src === 'project' ? 'Managed by project config' : src === 'env' ? 'Managed by environment' : src === 'override' ? 'Managed by plugin' : null);
    const currentOrigin = (() => {
      try {
        return d.url ? new URL(d.url).origin : null;
      } catch {
        return null;
      }
    })();

    const urlIn = h('input', { type: 'url', value: d.url ?? '', placeholder: 'http://127.0.0.1:8000/v1', disabled: Boolean(locked.url) });
    const modelIn = h('input', { type: 'text', value: d.model ?? 'whisper-large-v3', placeholder: 'whisper-large-v3', disabled: Boolean(locked.model) });
    const keyIn = h('input', { type: 'password', value: '', autocomplete: 'off', placeholder: d.hasKey ? 'Saved for this server (leave blank to keep)' : 'Optional API key', disabled: Boolean(locked.apiKey) });
    const clearKey = h('input', { type: 'checkbox', disabled: Boolean(locked.apiKey) });
    const langIn = h('input', { type: 'text', value: d.language ?? 'en', placeholder: 'en (blank = auto-detect)', disabled: Boolean(locked.language) });
    const cleanIn = h('input', { type: 'checkbox', checked: d.cleanup !== false, disabled: Boolean(locked.cleanup) });
    const errEl = h('p', { className: 'error', role: 'alert', hidden: true });
    const saveBtn = h('button', { type: 'submit', className: 'btn main', textContent: 'Save' });
    const statusEl = h('p', { className: 'dict-status', role: 'status', hidden: true });
    const testBtn = h('button', { type: 'button', className: 'btn', textContent: 'Test connection', onclick: () => testConnection() });

    // The typed URL and what is wrong with it, if anything.
    const readUrl = () => {
      const url = urlIn.value.trim();
      if (!url) return { error: 'Enter a speech server URL (http:// or https://).' };
      try {
        if (!['http:', 'https:'].includes(new URL(url).protocol)) throw new Error();
      } catch {
        return { error: 'Speech server URL must start with http:// or https://.' };
      }
      return { url };
    };

    let testAbort = null;
    let testSeq = 0;
    const showTest = (text, color) => {
      statusEl.textContent = text;
      statusEl.style.color = `var(${color})`;
      statusEl.hidden = false;
    };
    // An answer for values that are no longer in the form must not be shown.
    const invalidateTest = () => {
      testSeq++;
      testAbort?.abort();
      testAbort = null;
      statusEl.hidden = true;
      statusEl.textContent = '';
      testBtn.disabled = false;
    };
    const testConnection = async () => {
      invalidateTest();
      const seq = ++testSeq;
      const draft = {};
      if (!locked.url) {
        const { url, error } = readUrl();
        if (error) return showTest(error, '--bad');
        draft.url = url;
      }
      if (!getTokenValue()) return showTest('Not connected to the ScreenSquire hub.', '--bad');
      if (!locked.model) draft.model = modelIn.value.trim() || 'whisper-large-v3';
      if (!locked.apiKey) {
        if (clearKey.checked) draft.clearApiKey = true;
        else if (keyIn.value.trim()) draft.apiKey = keyIn.value.trim();
      }
      const ac = (testAbort = new AbortController());
      testBtn.disabled = true;
      showTest('Testing…', '--dim');
      let text;
      let color = '--bad';
      try {
        const res = await fetch(new URL('api/dictate/test', BASE), {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${getTokenValue()}` },
          body: JSON.stringify(draft),
          signal: ac.signal,
        });
        const data = await res.json();
        text = data.message ?? data.error ?? 'The connection test failed.';
        if (data.ok) color = data.reachableOnly || data.keyWithheld || data.modelFound === false ? '--dim' : '--add';
      } catch {
        text = 'Could not reach the ScreenSquire hub.';
      }
      if (seq !== testSeq) return;
      testAbort = null;
      testBtn.disabled = false;
      refocus(testBtn);
      showTest(text, color);
    };

    const form = h('form', {
      className: 'sheet',
      onsubmit: (e) => {
        e.preventDefault();
        errEl.hidden = true;
        if (!isConnected()) return me.fail('Not connected to the ScreenSquire hub.');
        const cfg = {};
        if (!locked.url) {
          const { url, error } = readUrl();
          if (error) return me.fail(error);
          cfg.url = url;
        }
        if (!locked.model) cfg.model = modelIn.value.trim() || 'whisper-large-v3';
        if (!locked.language) cfg.language = langIn.value.trim();
        if (!locked.cleanup) cfg.cleanup = cleanIn.checked;
        if (!locked.apiKey) {
          if (clearKey.checked) cfg.clearApiKey = true;
          else if (keyIn.value.trim()) cfg.apiKey = keyIn.value.trim();
        }
        saveBtn.disabled = true;
        post({ t: 'dictationConfig', config: cfg });
      },
    });
    const { helpTip } = createHelpTips(form);

    const field = (label, el, lock, hint, tip) => h('div', { className: 'field' },
      h('div', { className: 'field-head' }, h('label', { textContent: label }), tip ?? null),
      el,
      lock ? h('small', { textContent: lockNote(lock) }) : hint ? h('small', { textContent: hint }) : null);

    const urlHelp = helpTip('Speech server URL', [
      [h('strong', { textContent: 'Local (free & private): ' }), 'Run an OpenAI-compatible Whisper server locally, then enter ', h('code', { textContent: 'http://127.0.0.1:8000/v1' }), '.'],
      [h('strong', { textContent: 'Speaches (Docker): ' }), h('code', { textContent: 'docker run -p 8000:8000 ghcr.io/speaches-ai/speaches:latest-cpu' }), ' (use ', h('code', { textContent: 'latest-cuda' }), ' + ', h('code', { textContent: '--gpus=all' }), ' for GPU; e.g. model ', h('code', { textContent: 'Systran/faster-whisper-small' }), ').'],
      [h('strong', { textContent: 'whisper.cpp: ' }), h('code', { textContent: 'whisper-server -m model.bin --port 8000 --inference-path /v1/audio/transcriptions --convert' }), '.'],
      [h('strong', { textContent: 'Hosted: ' }), 'e.g. ', h('code', { textContent: 'https://api.openai.com/v1' }), ' or ', h('code', { textContent: 'https://api.groq.com/openai/v1' }), '. Audio is posted to ', h('code', { textContent: '<url>/audio/transcriptions' }), '.'],
    ]);

    const keyHelp = helpTip('API key', [
      [h('strong', { textContent: 'Local servers: ' }), 'Leave this blank — Speaches and ', h('code', { textContent: 'whisper.cpp' }), ' do not require an API key.'],
      [h('strong', { textContent: 'Hosted providers: ' }), 'Paste your OpenAI or Groq key (sent as ', h('code', { textContent: 'Authorization: Bearer …' }), ').'],
      [h('strong', { textContent: 'Storage: ' }), 'Saved per server origin in ', h('code', { textContent: '~/.config/screensquire/dictation.json' }), ' (mode ', h('code', { textContent: '0600' }), '), never returned to the browser, and stripped from spawned agents. Or set ', h('code', { textContent: 'SCREENSQUIRE_STT_API_KEY' }), ' in ', h('code', { textContent: '.env.local' }), '.'],
    ]);

    urlIn.oninput = () => {
      let nextOrig = null;
      try {
        nextOrig = urlIn.value.trim() ? new URL(urlIn.value.trim()).origin : null;
      } catch {
        nextOrig = null;
      }
      keyIn.placeholder = d.hasKey && nextOrig === currentOrigin ? 'Saved for this server (leave blank to keep)' : 'Optional API key';
    };
    for (const el of [urlIn, modelIn, keyIn]) el.addEventListener('input', invalidateTest);
    clearKey.addEventListener('change', invalidateTest);

    form.append(
      h('header', {}, 'Speech server setup', button('close', 'Close', () => me.close())),
      field('Speech server URL (OpenAI-compatible /v1)', urlIn, locked.url, 'Example: http://127.0.0.1:8000/v1 or https://api.openai.com/v1', urlHelp),
      field('STT model', modelIn, locked.model),
      field('API key (optional)', keyIn, locked.apiKey, 'Stored per server origin in ~/.config/screensquire/dictation.json', keyHelp),
      ...(d.hasKey && !locked.apiKey ? [h('label', { className: 'field-check' }, clearKey, 'Clear saved key for this server')] : []),
      field('Language', langIn, locked.language, 'Leave blank to auto-detect'),
      h('label', { className: 'field-check' }, cleanIn, 'Clean up transcripts with active agent'),
      ...(locked.cleanup ? [h('small', { textContent: lockNote(locked.cleanup), style: 'color:var(--dim);font-size:11.5px' })] : []),
      errEl,
      statusEl,
      h('div', { className: 'row', style: 'margin-top:auto' }, saveBtn, testBtn, h('button', { type: 'button', className: 'btn', textContent: 'Cancel', onclick: () => me.close() })),
    );

    const me = {
      close: () => {
        invalidateTest();
        dictationSheet = null;
        form.remove();
      },
      saved: () => {
        me.close();
        micBtn.focus();
      },
      fail: (msg) => {
        saveBtn.disabled = false;
        errEl.textContent = msg;
        errEl.hidden = false;
      },
      lost: () => saveBtn.disabled && me.fail('The connection was lost. Try again when reconnected.'),
    };
    dictationSheet = me;
    chatBox.append(form);
    (locked.url ? modelIn : urlIn).focus();
  }

  let selectedMicId = load(localStorage, 'micId') ?? '';
  let micDevices = []; // [{ id, label }]
  let micPermGranted = false;
  let micMenu = null;

  function setSelectedMic(id) {
    selectedMicId = id || '';
    keep(localStorage, 'micId', selectedMicId || null);
    onSettingsDraw();
  }

  async function refreshMicDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) {
      micDevices = [];
      micPermGranted = false;
      return { supported: false, granted: false, devices: [] };
    }
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      const inputs = all.filter((d) => d.kind === 'audioinput');
      const granted = inputs.some((d) => Boolean(d.label));
      const seen = new Set();
      const devices = [];
      for (const d of inputs) {
        if (!d.deviceId || d.deviceId === 'default' || seen.has(d.deviceId)) continue;
        seen.add(d.deviceId);
        devices.push({ id: d.deviceId, label: d.label || `Microphone ${devices.length + 1}` });
      }
      micDevices = devices;
      micPermGranted = granted;
      return { supported: true, granted, devices };
    } catch {
      return { supported: true, granted: false, devices: micDevices };
    }
  }

  async function probeMicPermission() {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      flash('Microphone access requires HTTPS or localhost.');
      return false;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
      await refreshMicDevices();
      onSettingsDraw();
      return true;
    } catch (err) {
      const name = err?.name;
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        flash('Microphone access was denied or blocked by browser or page Permissions-Policy.');
      } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        flash('No microphone was found on this device.');
      } else {
        flash(err?.message || 'Could not access the microphone.');
      }
      return false;
    }
  }

  navigator.mediaDevices?.addEventListener?.('devicechange', () => {
    refreshMicDevices().then(() => {
      onSettingsDraw();
      micMenu?.draw();
    });
  });

  function openMicMenu() {
    if (micMenu) return micMenu.close();
    const el = h('div', {
      className: 'mic-menu',
      role: 'menu',
      'aria-label': 'Choose microphone',
      onkeydown: (e) => {
        const items = [...el.querySelectorAll('button')];
        const idx = items.indexOf(shadow.activeElement);
        if (e.key === 'Escape') {
          e.preventDefault();
          me.close();
          micBtn.focus();
        } else if (e.key === 'Tab') {
          me.close();
        } else if (e.key === 'ArrowDown' && items.length) {
          e.preventDefault();
          items[(idx + 1 + items.length) % items.length].focus();
        } else if (e.key === 'ArrowUp' && items.length) {
          e.preventDefault();
          items[(idx - 1 + items.length) % items.length].focus();
        } else if (e.key === 'Home' && items.length) {
          e.preventDefault();
          items[0].focus();
        } else if (e.key === 'End' && items.length) {
          e.preventDefault();
          items[items.length - 1].focus();
        }
      },
    });
    const onDocDown = (e) => {
      const path = e.composedPath?.() ?? [];
      if (!path.includes(el) && !path.includes(micBtn)) me.close();
    };
    const owner = host.ownerDocument;
    owner.addEventListener('pointerdown', onDocDown, true);
    const draw = () => {
      const options = [{ id: '', label: 'System default' }, ...micDevices];
      if (selectedMicId && !options.some((o) => o.id === selectedMicId)) {
        options.push({ id: selectedMicId, label: 'Saved microphone (unavailable)' });
      }
      const rows = options.map((opt) => {
        const chosen = opt.id === selectedMicId;
        return h('button', {
          type: 'button',
          role: 'menuitemradio',
          'aria-checked': String(chosen),
          onclick: () => {
            setSelectedMic(opt.id);
            me.close();
            micBtn.focus();
          },
        },
        h('span', { className: 'mm-chk', 'aria-hidden': 'true' }, chosen ? icon('check') : null),
        h('span', { className: 'mm-lbl', textContent: opt.label, title: opt.label }));
      });
      const extra = [];
      if (!micPermGranted && window.isSecureContext && navigator.mediaDevices?.getUserMedia) {
        extra.push(
          h('div', { className: 'mic-menu-sep', role: 'separator' }),
          h('button', {
            type: 'button',
            role: 'menuitem',
            className: 'mm-act',
            onclick: async () => {
              const ok = await probeMicPermission();
              if (ok && micMenu === me) {
                draw();
                el.querySelector('button')?.focus();
              }
            },
          }, h('span', { className: 'mm-lbl', textContent: 'Allow access to list mics…' })),
        );
      }
      el.replaceChildren(h('div', { className: 'mic-menu-head', textContent: 'Microphone' }), ...rows, ...extra);
    };
    const me = {
      draw,
      close: () => {
        owner.removeEventListener('pointerdown', onDocDown, true);
        el.remove();
        if (micMenu === me) micMenu = null;
      },
    };
    micMenu = me;
    draw();
    chatBox.append(el);
    el.querySelector('[aria-checked="true"]')?.focus() ?? el.querySelector('button')?.focus();
    refreshMicDevices().then(() => {
      if (micMenu !== me) return;
      const focused = el.contains(shadow.activeElement);
      draw();
      if (focused) (el.querySelector('[aria-checked="true"]') ?? el.querySelector('button'))?.focus();
    });
  }

  let dictState = 'idle'; // 'idle' | 'requesting' | 'recording' | 'transcribing' | 'cleaning'
  let dictationSeq = 0;
  let dictStream = null;
  let dictRecorder = null;
  let dictChunks = [];
  let dictTimer = 0;
  let dictTick = 0;
  let dictStartAt = 0;
  let dictAbort = null;
  let dictRaw = '';
  let dictOriginChat = null;
  let lastInsertion = null;
  let dictAudioCtx = null;
  let dictMeterRaf = 0;
  let dictMeterEl = null;
  let dictMeterBars = null;
  let dictStatusEl = null;
  let dictTimeEl = null;
  let dictHeardVoice = false;

  function formatDuration(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  function stopAudioMeter() {
    if (dictMeterRaf) {
      cancelAnimationFrame(dictMeterRaf);
      dictMeterRaf = 0;
    }
    if (dictAudioCtx) {
      try {
        dictAudioCtx.close().catch(() => {});
      } catch {
        // ignore
      }
      dictAudioCtx = null;
    }
    dictMeterEl = null;
    dictMeterBars = null;
    dictStatusEl = null;
    dictTimeEl = null;
    dictHeardVoice = false;
  }

  function startAudioMeter(stream) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx || !dictMeterBars) return;
    let ctx;
    try {
      ctx = new AudioCtx();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.65;
      src.connect(analyser);
      dictAudioCtx = ctx;
      const timeData = new Uint8Array(analyser.fftSize);
      const freqData = new Uint8Array(analyser.frequencyBinCount);
      const bands = [[2, 5], [5, 9], [9, 15], [15, 24], [24, 36]];
      const step = () => {
        if (dictAudioCtx !== ctx || dictState !== 'recording' || !dictMeterBars) return;
        analyser.getByteTimeDomainData(timeData);
        analyser.getByteFrequencyData(freqData);
        let sum = 0;
        for (let i = 0; i < timeData.length; i++) {
          const v = (timeData[i] - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / timeData.length);
        const active = rms > 0.018;
        if (active && !dictHeardVoice) {
          dictHeardVoice = true;
          if (dictStatusEl) dictStatusEl.textContent = 'Listening…';
        }
        dictMeterEl?.classList.toggle('active', active);
        const weights = [0.65, 0.88, 1, 0.86, 0.62];
        for (let i = 0; i < bands.length; i++) {
          const [lo, hi] = bands[i];
          let bandSum = 0;
          for (let b = lo; b < hi; b++) bandSum += freqData[b];
          const bandNorm = bandSum / ((hi - lo) * 255);
          const energy = Math.min(1, Math.max(rms * 2.4 * weights[i], bandNorm * 1.35));
          dictMeterBars[i].style.height = `${Math.round(3 + energy * 13)}px`;
        }
        dictMeterRaf = requestAnimationFrame(step);
      };
      dictMeterRaf = requestAnimationFrame(step);
    } catch {
      if (ctx) ctx.close().catch(() => {});
    }
  }

  function clearLastInsertion() {
    lastInsertion = null;
    origBar.hidden = true;
    origBar.replaceChildren();
  }

  function checkLastInsertion() {
    if (!lastInsertion) return;
    if (input.value.slice(lastInsertion.start, lastInsertion.end) !== lastInsertion.inserted) {
      clearLastInsertion();
    }
  }

  function insertTextAtRange(text, start, end) {
    input.focus();
    input.setSelectionRange(start, end);
    if (!input.ownerDocument.execCommand('insertText', false, text)) {
      input.setRangeText(text, start, end, 'end');
    }
    updateSendBtn();
  }

  function showUseOriginalPill(info) {
    lastInsertion = info;
    origBar.hidden = false;
    origBar.replaceChildren(
      h('span', { className: 'dict-label', textContent: 'Transcript cleaned up.' }),
      h('button', {
        type: 'button',
        className: 'btn',
        textContent: 'Use original',
        onclick: () => {
          if (!lastInsertion || state.chat !== lastInsertion.chatId) return clearLastInsertion();
          if (input.value.slice(lastInsertion.start, lastInsertion.end) !== lastInsertion.inserted) return clearLastInsertion();
          const { start, end, raw } = lastInsertion;
          clearLastInsertion();
          insertTextAtRange(raw, start, end);
        },
      }),
      button('close', 'Dismiss', clearLastInsertion),
    );
  }

  function updateDictClock() {
    if (dictState !== 'recording' || !dictTimeEl) return;
    const elapsed = Date.now() - dictStartAt;
    dictTimeEl.textContent = formatDuration(elapsed);
    if (dictStatusEl && dictAudioCtx && !dictHeardVoice && elapsed >= 3000) {
      dictStatusEl.textContent = 'No audio detected…';
    }
  }

  function renderDictBar() {
    const recOn = dictState === 'recording';
    const wasOn = micBtn.classList.contains('on');
    micBtn.classList.toggle('on', recOn);
    micBtn.setAttribute('aria-pressed', String(recOn));
    micBtn.setAttribute('aria-label', recOn ? 'Stop dictation' : 'Dictate with your voice');
    if (wasOn !== recOn) micBtn.replaceChildren(icon(recOn ? 'stop' : 'mic'));
    if (dictState === 'idle') {
      dictBar.hidden = true;
      dictBar.replaceChildren();
      dictMeterEl = dictMeterBars = dictStatusEl = dictTimeEl = null;
      return;
    }
    dictBar.hidden = false;
    if (recOn) {
      if (dictTimeEl?.isConnected) return updateDictClock();
      const bars = Array.from({ length: 5 }, () => h('i'));
      dictMeterBars = bars;
      dictMeterEl = h('span', { className: 'mic-meter', 'aria-hidden': 'true' }, ...bars);
      dictStatusEl = h('span', { textContent: 'Listening…' });
      dictTimeEl = h('span', { className: 'dict-time', textContent: formatDuration(Date.now() - dictStartAt) });
      dictBar.setAttribute('role', 'status');
      dictBar.replaceChildren(
        dictMeterEl,
        h('span', { className: 'dict-label' }, dictStatusEl, dictTimeEl),
        h('button', { type: 'button', className: 'btn', textContent: 'Cancel', onclick: cancelDictation }),
      );
      return;
    }
    dictMeterEl = dictMeterBars = dictStatusEl = dictTimeEl = null;
    const label = dictState === 'requesting'
      ? 'Waiting for microphone…'
      : dictState === 'transcribing'
        ? 'Transcribing…'
        : 'Cleaning up…';
    const rawBtn = dictState === 'cleaning'
      ? h('button', {
          type: 'button',
          className: 'btn',
          textContent: 'Use raw text',
          onclick: () => {
            const seq = dictationSeq;
            const raw = dictRaw;
            const originChatId = dictOriginChat;
            const ac = dictAbort;
            finishDictation(seq, raw, { raw, cleaned: false, originChatId });
            ac?.abort();
          },
        })
      : null;
    dictBar.replaceChildren(
      h('span', { className: 'dict-label', textContent: label }),
      ...(rawBtn ? [rawBtn] : []),
      h('button', { type: 'button', className: 'btn', textContent: 'Cancel', onclick: cancelDictation }),
    );
  }

  function stopDictMedia() {
    clearTimeout(dictTimer);
    clearInterval(dictTick);
    dictTimer = dictTick = 0;
    stopAudioMeter();
    if (dictRecorder) {
      dictRecorder.ondataavailable = null;
      dictRecorder.onstop = null;
      dictRecorder.onerror = null;
      if (dictRecorder.state !== 'inactive') {
        try {
          dictRecorder.stop();
        } catch {
          // ignore
        }
      }
      dictRecorder = null;
    }
    if (dictStream) {
      dictStream.getTracks().forEach((t) => t.stop());
      dictStream = null;
    }
  }

  function cancelDictation() {
    dictationSeq++;
    const ac = dictAbort;
    dictAbort = null;
    dictRaw = '';
    dictOriginChat = null;
    dictChunks = [];
    stopDictMedia();
    ac?.abort();
    dictState = 'idle';
    renderDictBar();
  }

  function finishDictation(seq, text, { raw = text, cleaned = false, notice = null, originChatId = state.chat } = {}) {
    if (seq !== dictationSeq) return;
    dictationSeq++;
    dictAbort = null;
    dictRaw = '';
    dictOriginChat = null;
    dictChunks = [];
    stopDictMedia();
    dictState = 'idle';
    renderDictBar();
    if (state.chat !== originChatId) return;
    const trimmed = String(text ?? '').trim();
    const trimmedRaw = String(raw ?? '').trim();
    if (!trimmed) {
      if (notice) flash(notice);
      return;
    }
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? input.value.length;
    const needBefore = start > 0 && !/\s/.test(input.value[start - 1]);
    const needAfter = end < input.value.length && !/\s/.test(input.value[end]);
    const toInsert = `${needBefore ? ' ' : ''}${trimmed}${needAfter ? ' ' : ''}`;
    const rawToInsert = `${needBefore ? ' ' : ''}${trimmedRaw}${needAfter ? ' ' : ''}`;
    clearLastInsertion();
    insertTextAtRange(toInsert, start, end);
    if (notice) flash(notice);
    if (cleaned && trimmed !== trimmedRaw) {
      showUseOriginalPill({ start, end: start + toInsert.length, inserted: toInsert, raw: rawToInsert, chatId: originChatId });
    }
  }

  function pickAudioMime() {
    if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return '';
    for (const m of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg']) {
      if (MediaRecorder.isTypeSupported(m)) return m;
    }
    return '';
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const str = String(reader.result ?? '');
        const comma = str.indexOf(',');
        resolve(comma >= 0 ? str.slice(comma + 1) : str);
      };
      reader.onerror = () => reject(new Error('Could not read recorded audio.'));
      reader.readAsDataURL(blob);
    });
  }

  async function toggleDictation({ fromShortcut = false } = {}) {
    if (fromShortcut && main.hidden) setOpen(true);
    if (dictState === 'recording') {
      if (dictRecorder && dictRecorder.state !== 'inactive') dictRecorder.stop();
      return;
    }
    if (dictState !== 'idle') return;
    if (!isConnected()) return flash('Not connected to the ScreenSquire hub.');
    if (!state.dictation?.url) return openDictationSetup();

    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      return flash('Microphone access requires HTTPS or localhost.');
    }
    if (typeof MediaRecorder === 'undefined') {
      return flash('This browser does not support audio recording.');
    }

    const seq = ++dictationSeq;
    dictOriginChat = state.chat;
    dictState = 'requesting';
    clearLastInsertion();
    renderDictBar();

    let stream;
    let usedFallbackMic = false;
    try {
      const audioConstraint = selectedMicId ? { deviceId: { exact: selectedMicId } } : true;
      stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraint });
    } catch (err) {
      if (selectedMicId && (err?.name === 'OverconstrainedError' || err?.name === 'NotFoundError')) {
        try {
          stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          usedFallbackMic = true;
        } catch (fallbackErr) {
          err = fallbackErr;
        }
      }
      if (!stream) {
        if (seq !== dictationSeq) return;
        dictState = 'idle';
        renderDictBar();
        const name = err?.name;
        if (name === 'NotAllowedError' || name === 'SecurityError') {
          return flash('Microphone access was denied or blocked by browser or page Permissions-Policy.');
        }
        if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
          return flash('No microphone was found on this device.');
        }
        if (name === 'NotReadableError' || name === 'AbortError') {
          return flash('Could not start the microphone. Another app may be using it.');
        }
        return flash(err?.message || 'Could not access the microphone.');
      }
    }

    if (seq !== dictationSeq) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    refreshMicDevices();
    if (usedFallbackMic) flash('Selected microphone unavailable — using system default.');

    dictStream = stream;
    dictChunks = [];
    const mime = pickAudioMime();
    let recorder;
    try {
      recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    } catch (err) {
      stream.getTracks().forEach((t) => t.stop());
      dictStream = null;
      dictState = 'idle';
      renderDictBar();
      return flash(err?.message || 'Could not start audio recording.');
    }

    dictRecorder = recorder;
    dictStartAt = Date.now();
    dictState = 'recording';
    renderDictBar();
    startAudioMeter(stream);
    dictTick = setInterval(updateDictClock, 1000);
    dictTimer = setTimeout(() => {
      if (seq === dictationSeq && dictRecorder && dictRecorder.state !== 'inactive') dictRecorder.stop();
    }, 180_000);

    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) dictChunks.push(e.data);
    };
    recorder.onerror = () => {
      if (seq !== dictationSeq) return;
      cancelDictation();
      flash('Recording failed. Try again.');
    };
    recorder.onstop = async () => {
      const chunks = dictChunks.slice();
      const mimeType = recorder.mimeType || mime || 'audio/webm';
      const originChatId = dictOriginChat;
      stopDictMedia();
      if (seq !== dictationSeq) return;

      const blob = new Blob(chunks, { type: mimeType });
      if (!blob.size) {
        dictState = 'idle';
        renderDictBar();
        return flash('No audio was recorded. Try speaking again.');
      }

      const selStart = input.selectionStart ?? input.value.length;
      const selEnd = input.selectionEnd ?? input.value.length;
      const before = input.value.slice(Math.max(0, selStart - 1500), selStart);
      const after = input.value.slice(selEnd, selEnd + 1500);

      dictState = 'transcribing';
      renderDictBar();

      let audioBase64;
      try {
        audioBase64 = await blobToBase64(blob);
      } catch (err) {
        if (seq !== dictationSeq) return;
        dictState = 'idle';
        renderDictBar();
        return flash(err.message);
      }
      if (seq !== dictationSeq) return;

      const ac1 = new AbortController();
      dictAbort = ac1;
      let raw = '';
      try {
        const res = await fetch(new URL('api/dictate', BASE), {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${getTokenValue()}` },
          body: JSON.stringify({ audioBase64, mimeType }),
          signal: ac1.signal,
        });
        const data = await res.json().catch(() => ({}));
        if (seq !== dictationSeq) return;
        if (!res.ok) {
          dictAbort = null;
          dictState = 'idle';
          renderDictBar();
          if (data.code === 'not_configured') return openDictationSetup();
          return flash(data.error || `Transcription failed (${res.status}).`);
        }
        raw = String(data.raw ?? '').trim();
      } catch (err) {
        if (seq !== dictationSeq) return;
        dictAbort = null;
        dictState = 'idle';
        renderDictBar();
        return flash(err?.message || 'Transcription failed.');
      }

      if (!raw) {
        return finishDictation(seq, '', { notice: 'No speech was detected in the recording.', originChatId });
      }
      if (state.dictation?.cleanup === false) {
        return finishDictation(seq, raw, { raw, cleaned: false, originChatId });
      }

      dictRaw = raw;
      dictState = 'cleaning';
      renderDictBar();
      const ac2 = new AbortController();
      dictAbort = ac2;
      try {
        const res = await fetch(new URL('api/dictate/clean', BASE), {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${getTokenValue()}` },
          body: JSON.stringify({ raw, before, after, chatId: originChatId }),
          signal: ac2.signal,
        });
        if (seq !== dictationSeq) return;
        if (!res.ok) {
          return finishDictation(seq, raw, { raw, cleaned: false, notice: 'Used raw transcript (cleanup unavailable).', originChatId });
        }
        const data = await res.json().catch(() => null);
        if (seq !== dictationSeq) return;
        if (!data || typeof data.text !== 'string') {
          return finishDictation(seq, raw, { raw, cleaned: false, notice: 'Used raw transcript (cleanup unavailable).', originChatId });
        }
        const notice = !data.cleaned && data.cleanupError ? `Used raw transcript (${data.cleanupError})` : null;
        return finishDictation(seq, data.text, { raw, cleaned: Boolean(data.cleaned), notice, originChatId });
      } catch {
        if (seq !== dictationSeq) return;
        return finishDictation(seq, raw, { raw, cleaned: false, notice: 'Used raw transcript (cleanup unavailable).', originChatId });
      }
    };
    recorder.start();
  }

  return {
    openDictationSetup, closeSetup: () => dictationSheet?.close(),
    openMicMenu, closeMenus: () => micMenu?.close(),
    toggleDictation, cancelDictation, clearLastInsertion, checkLastInsertion,
    handleConfigSaved: () => dictationSheet?.saved(),
    handleConfigError: (err) => dictationSheet?.fail(err),
    onDisconnect: () => dictationSheet?.lost(),
    mic: {
      getState: () => ({ devices: micDevices, selectedId: selectedMicId, permGranted: micPermGranted }),
      select: setSelectedMic,
      refresh: refreshMicDevices,
      probe: probeMicPermission,
    },
  };
}
