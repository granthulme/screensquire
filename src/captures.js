import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const DATA_URL = /^data:(image\/(?:png|jpeg|webp)|video\/webm|video\/mp4)(?:;[^,;]*)*;base64,([A-Za-z0-9+/=]+)$/;
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'video/webm': 'webm', 'video/mp4': 'mp4' };

export function parseDataUrl(url) {
  const m = DATA_URL.exec(url ?? '');
  if (!m) throw new Error('Expected a base64 data URL of a PNG, JPEG or WebP image, or a WebM or MP4 video');
  return { mimeType: m[1], data: m[2] };
}

export function dataDir(cwd, ...parts) {
  const root = path.join(cwd, '.screensquire');
  const dir = path.join(root, ...parts);
  mkdirSync(dir, { recursive: true });
  const ignore = path.join(root, '.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, '*\n'); // captures never reach the repo
  return dir;
}

// Writes a capture's files and returns { dir, images, contextFile, videoFile, context }, paths relative to cwd.
export function saveCapture(cwd, { kind = 'screenshot', images = [], video, context = {} }) {
  const parsed = images.slice(0, 12).map(parseDataUrl);
  const clip = video ? parseDataUrl(video) : null;
  const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(2).toString('hex')}`;
  const dir = dataDir(cwd, 'captures', id);
  const rel = (name) => path.relative(cwd, path.join(dir, name)).split(path.sep).join('/');
  const write = (name, body, enc) => {
    writeFileSync(path.join(dir, name), body, enc);
    return rel(name);
  };
  return {
    kind: String(kind),
    context,
    images: parsed.map((p, i) => ({ ...p, file: write(`image-${i + 1}.${EXT[p.mimeType]}`, p.data, 'base64') })),
    videoFile: clip && write(`clip.${EXT[clip.mimeType]}`, clip.data, 'base64'),
    contextFile: write('context.json', JSON.stringify(context, null, 2)),
  };
}
