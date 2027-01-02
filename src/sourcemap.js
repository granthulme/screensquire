// Finds the project file, line and column behind what the browser reports. Reads local files and Vite's memory only, never
// the network, and nothing outside the project.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { SourceMap } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatSourceLocation, parseStackLine } from '../widget/stack.js';
import { LIKELY_SECRET } from './git.js';

export { formatSourceLocation };

const MAX_MAP_BYTES = 5 * 1024 * 1024;
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const MAX_DISK_CACHE = 64;
const MAX_VERSIONS_PER_MODULE = 3;
const MAX_VITE_HISTORY_MODULES = 2000;
const MAX_STACK_LINES = 40;
export const RECORDER_DETAIL_CAP = 2000; // where widget/context.js cuts a problem's `detail`
export const RECORDER_CONSOLE_CAP = 4000; // and a console entry's `text`
const MAX_STACK_INPUT_CHARS = 4000;
const MAX_MAPPED_OUTPUT_CHARS = 2000;
const MAX_ELEMENTS_TO_RESOLVE = 30;
const MAX_AUDIT_GROUPS_TO_RESOLVE = 20;
const MAX_REPLAY_ACTIONS_TO_RESOLVE = 15;
const MAX_CANDIDATE_FRAMES = 6;
const KNOWN_FRAMEWORKS = new Set(['react', 'vue', 'svelte', 'astro']);
const SOURCE_CODE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.mts', '.cts', '.vue', '.svelte', '.astro', '.css', '.scss', '.less', '.html']);
const ALLOWED_READ_EXTS = new Set([...SOURCE_CODE_EXTS, '.map']);
// LIKELY_SECRET without `credentials*`, which is also what an ordinary source file can be called.
const UNAMBIGUOUS_SECRET = /(^|\/)(\.env(?!\.(example|sample|template)$)[^/]*|[^/]*\.(pem|key|p12|pfx)|id_(rsa|ed25519))$/i;

const LIBRARIES = /(^|\/)(?:node_modules|\.venv|venv|site-packages|dist-packages)(\/|$)/;

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const positiveInt = (v) => (Number.isInteger(v) && v > 0 ? v : undefined);
const slashes = (p) => p.replace(/\\/g, '/');
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const attempt = (run) => {
  try {
    return run();
  } catch {
    return null;
  }
};
const isPosition = (v) => isObject(v) && [v.line, v.column].every((n) => Number.isInteger(n) && n >= 0);
// A flat map, or an index map made of `sections` that each hold a map of their own (Turbopack).
function isV3(map, depth = 0) {
  if (!isObject(map) || map.version !== 3 || depth > 2) return false;
  if (typeof map.mappings === 'string' && map.mappings !== '') return true;
  return Array.isArray(map.sections) && map.sections.length > 0 && map.sections.every((s) => isObject(s) && isPosition(s.offset) && isV3(s.map, depth + 1));
}
// The `sourceRoot` that counts at a generated position, both counted from 0.
function sectionSourceRootFor(rawMap, row, col) {
  if (!Array.isArray(rawMap.sections)) return rawMap.sourceRoot;
  const section = rawMap.sections.findLast(({ offset: o }) => o.line < row || (o.line === row && o.column <= col));
  return section?.map.sourceRoot ?? rawMap.sourceRoot;
}
// Next.js's build folder relative to the project, as a prefix of posix paths.
function cleanDistDir(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0') || path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) return '.next';
  const rel = path.posix.normalize(slashes(raw.trim())).replace(/\/+$/, '');
  return !rel || rel === '.' || rel.startsWith('/') || rel.split('/').includes('..') ? '.next' : rel;
}
const TURBOPACK_PROJECT = /^turbopack:\/\/\/\[project\]\/(.+)$/;
const WEBPACK_INTERNAL = /^webpack-internal:\/\/\/(?:\([^)]*\)\/)?(.+)$/;
const extOf = (p) => path.extname(p).toLowerCase();

export function originOf(rawUrl) {
  const url = attempt(() => new URL(rawUrl));
  return url && /^https?:$/.test(url.protocol) ? url.origin : null;
}
function isLoopbackOrigin(origin) {
  const { hostname } = new URL(origin);
  return hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '127.0.0.1' || hostname === '[::1]';
}

function isSecretForPathOutput(candidate) {
  const p = slashes(candidate);
  return UNAMBIGUOUS_SECRET.test(p) || (LIKELY_SECRET.test(p) && !SOURCE_CODE_EXTS.has(extOf(p)));
}
function isSecretForDiskRead(candidate) {
  const p = slashes(candidate);
  return UNAMBIGUOUS_SECRET.test(p) || LIKELY_SECRET.test(p);
}

// Without everything that only the hub may write. Never throws.
export function stripEnrichedSources(context) {
  if (!isObject(context)) return context;
  const without = (item, ...keys) => {
    if (!isObject(item)) return item;
    const copy = { ...item };
    for (const key of keys) delete copy[key];
    return copy;
  };
  const out = { ...context };
  if (out.pickedElement) out.pickedElement = without(out.pickedElement, 'source');
  if (Array.isArray(out.elements)) out.elements = out.elements.map((x) => without(x, 'source'));
  if (Array.isArray(out.auditFindings)) out.auditFindings = out.auditFindings.map((x) => without(x, 'source'));
  if (Array.isArray(out.triageProblems)) out.triageProblems = out.triageProblems.map((x) => without(x, 'source', 'mappedDetail'));
  if (Array.isArray(out.console)) out.console = out.console.map((x) => without(x, 'source', 'mappedText'));
  if (Array.isArray(out.actions)) out.actions = out.actions.map((x) => without(x, 'source'));
  for (const key of ['replay', 'flow']) {
    if (!isObject(out[key]) || !Array.isArray(out[key].timeline)) continue;
    out[key] = { ...out[key], timeline: out[key].timeline.map((x) => without(x, 'source', 'mappedDetail', 'mappedText', 'correlated')) };
  }
  return out;
}

function validateRawSource(input) {
  if (!isObject(input)) return null;
  const isFile = (f) => typeof f === 'string' && f.trim() !== '' && f.length <= 1000;
  const clean = ({ file, line, column }) => ({ file, line: positiveInt(line), column: positiveInt(column) });
  const candidateFrames = (Array.isArray(input.candidateFrames) ? input.candidateFrames : [])
    .slice(0, MAX_CANDIDATE_FRAMES).filter((f) => isObject(f) && isFile(f.file)).map(clean);
  if (!isFile(input.file) && !candidateFrames.length) return null;
  return { ...clean(input), rawUrl: input.rawUrl === true, framework: KNOWN_FRAMEWORKS.has(input.framework) ? input.framework : null, candidateFrames };
}

// `/@fs/home/x` is /home/x and `/@fs/C:/x` is C:/x. Null for other paths.
function extractFsPath(pathname) {
  if (!pathname.startsWith('/@fs/')) return null;
  return pathname.slice(/^\/@fs\/[A-Za-z]:\//.test(pathname) ? 5 : 4);
}

// A Map that forgets what was used longest ago.
function createLru(max) {
  const map = new Map();
  return {
    get(key) {
      const hit = map.get(key);
      if (hit !== undefined) {
        map.delete(key);
        map.set(key, hit);
      }
      return hit;
    },
    set(key, value) {
      map.delete(key);
      map.set(key, value);
      if (map.size > max) map.delete(map.keys().next().value);
    },
  };
}

// The target of the last `sourceMappingURL` comment, or null.
function sourceMappingUrl(content) {
  const word = 'sourceMappingURL=';
  for (let i = content.lastIndexOf(word); i >= 0; i = i ? content.lastIndexOf(word, i - 1) : -1) {
    if (/\/[/*][#@]\s*$/.test(content.slice(Math.max(0, i - 8), i))) return /^[^\s*]*/.exec(content.slice(i + word.length))[0];
  }
  return null;
}

export function createSourceResolver({ cwd, viteServer = null, nextDistDir = '.next', readFile = readFileSync } = {}) {
  const distPrefix = cleanDistDir(nextDistDir);
  let canonicalRoot = null;
  const getRoot = () => (canonicalRoot ??= attempt(() => realpathSync(cwd)));

  const compiledMaps = new WeakMap(); // a map object -> SourceMap or null
  const viteHistory = new Map(); // module URL -> Map(timestamp -> { absFile, rel, map, code })
  const generatedFiles = createLru(MAX_DISK_CACHE); // real path -> which map it has, also when it has none
  const diskMaps = createLru(MAX_DISK_CACHE); // real path of a .map -> its content

  // ---------- paths ----------
  // `allowGenerated` lets Next.js's bundles through: they are read for their maps, but are never a source file themselves.
  function toProjectRelative(absPath, { allowNodeModules = false, allowGenerated = false } = {}) {
    const root = getRoot();
    if (!root || typeof absPath !== 'string' || !absPath || absPath.includes('\0')) return null;
    const real = attempt(() => realpathSync(absPath));
    if (!real || isSecretForPathOutput(absPath) || isSecretForPathOutput(real)) return null;
    const rel = path.relative(root, real);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
    const posix = rel.split(path.sep).join('/');
    if (/^\.(git|screensquire)(\/|$)/.test(posix)) return null;
    if (!allowGenerated && (posix === distPrefix || posix.startsWith(`${distPrefix}/`))) return null;
    if (allowNodeModules) return posix;
    const { cacheDir } = viteServer?.config ?? {}; // libraries too, bundled by Vite
    const inCache = typeof cacheDir === 'string' && cacheDir !== '' && real.startsWith((attempt(() => realpathSync(cacheDir)) ?? cacheDir) + path.sep);
    return inCache || LIBRARIES.test(posix) ? null : posix;
  }
  // The real path of a file that may be read, with its stats. Null for anything else.
  function readable(absPath, maxBytes, exts) {
    if (!toProjectRelative(absPath, { allowNodeModules: true, allowGenerated: true })) return null;
    return attempt(() => {
      const real = realpathSync(absPath);
      if (isSecretForDiskRead(absPath) || isSecretForDiskRead(real) || !exts.has(extOf(real))) return null;
      const stat = statSync(real);
      return stat.isFile() && stat.size <= maxBytes ? { real, stat } : null;
    });
  }
  // Vite's root first: in a monorepo the paths of compilers and dev server start there.
  function getSearchRoots() {
    const root = getRoot();
    if (!root) return [];
    const vite = typeof viteServer?.config?.root === 'string' ? attempt(() => realpathSync(viteServer.config.root)) : null;
    const inside = vite && (vite === root || vite.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
    return inside && vite !== root ? [vite, root] : [root];
  }
  const inRoots = (rel) => getSearchRoots().map((root) => path.join(root, rel));
  // Turbopack's `[project]` is the folder of the lockfile, which in a monorepo lies above the app. Callers must check each
  // candidate with toProjectRelative(), so that nothing outside `cwd` is used.
  function turbopackCandidates(rel) {
    const candidates = inRoots(rel);
    const root = getRoot();
    if (!root) return candidates;
    for (let prev = root, dir = path.dirname(root); dir !== prev; prev = dir, dir = path.dirname(dir)) candidates.push(path.join(dir, rel));
    return candidates;
  }
  const isFile = (abs) => attempt(() => statSync(abs).isFile()) === true;
  // The first file of the project that a parsed location can mean: { absFile, rel } or null.
  const candidatesFor = (parsed) => (parsed.fsPath ? [parsed.fsPath] : parsed.turbopackProject ? turbopackCandidates(parsed.relative) : inRoots(parsed.relative));
  const findGeneratedOnDisk = (parsed) => candidatesFor(parsed).find((abs) => isFile(abs) && toProjectRelative(abs, { allowGenerated: true })) ?? null;
  function findOnDisk(parsed) {
    for (const absFile of candidatesFor(parsed)) {
      const rel = isFile(absFile) ? toProjectRelative(absFile) : null;
      if (rel) return { absFile, rel };
    }
    return null;
  }

  // ---------- origins and URLs ----------
  function viteOrigins() {
    const urls = viteServer?.resolvedUrls?.local;
    const origins = (Array.isArray(urls) ? urls : []).map(originOf);
    const port = attempt(() => viteServer?.httpServer?.address()?.port);
    if (port) for (const host of ['localhost', '127.0.0.1', '[::1]']) origins.push(originOf(`http://${host}:${port}`), originOf(`https://${host}:${port}`));
    return origins.filter((o) => o && isLoopbackOrigin(o));
  }
  function isAllowedHttpOrigin(frameOrigin, pageOrigin) {
    const allowed = new Set(viteOrigins());
    if (pageOrigin) allowed.add(pageOrigin);
    return allowed.size ? allowed.has(frameOrigin) : isLoopbackOrigin(frameOrigin);
  }

  // { fsPath | relative, vite?, served } or null. `vite` has what the module graph is searched by; `served` means the
  // location is that of a file as the browser got it. A Next.js bundle gives { generatedOnly, generatedCandidates } instead;
  // `fileOnly` means that the line can never be proven.
  function parseCandidateLocation(rawFile, { pageOrigin = null } = {}) {
    if (typeof rawFile !== 'string' || !rawFile.trim() || rawFile.includes('\0')) return null;
    const file = rawFile.trim();
    const served = (pathname, search) => {
      const { base } = viteServer?.config ?? {};
      const url = attempt(() => decodeURI(pathname));
      const disk = attempt(() => decodeURIComponent(pathname));
      if (url === null || disk === null || disk.includes('\0')) return null;
      // After any basePath or assetPrefix. Next 16 keeps the files of its dev server in `dev/`, Next 15 does not.
      const chunk = /^(?:.*\/)?_next\/static\/(.+)$/.exec(disk)?.[1];
      // A module that Turbopack replaced by a hot update. Its lines are counted from its own start, not that of the chunk.
      const updated = chunk && new URLSearchParams(search).get('id');
      if (updated) {
        const id = /^\[project\]\/(.+?)(?: [[(].*)?$/.exec(attempt(() => decodeURIComponent(updated)) ?? '');
        return id && { relative: id[1], turbopackProject: true, served: true, fileOnly: true };
      }
      if (chunk) return { generatedCandidates: [`${distPrefix}/dev/static/${chunk}`, `${distPrefix}/static/${chunk}`], served: true, generatedOnly: true };
      const strip = (p) => (typeof base === 'string' && base.startsWith('/') && base !== '/' && p.startsWith(base) ? `/${p.slice(base.length)}` : p);
      const fsPath = extractFsPath(strip(disk));
      return {
        served: true,
        ...(fsPath ? { fsPath } : { relative: strip(disk) }),
        vite: { pathname: strip(url), search, timestamp: Number(new URLSearchParams(search).get('t') ?? 0) || 0 },
      };
    };
    if (/^https?:\/\//i.test(file)) {
      const url = attempt(() => new URL(file));
      return url && isAllowedHttpOrigin(url.origin, pageOrigin) ? served(url.pathname, url.search) : null;
    }
    if (/^file:/i.test(file)) {
      const fsPath = attempt(() => fileURLToPath(file));
      return fsPath && { fsPath, served: false };
    }
    const [bare] = file.split(/[?#]/, 1);
    if (file.startsWith('/@fs/')) return served(bare, /\?[^#]*/.exec(file)?.[0] ?? '');
    const webpack = /^webpack:\/\/[^/]*\/(.+)$/.exec(bare);
    if (webpack) return { relative: webpack[1], served: true };
    const turbopack = TURBOPACK_PROJECT.exec(bare);
    if (turbopack) return { relative: turbopack[1], turbopackProject: true, served: true };
    const internal = WEBPACK_INTERNAL.exec(bare); // eval-source-map: the line is that of the generated code
    if (internal) return { relative: internal[1].replace(/^\.\//, ''), served: true, fileOnly: true };
    if (!bare || /^[a-z][a-z0-9+.-]+:/i.test(bare) || bare === 'eval' || bare.startsWith('<')) return null; // vite:, node:, chrome-extension: ...
    return path.isAbsolute(bare) || /^[A-Za-z]:[\\/]/.test(bare) ? { fsPath: bare, served: false } : { relative: slashes(bare), served: false };
  }

  // ---------- Vite ----------
  // Read on each use: Vite 6 and later have one graph per environment and warn about the old property.
  const moduleGraph = () => viteServer?.environments?.client?.moduleGraph ?? viteServer?.moduleGraph ?? null;

  function remember(url, mod, rel) {
    const { map, code } = mod.transformResult ?? {};
    const hasMap = isV3(map);
    if (!hasMap && typeof code !== 'string') return;
    const versions = viteHistory.get(url) ?? new Map();
    const timestamp = Number(mod.lastHMRTimestamp ?? 0);
    versions.delete(timestamp);
    versions.set(timestamp, { absFile: mod.file, rel, map: hasMap ? map : null, code: hasMap ? null : code });
    if (versions.size > MAX_VERSIONS_PER_MODULE) versions.delete(versions.keys().next().value);
    viteHistory.delete(url);
    viteHistory.set(url, versions);
    if (viteHistory.size > MAX_VITE_HISTORY_MODULES) viteHistory.delete(viteHistory.keys().next().value);
  }

  // Keeps the maps of a changed file and everything that imports it, which Vite is about to drop. The page still runs those
  // versions. Runs inside Vite's file watcher, so it must never throw.
  function snapshotViteModules(changedFile) {
    try {
      const graph = moduleGraph();
      if (typeof changedFile !== 'string' || !changedFile || typeof graph?.getModulesByFile !== 'function') return;
      const todo = [...(graph.getModulesByFile(changedFile) ?? graph.getModulesByFile(slashes(changedFile)) ?? [])];
      const visited = new Set();
      while (todo.length && visited.size < MAX_VITE_HISTORY_MODULES) {
        const mod = todo.pop();
        if (!mod || visited.has(mod)) continue;
        visited.add(mod);
        const rel = mod.transformResult && mod.file ? toProjectRelative(mod.file) : null;
        if (rel) remember(mod.url, mod, rel);
        todo.push(...(mod.importers ?? []));
      }
    } catch {
      // without a snapshot, old frames are shown without a line
    }
  }

  // { rel, absFile, map, code, exactVersion } or null. Only the version the frame came from counts as exact.
  function lookupViteModule({ pathname, search, timestamp }) {
    if (!viteServer) return null;
    const urls = moduleGraph()?.urlToModuleMap;
    const kept = search.slice(1).split('&').filter((p) => p && !/^(?:t|import)(?:=.*)?$/.test(p)).join('&');
    let fallback = null;
    for (const cand of new Set([pathname + search, pathname + (kept && `?${kept}`), pathname])) {
      const mod = urls?.get(cand);
      const rel = mod?.file ? toProjectRelative(mod.file) : null;
      if (rel && mod.transformResult && Number(mod.lastHMRTimestamp ?? 0) === timestamp) {
        remember(cand, mod, rel);
        const { map, code } = mod.transformResult;
        return { rel, absFile: mod.file, map: map ?? null, code: typeof code === 'string' ? code : null, exactVersion: true };
      }
      if (mod && !rel) continue;
      const old = viteHistory.get(cand)?.get(timestamp);
      if (old && toProjectRelative(old.absFile)) return { ...old, exactVersion: true };
      if (rel) fallback ??= { rel, absFile: mod.file, map: null, code: null, exactVersion: false };
    }
    return fallback;
  }

  // Whether the browser got the file exactly as it is on disk, so that its line numbers are the real ones.
  function isUntransformedViteFile(absFile, code) {
    if (typeof code !== 'string') return false;
    const file = readable(absFile, MAX_SOURCE_BYTES, SOURCE_CODE_EXTS);
    return Boolean(file) && attempt(() => readFile(file.real, 'utf8')) === code;
  }

  // ---------- source maps ----------
  function compile(rawMap) {
    if (!isV3(rawMap)) return null;
    if (!compiledMaps.has(rawMap)) compiledMaps.set(rawMap, attempt(() => new SourceMap(rawMap)));
    return compiledMaps.get(rawMap);
  }
  const unchanged = (entry, stat) => entry && entry.mtimeMs === stat.mtimeMs && entry.size === stat.size;
  const stamp = ({ mtimeMs, size }) => ({ mtimeMs, size });

  // { real, rawMap } or null
  function loadMapFile(candidate) {
    const file = readable(candidate, MAX_MAP_BYTES, new Set(['.map']));
    if (!file) return null;
    let entry = diskMaps.get(file.real);
    if (!unchanged(entry, file.stat)) {
      const rawMap = attempt(() => JSON.parse(readFile(file.real, 'utf8')));
      entry = { ...stamp(file.stat), rawMap: isV3(rawMap) ? rawMap : null };
      diskMaps.set(file.real, entry);
    }
    return entry.rawMap && { real: file.real, rawMap: entry.rawMap };
  }

  // { rawMap, mapDir } or null
  function loadDiskSourceMap(absGeneratedFile) {
    const file = readable(absGeneratedFile, MAX_SOURCE_BYTES, ALLOWED_READ_EXTS);
    if (!file) return null;
    const { real, stat } = file;
    let entry = generatedFiles.get(real);
    if (!unchanged(entry, stat)) {
      entry = { ...stamp(stat), ...findMap(real) };
      generatedFiles.set(real, entry);
    }
    if (entry.mapKind === 'inline') return { rawMap: entry.rawMap, mapDir: path.dirname(real) };
    const map = entry.mapKind === 'file' ? loadMapFile(entry.mapPath) : null;
    return map && { rawMap: map.rawMap, mapDir: path.dirname(map.real) };
  }
  function findMap(real) {
    const none = { mapKind: 'none' };
    const content = attempt(() => readFile(real, 'utf8'));
    if (content === null) return none;
    const target = sourceMappingUrl(content);
    if (target?.startsWith('data:')) {
      const data = /^data:application\/json(?:;[^,]*)?;base64,([A-Za-z0-9+/=]+)$/.exec(target)?.[1];
      if (!data || data.length * 0.75 > MAX_MAP_BYTES) return none;
      const rawMap = attempt(() => JSON.parse(Buffer.from(data, 'base64').toString('utf8')));
      return isV3(rawMap) ? { mapKind: 'inline', rawMap } : none;
    }
    if (target && /^[a-z][a-z0-9+.-]*:/i.test(target)) return none; // never fetched
    const decoded = target && attempt(() => decodeURIComponent(target));
    if (target && (decoded === null || decoded.includes('\0'))) return none;
    const candidate = target === null ? `${real}.map` : path.resolve(path.dirname(real), decoded);
    const map = loadMapFile(candidate);
    return map ? { mapKind: 'file', mapPath: map.real } : none;
  }

  function originalFile(source, sourceRoot, mapDir) {
    const hasScheme = (s) => /^[a-z][a-z0-9+.-]+:/i.test(s);
    let file = source.replace(/\?[^/]*$/, '');
    if (typeof sourceRoot === 'string' && sourceRoot && !hasScheme(sourceRoot) && !hasScheme(file) && !path.isAbsolute(file)) file = path.join(sourceRoot, file);
    let candidates;
    if (/^file:/i.test(file)) candidates = [attempt(() => fileURLToPath(file))];
    else if (/^webpack:\/\/[^/]*\//.test(file)) candidates = inRoots(file.replace(/^webpack:\/\/[^/]*\//, ''));
    else if (TURBOPACK_PROJECT.test(file)) candidates = turbopackCandidates(TURBOPACK_PROJECT.exec(file)[1]);
    else if (WEBPACK_INTERNAL.test(file)) candidates = inRoots(WEBPACK_INTERNAL.exec(file)[1].replace(/^\.\//, ''));
    else if (hasScheme(file)) candidates = [];
    else if (path.isAbsolute(file)) candidates = [file, ...inRoots(file)];
    else candidates = [path.resolve(mapDir, file)];
    for (const candidate of candidates) {
      const rel = candidate && toProjectRelative(candidate);
      if (rel) return rel;
    }
    return null;
  }

  // { file, line, column?, name? }, or null when the map says nothing about that generated line.
  function applySourceMap(rawMap, mapDir, line, column) {
    const map = positiveInt(line) && compile(rawMap);
    if (!map) return null;
    const row = line - 1;
    const col = Math.max(0, (column ?? 1) - 1);
    const original = (entry) => {
      const source = entry?.originalSource;
      if (typeof source !== 'string' || !source) return null;
      const sourceRoot = sectionSourceRootFor(rawMap, entry.generatedLine, entry.generatedColumn);
      const hasRoot = Array.isArray(rawMap.sections) && typeof sourceRoot === 'string' && source.startsWith(sourceRoot);
      return originalFile(source, hasRoot ? undefined : sourceRoot, mapDir);
    };
    const entry = map.findEntry(row, col);
    if (entry?.generatedLine === row) {
      const file = original(entry);
      return file && { file, line: entry.originalLine + 1, ...(column != null && { column: entry.originalColumn + 1 }), ...(entry.name && { name: entry.name }) };
    }
    // The line may still have mappings further right, for example after its indentation. The first of them gives the line.
    const last = map.findEntry(row, Number.MAX_SAFE_INTEGER);
    if (last?.generatedLine !== row) return null;
    let lo = col + 1;
    let hi = last.generatedColumn;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (map.findEntry(row, mid)?.generatedLine === row) hi = mid;
      else lo = mid + 1;
    }
    const first = map.findEntry(row, lo);
    const file = original(first);
    return file && { file, line: first.originalLine + 1 };
  }

  // ---------- locations ----------
  // `trustLocalLines`: a path on this machine comes from a program that ran the file itself, so its line numbers are real. Only
  // for what the hub has read from the server (src/server-logs.js), never for text from the browser.
  function resolveLocation({ file, line, column, rawUrl = false }, { pageOrigin = null, trustLocalLines = false } = {}, memo = null) {
    const key = [rawUrl ? 1 : 0, trustLocalLines ? 1 : 0, pageOrigin ?? '', file, line ?? '', column ?? ''].join('\0');
    if (memo?.has(key)) return memo.get(key);
    const result = locate({ file, line: positiveInt(line), column: positiveInt(column), rawUrl }, pageOrigin, trustLocalLines);
    memo?.set(key, result);
    return result;
  }
  function locate({ file, line, column, rawUrl }, pageOrigin, trustLocalLines) {
    const parsed = parseCandidateLocation(file, { pageOrigin });
    if (!parsed) return null;
    if (parsed.generatedOnly) {
      const bundle = parsed.generatedCandidates.flatMap(inRoots).find((abs) => readable(abs, MAX_SOURCE_BYTES, ALLOWED_READ_EXTS));
      const map = line && bundle ? loadDiskSourceMap(bundle) : null;
      return map && applySourceMap(map.rawMap, map.mapDir, line, column);
    }
    const as = (rel) => ({ file: rel, ...(line && { line }), ...(line && column && { column }) });
    if (trustLocalLines && !parsed.served) {
      const found = findOnDisk(parsed);
      if (found) {
        const map = line ? loadDiskSourceMap(found.absFile) : null;
        return (map && applySourceMap(map.rawMap, map.mapDir, line, column)) ?? as(found.rel);
      }
      const bundle = findGeneratedOnDisk(parsed); // for its map only: a bundle is never the source
      const map = line && bundle ? loadDiskSourceMap(bundle) : null;
      return map && applySourceMap(map.rawMap, map.mapDir, line, column);
    }
    if (!rawUrl && !parsed.served) {
      const found = findOnDisk(parsed);
      return found && as(found.rel);
    }
    // The browser's line numbers are those of the generated code. Without proof of the original ones, only the file is given.
    const mod = parsed.vite ? lookupViteModule(parsed.vite) : null;
    if (mod) {
      if (!mod.exactVersion || !line) return { file: mod.rel };
      const mapped = mod.map && applySourceMap(mod.map, path.dirname(mod.absFile), line, column);
      if (mapped) return mapped;
      return isUntransformedViteFile(mod.absFile, mod.code) ? as(mod.rel) : { file: mod.rel };
    }
    const found = findOnDisk(parsed);
    if (!found) return null;
    const map = line && !parsed.fileOnly ? loadDiskSourceMap(found.absFile) : null;
    return (map && applySourceMap(map.rawMap, map.mapDir, line, column)) ?? { file: found.rel };
  }

  function resolveSource(source, { pageOrigin = null } = {}, memo = null) {
    try {
      const valid = validateRawSource(source);
      if (!valid) return null;
      // The first frame of the project wins, even without a line: a caller further down is a different place.
      const frames = valid.candidateFrames.length ? valid.candidateFrames.map((f) => ({ ...f, rawUrl: true })) : [valid];
      for (const frame of frames) {
        const hit = resolveLocation(frame, { pageOrigin }, memo);
        if (!hit) continue;
        const { name: _, ...found } = hit;
        return { ...found, ...(valid.framework && { framework: valid.framework }) };
      }
      return null;
    } catch {
      return null;
    }
  }

  // ---------- paths in text ----------
  // Relative to the project, or else without the folders, which can hold a user name.
  function sanitizeAbsPath(rawAbs) {
    const [bare] = rawAbs.split(/[?#]/, 1);
    const abs = attempt(() => decodeURIComponent(bare)) ?? bare;
    const p = slashes(abs);
    if (/^(?:\/(?:home|Users)\/[^/]+|[A-Za-z]:\/Users\/[^/]+)\/?$/i.test(p) || path.resolve(abs) === homedir()) return '~';
    if (path.isAbsolute(abs) && !isSecretForPathOutput(p)) {
      const real = toProjectRelative(abs, { allowNodeModules: true });
      if (real) return real;
      for (const root of [getRoot(), cwd]) {
        const rel = root ? path.relative(root, path.resolve(abs)) : '';
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
      }
    }
    const lib = p.lastIndexOf('/node_modules/');
    return lib >= 0 ? p.slice(lib + 1) : path.posix.basename(p);
  }
  const fromFileUrl = (url) => attempt(() => fileURLToPath(url)) ?? url.replace(/^file:\/\//i, '');

  // For the file of a stack frame, where any absolute path is one of this machine.
  function sanitizeFrameLocation(rawFile) {
    const fs = /^(?:https?:\/\/[^/\s)]+)?(\/@fs\/.+)$/i.exec(rawFile);
    if (fs) return sanitizeAbsPath(extractFsPath(fs[1]));
    if (/^file:\/\//i.test(rawFile)) return sanitizeAbsPath(fromFileUrl(rawFile));
    if (/^[A-Za-z]:[\\/]/.test(rawFile) || /^\/(?!\/)/.test(rawFile)) return sanitizeAbsPath(rawFile);
    return rawFile;
  }
  // For prose, where `/settings/profile` is a route: only what is clearly a path on this machine.
  const CHARS = '[^\\s):?#,"\'`]';
  function sanitizeMessageLine(line) {
    const known = [getRoot(), cwd, homedir()].filter((p) => p && p.length > 1).map((p) => `${escapeRegExp(p)}(?![\\w.-])${CHARS}*`);
    const local = new RegExp(`(?<![\\w.%~-])(?:${[...known, `/(?:home|Users)/[^/\\s):?#,"'\`]+/${CHARS}*`, `/root/${CHARS}*`].join('|')})`, 'g');
    return line
      .replace(new RegExp(`(?:https?://[^/\\s)]+)?(/@fs/(?:[A-Za-z]:/)?${CHARS}+)`, 'gi'), (_, p) => sanitizeAbsPath(extractFsPath(p)))
      .replace(new RegExp(`file://(?:/?[A-Za-z]:/)?${CHARS}+`, 'gi'), (url) => sanitizeAbsPath(fromFileUrl(url)))
      .replace(new RegExp(`(?<![A-Za-z])[A-Za-z]:[\\\\/](?!/)${CHARS}+`, 'g'), (p) => sanitizeAbsPath(p))
      .replace(local, (p) => sanitizeAbsPath(p));
  }

  // ---------- stacks and captures ----------
  // `mapped` is the text with project locations, or null when no line could be mapped; `primary` where the error came from.
  function resolveStack(stackText, { pageOrigin = null, inputCap = MAX_STACK_INPUT_CHARS, trustLocalLines = false } = {}, memo = new Map()) {
    try {
      if (typeof stackText !== 'string' || !stackText) return { mapped: null, primary: null, resolvedCount: 0 };
      const cap = Math.min(inputCap ?? MAX_STACK_INPUT_CHARS, MAX_STACK_INPUT_CHARS);
      const all = stackText.slice(0, cap).split(/\r?\n/);
      const cutLine = stackText.length >= cap ? all.length - 1 : -1; // its line number may have lost digits
      let primary = null;
      let resolvedCount = 0;
      const lines = all.slice(0, MAX_STACK_LINES).map((line, i) => {
        const frame = i === cutLine ? null : parseStackLine(line);
        if (!frame) return sanitizeMessageLine(line);
        const hit = resolveLocation({ ...frame, rawUrl: true }, { pageOrigin, trustLocalLines }, memo);
        const python = frame.lang === 'python';
        // Python lists the failing call last, JavaScript first.
        if (hit && (python || !primary)) primary = { file: hit.file, ...(hit.line && { line: hit.line }), ...(hit.column && { column: hit.column }) };
        if (hit?.line) {
          resolvedCount++;
          const name = frame.fn || hit.name;
          if (python) return `${frame.indent}File "${hit.file}", line ${hit.line}${name ? `, in ${name}` : ''}`;
          return `${frame.indent}at ${name ? `${name} (${formatSourceLocation(hit)})` : formatSourceLocation(hit)}`;
        }
        const at = line.lastIndexOf(frame.file);
        return line.slice(0, at) + sanitizeFrameLocation(frame.file) + line.slice(at + frame.file.length);
      });
      if (!resolvedCount) return { mapped: null, primary, resolvedCount };
      let mapped = lines[0].slice(0, MAX_MAPPED_OUTPUT_CHARS);
      for (const line of lines.slice(1)) {
        if (mapped.length + 1 + line.length > MAX_MAPPED_OUTPUT_CHARS) break;
        mapped += `\n${line}`;
      }
      return { mapped, primary, resolvedCount };
    } catch {
      return { mapped: null, primary: null, resolvedCount: 0 };
    }
  }

  // The capture with everything resolved by the hub itself. What the page claims about project paths is dropped first.
  // `lookupServerError(hubInstanceId, serverId)` gives the hub's own record of a server error, which replaces what the page says.
  function resolveContext(context, { lookupServerError = null } = {}) {
    const out = stripEnrichedSources(context);
    if (!isObject(context)) return out;
    const pageOrigin = originOf(context.url);
    const memo = new Map();
    const enrich = (item, raw) => {
      const source = resolveSource(raw?.source, { pageOrigin }, memo);
      if (source) item.source = source;
    };
    if (isObject(out.pickedElement)) enrich(out.pickedElement, context.pickedElement);
    if (Array.isArray(out.elements)) {
      out.elements.map((item, i) => [item, context.elements[i]]).filter(([, raw]) => raw?.source).slice(0, MAX_ELEMENTS_TO_RESOLVE)
        .forEach(([item, raw]) => enrich(item, raw));
    }
    if (Array.isArray(out.auditFindings)) {
      out.auditFindings.slice(0, MAX_AUDIT_GROUPS_TO_RESOLVE).forEach((item, i) => isObject(item) && enrich(item, context.auditFindings[i]));
    }
    const enrichText = (item, text, inputCap, field) => {
      const { primary, mapped } = resolveStack(text, { pageOrigin, inputCap }, memo);
      if (primary) item.source = primary;
      if (mapped) item[field] = mapped;
    };
    const redacted = context.annotations?.tools?.redact > 0;
    // Puts the hub's own record of a server error in place of what the page says. Says whether there is one.
    const takeServerRecord = (p) => {
      if (p.kind !== 'server' || typeof p.hubInstanceId !== 'string' || !Number.isInteger(p.serverId)) return false;
      const auth = lookupServerError?.(p.hubInstanceId, p.serverId);
      if (!auth) return false;
      if (auth.source) p.source = auth.source;
      p.latestAt = auth.at;
      if (redacted) return true; // the page has taken out what the user covered, and the hub's texts would bring it back
      Object.assign(p, { summary: auth.summary, detail: auth.detail });
      if (auth.mappedDetail) p.mappedDetail = auth.mappedDetail;
      if (auth.correlated) p.correlated = auth.correlated;
      return true;
    };
    if (Array.isArray(out.triageProblems)) {
      const known = new Set();
      for (const p of out.triageProblems) {
        if (!isObject(p)) continue;
        delete p.correlated; // only the hub knows
        if (takeServerRecord(p)) known.add(p);
      }
      for (const p of out.triageProblems.filter((x) => !known.has(x) && typeof x?.detail === 'string' && x.kind !== 'network' && x.kind !== 'resource').slice(0, 10)) {
        enrichText(p, p.detail, RECORDER_DETAIL_CAP, 'mappedDetail');
      }
    }
    if (Array.isArray(out.console)) {
      for (const x of out.console.filter((e) => e?.level === 'error' && typeof e.text === 'string').slice(-8)) enrichText(x, x.text, RECORDER_CONSOLE_CAP, 'mappedText');
    }
    const resolveTimeline = (timeline, rawTimeline) => {
      // The latest ones, which are those nearest to the problem.
      timeline.map((ev, i) => [ev, rawTimeline[i]]).filter(([ev, raw]) => ev?.kind === 'action' && raw.source).slice(-MAX_REPLAY_ACTIONS_TO_RESOLVE)
        .forEach(([ev, raw]) => enrich(ev, raw));
      for (const ev of timeline) if (isObject(ev)) takeServerRecord(ev);
      const isStack = (ev) => (ev?.kind === 'console' && ev.level === 'error' && typeof ev.text === 'string') || (['exception', 'rejection'].includes(ev?.kind) && typeof ev.detail === 'string');
      for (const ev of timeline.filter(isStack).slice(-8)) {
        if (ev.kind === 'console') enrichText(ev, ev.text, RECORDER_CONSOLE_CAP, 'mappedText');
        else enrichText(ev, ev.detail, RECORDER_DETAIL_CAP, 'mappedDetail');
      }
    };
    for (const key of ['replay', 'flow']) {
      if (isObject(out[key]) && Array.isArray(out[key].timeline)) resolveTimeline(out[key].timeline, context[key].timeline);
    }
    return out;
  }

  function sanitizeText(text) {
    if (typeof text !== 'string' || !text) return text;
    return text.split(/\r?\n/).map((line) => {
      const frame = parseStackLine(line);
      if (frame) {
        const at = line.lastIndexOf(frame.file);
        if (at >= 0) line = line.slice(0, at) + sanitizeFrameLocation(frame.file) + line.slice(at + frame.file.length);
      }
      return sanitizeMessageLine(line);
    }).join('\n');
  }

  return { resolveLocation, resolveSource, resolveStack, resolveContext, sanitizeText, snapshotViteModules };
}
