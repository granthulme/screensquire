// Draws boxes, arrows, freehand strokes, numbered callouts and redactions over a capture. Strokes are kept in the image's own
// pixels.
import { toImage, toThumb } from './capture.js';
import { h, icon } from './dom.js';

export const INKS = { red: '#ff3b6b', cyan: '#22e5ff', yellow: '#ffd60a' };
export const CALLOUT_TEXT = 'rgb(4, 21, 28)'; // legible on every ink
const BACKING = 'rgba(0,0,0,0.72)'; // keeps every ink legible on light and dark images
const SOLID = 'rgb(15, 20, 30)';
const PILL = 'rgba(9, 12, 19, 0.92)';
const PILL_TEXT = 'rgb(233, 244, 255)';

export const ANNOTATE_CSS = `
.annotate{position:fixed;inset:0;z-index:2147483647;display:flex;flex-direction:column;background:var(--deep);color:var(--text);outline:0}
.annotate-stage{position:relative;flex:1;min-height:0}
.annotate-stage canvas{position:absolute;touch-action:none;cursor:crosshair}
.annotate-dock{flex:none;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:0 16px 14px}
.annotate-notice{max-width:100%;padding:4px 12px;border:1px solid var(--link);border-radius:14px;background:var(--bg);color:var(--text);font-size:12.5px;text-align:center}
.annotate-bar{width:100%;max-width:980px;display:grid;grid-template-columns:auto minmax(160px,1fr) auto;align-items:center;gap:10px;padding:7px 10px;border:1px solid var(--line);border-radius:14px;background:var(--bg)}
.annotate-group{display:flex;align-items:center;gap:2px;padding:2px;border:1px solid var(--line);border-radius:8px}
.annotate-group button{display:flex;align-items:center;justify-content:center;gap:5px;min-width:28px;min-height:28px;padding:3px 8px;font-size:13px}
.annotate-group button[aria-pressed=true]{background:var(--act);color:var(--onact)}
.annotate-group .annotate-swatch{width:28px;padding:0}
.annotate-group .annotate-swatch[aria-pressed=true]{background:var(--soft);box-shadow:inset 0 0 0 2px var(--act)}
.annotate-swatch span{width:14px;height:14px;border-radius:50%;border:1px solid var(--line)}
.annotate-work{display:flex;align-items:center;justify-content:center;gap:8px;min-width:0;min-height:36px;height:36px;padding:3px 10px;border:1px dashed var(--line);border-radius:9px;background:var(--deep)}
.annotate-work .annotate-group{padding:0;border:0}
.annotate-divider{width:1px;height:18px;background:var(--line)}
.annotate-next{display:flex;align-items:center;gap:5px;font-size:12px;color:var(--dim)}
.annotate-next b{min-width:20px;height:20px;padding:0 4px;display:grid;place-items:center;border-radius:10px;font:700 11px/1 system-ui,sans-serif;color:${CALLOUT_TEXT}}
.annotate-end{display:flex;align-items:center;gap:6px}
.annotate-callout-pop{position:absolute;display:flex;gap:6px;width:min(260px,calc(100vw - 16px));padding:6px;border:1px solid var(--act);border-radius:8px;background:var(--bg)}
.annotate-callout-pop input{flex:1;min-width:0;padding:5px 8px;border:1px solid var(--line);border-radius:6px;background:var(--soft);color:var(--text);font-size:16px}
.annotate-callout-pop input::placeholder{color:var(--dim)}
@media(min-width:481px){.annotate-callout-pop input{font-size:13px}}
@media(max-width:899px){.annotate-lbl{display:none}.annotate-work{padding:3px 6px}}
@media(max-width:600px){
  .annotate-dock{padding:0 8px 8px}
  .annotate-bar{grid-template-columns:1fr auto;gap:6px;padding:6px 8px}
  .annotate-work{grid-column:1/-1;grid-row:1}
  .annotate-tools{justify-self:start}
  .annotate-group button{padding:3px 5px}
  .annotate-end{gap:4px}.annotate-end .btn{padding:5px 8px}
}
`;

const TOOLS = { box: ['Box', 'B'], arrow: ['Arrow', 'A'], pen: ['Pen', 'P'], callout: ['Callout', 'N'], redact: ['Redact', 'M'] };
const STYLES = { solid: ['Solid', 'Opaque fill (recommended for secrets)'], blur: ['Blur', 'Visual softening (use Solid for secrets)'] };
const EDGE = 12; // space around the image, in display pixels
const MIN_DRAG = 3; // shorter drags are accidental clicks
const MAX_LABEL = 80;

// ---------- redactions ----------
// The side of one averaged block: at least 16 CSS pixels, and at most three blocks across the short side, so no text survives.
export function computeBlurCellSize(width, height, captureScale = 1) {
  const minCell = Math.max(16, Math.round(16 * Math.max(1, captureScale)));
  return Math.max(minCell, Math.ceil(Math.min(width, height) / 3));
}

// Gives every pixel of a block the average of the block. Changes `image` ({ data, width, height }) in place.
export function blurImageData(image, cell) {
  const { data, width, height } = image;
  for (let top = 0; top < height; top += cell) {
    for (let left = 0; left < width; left += cell) {
      const [right, bottom] = [Math.min(left + cell, width), Math.min(top + cell, height)];
      const sum = [0, 0, 0, 0];
      const each = (run) => {
        for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) run((y * width + x) * 4);
      };
      each((i) => {
        for (let c = 0; c < 4; c++) sum[c] += data[i + c];
      });
      const average = sum.map((v) => Math.round(v / ((right - left) * (bottom - top))));
      each((i) => {
        for (let c = 0; c < 4; c++) data[i + c] = average[c];
      });
    }
  }
  return image;
}

// The whole pixels a redaction covers, or null when it is too small.
function redactRect({ points: [[x1, y1], [x2, y2]] }, { width, height }) {
  const clamp = (v, max) => Math.min(Math.max(v, 0), max);
  const [left, top] = [clamp(Math.floor(Math.min(x1, x2)), width), clamp(Math.floor(Math.min(y1, y2)), height)];
  const [w, hgt] = [clamp(Math.ceil(Math.max(x1, x2)), width) - left, clamp(Math.ceil(Math.max(y1, y2)), height) - top];
  return w < 2 || hgt < 2 ? null : [left, top, w, hgt];
}

export function renderRedact(ctx, stroke, captureScale = 1) {
  const rect = redactRect(stroke, ctx.canvas);
  if (!rect) return;
  const [x, y, w, hgt] = rect;
  if (stroke.style === 'blur') ctx.putImageData(blurImageData(ctx.getImageData(x, y, w, hgt), computeBlurCellSize(w, hgt, captureScale)), x, y);
  else {
    ctx.fillStyle = SOLID;
    ctx.fillRect(x, y, w, hgt);
  }
}

async function loadImage(src) {
  const img = new Image();
  img.src = src;
  await img.decode();
  return img;
}

// Turns redactions stored as fractions of an earlier capture into strokes on this one.
export async function mapRedactions(image, redactions) {
  const { naturalWidth: w, naturalHeight: hgt } = await loadImage(image);
  return redactions.map((r) => ({ tool: 'redact', style: r.style, points: [[r.x * w, r.y * hgt], [(r.x + r.width) * w, (r.y + r.height) * hgt]] }));
}

export async function applyRedactionsToImage(image, strokes, { captureScale = 1 } = {}) {
  const img = await loadImage(image);
  const canvas = canvasFor(img);
  render(canvas, img, strokes, captureScale);
  return toImage(canvas);
}

// ---------- drawing ----------
function trace(ctx, { tool, width, points }) {
  const [x, y] = points[0];
  const [endX, endY] = points.at(-1);
  ctx.beginPath();
  if (tool === 'box') ctx.rect(Math.min(x, endX), Math.min(y, endY), Math.abs(endX - x), Math.abs(endY - y));
  else if (tool === 'arrow') {
    const length = Math.hypot(endX - x, endY - y) || 1;
    const [ux, uy] = [(endX - x) / length, (endY - y) / length];
    const head = Math.min(length, width * 4);
    const [neckX, neckY] = [endX - ux * head, endY - uy * head];
    const half = head / 2;
    ctx.moveTo(x, y);
    ctx.lineTo(neckX, neckY);
    ctx.moveTo(endX, endY);
    ctx.lineTo(neckX - uy * half, neckY + ux * half);
    ctx.lineTo(neckX + uy * half, neckY - ux * half);
    ctx.closePath();
  } else {
    ctx.moveTo(x, y);
    for (let i = 1; i < points.length - 1; i++) {
      const [px, py] = points[i];
      const [nx, ny] = points[i + 1];
      ctx.quadraticCurveTo(px, py, (px + nx) / 2, (py + ny) / 2);
    }
    ctx.lineTo(endX, endY);
  }
}

const calloutRadius = ({ width, height }) => Math.max(13, Math.round(Math.min(width, height) * 0.018));

function drawCallout(ctx, { color, points: [[x, y]], label }, number) {
  const { width } = ctx.canvas;
  const r = calloutRadius(ctx.canvas);
  ctx.beginPath();
  ctx.arc(x, y, r, 0, 2 * Math.PI);
  ctx.strokeStyle = BACKING;
  ctx.lineWidth = Math.max(3, r * 0.3);
  ctx.stroke();
  ctx.fillStyle = color;
  ctx.fill();
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  ctx.fillStyle = CALLOUT_TEXT;
  ctx.font = `bold ${Math.round(r * (number > 9 ? 1 : 1.25))}px system-ui, sans-serif`;
  ctx.fillText(String(number), x, y + r * 0.06);

  let text = label.trim();
  if (!text) return;
  ctx.font = `600 ${Math.round(r * 1.05)}px system-ui, sans-serif`;
  const [gap, pad, hgt] = [r * 0.5, r * 0.6, r * 1.9];
  const sizeOf = (s) => ctx.measureText(s).width + 2 * pad;
  const [roomRight, roomLeft] = [width - (x + r + gap), x - r - gap];
  const onRight = sizeOf(text) <= roomRight || roomRight >= roomLeft;
  const room = onRight ? roomRight : roomLeft;
  while (text.length > 1 && sizeOf(text) > room) text = `${text.slice(0, -2).trimEnd()}…`; // the agent gets all of it as text
  const w = sizeOf(text);
  const left = onRight ? x + r + gap : x - r - gap - w;
  ctx.beginPath();
  ctx.roundRect(left, y - hgt / 2, w, hgt, hgt / 2);
  ctx.fillStyle = PILL;
  ctx.fill();
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(1, r * 0.1);
  ctx.stroke();
  ctx.textAlign = 'left';
  ctx.fillStyle = PILL_TEXT;
  ctx.fillText(text, left + pad, y + r * 0.06);
}

// In the order they were made: a redaction covers what is under it, and later marks lie on top.
function render(canvas, img, strokes, captureScale = 1) {
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  ctx.lineCap = ctx.lineJoin = 'round';
  let callouts = 0;
  for (const s of strokes) {
    if (s.tool === 'redact') renderRedact(ctx, s, captureScale);
    else if (s.tool === 'callout') drawCallout(ctx, s, ++callouts);
    else {
      trace(ctx, s);
      for (const [ink, width] of [[BACKING, s.width + Math.max(2, s.width * 0.6)], [s.color, s.width]]) {
        ctx.strokeStyle = ctx.fillStyle = ink;
        ctx.lineWidth = width;
        ctx.stroke();
        if (s.tool === 'arrow') ctx.fill();
      }
    }
  }
}

// Around a redaction while it is being dragged; never part of the result.
function outline(canvas, stroke) {
  const rect = redactRect(stroke, canvas);
  if (!rect) return;
  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.lineWidth = Math.max(1, Math.round(canvas.width / 600));
  ctx.setLineDash([ctx.lineWidth * 5, ctx.lineWidth * 4]);
  ctx.strokeStyle = PILL_TEXT;
  ctx.strokeRect(...rect);
  ctx.restore();
}

function canvasFor(img) {
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  return canvas;
}

// ---------- editor ----------
// Resolves with the flattened image, its thumbnail, its size and the strokes, or null when cancelled.
export async function annotateImage({ root, baseImage, baseThumb, initialAnnotations = [], initialTool = 'box', captureScale = 1, notice = null }) {
  const img = await loadImage(baseImage);
  // Read only now: the floating window may have closed while the image loaded.
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const shadow = root.getRootNode();
  const size = { width: img.naturalWidth, height: img.naturalHeight };

  let strokes = [...initialAnnotations];
  let tool = Object.hasOwn(TOOLS, initialTool) ? initialTool : 'box';
  let ink = 'red';
  let style = 'solid'; // never remembered: hiding for certain is the default
  let drag = null; // { id, from: [clientX, clientY], stroke, far }, or { id, at, hit } for a callout
  let labelled = null; // the callout whose label is open
  let view = { left: 0, top: 0, width: 1, height: 1 };
  let finish;
  const finished = new Promise((resolve) => (finish = resolve));
  const lineWidth = Math.max(3, Math.round(Math.min(size.width, size.height) * 0.005));

  const canvas = canvasFor(img);
  const draw = () => {
    render(canvas, img, drag?.stroke ? [...strokes, drag.stroke] : strokes, captureScale);
    if (drag?.stroke?.tool === 'redact') outline(canvas, drag.stroke);
  };
  const nextCalloutNumber = () => strokes.filter((s) => s.tool === 'callout').length + 1;
  const update = () => {
    undoBtn.disabled = clearBtn.disabled = !strokes.length;
    nextBadge.textContent = String(nextCalloutNumber());
    if (!shadow.activeElement || shadow.activeElement.disabled) layer.focus({ preventScroll: true });
    draw();
  };
  const undo = () => {
    closeLabel();
    strokes = strokes.slice(0, -1);
    update();
  };
  const done = () => {
    closeLabel();
    if (!strokes.length) return finish({ image: baseImage, thumb: baseThumb, annotations: [], ...size });
    const flat = canvasFor(img);
    render(flat, img, strokes, captureScale);
    finish({ image: toImage(flat), thumb: toThumb(flat), annotations: strokes, ...size });
  };

  // ---------- toolbar ----------
  // A set of buttons of which one is pressed. Returns the group and what shows another choice.
  const choice = (label, names, chosen, choose, content, className = '') => {
    const buttons = names.map((name) => h('button', { type: 'button', 'aria-pressed': String(name === chosen), onclick: () => {
      choose(name);
      show(name);
    }, ...content(name).props }, ...content(name).children));
    const show = (name) => buttons.forEach((b, i) => b.setAttribute('aria-pressed', String(names[i] === name)));
    return { group: h('div', { className: `annotate-group ${className}`, role: 'group', 'aria-label': label }, ...buttons), show };
  };
  const tools = choice('Annotation tool', Object.keys(TOOLS), tool, (name) => setTool(name), (name) => {
    const [label, key] = TOOLS[name];
    return { props: { title: `${label} (${key})`, 'aria-label': label }, children: [icon(name), h('span', { className: 'annotate-lbl', textContent: label })] };
  }, 'annotate-tools');
  const nextBadge = h('b');
  const work = h('div', { className: 'annotate-work' });
  // Only what the current tool needs.
  const drawWork = () => {
    if (tool === 'redact') {
      work.replaceChildren(choice('Redaction style', Object.keys(STYLES), style, (name) => (style = name), (name) => ({
        props: { title: STYLES[name][1] }, children: [STYLES[name][0]],
      })).group);
      return;
    }
    const inks = choice('Ink color', Object.keys(INKS), ink, (name) => {
      ink = name;
      nextBadge.style.background = INKS[ink];
    }, (name) => {
      const label = `${name[0].toUpperCase()}${name.slice(1)}`;
      return { props: { className: 'annotate-swatch', title: label, 'aria-label': label }, children: [h('span', { style: `background:${INKS[name]}` })] };
    }).group;
    nextBadge.style.background = INKS[ink];
    work.replaceChildren(inks, ...(tool === 'callout' ? [h('span', { className: 'annotate-divider' }), h('span', { className: 'annotate-next' }, 'Next', nextBadge)] : []));
  };
  const setTool = (name) => {
    closeLabel();
    tool = name;
    tools.show(name);
    drawWork();
  };
  const act = (name, label, title, run) => h('button', { type: 'button', title, 'aria-label': label, onclick: run }, icon(name));
  const undoBtn = act('undo', 'Undo', 'Undo (Ctrl/Cmd+Z)', undo);
  const clearBtn = act('clear', 'Clear', 'Clear all marks', () => {
    closeLabel();
    strokes = [];
    update();
  });
  const bar = h('div', { className: 'annotate-bar' },
    tools.group,
    work,
    h('div', { className: 'annotate-end' },
      h('div', { className: 'annotate-group', role: 'group', 'aria-label': 'History' }, undoBtn, clearBtn),
      h('button', { type: 'button', className: 'btn', textContent: 'Cancel', title: 'Cancel (Esc)', onclick: () => finish(null) }),
      h('button', { type: 'button', className: 'btn main', textContent: 'Done', onclick: done })));

  // ---------- callout labels ----------
  const labelInput = h('input', {
    type: 'text', maxlength: MAX_LABEL, placeholder: 'Optional label… (Enter)', 'aria-label': 'Callout label', autocomplete: 'off',
    oninput: () => {
      const next = { ...labelled, label: labelInput.value.slice(0, MAX_LABEL) }; // a copy, so that Cancel leaves the old one
      strokes = strokes.map((s) => (s === labelled ? next : s));
      labelled = next;
      draw();
    },
  });
  const pop = h('div', { className: 'annotate-callout-pop', hidden: true }, labelInput, h('button', { type: 'button', className: 'btn', textContent: 'OK', onclick: () => {
    closeLabel();
    layer.focus({ preventScroll: true });
  } }));
  const placeLabel = () => {
    if (!labelled) return;
    const [[x, y]] = labelled.points;
    const k = view.width / size.width;
    const gap = calloutRadius(size) * k + 8;
    const clamp = (v, max) => Math.max(8, Math.min(v, max));
    const { offsetWidth: w, offsetHeight: hgt } = pop;
    const right = view.left + x * k + gap;
    const left = right + w <= win.innerWidth - 8 ? right : view.left + x * k - gap - w;
    pop.style.cssText = `left:${clamp(left, win.innerWidth - w - 8)}px;top:${clamp(view.top + y * k - hgt / 2, stage.clientHeight - hgt - 8)}px`;
  };
  const openLabel = (stroke) => {
    labelled = stroke;
    labelInput.value = stroke.label;
    pop.hidden = false;
    placeLabel();
    if (!win.matchMedia('(pointer:coarse)').matches) labelInput.focus({ preventScroll: true }); // no keyboard popping up on a phone
  };
  const closeLabel = () => {
    labelled = null; // what was typed is in the stroke already
    pop.hidden = true;
  };

  const stage = h('div', { className: 'annotate-stage' }, canvas, pop);
  const dock = h('div', { className: 'annotate-dock' }, notice ? h('div', { className: 'annotate-notice', role: 'status', textContent: notice }) : null, bar);
  const layer = h('div', { className: 'annotate', role: 'dialog', 'aria-label': 'Annotate screenshot', tabIndex: -1 }, stage, dock);

  const layout = () => {
    const roomW = Math.max(1, win.innerWidth - 2 * EDGE);
    const roomH = Math.max(1, win.innerHeight - dock.offsetHeight - 2 * EDGE);
    const k = Math.min(roomW / size.width, roomH / size.height);
    const [width, height] = [size.width * k, size.height * k];
    view = { left: (win.innerWidth - width) / 2, top: EDGE + (roomH - height) / 2, width, height };
    canvas.style.cssText = `left:${view.left}px;top:${view.top}px;width:${width}px;height:${height}px`;
    placeLabel();
    draw();
  };
  const toPixels = (e) => [
    Math.min(Math.max((e.clientX - view.left) * (size.width / view.width), 0), size.width),
    Math.min(Math.max((e.clientY - view.top) * (size.height / view.height), 0), size.height),
  ];
  // The callout at a point, the topmost first. Never harder to hit than a small button.
  const calloutAt = ([x, y]) => {
    const reach = Math.max(calloutRadius(size), 12 * (size.width / view.width));
    return strokes.findLast((s) => s.tool === 'callout' && Math.hypot(s.points[0][0] - x, s.points[0][1] - y) <= reach) ?? null;
  };

  canvas.addEventListener('pointerdown', (e) => {
    if (drag || e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    closeLabel();
    const at = toPixels(e);
    if (tool === 'callout') {
      drag = { id: e.pointerId, at, hit: calloutAt(at) };
      return;
    }
    const stroke = tool === 'redact' ? { tool, style, points: [at, at] } : { tool, color: INKS[ink], width: lineWidth, points: [at, at] };
    drag = { id: e.pointerId, from: [e.clientX, e.clientY], far: 0, stroke };
  });
  canvas.addEventListener('pointermove', (e) => {
    if (drag?.id !== e.pointerId || !drag.stroke) return;
    const distance = Math.hypot(e.clientX - drag.from[0], e.clientY - drag.from[1]);
    const { stroke } = drag;
    if (stroke.tool === 'pen') {
      drag.far = Math.max(drag.far, distance); // a loop ends where it began
      stroke.points.push(toPixels(e));
    } else {
      drag.far = distance;
      stroke.points[1] = toPixels(e);
    }
    draw();
  });
  const release = (e) => {
    if (drag?.id !== e.pointerId) return;
    const { stroke, far, at, hit } = drag;
    drag = null;
    if (e.type !== 'pointerup') return update();
    if (!stroke) {
      const callout = hit ?? { tool: 'callout', color: INKS[ink], ink, width: lineWidth, points: [at], label: '' };
      if (!hit) strokes = [...strokes, callout];
      update();
      return openLabel(callout);
    }
    if (far >= MIN_DRAG && (stroke.tool !== 'redact' || redactRect(stroke, size))) strokes = [...strokes, stroke];
    update();
  };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);

  const onKey = (e) => {
    const handled = () => {
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    const typing = shadow.activeElement === labelInput;
    if (typing && (e.isComposing || e.keyCode === 229)) return; // choosing a word in an input method
    if (e.key === 'Tab') {
      // Tab stays inside the editor.
      handled();
      const stops = [...(labelled ? pop.querySelectorAll('input, button') : []), ...bar.querySelectorAll('button:not(:disabled)')];
      const i = stops.indexOf(shadow.activeElement);
      stops[i < 0 ? (e.shiftKey ? stops.length - 1 : 0) : (i + (e.shiftKey ? -1 : 1) + stops.length) % stops.length].focus();
    } else if (typing) {
      if (e.key !== 'Escape' && e.key !== 'Enter') return;
      handled();
      closeLabel();
      layer.focus({ preventScroll: true });
    } else if (e.key === 'Escape') {
      handled();
      finish(null);
    } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z') {
      handled();
      if (!drag) undo();
    } else if (!e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
      const name = Object.keys(TOOLS).find((id) => TOOLS[id][1] === e.key.toUpperCase());
      if (!name) return;
      handled();
      if (!drag) setTool(name);
    }
  };
  const onPageHide = () => finish(null);

  try {
    win.addEventListener('keydown', onKey, true);
    win.addEventListener('resize', layout);
    win.addEventListener('pagehide', onPageHide);
    drawWork();
    root.append(layer);
    layer.focus({ preventScroll: true });
    layout();
    update();
    return await finished;
  } finally {
    win.removeEventListener('keydown', onKey, true);
    win.removeEventListener('resize', layout);
    win.removeEventListener('pagehide', onPageHide);
    layer.remove();
  }
}
