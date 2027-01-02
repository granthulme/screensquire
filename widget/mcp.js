// Browser-side live-page MCP tool executor. Pure DOM operations, no innerHTML, no hardcoded colors.
import { describeFindings, runAudit, SEVERITIES, toAuditContext } from './audit.js';
import { crop, fit, grab } from './capture.js';
import {
  collect,
  componentNames,
  composedParent,
  extractElementSource,
  getProblems,
  inspectElement,
  isSensitiveControl,
  latestProblemId,
  selector,
  verifyElementPath,
  waitForPendingInspections,
  withAgentAction,
} from './context.js';
import { deepElementAt } from './picker.js';
import { isMcpToolEnabled } from './prefs.js';
import { redactText } from './redact.js';
import { resolveElementPath, restoreScrollPositions, snapshotScrollPositions } from './verify.js';

const MAX_WALK_NODES = 2000;
const MAX_IMAGE_CHARS = 1_500_000;
const TEXT_INPUT_TYPES = new Set([
  '',
  'text',
  'search',
  'url',
  'tel',
  'email',
  'password',
  'number',
  'date',
  'datetime-local',
  'month',
  'time',
  'week',
]);

// Tells this document from the one before and after it. Not randomUUID(), which plain HTTP does not have.
const DOC_ID = [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, '0')).join('');
const RETRY_MS = 75;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function pageInfo(pageId) {
  return {
    pageId,
    url: redactText(location.href),
    title: document.title,
    visible: document.visibilityState === 'visible',
    visibilityState: document.visibilityState,
  };
}

export function checkSameOriginUrl(rawUrl, baseHref = location.href, hubBaseHref = null) {
  let base;
  let parsed;
  try {
    base = new URL(baseHref);
    parsed = new URL(rawUrl, base);
  } catch {
    return { ok: false, error: `Invalid URL "${rawUrl}".` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `Refused non-http(s) URL scheme "${parsed.protocol}".` };
  }
  if (parsed.origin !== base.origin) {
    return { ok: false, error: `Refused cross-origin navigation to ${parsed.origin} (current origin is ${base.origin}).` };
  }
  if (hubBaseHref) {
    try {
      const hub = new URL(hubBaseHref, base);
      const hubPath = hub.pathname.replace(/\/+$/, '');
      if (hub.origin === parsed.origin && hubPath && (parsed.pathname === hubPath || parsed.pathname.startsWith(`${hubPath}/`))) {
        return { ok: false, error: 'Cannot navigate to ScreenSquire internal routes.' };
      }
    } catch {
      // ignore invalid hubBaseHref
    }
  }
  return { ok: true, url: parsed.href };
}

function isInWidget(el) {
  for (let n = el; n; ) {
    if (n instanceof Element && (n.dataset?.screensquire !== undefined || n.matches?.('[data-screensquire]'))) return true;
    const root = n.getRootNode?.();
    n = n.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
  }
  return false;
}

function isElementVisible(el) {
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height) return false;
  if (typeof el.checkVisibility === 'function') {
    return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  }
  const style = getComputedStyle(el);
  return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0;
}

function briefLabel(el) {
  const text = el.matches?.('input, textarea, select')
    ? el.getAttribute('aria-label') ?? el.name ?? ''
    : el.getAttribute('aria-label') ?? el.getAttribute('alt') ?? el.innerText ?? el.textContent ?? '';
  return redactText(String(text).trim().replace(/\s+/g, ' ')).slice(0, 120);
}

function briefCandidate(el) {
  return {
    selector: redactText(selector(el)).slice(0, 240),
    selectorSteps: verifyElementPath(el).selectorSteps,
    tag: el.tagName.toLowerCase(),
    text: briefLabel(el),
  };
}

export function walkAppElements(root = document.body, maxNodes = MAX_WALK_NODES) {
  const nodes = [];
  if (!root) return { nodes, scanLimited: false };
  const stack = [...root.children].reverse();
  let scanLimited = false;
  while (stack.length) {
    const el = stack.pop();
    if (!(el instanceof Element)) continue;
    if (el.dataset?.screensquire !== undefined) continue;
    nodes.push(el);
    if (nodes.length >= maxNodes) {
      scanLimited = stack.length > 0 || el.children.length > 0 || Boolean(el.shadowRoot?.children.length);
      break;
    }
    if (el.localName === 'svg') continue;
    if (el.shadowRoot) {
      for (let i = el.shadowRoot.children.length - 1; i >= 0; i--) stack.push(el.shadowRoot.children[i]);
    }
    for (let i = el.children.length - 1; i >= 0; i--) stack.push(el.children[i]);
  }
  return { nodes, scanLimited };
}

// `isMissing` is set when the element may still come, which is never so for one of ScreenSquire's own.
function findAppElement({ selector: sel, selectorSteps, x, y }, { requireUnique = false } = {}) {
  if (Array.isArray(selectorSteps)) {
    const { el, reason } = resolveElementPath(selectorSteps);
    if (!el || isInWidget(el)) {
      const isOwn = reason === 'not-found' && Boolean(document.querySelector(selectorSteps[0])?.closest('[data-screensquire]'));
      return { error: `No app element matched selectorSteps (${reason ?? 'not-found'}).`, isMissing: reason === 'not-found' && !isOwn };
    }
    return { el, matchCount: 1 };
  }
  if (typeof sel === 'string') {
    let all;
    try {
      all = [...document.querySelectorAll(sel)];
    } catch (err) {
      return { error: `Invalid CSS selector "${sel}": ${err.message}` };
    }
    const list = all.filter((n) => !isInWidget(n));
    if (!list.length) return { error: `No app element matches "${sel}".`, isMissing: !all.length };
    if (requireUnique && list.length > 1) {
      return {
        error: `Selector "${sel}" matched ${list.length} elements; pass selectorSteps from inspect_element/query_elements to target one unambiguously.`,
        matchCount: list.length,
        candidates: list.slice(0, 5).map(briefCandidate),
      };
    }
    return { el: list[0], matchCount: list.length };
  }
  if (typeof x === 'number' && typeof y === 'number') {
    const el = deepElementAt(x, y);
    if (!el || isInWidget(el)) return { error: `No app element found at (${x}, ${y}).` };
    return { el, matchCount: 1 };
  }
  return { error: 'Provide selector, selectorSteps, or coordinates (x, y).' };
}

function isDisabledTarget(el) {
  return el.disabled === true || el.getAttribute?.('aria-disabled') === 'true' || Boolean(el.matches?.(':disabled'));
}

function isSubmitButton(el) {
  if (!(el instanceof Element)) return false;
  const tag = el.tagName.toLowerCase();
  if (tag === 'button') return el.type === 'submit';
  if (tag === 'input') {
    const t = (el.getAttribute('type') ?? '').toLowerCase();
    return t === 'submit' || t === 'image';
  }
  return false;
}

function isTextLikeInput(el) {
  if (!(el instanceof HTMLInputElement)) return false;
  const rawType = (el.getAttribute('type') ?? '').toLowerCase();
  return TEXT_INPUT_TYPES.has(rawType);
}

// HTML default-button rule: first submit button associated with `form` in tree order, even if disabled.
function findDefaultSubmitButton(form) {
  if (!form) return null;
  const associated = new Set([...form.elements]);
  const root = form.getRootNode?.() ?? document;
  for (const img of root.querySelectorAll?.('input[type="image" i]') ?? []) {
    if (img.form === form) associated.add(img);
  }
  const ordered = [...associated].sort((a, b) => {
    if (a === b) return 0;
    const pos = a.compareDocumentPosition(b);
    return pos & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
  });
  return ordered.find(isSubmitButton) ?? null;
}

const LINKS = 'a[href], area[href]';
const INTERACTIVE = 'a[href], button, input:not([type="hidden" i]), select, textarea';

// Everything activating `el` could trigger: enclosing links and buttons, plus the control of an enclosing <label>.
// `targets` can navigate or submit; `controls` must not be disabled.
function activationTargets(el) {
  const targets = new Set();
  const controls = new Set();
  if (el.localName === 'form') targets.add(el);
  const visited = new Set([el]);
  // Iterating a Set also reaches the label controls added on the way; each start is walked only once.
  for (const from of visited) {
    let crossedInteractive = false;
    for (let n = from; n; n = composedParent(n)) {
      if (n instanceof HTMLLabelElement && n.control && !crossedInteractive) {
        controls.add(n.control);
        visited.add(n.control);
      }
      const activates = n.matches(LINKS) || isSubmitButton(n);
      if (activates) targets.add(n);
      if (activates || n.localName === 'button') controls.add(n);
      if (n.matches(INTERACTIVE)) crossedInteractive = true;
    }
  }
  return { targets, controls };
}

function checkLinkTarget(link, hubBaseHref) {
  if ((link.getAttribute('target') ?? '').trim().toLowerCase() === '_blank') {
    return { ok: false, error: 'Refused activating link with target="_blank".' };
  }
  return checkSameOriginUrl(link.getAttribute('href'), location.href, hubBaseHref);
}

// `el` is a submit button, or a <form> submitted without one.
function checkFormTarget(el, hubBaseHref) {
  const form = el.localName === 'form' ? el : el.form;
  const target = (el.getAttribute('formtarget') ?? form?.getAttribute('target') ?? '').trim().toLowerCase();
  if (target === '_blank') {
    return { ok: false, error: 'Refused submitting form with target="_blank".' };
  }
  const action = el.getAttribute('formaction') ?? form?.getAttribute('action');
  return action ? checkSameOriginUrl(action, location.href, hubBaseHref) : { ok: true };
}

function checkNavigationTarget(el, hubBaseHref) {
  for (const target of activationTargets(el).targets) {
    const checked = target.matches(LINKS) ? checkLinkTarget(target, hubBaseHref) : checkFormTarget(target, hubBaseHref);
    if (!checked.ok) return checked;
  }
  return { ok: true };
}

function encodeMcpCanvas(canvas, maxWidth = 1440) {
  const scaled = fit(canvas, Math.min(1920, maxWidth));
  let image = scaled.toDataURL('image/png');
  if (image.length <= MAX_IMAGE_CHARS) return { image, width: scaled.width, height: scaled.height };
  image = scaled.toDataURL('image/jpeg', 0.85);
  if (image.length <= MAX_IMAGE_CHARS) return { image, width: scaled.width, height: scaled.height };
  const smaller = fit(canvas, Math.min(1280, maxWidth));
  return { image: smaller.toDataURL('image/jpeg', 0.72), width: smaller.width, height: smaller.height };
}

function setNativeControlValue(el, nextValue) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, 'value');
  if (desc?.set) desc.set.call(el, nextValue);
  else el.value = nextValue;
}

function describeActive() {
  const active = document.activeElement;
  if (!active || active === document.body || isInWidget(active)) return null;
  return redactText(selector(active)).slice(0, 240);
}

// The element an action is for, ready to be used. An error with `canWait` may be gone in a moment: the element is not there
// yet, or still disabled.
function findActionTarget(args) {
  const fail = (message, canWait = false) => {
    throw Object.assign(new Error(message), { canWait });
  };
  let el = null;
  if (args.selector !== undefined || args.selectorSteps !== undefined) {
    const found = findAppElement(args, { requireUnique: true });
    if (found.error) {
      const extra = found.candidates ? `\nCandidates: ${JSON.stringify(found.candidates)}` : '';
      fail(`${found.error}${extra}`, found.isMissing);
    }
    el = found.el;
  } else if (args.action === 'press_key') {
    const active = document.activeElement;
    if (!active || active === document.body || isInWidget(active)) fail('No focused app element to press a key on; pass selector or selectorSteps.');
    el = active;
  }
  if (isDisabledTarget(el)) fail(`Target element "${selector(el)}" is disabled.`, true);
  if (['click', 'check', 'submit'].includes(args.action)) {
    for (const control of activationTargets(el).controls) {
      if (isDisabledTarget(control)) fail(`Target control "${selector(control)}" is disabled.`, true);
    }
  }
  return el;
}

// One interaction with an element of the app, for interact_element and for a step of replay_flow. Only the latter has the
// actions `check` and `submit`, waits for an element that is not ready, and keeps the values it was given out of its errors.
// `onBeforeDispatch` is called once nothing stands in the way any more, right before the page is touched.
async function runDomAction(args, { hubBaseHref, allowExtraActions = false, redactValuesInErrors = false, retryWaitMs = 0, isCancelled = () => false, onBeforeDispatch = null }) {
  const until = Date.now() + retryWaitMs;
  let el;
  while (!el) {
    try {
      el = findActionTarget(args);
    } catch (err) {
      if (!err.canWait || Date.now() >= until || isCancelled()) throw err;
      await sleep(RETRY_MS);
    }
  }
  if (isCancelled()) throw new Error('MCP tool call expired or was cancelled before running.');

  let defaultPrevented = false;
  let effect;
  let checked;
  let valueRedacted = false;
  const checkNav = (target) => {
    const navCheck = checkNavigationTarget(target, hubBaseHref);
    if (!navCheck.ok) throw new Error(navCheck.error);
  };
  const dispatch = (run) => {
    onBeforeDispatch?.(el);
    withAgentAction(run);
  };

  if (args.action === 'click') {
    checkNav(el);
    dispatch(() => {
      el.focus?.({ preventScroll: true });
      const ev = new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: window });
      defaultPrevented = !el.dispatchEvent(ev);
    });
  } else if (args.action === 'focus') {
    dispatch(() => {
      el.focus?.();
    });
  } else if (args.action === 'scroll_into_view') {
    dispatch(() => {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    });
  } else if (args.action === 'type') {
    const isTextarea = el instanceof HTMLTextAreaElement;
    const isTextInput = isTextLikeInput(el);
    const isEditable = el.isContentEditable === true;
    if (!isTextarea && !isTextInput && !isEditable) {
      throw new Error(`Cannot type into <${el.tagName.toLowerCase()}${el.getAttribute('type') ? ` type="${el.getAttribute('type')}"` : ''}>; target a text input, textarea, or contenteditable element.`);
    }
    if (isSensitiveControl(el)) valueRedacted = true;
    dispatch(() => {
      el.focus?.();
      if (isEditable) {
        if (args.clear) el.textContent = '';
        const sel = window.getSelection?.();
        if (sel) {
          const range = document.createRange();
          range.selectNodeContents(el);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        let inserted = false;
        try {
          inserted = typeof document.execCommand === 'function' && document.execCommand('insertText', false, args.text);
        } catch {
          inserted = false;
        }
        if (!inserted) {
          el.textContent = (args.clear ? '' : el.textContent ?? '') + args.text;
          el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: args.text, inputType: 'insertText' }));
        }
      } else {
        const next = args.clear ? args.text : `${el.value}${args.text}`;
        setNativeControlValue(el, next);
        el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: args.text, inputType: 'insertText' }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
  } else if (args.action === 'select') {
    if (!(el instanceof HTMLSelectElement)) {
      throw new Error(`Action "select" requires a <select> element (got <${el.tagName.toLowerCase()}>).`);
    }
    const hideValue = redactValuesInErrors || isSensitiveControl(el);
    const option = [...el.options].find((o) => o.value === args.value || o.textContent.trim() === args.value);
    if (!option) throw new Error(hideValue ? 'Requested option was not found in <select>.' : `Option "${args.value}" not found in <select>.`);
    if (option.disabled) throw new Error(hideValue ? 'Requested option is disabled in <select>.' : `Option "${args.value}" is disabled.`);
    if (isSensitiveControl(el)) valueRedacted = true;
    dispatch(() => {
      el.focus?.();
      el.value = option.value;
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });
  } else if (args.action === 'press_key') {
    effect = 'none';
    const key = args.key;
    dispatch(() => {
      if (args.selector !== undefined || args.selectorSteps !== undefined) el.focus?.({ preventScroll: true });
      const kd = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, composed: true });
      defaultPrevented = !el.dispatchEvent(kd);

      if (!defaultPrevented && key === 'Enter') {
        const tag = el.tagName.toLowerCase();
        if (tag === 'button' || ((tag === 'a' || tag === 'area') && el.hasAttribute('href'))) {
          checkNav(el);
          el.click();
          effect = 'clicked';
        } else if (isTextLikeInput(el) && el.form) {
          const form = el.form;
          const submitBtn = findDefaultSubmitButton(form);
          if (submitBtn) {
            if (!isDisabledTarget(submitBtn)) {
              checkNav(submitBtn);
              submitBtn.click();
              effect = 'submitted';
            }
          } else {
            const textInputs = [...form.elements].filter(isTextLikeInput);
            if (textInputs.length === 1) {
              checkNav(form);
              form.requestSubmit();
              effect = 'submitted';
            }
          }
        }
      }

      el.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true, cancelable: true, composed: true }));
    });
  } else if (args.action === 'check' && allowExtraActions) {
    if (!(el instanceof HTMLInputElement) || !['checkbox', 'radio'].includes(el.type)) {
      throw new Error('Action "check" requires a checkbox or radio button.');
    }
    if (el.type === 'radio' && !args.checked) throw new Error('A radio button cannot be unchecked; check another one of its group instead.');
    checkNav(el);
    valueRedacted = isSensitiveControl(el);
    dispatch(() => {
      el.focus?.({ preventScroll: true });
      if (el.checked !== args.checked) el.click();
      defaultPrevented = el.checked !== args.checked;
    });
    checked = el.checked;
  } else if (args.action === 'submit' && allowExtraActions) {
    const form = el.localName === 'form' ? el : el.form;
    if (!form) throw new Error('Action "submit" requires a form, or a control that belongs to one.');
    checkNav(el);
    const formCheck = checkFormTarget(form, hubBaseHref);
    if (!formCheck.ok) throw new Error(formCheck.error);
    // Looked at after everyone has seen it: some frameworks only prevent the default at the root of the page.
    let submitEvent = null;
    const onSubmit = (e) => {
      submitEvent = e;
    };
    form.addEventListener('submit', onSubmit, true);
    try {
      dispatch(() => (isSubmitButton(el) ? form.requestSubmit(el) : form.requestSubmit()));
    } finally {
      form.removeEventListener('submit', onSubmit, true);
    }
    effect = submitEvent ? 'submitted' : 'blocked_by_validation';
    defaultPrevented = submitEvent?.defaultPrevented ?? false;
  } else throw new Error(`Unsupported action "${args.action}".`);

  const source = extractElementSource(el);
  return {
    ok: true,
    action: args.action,
    defaultPrevented,
    ...(effect !== undefined && { effect }),
    ...(checked !== undefined && !valueRedacted && { checked }),
    target: {
      selector: redactText(selector(el)).slice(0, 240),
      selectorSteps: verifyElementPath(el).selectorSteps,
      tag: el.tagName.toLowerCase(),
      ...(source?.file && { source }),
    },
    activeElement: describeActive(),
    url: redactText(location.href),
    ...(valueRedacted && { valueRedacted: true }),
  };
}

const replayProblem = (p) => ({
  kind: p.kind,
  summary: p.summary,
  detail: p.detail,
  ...(p.url && { url: p.url }),
  ...(p.method && { method: p.method }),
  ...(p.status != null && { status: p.status }),
  ...(p.error && { error: p.error }),
  ...(p.apiError && { apiError: true }),
  ...(p.apiErrorKind && { apiErrorKind: p.apiErrorKind }),
  ...(p.operationName && { operationName: p.operationName }),
  at: p.at,
});
// The hub knows the errors of the server itself. The numbers of another document mean nothing here.
function problemsSince(afterId, expectedDocId) {
  const isOther = expectedDocId && expectedDocId !== DOC_ID;
  return getProblems({ afterId: isOther ? 0 : afterId ?? 0 }).filter((p) => p.kind !== 'server').map(replayProblem);
}

// Notices when what is done leads to another document, also when its server takes long to answer.
function watchForUnload() {
  let isPending = false;
  let wake;
  const pending = new Promise((resolve) => {
    wake = resolve;
  });
  const note = () => {
    isPending = true;
    wake();
  };
  // In a microtask it is known whether the app handles the navigation itself. `downloadRequest` is '' for a plain `download`.
  const onNavigate = (e) => queueMicrotask(() => {
    const isDocument = e.destination?.sameDocument === false && !e.hashChange && e.downloadRequest == null && !e.defaultPrevented;
    if (isDocument && !window.navigation.transition) note();
  });
  addEventListener('beforeunload', note);
  addEventListener('pagehide', note);
  window.navigation?.addEventListener('navigate', onNavigate);
  return {
    note,
    pending,
    isPending: () => isPending,
    stop: () => {
      removeEventListener('beforeunload', note);
      removeEventListener('pagehide', note);
      window.navigation?.removeEventListener('navigate', onNavigate);
    },
  };
}
// Whether a link leads to another document, for browsers that do not tell.
// Uses `.href.includes('#')` rather than `.hash`, because a bare `#` fragment has `url.hash === ''`.
function leadsAway(link, fromHref) {
  if (!link || link.hasAttribute('download')) return false;
  const [to, from] = [new URL(link.href), new URL(fromHref)];
  return !(to.href.includes('#') && to.origin === from.origin && to.pathname === from.pathname && to.search === from.search);
}

async function runReplayStep({ step, sinceProblemId, expectedDocId, settleMs = 250 }, { pageId, hubBaseHref, remaining, isCancelled, onStepAck }) {
  if (step.action === 'navigate') {
    const checked = checkSameOriginUrl(step.url, location.href, hubBaseHref);
    if (!checked.ok) throw new Error(checked.error);
    const report = { docId: DOC_ID, problemSeq: latestProblemId(), page: pageInfo(pageId), newProblems: problemsSince(sinceProblemId, expectedDocId) };
    // The browser stays where it is: nothing would ever tell that this has been done.
    if (checked.url === location.href && checked.url.includes('#')) return { ...report, navigating: false, status: 'unchanged' };
    onStepAck?.();
    setTimeout(() => withAgentAction(() => location.assign(checked.url)), 20);
    return { ...report, navigating: true };
  }

  const unload = watchForUnload();
  try {
    const fromHref = location.href;
    let link = null;
    const result = await runDomAction(step, {
      hubBaseHref, allowExtraActions: true, redactValuesInErrors: true, retryWaitMs: Math.min(2000, Math.max(0, remaining() - 200)), isCancelled,
      onBeforeDispatch: (el) => {
        if (step.action === 'click') link = [...activationTargets(el).targets].find((target) => target.matches(LINKS) && leadsAway(target, fromHref));
        onStepAck?.();
      },
    });
    if (!window.navigation && !result.defaultPrevented && location.href === fromHref && (link || (step.action === 'submit' && result.effect === 'submitted'))) unload.note();
    const until = Date.now() + Math.min(settleMs, Math.max(0, remaining() - 100));
    while (Date.now() < until && !unload.isPending() && !isCancelled()) await Promise.race([unload.pending, sleep(Math.min(50, Math.max(1, until - Date.now())))]);
    await waitForPendingInspections(unload.isPending() ? 50 : Math.min(300, Math.max(0, remaining() - 50)));
    return {
      ...result, ...(unload.isPending() && { navigating: true }), docId: DOC_ID, problemSeq: latestProblemId(), page: pageInfo(pageId), newProblems: problemsSince(sinceProblemId, expectedDocId),
    };
  } finally {
    unload.stop();
  }
}

export async function executeMcpTool({
  tool,
  args = {},
  pageId,
  hubBaseHref = null,
  expiresAt = null,
  getHubNow = () => Date.now(),
  isCancelled = () => false,
  effectiveTools = null,
  getPolicy = null,
  getTriageGroups = () => [],
  isOverlayActive = () => false,
  enqueueMcpCapture = (run) => run(),
  hide = () => () => {},
  onActivity = null,
  onStepAck = null,
}) {
  const expired = () => isCancelled() || (expiresAt != null && getHubNow() >= expiresAt);
  if (expired()) throw new Error('MCP tool call expired or was cancelled before running.');

  const allowed = Array.isArray(effectiveTools)
    ? effectiveTools.includes(tool)
    : isMcpToolEnabled(getPolicy?.(), tool);
  if (!allowed) throw new Error(`Tool "${tool}" is not enabled.`);

  onActivity?.(tool);

  if (tool === 'get_page_context') {
    const raw = await collect({
      maxElements: args.includeElements ? (args.maxElements ?? 20) : 0,
      includeSelectorSteps: true,
    });
    const consoleErrors = (raw.console ?? []).filter((e) => e.level === 'error').length;
    const consoleWarnings = (raw.console ?? []).filter((e) => e.level === 'warn').length;
    const failedRequests = (raw.network ?? []).filter((e) => e.error || (typeof e.status === 'number' && e.status >= 400) || Boolean(e.apiError)).length;
    return {
      page: pageInfo(pageId),
      viewport: raw.viewport,
      colorScheme: raw.colorScheme,
      online: raw.online,
      ...(raw.focused && { focused: raw.focused }),
      counts: {
        consoleErrors,
        consoleWarnings,
        failedRequests,
        activeProblems: getTriageGroups().length,
      },
      recentActions: (raw.actions ?? []).slice(-10),
      ...(raw.appState && { appState: raw.appState }),
      ...(args.includeElements && { elements: raw.elements ?? [] }),
      ...(args.includeStorage && { localStorage: raw.localStorage, sessionStorage: raw.sessionStorage }),
    };
  }

  if (tool === 'get_runtime_problems') {
    const limit = args.limit ?? 20;
    // The hub adds the errors of the server itself, and drops the failed requests they explain.
    const activeProblems = getTriageGroups({ withSuppressed: true }).filter((g) => g.kind !== 'server').slice(0, limit).map((g) => ({
      kind: g.kind,
      summary: g.summary,
      detail: g.detail,
      count: g.count,
      ...(g.url && { url: g.url }),
      ...(g.method && { method: g.method }),
      ...(g.status != null && { status: g.status }),
      ...(g.error && { error: g.error }),
      ...(g.apiError && { apiError: true }),
      ...(g.apiErrorKind && { apiErrorKind: g.apiErrorKind }),
      ...(g.operationName && { operationName: g.operationName }),
      ...(g.latestAt && { latestAt: g.latestAt }),
    }));
    const out = { page: pageInfo(pageId), activeProblems };
    if (args.includeConsole || args.includeNetwork) {
      const raw = await collect({ maxElements: 0 });
      if (args.includeConsole) out.console = (raw.console ?? []).slice(-limit);
      if (args.includeNetwork) out.network = (raw.network ?? []).slice(-limit);
    }
    return out;
  }

  if (tool === 'inspect_element') {
    const found = findAppElement(args, { requireUnique: false });
    if (found.error) throw new Error(found.error);
    const { el, matchCount } = found;
    const info = inspectElement(el);
    return {
      page: pageInfo(pageId),
      matchCount,
      ...(matchCount > 1 && { warning: `Selector matched ${matchCount} elements; returning the first match. Use selectorSteps to target uniquely.` }),
      element: {
        ...info,
        selectorSteps: verifyElementPath(el).selectorSteps,
        isVisible: isElementVisible(el),
        disabled: isDisabledTarget(el),
      },
    };
  }

  if (tool === 'query_elements') {
    if (args.selector) {
      try {
        document.createElement('div').matches(args.selector);
      } catch (err) {
        throw new Error(`Invalid CSS selector "${args.selector}": ${err.message}`);
      }
    }
    const { nodes, scanLimited } = walkAppElements(document.body, MAX_WALK_NODES);
    const textNeedle = typeof args.text === 'string' ? args.text.toLowerCase() : null;
    const compNeedle = typeof args.component === 'string' ? args.component.toLowerCase() : null;
    const limit = args.limit ?? 20;
    const matched = [];
    let totalMatched = 0;

    for (const el of nodes) {
      if (!isElementVisible(el)) continue;
      if (args.selector) {
        let ok = false;
        try {
          ok = el.matches(args.selector);
        } catch {
          ok = false;
        }
        if (!ok) continue;
      }
      const txt = briefLabel(el);
      if (textNeedle !== null && !txt.toLowerCase().includes(textNeedle)) continue;
      const comps = componentNames(el, 8);
      if (compNeedle !== null && !comps.some((c) => c.toLowerCase().includes(compNeedle))) continue;

      totalMatched++;
      if (matched.length < limit) {
        const r = el.getBoundingClientRect();
        const source = extractElementSource(el);
        const item = {
          selector: redactText(selector(el)).slice(0, 240),
          selectorSteps: verifyElementPath(el).selectorSteps,
          tag: el.tagName.toLowerCase(),
          text: txt,
          box: [r.x, r.y, r.width, r.height].map(Math.round),
        };
        if (comps.length) item.components = comps;
        if (source?.file) item.source = source;
        if (isDisabledTarget(el)) item.disabled = true;
        if (el.getAttribute('aria-invalid') === 'true') item.invalid = true;
        matched.push(item);
      }
    }

    return {
      page: pageInfo(pageId),
      totalMatched,
      ...(scanLimited && {
        scanLimited: true,
        note: `DOM scan reached ${MAX_WALK_NODES}-node limit; totalMatched is a lower bound.`,
      }),
      elements: matched,
    };
  }

  if (tool === 'audit_page') {
    // A style preview or a mode of ours would change what is measured.
    if (isOverlayActive()) throw new Error('Cannot audit the page while a ScreenSquire overlay is active.');
    let root = document.body;
    if (args.selector !== undefined || args.selectorSteps !== undefined) {
      const found = findAppElement(args, { requireUnique: true });
      if (found.error) {
        const extra = found.candidates ? `\nCandidates: ${JSON.stringify(found.candidates)}` : '';
        throw new Error(`${found.error}${extra}`);
      }
      root = found.el;
    }
    const isStopped = () => expired() || isOverlayActive();
    const result = await runAudit({ root, ...(args.rules && { rules: args.rules }), budgetMs: 3000, isCancelled: isStopped });
    const wanted = SEVERITIES.slice(0, SEVERITIES.indexOf(args.minSeverity ?? 'minor') + 1);
    const findings = result.findings.filter((f) => wanted.includes(f.severity));
    const groups = result.cancelled ? null : await describeFindings(findings, { isCancelled: isStopped });
    if (!groups || isStopped()) throw new Error('The audit expired, was cancelled, or was interrupted by a ScreenSquire overlay.');
    const bySeverity = Object.fromEntries(wanted.map((s) => [s, findings.filter((f) => f.severity === s).length]));
    return {
      page: pageInfo(pageId),
      totalIssues: findings.length,
      bySeverity,
      totalGroups: groups.length,
      scanned: result.scanned,
      ...(result.scanLimited && { scanLimited: true, limitedBy: result.limitedBy }),
      ...(Object.keys(result.undetermined).length && { undetermined: result.undetermined }),
      note: 'Automated checks find only part of all accessibility problems; no findings does not mean the page is accessible.',
      findings: toAuditContext(groups.slice(0, args.limit ?? 20)),
    };
  }

  if (tool === 'capture_screenshot') {
    const target = args.target ?? 'viewport';
    const maxWidth = args.maxWidth ?? 1440;
    return await enqueueMcpCapture(
      async () => {
        if (expired()) throw new Error('MCP screenshot expired or was cancelled before capturing.');
        if (isOverlayActive()) throw new Error('Cannot capture MCP screenshot while a ScreenSquire overlay is active.');

        if (target === 'element') {
          const found = findAppElement(args, { requireUnique: false });
          if (found.error) throw new Error(found.error);
          const { el } = found;
          const snap = snapshotScrollPositions(el);
          try {
            const initial = el.getBoundingClientRect();
            const offscreen = initial.right <= 0 || initial.bottom <= 0 || initial.left >= innerWidth || initial.top >= innerHeight;
            if (offscreen) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            const r = el.getBoundingClientRect();
            const clampedX = Math.max(0, Math.min(innerWidth, r.left));
            const clampedY = Math.max(0, Math.min(innerHeight, r.top));
            const clampedRight = Math.max(0, Math.min(innerWidth, r.right));
            const clampedBottom = Math.max(0, Math.min(innerHeight, r.bottom));
            const w = clampedRight - clampedX;
            const h = clampedBottom - clampedY;
            if (w < 1 || h < 1) throw new Error('Target element is not visible in the viewport.');
            const { canvas } = await grab({ hide, pageOnly: true });
            const kx = canvas.width / innerWidth;
            const ky = canvas.height / innerHeight;
            const part = crop(canvas, { x: clampedX * kx, y: clampedY * ky, width: w * kx, height: h * ky });
            const encoded = encodeMcpCanvas(part, maxWidth);
            const source = extractElementSource(el);
            return {
              ...encoded,
              target,
              page: pageInfo(pageId),
              selector: redactText(selector(el)).slice(0, 240),
              selectorSteps: verifyElementPath(el).selectorSteps,
              ...(source?.file && { source }),
            };
          } finally {
            restoreScrollPositions(snap);
          }
        }

        if (target === 'region') {
          const reg = args.region;
          const x = Math.max(0, Math.min(innerWidth, reg.x));
          const y = Math.max(0, Math.min(innerHeight, reg.y));
          const right = Math.max(0, Math.min(innerWidth, reg.x + reg.width));
          const bottom = Math.max(0, Math.min(innerHeight, reg.y + reg.height));
          const width = right - x;
          const height = bottom - y;
          if (width < 2 || height < 2) throw new Error('Region lies outside the visible viewport.');
          const { canvas } = await grab({ hide, pageOnly: true });
          const kx = canvas.width / innerWidth;
          const ky = canvas.height / innerHeight;
          const part = crop(canvas, { x: x * kx, y: y * ky, width: width * kx, height: height * ky });
          const encoded = encodeMcpCanvas(part, maxWidth);
          return {
            ...encoded,
            target,
            page: pageInfo(pageId),
            region: { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) },
          };
        }

        const { canvas } = await grab({ hide, pageOnly: true, maskTyped: args._maskTyped === true }); // only the hub can ask for that
        const encoded = encodeMcpCanvas(canvas, maxWidth);
        return { ...encoded, target, page: pageInfo(pageId) };
      },
      { expiresAt, getHubNow, isCancelled },
    );
  }

  if (tool === 'interact_element') {
    return { ...(await runDomAction(args, { hubBaseHref })), page: pageInfo(pageId) };
  }

  if (tool === 'replay_flow') {
    const remaining = () => (expiresAt == null ? Infinity : expiresAt - getHubNow());
    if (args._op === 'snapshot') return { docId: DOC_ID, problemSeq: latestProblemId(), page: pageInfo(pageId) };
    if (args._op === 'problems') {
      await waitForPendingInspections(Math.min(300, Math.max(0, remaining() - 50)));
      return { docId: DOC_ID, problemSeq: latestProblemId(), page: pageInfo(pageId), newProblems: problemsSince(args.afterId, args.expectedDocId) };
    }
    if (args._op !== 'step') throw new Error('Unsupported operation of replay_flow.');
    const needed = args.step.action === 'navigate' ? 'navigate_page' : 'interact_element';
    if (!(Array.isArray(effectiveTools) ? effectiveTools.includes(needed) : isMcpToolEnabled(getPolicy?.(), needed))) throw new Error(`Tool "${needed}" is not enabled.`);
    return runReplayStep(args, { pageId, hubBaseHref, remaining, isCancelled: expired, onStepAck });
  }

  if (tool === 'navigate_page') {
    const { action } = args;
    const fromUrl = redactText(location.href);
    let targetUrl = null;

    if (action === 'goto') {
      const checked = checkSameOriginUrl(args.url, location.href, hubBaseHref);
      if (!checked.ok) throw new Error(checked.error);
      targetUrl = checked.url;
      setTimeout(() => withAgentAction(() => location.assign(checked.url)), 20);
    } else if (action === 'reload') {
      setTimeout(() => location.reload(), 20);
    } else if (action === 'back' || action === 'forward') {
      const nav = window.navigation;
      const canMove = action === 'back' ? nav?.canGoBack === true : nav?.canGoForward === true;
      if (!canMove) {
        throw new Error(
          `Cannot navigate ${action} safely: no same-origin ${action} history entry exists (or browser lacks Navigation API). Use navigate_page with action 'goto' and a same-origin URL instead.`,
        );
      }
      setTimeout(() => withAgentAction(() => nav[action]()), 20);
    }

    return {
      navigating: true,
      action,
      fromUrl,
      targetUrl,
      page: pageInfo(pageId),
    };
  }

  if (tool === 'scroll_page') {
    let targetLabel = 'window';
    let container = null;
    if (args.selector !== undefined || args.selectorSteps !== undefined) {
      const found = findAppElement(args, { requireUnique: true });
      if (found.error) {
        const extra = found.candidates ? `\nCandidates: ${JSON.stringify(found.candidates)}` : '';
        throw new Error(`${found.error}${extra}`);
      }
      container = found.el;
      targetLabel = redactText(selector(container)).slice(0, 240);
    }

    withAgentAction(() => {
      if (container) {
        if (args.to === 'top') container.scrollTo({ top: 0, behavior: 'instant' });
        else if (args.to === 'bottom') container.scrollTo({ top: container.scrollHeight, behavior: 'instant' });
        else if (args.x !== undefined || args.y !== undefined) {
          container.scrollTo({ left: args.x ?? container.scrollLeft, top: args.y ?? container.scrollTop, behavior: 'instant' });
        } else if (args.deltaX !== undefined || args.deltaY !== undefined) {
          container.scrollBy({ left: args.deltaX ?? 0, top: args.deltaY ?? 0, behavior: 'instant' });
        }
      } else {
        const docEl = document.scrollingElement ?? document.documentElement;
        if (args.to === 'top') window.scrollTo({ top: 0, behavior: 'instant' });
        else if (args.to === 'bottom') window.scrollTo({ top: docEl.scrollHeight, behavior: 'instant' });
        else if (args.x !== undefined || args.y !== undefined) {
          window.scrollTo({ left: args.x ?? window.scrollX, top: args.y ?? window.scrollY, behavior: 'instant' });
        } else if (args.deltaX !== undefined || args.deltaY !== undefined) {
          window.scrollBy({ left: args.deltaX ?? 0, top: args.deltaY ?? 0, behavior: 'instant' });
        }
      }
    });

    const docEl = document.scrollingElement ?? document.documentElement;
    return {
      ok: true,
      target: targetLabel,
      scrollX: Math.round(container ? container.scrollLeft : window.scrollX),
      scrollY: Math.round(container ? container.scrollTop : window.scrollY),
      scrollWidth: Math.round(container ? container.scrollWidth : docEl.scrollWidth),
      scrollHeight: Math.round(container ? container.scrollHeight : docEl.scrollHeight),
      clientWidth: Math.round(container ? container.clientWidth : window.innerWidth),
      clientHeight: Math.round(container ? container.clientHeight : window.innerHeight),
      page: pageInfo(pageId),
    };
  }

  throw new Error(`Unsupported MCP tool "${tool}".`);
}
