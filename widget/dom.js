// Builds the widget's nodes. Text only ever becomes text, never markup.
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...children.filter((c) => c != null));
  return el;
}

export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export const ICONS = {
  screen: 'M3 5h18v12H3zM8 21h8M12 17v4',
  region: 'M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4',
  clip: 'M3 6h12v12H3zM15 10l6-3v10l-6-3',
  flow: 'M6 5a2 2 0 1 0 0 4a2 2 0 1 0 0-4M18 15a2 2 0 1 0 0 4a2 2 0 1 0 0-4M8 7h5a3 3 0 0 1 3 3v5',
  replay: 'M4 12a8 8 0 1 0 2.6-5.9L4 8.5M4 4v4.5h4.5M12 8v4.5l3 2',
  mic: 'M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3zM5 11a7 7 0 0 0 14 0M12 18v3M8 21h8',
  send: 'M12 20V5M5 12l7-7 7 7',
  stop: 'M7 7h10v10H7z',
  queue: 'M4 6h16M4 12h9M4 18h9M18 11v8M14 15h8',
  plus: 'M12 5v14M5 12h14',
  float: 'M4 5h16v14H4zM12 12h8v7h-8z',
  dockLeft: 'M4 5h16v14H4zM10 5v14M17 12h-4M14.5 9.5L12.5 12l2 2.5',
  dockRight: 'M4 5h16v14H4zM14 5v14M7 12h4M9.5 9.5l2 2.5l-2 2.5',
  undock: 'M4 5h16v14H4zM8 9h8v6H8z',
  commit: 'M12 3v5M12 16v5M12 8a4 4 0 1 0 0 8a4 4 0 0 0 0-8',
  audit: 'M12 3a1.8 1.8 0 1 0 0 3.6a1.8 1.8 0 1 0 0-3.6M4 9.5l8 1.5l8-1.5M12 11v4M12 15l-3.5 6M12 15l3.5 6',
  settings: 'M4 7h9M17 7h3M4 17h3M11 17h9M13 7a2 2 0 1 0 4 0a2 2 0 1 0-4 0M7 17a2 2 0 1 0 4 0a2 2 0 1 0-4 0',
  close: 'M6 6l12 12M18 6L6 18',
  sidebar: 'M6 4h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM9.5 4v16',
  trash: 'M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13',
  help: 'M12 22a10 10 0 1 0 0-20a10 10 0 1 0 0 20zM9.2 9.2a3 3 0 0 1 5.6 1.3c0 1.8-2.8 2.2-2.8 3.7M12 17.5h.01',
  pick: 'M12 5a7 7 0 1 0 0 14a7 7 0 1 0 0-14M12 2v6M12 16v6M2 12h6M16 12h6',
  annotate: 'M4 20l1-5L16 4l4 4L9 19zM13.5 6.5l4 4',
  box: 'M4 6h16v12H4z',
  arrow: 'M5 19L19 5M10 5h9v9',
  pen: 'M3 16c3-9 6-9 7-4s3 6 5 1 3-6 6-5',
  callout: 'M12 4a8 8 0 1 0 0 16a8 8 0 1 0 0-16M10 10l2.2-1.7V16',
  redact: 'M4 6h16v12H4zM4 12l6-6M4 18L16 6M10 18L20 8M16 18l4-4',
  undo: 'M8 5L4 9l4 4M4 9h10a5 5 0 0 1 0 10h-4',
  alert: 'M12 4L2.5 20h19zM12 10v4.5M12 17.2h.01',
  chevron: 'M6 9l6 6l6-6',
  compare: 'M4 5h16v14H4zM12 3v18M7 12h2M15 12h2',
  recapture: 'M20 11a8 8 0 0 0-14.5-3.5L4 9M4 4v5h5M4 13a8 8 0 0 0 14.5 3.5L20 15M20 20v-5h-5',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  play: 'M8 5l11 7-11 7z',
  pause: 'M8 5v14M16 5v14',
  sliders: 'M4 8h8M16 8h4M4 16h4M12 16h8M12 8a2 2 0 1 0 4 0a2 2 0 1 0-4 0M8 16a2 2 0 1 0 4 0a2 2 0 1 0-4 0',
  copy: 'M9 9h11v11H9zM5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1',
  clear: 'M9 19l-5-5L14 4l6 6-9 9zM8.5 9.5l6 6M9 19h11',
};
const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs = {}, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.append(...children);
  return el;
}

export function icon(name) {
  return svgEl('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, svgEl('path', { d: ICONS[name] }));
}

// Says whether the text is on the clipboard. If not, `fallbackEl` is selected for the user to copy.
export async function copyText(text, fallbackEl = null) {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // not allowed
  }
  if (fallbackEl) {
    const selection = fallbackEl.getRootNode?.().getSelection?.() ?? window.getSelection?.();
    const range = document.createRange();
    range.selectNodeContents(fallbackEl);
    selection?.removeAllRanges();
    selection?.addRange(range);
  }
  return false;
}

// A button that copies the text of `textEl`, and the message to show next to it.
export function copyControl(textEl, messageClass) {
  let timer;
  const message = h('span', { className: messageClass, role: 'status' });
  const button = h('button', { type: 'button', className: 'ic', title: 'Copy location', 'aria-label': 'Copy source location', onclick: async () => {
    message.textContent = (await copyText(textEl.textContent, textEl)) ? 'Copied' : 'Press Ctrl/Cmd+C';
    clearTimeout(timer);
    timer = setTimeout(() => (message.textContent = ''), 1800);
  } }, icon('copy'));
  return { button, message };
}

let beamSeq = 0;
export function wordmark({ trail = false, decorative = false } = {}) {
  const star = svgEl('svg', { class: 'wm-star', viewBox: '0 0 24 24', 'aria-hidden': 'true' },
    svgEl('path', { d: 'M12 1.2C12.7 8.1 15.9 11.3 22.8 12C15.9 12.7 12.7 15.9 12 22.8C11.3 15.9 8.1 12.7 1.2 12C8.1 11.3 11.3 8.1 12 1.2Z' }));
  let beam = null;
  if (trail) {
    const gid = `ss-wm-beam-${++beamSeq}`;
    beam = svgEl('svg', { class: 'wm-beam', viewBox: '0 0 180 18', 'aria-hidden': 'true' },
      svgEl('defs', {},
        svgEl('linearGradient', { id: gid, x1: '0%', y1: '50%', x2: '100%', y2: '50%' },
          svgEl('stop', { class: 'wm-s0', offset: '0%', 'stop-opacity': '0' }),
          svgEl('stop', { class: 'wm-s1', offset: '32%', 'stop-opacity': '0.82' }),
          svgEl('stop', { class: 'wm-s2', offset: '86%', 'stop-opacity': '0.96' }),
          svgEl('stop', { class: 'wm-s3', offset: '100%', 'stop-opacity': '1' }))),
      svgEl('polygon', { class: 'wm-beam-glow', points: '0,9 166,6.1 166,11.9', fill: `url(#${gid})` }),
      svgEl('circle', { class: 'wm-beam-glow wm-dot', cx: '171', cy: '9', r: '5.2' }));
  }
  const props = decorative
    ? { className: trail ? 'wm wm-hero' : 'wm wm-bar', 'aria-hidden': 'true' }
    : { className: trail ? 'wm wm-hero' : 'wm wm-bar', role: 'img', 'aria-label': 'ScreenSquire' };
  const visual = h('span', { className: 'wm-vis', 'aria-hidden': 'true' },
    h('span', { className: 'wm-screen', textContent: 'Screen' }),
    h('span', { className: 'wm-squire' },
      h('span', { className: 'wm-grad' },
        'Squ',
        h('span', { className: 'wm-i' }, '\u0131', star),
        're'),
      beam));
  return h('span', props, visual);
}
