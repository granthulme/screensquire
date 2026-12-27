// Draws boxes, arrows and freehand strokes over a capture. Strokes are kept in the image's own pixels.
import { toImage, toThumb } from './capture.js';
import { h, icon } from './dom.js';

export const INKS = { red: '#ff3b6b', cyan: '#22e5ff', yellow: '#ffd60a' };
const BACKING = 'rgba(0,0,0,0.65)'; // keeps every ink legible on light and dark images

export const ANNOTATE_CSS = `
.annotate{position:fixed;inset:0;z-index:2147483647;display:flex;flex-direction:column;background:var(--deep);color:var(--text);outline:0}
.annotate-bar{flex:none;display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:8px;padding:8px;background:var(--bg);border-bottom:1px solid var(--line)}
.annotate-group{display:flex;align-items:center;gap:2px;padding:2px;border:1px solid var(--line);border-radius:8px}
.annotate-group button{display:flex;align-items:center;gap:5px;min-height:28px;padding:3px 8px;font-size:13px}
.annotate-group button[aria-pressed=true]{background:var(--act);color:var(--onact)}
.annotate-group .annotate-swatch{width:28px;padding:0;justify-content:center}
.annotate-group .annotate-swatch[aria-pressed=true]{background:var(--soft);box-shadow:inset 0 0 0 2px var(--act)}
.annotate-swatch span{width:14px;height:14px;border-radius:50%;border:1px solid var(--line)}
.annotate-stage{position:relative;flex:1;min-height:0}
.annotate-stage canvas{position:absolute;touch-action:none;cursor:crosshair}
`;

const TOOLS = { box: 'Box', arrow: 'Arrow', pen: 'Pen' };
const EDGE = 12; // space around the image, in display pixels
const MIN_DRAG = 3; // shorter drags are accidental clicks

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

function render(canvas, img, strokes) {
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  ctx.lineCap = ctx.lineJoin = 'round';
  for (const s of strokes) {
    trace(ctx, s);
    for (const [ink, width] of [[BACKING, s.width + Math.max(2, s.width * 0.6)], [s.color, s.width]]) {
      ctx.strokeStyle = ctx.fillStyle = ink;
      ctx.lineWidth = width;
      ctx.stroke();
      if (s.tool === 'arrow') ctx.fill();
    }
  }
}

function canvasFor(img) {
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  return canvas;
}

// Resolves with the flattened image, its thumbnail and the strokes, or null when cancelled.
export async function annotateImage({ root, baseImage, baseThumb, initialAnnotations = [] }) {
  const img = new Image();
  img.src = baseImage;
  await img.decode();
  // Read only now: the floating window may have closed while the image loaded.
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const shadow = root.getRootNode();

  let strokes = [...initialAnnotations];
  let tool = 'box';
  let ink = 'red';
  let drag = null; // { id, from: [clientX, clientY], stroke, far }
  let view = { left: 0, top: 0, width: 1, height: 1 };
  let finish;
  const finished = new Promise((resolve) => (finish = resolve));
  const lineWidth = Math.max(3, Math.round(Math.min(img.naturalWidth, img.naturalHeight) * 0.005));

  const canvas = canvasFor(img);
  const draw = () => render(canvas, img, drag ? [...strokes, drag.stroke] : strokes);
  const update = () => {
    undoBtn.disabled = clearBtn.disabled = !strokes.length;
    if (!shadow.activeElement || shadow.activeElement.disabled) layer.focus({ preventScroll: true });
    draw();
  };
  const undo = () => {
    strokes = strokes.slice(0, -1);
    update();
  };
  const done = () => {
    if (!strokes.length) return finish({ image: baseImage, thumb: baseThumb, annotations: [] });
    const flat = canvasFor(img);
    render(flat, img, strokes);
    finish({ image: toImage(flat), thumb: toThumb(flat), annotations: strokes });
  };

  // A set of buttons of which one is pressed.
  const choice = (label, names, chosen, choose, content) => {
    const buttons = names.map((name) => h('button', { type: 'button', 'aria-pressed': String(name === chosen), onclick: () => {
      choose(name);
      buttons.forEach((b, i) => b.setAttribute('aria-pressed', String(names[i] === name)));
    }, ...content(name).props }, ...content(name).children));
    return h('div', { className: 'annotate-group', role: 'group', 'aria-label': label }, ...buttons);
  };
  const act = (name, label, title, run) => h('button', { type: 'button', title, onclick: run }, icon(name), label);
  const undoBtn = act('undo', 'Undo', 'Undo (Ctrl/Cmd+Z)', undo);
  const clearBtn = act('clear', 'Clear', 'Remove every mark', () => {
    strokes = [];
    update();
  });
  const bar = h('div', { className: 'annotate-bar' },
    choice('Annotation tool', Object.keys(TOOLS), tool, (name) => (tool = name), (name) => ({ props: {}, children: [icon(name), TOOLS[name]] })),
    choice('Ink color', Object.keys(INKS), ink, (name) => (ink = name), (name) => ({
      props: { className: 'annotate-swatch', title: `${name[0].toUpperCase()}${name.slice(1)}`, 'aria-label': `${name[0].toUpperCase()}${name.slice(1)}` },
      children: [h('span', { style: `background:${INKS[name]}` })],
    })),
    h('div', { className: 'annotate-group' }, undoBtn, clearBtn),
    h('button', { type: 'button', className: 'btn', textContent: 'Cancel', title: 'Cancel (Esc)', onclick: () => finish(null) }),
    h('button', { type: 'button', className: 'btn main', textContent: 'Done', onclick: done }));
  const layer = h('div', { className: 'annotate', role: 'dialog', 'aria-label': 'Annotate screenshot', tabIndex: -1 }, bar, h('div', { className: 'annotate-stage' }, canvas));

  const layout = () => {
    const barHeight = bar.offsetHeight;
    const roomW = Math.max(1, win.innerWidth - 2 * EDGE);
    const roomH = Math.max(1, win.innerHeight - barHeight - 2 * EDGE);
    const k = Math.min(roomW / img.naturalWidth, roomH / img.naturalHeight);
    const [width, height] = [img.naturalWidth * k, img.naturalHeight * k];
    view = { left: (win.innerWidth - width) / 2, top: barHeight + EDGE + (roomH - height) / 2, width, height };
    canvas.style.cssText = `left:${view.left}px;top:${view.top - barHeight}px;width:${width}px;height:${height}px`;
    draw();
  };
  const toPixels = (e) => [
    Math.min(Math.max((e.clientX - view.left) * (img.naturalWidth / view.width), 0), img.naturalWidth),
    Math.min(Math.max((e.clientY - view.top) * (img.naturalHeight / view.height), 0), img.naturalHeight),
  ];

  canvas.addEventListener('pointerdown', (e) => {
    if (drag || e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    const at = toPixels(e);
    drag = { id: e.pointerId, from: [e.clientX, e.clientY], far: 0, stroke: { tool, color: INKS[ink], width: lineWidth, points: [at, at] } };
  });
  canvas.addEventListener('pointermove', (e) => {
    if (drag?.id !== e.pointerId) return;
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
    const { stroke, far } = drag;
    drag = null;
    if (e.type === 'pointerup' && far >= MIN_DRAG) strokes = [...strokes, stroke];
    update();
  };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);

  const onKey = (e) => {
    const isUndo = (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z';
    if (e.key !== 'Escape' && e.key !== 'Tab' && !isUndo) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.key === 'Escape') finish(null);
    else if (isUndo) {
      if (!drag) undo();
    } else {
      // Tab stays inside the editor.
      const stops = [...bar.querySelectorAll('button:not(:disabled)')];
      const i = stops.indexOf(shadow.activeElement);
      stops[i < 0 ? (e.shiftKey ? stops.length - 1 : 0) : (i + (e.shiftKey ? -1 : 1) + stops.length) % stops.length].focus();
    }
  };
  const onPageHide = () => finish(null);

  try {
    win.addEventListener('keydown', onKey, true);
    win.addEventListener('resize', layout);
    win.addEventListener('pagehide', onPageHide);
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
