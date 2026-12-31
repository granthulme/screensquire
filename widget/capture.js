// Turns the screen, or the page, into images and clips.
import { INTERNAL_FETCH, isSensitiveControl } from './context.js';

let stream = null;

export const canShareScreen = () => Boolean(navigator.mediaDevices?.getDisplayMedia);
export const isSharing = () => stream?.getVideoTracks()[0]?.readyState === 'live';
export const stopSharing = () => stream?.getTracks().forEach((t) => t.stop());

// Asks once; the same share then serves every later capture.
export async function share({ companion }) {
  if (isSharing()) return stream;
  stream = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: 30 },
    audio: false,
    ...(companion ? { selfBrowserSurface: 'exclude', monitorTypeSurfaces: 'include' } : { preferCurrentTab: true, selfBrowserSurface: 'include' }),
  });
  return stream;
}

const settle = () => new Promise((r) => setTimeout(r, 180)); // lets a frame without the widget reach the stream

const within = (ms, promise, message) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms))]);

async function frameFromStream() {
  const track = stream.getVideoTracks()[0];
  if ('ImageCapture' in window) {
    // Works while this tab is in the background, unlike a <video> element.
    const frame = await within(3000, new ImageCapture(track).grabFrame(), 'slow').catch(() => null);
    if (frame) return toCanvas(frame, frame.width, frame.height);
  }
  const video = document.createElement('video');
  video.muted = true;
  video.srcObject = stream;
  await within(3000, video.play(), 'The shared window sent no picture. Is it minimised?');
  const canvas = toCanvas(video, video.videoWidth, video.videoHeight);
  video.srcObject = null;
  return canvas;
}

// The default of modern-screenshot.
const PLACEHOLDER_IMAGE = 'data:image/png;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

const NON_TEXT_INPUT_TYPES = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'range', 'color', 'hidden']);
const TEXT_ROLES = new Set(['textbox', 'searchbox', 'combobox']);
function clearText(el) {
  const texts = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  while (texts.nextNode()) if (!texts.currentNode.parentElement?.closest('svg')) texts.currentNode.nodeValue = '';
}
// Takes everything typed or editable out of a copy of the page, never out of the page itself. The copy is complete by then: the
// library has put the values of fields into attributes, and the content of open shadow roots among the ordinary children.
function maskTypedInClone(tree) {
  for (const el of tree.querySelectorAll('*')) {
    if (el.shadowRoot) maskTypedInClone(el.shadowRoot);
    const tag = el.localName;
    if (tag === 'input') {
      if (NON_TEXT_INPUT_TYPES.has((el.getAttribute('type') ?? '').trim().toLowerCase())) continue;
      el.value = el.defaultValue = '';
      el.removeAttribute('value');
    } else if (tag === 'textarea') {
      el.value = el.defaultValue = el.textContent = '';
      el.removeAttribute('value');
    } else if (tag === 'select') {
      if (!isSensitiveControl(el)) continue;
      const blank = document.createElement('option');
      blank.setAttribute('selected', '');
      el.replaceChildren(blank);
      el.removeAttribute('value');
    } else {
      const editable = el.getAttribute('contenteditable');
      const isEditor = editable !== null && editable.trim().toLowerCase() !== 'false';
      if (isEditor || TEXT_ROLES.has((el.getAttribute('role') ?? '').trim().toLowerCase())) clearText(el);
    }
  }
}

const TRANSPARENT = 'rgba(0, 0, 0, 0)';
// What browsers fill the window with, also below a short page. The frames of a flow become JPEGs, in which anything left
// transparent would be black.
const windowColor = () => [document.documentElement, document.body].map((el) => getComputedStyle(el).backgroundColor).find((color) => color !== TRANSPARENT) ?? '#fff';

async function frameFromPage({ maskTyped = false } = {}) {
  const { domToCanvas } = await import('./modern-screenshot.js');
  return domToCanvas(document.documentElement, {
    width: innerWidth,
    height: innerHeight,
    scale: devicePixelRatio,
    timeout: 8000,
    backgroundColor: maskTyped ? windowColor() : getComputedStyle(document.body).backgroundColor === TRANSPARENT ? '#fff' : undefined,
    style: { transform: `translate(${-scrollX}px, ${-scrollY}px)`, transformOrigin: '0 0' },
    filter: (n) => n.dataset?.screensquire === undefined,
    // Without this, every scrolled pane is drawn from its top. The window's own scroll is in `transform` above, so the shift
    // the library then also gives the body is taken back. In quirks mode it would shift the body's children: left off there.
    features: { restoreScrollPosition: document.scrollingElement !== document.body },
    onCloneNode: (clone) => {
      const body = [...clone.children].find((n) => n.localName === 'body');
      if (body) body.style.transform = getComputedStyle(document.body).transform;
      if (maskTyped) maskTypedInClone(clone);
    },
    // The library's own requests are not the app's. Its createContext() spreads our options last, so this object replaces
    // its whole `fetch` default: every field is restated here, and only the marker is new.
    fetch: {
      requestInit: { [INTERNAL_FETCH]: true, cache: 'force-cache' },
      placeholderImage: PLACEHOLDER_IMAGE,
      bypassingCache: false,
    },
  });
}

function toCanvas(source, width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d').drawImage(source, 0, 0, width, height);
  return canvas;
}

// `pageOnly` draws the page even while something is shared. `maskTyped` leaves out what was typed, which only a drawing can.
export async function grab({ hide, pageOnly = false, maskTyped = false }) {
  if (pageOnly || maskTyped || !isSharing()) return { canvas: await frameFromPage({ maskTyped }), matchesPage: true };
  const restore = hide();
  try {
    await settle();
    const canvas = await frameFromStream();
    // Only a frame of this very tab lines up with the page's elements.
    const isTab = stream.getVideoTracks()[0].getSettings().displaySurface === 'browser';
    const matchesPage = isTab && Math.abs(canvas.width / canvas.height - innerWidth / innerHeight) < 0.02;
    return { canvas, matchesPage };
  } finally {
    restore();
  }
}

export function crop(canvas, r) {
  const out = document.createElement('canvas');
  out.width = Math.max(1, Math.round(r.width));
  out.height = Math.max(1, Math.round(r.height));
  out.getContext('2d').drawImage(canvas, r.x, r.y, r.width, r.height, 0, 0, out.width, out.height);
  return out;
}

export function fit(canvas, max) {
  const k = Math.min(1, max / Math.max(canvas.width, canvas.height));
  return k === 1 ? canvas : toCanvas(canvas, Math.round(canvas.width * k), Math.round(canvas.height * k));
}

// Models scale down anything larger, so 1920px keeps detail without waste.
export const toImage = (canvas) => fit(canvas, 1920).toDataURL('image/png');
export const toThumb = (canvas) => fit(canvas, 220).toDataURL('image/jpeg', 0.7);

const readBlob = (blob) =>
  new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });

const MAX_CLIP_MS = 60_000;
const CLIP_FRAMES = 8;

// Records until stop() or a minute passes. Agents read still frames, so the clip becomes a few evenly spaced ones.
export function record({ onEnd }) {
  const since = new Date().toISOString();
  let frames = [];
  let every = 1;
  let tick = 0;
  let working = null;
  const sample = async () => {
    const canvas = fit(isSharing() ? await frameFromStream() : await frameFromPage(), 1280);
    frames.push(canvas);
    if (frames.length > 60) {
      frames = frames.filter((_, i) => i % 2 === 0);
      every *= 2;
    }
  };
  const run = () => {
    if (working || tick++ % every) return;
    working = sample().catch(() => {}).finally(() => (working = null));
  };
  const chunks = [];
  let recorder = null;
  if (isSharing() && 'MediaRecorder' in window) {
    const type = ['video/webm;codecs=vp9', 'video/webm', 'video/mp4'].find((t) => MediaRecorder.isTypeSupported(t));
    recorder = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 2_500_000 });
    recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    recorder.start(1000);
  }
  run();
  const timer = setInterval(run, 500);
  const limit = setTimeout(() => stop(), MAX_CLIP_MS);
  let ended = false;
  async function stop() {
    if (ended) return;
    ended = true;
    clearInterval(timer);
    clearTimeout(limit);
    await working;
    await sample().catch(() => {});
    let video;
    if (recorder && recorder.state !== 'inactive') {
      await new Promise((r) => {
        recorder.onstop = r;
        recorder.stop();
      });
    }
    if (chunks.length) video = await readBlob(new Blob(chunks, { type: recorder.mimeType.split(';')[0] }));
    const n = Math.min(CLIP_FRAMES, frames.length);
    const picked = Array.from({ length: n }, (_, i) => frames[n === 1 ? 0 : Math.round((i * (frames.length - 1)) / (n - 1))]);
    onEnd({ since, video, images: picked.map((c) => c.toDataURL('image/jpeg', 0.85)), thumb: picked.length ? toThumb(picked[0]) : undefined });
  }
  return { stop };
}
