import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const DATA_URL = /^data:(image\/(?:png|jpeg|webp)|video\/webm|video\/mp4)(?:;[^,;]*)*;base64,([A-Za-z0-9+/=]+)$/;
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'video/webm': 'webm', 'video/mp4': 'mp4' };
export const CAPTURE_ID_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{4}$/;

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

// Writes a capture's files and returns { id, kind, context, images, videoFile, contextFile }, paths relative to cwd.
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
    id,
    kind: String(kind),
    context,
    images: parsed.map((p, i) => ({ ...p, file: write(`image-${i + 1}.${EXT[p.mimeType]}`, p.data, 'base64') })),
    videoFile: clip && write(`clip.${EXT[clip.mimeType]}`, clip.data, 'base64'),
    contextFile: write('context.json', JSON.stringify(context, null, 2)),
  };
}

// Checks that .screensquire/<parts> consists of real directories inside the project, with no symlink on the way.
export function verifySafeSubdir(cwd, ...parts) {
  const segments = ['.screensquire', ...parts];
  const dir = path.join(cwd, ...segments);
  const unsafe = { exists: true, safe: false, reason: 'unsafe_path' };
  try {
    const realCwd = realpathSync(cwd);
    let at = cwd;
    for (const segment of segments) {
      at = path.join(at, segment);
      const st = lstatSync(at);
      if (st.isSymbolicLink() || !st.isDirectory()) return unsafe;
    }
    if (realpathSync(dir) !== path.join(realCwd, ...segments)) return unsafe;
    return { exists: true, safe: true, dir };
  } catch (err) {
    return err.code === 'ENOENT' ? { exists: false, safe: true, dir } : unsafe;
  }
}

// Size of a capture's own files, and when it was last written. Null when it is gone or not a real directory.
function describeCapture(dir) {
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return null;
  let bytes = 0;
  let { mtimeMs } = st;
  try {
    for (const name of readdirSync(dir)) {
      const file = lstatSync(path.join(dir, name));
      if (!file.isFile()) continue;
      bytes += file.size;
      mtimeMs = Math.max(mtimeMs, file.mtimeMs);
    }
  } catch {
    // unreadable, or changing right now: count what was seen
  }
  return { bytes, mtimeMs };
}

// The project's captures, oldest first. `ok: false` means they could not be listed, not that there are none.
export function listCaptureDirs(cwd) {
  const root = verifySafeSubdir(cwd, 'captures');
  if (!root.safe) return { ok: false, skippedReason: 'unsafe_path', dir: null, entries: [] };
  const { dir } = root;
  if (!root.exists) return { ok: true, skippedReason: null, dir, entries: [] };
  let names;
  try {
    names = readdirSync(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return { ok: true, skippedReason: null, dir, entries: [] };
    return { ok: false, skippedReason: 'unreadable', dir, entries: [] };
  }
  const entries = [];
  for (const id of names) {
    if (!CAPTURE_ID_RE.test(id)) continue;
    const entryPath = path.join(dir, id);
    const found = describeCapture(entryPath);
    if (found) entries.push({ id, path: entryPath, ...found });
  }
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs || a.id.localeCompare(b.id));
  return { ok: true, skippedReason: null, dir, entries };
}

const totalBytes = (entries) => entries.reduce((sum, e) => sum + e.bytes, 0);

export function measureCaptures(cwd) {
  const { entries, skippedReason } = listCaptureDirs(cwd);
  return {
    count: entries.length,
    bytes: totalBytes(entries),
    unsafePath: skippedReason === 'unsafe_path',
    unreadable: skippedReason === 'unreadable',
  };
}

// What every prune returns, whether or not it did anything.
export function pruneResult(entries = [], skippedReason = null) {
  return {
    removedCount: 0,
    freedBytes: 0,
    remainingCount: entries.length,
    remainingBytes: totalBytes(entries),
    protectedCount: 0,
    overLimit: false,
    failedCount: 0,
    skippedReason,
    removedIds: [],
    failedIds: [],
  };
}

const overCaps = (policy, count, bytes) =>
  (policy.maxCount > 0 && count > policy.maxCount) || (policy.maxBytes > 0 && bytes > policy.maxBytes);
const isAged = (policy, entry, now) => policy.maxAgeDays > 0 && now - entry.mtimeMs > policy.maxAgeDays * 86_400_000;

export function exceedsLimits(policy, entries, now = Date.now()) {
  return overCaps(policy, entries.length, totalBytes(entries)) || entries.some((e) => isAged(policy, e, now));
}

function defaultRemoveDir(entryPath, capturesRoot) {
  const st = lstatSync(entryPath);
  if (path.dirname(entryPath) !== capturesRoot || st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing to remove ${entryPath}`);
  }
  rmSync(entryPath, { recursive: true, force: true });
}

// Removes captures of deleted chats (`orphanIds`), then whatever exceeds `policy`, oldest first.
// `protectedIds` are never removed. `referencedIds` (captures of existing chats) go only after unreferenced ones.
export function pruneCaptures(
  cwd,
  policy = {},
  {
    protectedIds = new Set(),
    referencedIds = new Set(),
    orphanIds = new Set(),
    now = Date.now(),
    graceMs = 5 * 60_000,
    removeDir = defaultRemoveDir,
  } = {},
) {
  const listing = listCaptureDirs(cwd);
  if (!listing.ok) return pruneResult([], listing.skippedReason);
  const result = pruneResult(listing.entries);
  const handled = new Set();

  const remove = (entry) => {
    handled.add(entry.id);
    try {
      removeDir(entry.path, listing.dir);
      result.removedCount++;
      result.freedBytes += entry.bytes;
      result.removedIds.push(entry.id);
    } catch (err) {
      if (err.code !== 'ENOENT') {
        result.failedCount++;
        result.failedIds.push(entry.id);
        return; // still on disk, so it still counts
      }
    }
    result.remainingCount--;
    result.remainingBytes -= entry.bytes;
  };

  // Known to belong to a deleted chat, so they need no grace period.
  for (const e of listing.entries) {
    if (orphanIds.has(e.id) && !protectedIds.has(e.id) && !referencedIds.has(e.id)) remove(e);
  }

  const eligible = [];
  for (const e of listing.entries) {
    if (handled.has(e.id)) continue;
    if (protectedIds.has(e.id) || now - e.mtimeMs < graceMs) result.protectedCount++;
    else eligible.push(e);
  }
  for (const e of eligible) if (isAged(policy, e, now)) remove(e);

  const left = eligible.filter((e) => !handled.has(e.id));
  const queue = [...left.filter((e) => !referencedIds.has(e.id)), ...left.filter((e) => referencedIds.has(e.id))];
  for (const e of queue) {
    if (!overCaps(policy, result.remainingCount, result.remainingBytes)) break;
    remove(e);
  }
  result.overLimit = overCaps(policy, result.remainingCount, result.remainingBytes);
  return result;
}
