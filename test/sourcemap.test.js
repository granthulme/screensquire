import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { SourceMap } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { compile } from 'svelte/compiler';
import WebSocket from 'ws';
import { Chat } from '../src/chat.js';
import { loadConfig } from '../src/config.js';
import { startHub } from '../src/hub.js';
import { createSourceResolver, formatSourceLocation, originOf, stripEnrichedSources } from '../src/sourcemap.js';
import { componentName, extractElementSource, formatSourceHint } from '../widget/context.js';
import { copyText } from '../widget/dom.js';
import { parseLocationToken, parseStackFrames, parseStackLine } from '../widget/stack.js';

const made = [];
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

// A project folder. Values are the contents of its files.
function project(files = {}) {
  const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), 'screensquire-src-')));
  made.push(cwd);
  const write = (rel, content) => {
    const file = path.join(cwd, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
    return file;
  };
  for (const [rel, content] of Object.entries(files)) write(rel, content);
  return { cwd, write, at: (rel) => path.join(cwd, rel) };
}

const VLQ = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function vlq(n) {
  let v = n < 0 ? (-n << 1) | 1 : n << 1;
  let out = '';
  do {
    const digit = v & 31;
    v >>>= 5;
    out += VLQ[v ? digit | 32 : digit];
  } while (v);
  return out;
}
// `lines` holds, per generated line, segments [column, source, line, column, name?], all counted from 0.
function sourceMap(sources, lines, more = {}) {
  let last = [0, 0, 0, 0];
  const mappings = lines.map((segments) => {
    last = [0, ...last.slice(1)];
    return segments.map((seg) => {
      const text = seg.map((v, i) => vlq(v - (last[i] ?? 0))).join('');
      last = seg.map((v) => v).concat(last.slice(seg.length));
      return text;
    }).join(',');
  }).join(';');
  return { version: 3, sources, names: [], mappings, ...more };
}
// Generated line n, column 1 is original line n + shift, column 3.
const shifted = (source, count, shift) => sourceMap([source], Array.from({ length: count }, (_, i) => [[0, 0, i + shift, 2]]));

const mod = (url, file, more = {}) => ({ url, file, importers: new Set(), lastHMRTimestamp: 0, transformResult: null, ...more });
function graphOf(...mods) {
  return {
    urlToModuleMap: new Map(mods.map((m) => [m.url, m])),
    getModulesByFile: (file) => {
      const hits = mods.filter((m) => m.file === file);
      return hits.length ? new Set(hits) : undefined;
    },
  };
}
const vite = (root, graph, more = {}) => ({ config: { root, base: '/' }, resolvedUrls: { local: ['http://localhost:5173/'] }, environments: { client: { moduleGraph: graph } }, ...more });
const raw = (file, line, column) => ({ file, line, column, rawUrl: true });
const APP = 'http://localhost:5173/src/App.tsx';

// ---------- widget/stack.js ----------
test('stack lines of Chromium, Firefox and Safari are read', () => {
  const url = 'http://localhost:5173/src/App.tsx?t=1234';
  const read = (text) => {
    const { fn, file, line, column } = parseStackLine(text);
    return [fn, file, line, column];
  };
  for (const [text, expected] of [
    [`    at render (${url}:42:15)`, ['render', url, 42, 15]],
    [`at async load (${url}:42:15)`, ['load', url, 42, 15]],
    [`at new Foo (${url}:42:15)`, ['Foo', url, 42, 15]],
    [`at Object.go [as run] (${url}:42:15)`, ['Object.go [as run]', url, 42, 15]],
    [`at ${url}:42:15`, ['', url, 42, 15]],
    [`at page (http://localhost:3000/app/(shop)/page.js:3:4)`, ['page', 'http://localhost:3000/app/(shop)/page.js', 3, 4]],
    [`render@${url}:42:15`, ['render', url, 42, 15]],
    [`@${url}:42:15`, ['', url, 42, 15]],
    [`go@http://localhost:5173/@fs/home/x/a.js:4:5`, ['go', 'http://localhost:5173/@fs/home/x/a.js', 4, 5]],
    ['at f (C:\\proj\\src\\App.tsx:12:4)', ['f', 'C:\\proj\\src\\App.tsx', 12, 4]],
    ['at f (http://[::1]:5173/a.js:7:8)', ['f', 'http://[::1]:5173/a.js', 7, 8]],
    ['at f (file:///proj/a.js:7)', ['f', 'file:///proj/a.js', 7, null]],
  ]) assert.deepEqual(read(text), expected, text);
  assert.equal(parseStackLine('\t at f (a.js:1:2)').indent, '\t ');

  for (const text of [
    'at f (<anonymous>)', 'at Array.map (<anonymous>:1:2)', 'at f (native code)', 'at eval (eval at go (http://localhost/a.js:1:2), <anonymous>:1:1)',
    'TypeError: boom', 'at http://localhost:5173', 'at least 3 items in /home/alice/x.js:3', 'mail me@example.com about /home/alice/x.js:4', '',
    `at f (${'x'.repeat(1000)}:1:2)`,
  ]) assert.equal(parseStackLine(text), null, text.slice(0, 60));
  assert.equal(parseLocationToken('a.js:0:3'), null);
  assert.equal(parseLocationToken('a.js'), null);
});

test('frames are limited, transformed, and read in linear time', () => {
  const stack = `Error: x\n${'at f (http://localhost/a.js:1:2)\n'.repeat(60)}`;
  assert.equal(parseStackFrames(stack).length, 39);
  const [first] = parseStackFrames(stack, { maxLines: 2, transformFile: (f) => f.toUpperCase() });
  assert.deepEqual(first, { fn: 'f', file: 'HTTP://LOCALHOST/A.JS', line: 1, column: 2, rawLine: 'at f (http://localhost/a.js:1:2)', lineIndex: 1 });
  assert.deepEqual(parseStackFrames(null), []);
  const began = performance.now();
  for (const nasty of ['('.repeat(900) + ')', ':1'.repeat(450), ')'.repeat(900), '@'.repeat(900)]) {
    for (let i = 0; i < 200; i++) parseStackFrames(`at ${nasty}\n`.repeat(40));
  }
  assert.ok(performance.now() - began < 5000);
});

// ---------- widget/context.js ----------
const LIB_STACK = `Error: react-stack-top-frame
    at exports.jsxDEV (http://localhost:5173/node_modules/.vite/deps/chunk-ABCD.js:250:30)
    at jsxDEV (http://localhost:5173/.cache/deps/react_jsx-dev-runtime.js?v=1a2b3c4d:9:2)
    at refresh (http://localhost:5173/@react-refresh:10:2)
    at client (http://localhost:5173/@vite/client:9:9)
    at virtual (http://localhost:5173/@id/__x00__virtual:1:1)`;
const withFiber = (fiber) => ({ __reactFiber$x: fiber });

test('React 18 gives the original location, of the element or the nearest component above it', () => {
  const _debugSource = { fileName: '/proj/src/Card.tsx', lineNumber: 12, columnNumber: 5 };
  const expected = { file: '/proj/src/Card.tsx', line: 12, column: 5, framework: 'react' };
  assert.deepEqual(extractElementSource(withFiber({ type: 'div', _debugSource })), expected);
  assert.deepEqual(extractElementSource(withFiber({ type: 'div', return: { type: 'p', return: { type() {}, _debugSource } } })), expected);
});

test('React 19 gives the project frames of its stack, and never those of libraries', () => {
  const frames = Array.from({ length: 8 }, (_, i) => `    at C${i} (http://localhost:5173/src/F${i}.tsx?t=5:${i + 1}:3)`).join('\n');
  const user = { type() {}, _debugStack: { stack: `${LIB_STACK}\n${frames}` } };
  for (const fiber of [user, { type: 'div', _debugStack: { stack: LIB_STACK }, return: user }]) {
    const source = extractElementSource(withFiber(fiber));
    assert.deepEqual({ ...source, candidateFrames: source.candidateFrames.map((f) => f.fn) }, {
      file: 'http://localhost:5173/src/F0.tsx?t=5', line: 1, column: 3, framework: 'react', rawUrl: true, candidateFrames: ['C0', 'C1', 'C2', 'C3', 'C4', 'C5'],
    });
  }
  assert.equal(extractElementSource(withFiber({ type: 'div', _debugStack: { stack: LIB_STACK } })), null);
});

test('Vue, Svelte 4, Svelte 5 and Astro sources are read, each with its own way of counting', () => {
  assert.deepEqual(
    extractElementSource({ parentElement: { __vueParentComponent: { type: {}, parent: { type: { __file: '/proj/src/App.vue' } } } } }),
    { file: '/proj/src/App.vue', framework: 'vue' },
  );
  const five = { __svelte_meta: { parent: null, loc: { file: 'src/lib/PricingCard.svelte', line: 6, column: 2 } } };
  assert.deepEqual(extractElementSource({ parentElement: five }), { file: 'src/lib/PricingCard.svelte', line: 6, column: 3, framework: 'svelte' });
  assert.equal(componentName(five), 'PricingCard');
  const four = { __svelte_meta: { loc: { file: 'src/Old.svelte', line: 5, column: 0, char: 80 } } };
  assert.deepEqual(extractElementSource(four), { file: 'src/Old.svelte', line: 6, column: 1, framework: 'svelte' });

  const astro = (loc) => ({ getAttribute: (name) => ({ 'data-astro-source-file': '/proj/src/pages/index.astro', 'data-astro-source-loc': loc })[name] ?? null });
  assert.deepEqual(extractElementSource(astro('14:7')), { file: '/proj/src/pages/index.astro', line: 14, column: 7, framework: 'astro' });
  assert.deepEqual(extractElementSource(astro('14')), { file: '/proj/src/pages/index.astro', line: 14, framework: 'astro' });
  assert.deepEqual(extractElementSource(astro('nonsense')), { file: '/proj/src/pages/index.astro', framework: 'astro' });
  assert.equal(extractElementSource({}), null);
  assert.equal(extractElementSource(null), null);
});

test('the installed Svelte 5 compiler counts lines from 1 and columns from 0', () => {
  const { js } = compile('<p>one</p>\n\n<div>\n  <button>two</button>\n</div>\n', { dev: true, filename: 'Card.svelte' });
  assert.match(js.code.replace(/\s+/g, ''), /\[1,0\],\[3,0,\[\[4,2\]\]\]/);
});

test('the short hint has no home folder, and a line only when it is the original one', () => {
  for (const [file, expected] of [
    ['http://localhost:5173/src/App.tsx?t=5', 'src/App.tsx'],
    ['/@fs/home/alice/work/Card.tsx', 'work/Card.tsx'],
    ['http://localhost:5173/@fs/home/alice/work/Card.tsx', 'work/Card.tsx'],
    ['/home/alice/Card.tsx', 'Card.tsx'],
    ['/root/Card.tsx', 'Card.tsx'],
    ['C:\\Users\\alice\\Card.tsx', 'Card.tsx'],
    ['file:///C:/Users/alice/Card.tsx', 'Card.tsx'],
    ['file:///Users/alice/Card.tsx', 'Card.tsx'],
    ['/@fs/C:/Users/alice/Card.tsx', 'Card.tsx'],
    ['/home/alice/work/shop/src/ui/Card.tsx', 'src/ui/Card.tsx'],
    ['/mnt/disk/a/b/Card.tsx', 'b/Card.tsx'],
  ]) {
    assert.equal(formatSourceHint({ file, line: 7, rawUrl: true }), expected, file);
    assert.equal(formatSourceHint({ file, line: 7 }), `${expected}:7`, file);
  }
  assert.equal(formatSourceHint(null), '');
  assert.equal(formatSourceHint({ file: `src/${'x'.repeat(300)}.tsx`, line: 12 }).length, 120);
});

// ---------- source maps ----------
test('SourceMap.findEntry() of Node behaves as the resolver expects', () => {
  const map = new SourceMap(sourceMap(['a.ts'], [[[0, 0, 0, 0]], [[4, 0, 9, 2]]]));
  assert.equal(map.findEntry(1, 4).originalLine, 9);
  assert.equal(map.findEntry(1, 0).generatedLine, 0, 'the last entry of an earlier line');
  assert.equal(map.findEntry(1, Number.MAX_SAFE_INTEGER).generatedLine, 1);
  assert.equal(map.findEntry(8, Number.MAX_SAFE_INTEGER).generatedLine, 1, 'not a mapping of that line');
});

test('maps on disk are found inline, by their comment and next to the file', () => {
  const map = sourceMap(['../src/App.tsx'], [[[0, 0, 0, 0]], [[4, 0, 9, 2], [10, 0, 11, 6]]]);
  const inline = `x\n    y\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}`;
  const p = project({
    'src/App.tsx': 'app',
    'dist/inline.js': inline,
    'dist/named.js': '// "sourceMappingURL=wrong"\nx\n//# sourceMappingURL=maps/named.map\n',
    'dist/maps/named.map': JSON.stringify({ ...map, sources: ['../../src/App.tsx'] }),
    'dist/beside.js': 'x\n    y\n',
    'dist/beside.js.map': JSON.stringify({ ...map, sources: ['App.tsx'], sourceRoot: '../src' }),
  });
  const { resolveLocation } = createSourceResolver({ cwd: p.cwd });
  for (const name of ['inline', 'named', 'beside']) {
    const file = `http://localhost:3000/dist/${name}.js`;
    assert.deepEqual(resolveLocation(raw(file, 2, 5)), { file: 'src/App.tsx', line: 10, column: 3 }, name);
    assert.deepEqual(resolveLocation(raw(file, 2, 11)), { file: 'src/App.tsx', line: 12, column: 7 }, name);
    for (const column of [1, null]) assert.deepEqual(resolveLocation(raw(file, 2, column)), { file: 'src/App.tsx', line: 10 }, `${name}, column ${column}`);
    assert.deepEqual(resolveLocation(raw(file, 40, 1)), { file: `dist/${name}.js` }, 'no mapping, no line');
  }
});

test('files are read once: found maps and missing ones are both remembered', () => {
  const p = project({ 'src/plain.js': 'x\n', 'dist/a.js': 'x\n', 'dist/a.js.map': JSON.stringify(shifted('../src/plain.js', 30, 2)) });
  let reads = 0;
  const readFile = (...args) => {
    reads++;
    return readFileSync(...args);
  };
  const { resolveStack } = createSourceResolver({ cwd: p.cwd, readFile });
  const stack = (file) => `Error: x\n${Array.from({ length: 20 }, (_, i) => `    at f${i} (http://localhost:3000/${file}:${i + 1}:1)`).join('\n')}`;
  assert.equal(resolveStack(stack('src/plain.js')).mapped, null);
  assert.equal(reads, 1);
  resolveStack(stack('src/plain.js'));
  assert.equal(reads, 1);
  assert.equal(resolveStack(stack('dist/a.js')).resolvedCount, 20);
  assert.equal(reads, 3, 'the file and its map');
  resolveStack(stack('dist/a.js'));
  assert.equal(reads, 3);
  p.write('dist/a.js.map', JSON.stringify(shifted('../src/plain.js', 30, 7)));
  utimesSync(p.at('dist/a.js.map'), new Date(), new Date(Date.now() + 5000));
  assert.match(resolveStack(stack('dist/a.js')).mapped, /at f0 \(src\/plain\.js:8:3\)/, 'a rebuilt map is read again');
});

// ---------- Vite ----------
test('modules of Vite 5 and Vite 6 are found, with base, version and query', () => {
  const p = project({ 'src/App.tsx': 'app', 'src/App.vue': 'vue' });
  const app = mod('/src/App.tsx', p.at('src/App.tsx'), { lastHMRTimestamp: 123, transformResult: { code: 'js', map: shifted('App.tsx', 50, 10) } });
  const sfc = mod('/src/App.vue?vue&type=script&lang.ts', p.at('src/App.vue'), { lastHMRTimestamp: 123, transformResult: { code: 'js', map: shifted('App.vue', 50, 20) } });
  const graph = graphOf(app, sfc);

  const six = vite(p.cwd, graph);
  Object.defineProperty(six, 'moduleGraph', { get: () => assert.fail('deprecated since Vite 6') });
  const five = { config: { root: p.cwd, base: '/' }, moduleGraph: graph };
  for (const viteServer of [six, five]) {
    const { resolveLocation } = createSourceResolver({ cwd: p.cwd, viteServer });
    assert.deepEqual(resolveLocation(raw(`${APP}?t=123`, 5, 1)), { file: 'src/App.tsx', line: 15, column: 3 });
    assert.deepEqual(resolveLocation(raw(`${APP}?import&t=123`, 5, 1)), { file: 'src/App.tsx', line: 15, column: 3 });
    assert.deepEqual(resolveLocation(raw('http://localhost:5173/src/App.vue?vue&type=script&lang.ts&t=123', 5, 1)), { file: 'src/App.vue', line: 25, column: 3 });
    for (const t of ['', '?t=99999']) assert.deepEqual(resolveLocation(raw(`${APP}${t}`, 5, 1)), { file: 'src/App.tsx' }, 'another version');
  }
  const based = createSourceResolver({ cwd: p.cwd, viteServer: vite(p.cwd, graph, { config: { root: p.cwd, base: '/app/' } }) });
  assert.deepEqual(based.resolveLocation(raw('http://localhost:5173/app/src/App.tsx?t=123', 5, 1)), { file: 'src/App.tsx', line: 15, column: 3 });
});

test('libraries in the cache folder of Vite are not project files, wherever it is', () => {
  const p = project({ '.cache/deps/react.js': 'x', 'src/App.tsx': 'x' });
  const { resolveStack } = createSourceResolver({ cwd: p.cwd, viteServer: vite(p.cwd, graphOf(), { config: { root: p.cwd, base: '/', cacheDir: p.at('.cache') } }) });
  assert.deepEqual(resolveStack(`Error: x\n    at lib (http://localhost:5173/.cache/deps/react.js?v=1a2b3c4d:1:1)\n    at App (${APP}:1:1)`).primary, { file: 'src/App.tsx' });
});

test('in a monorepo the root of Vite is tried before the project', () => {
  const p = project({ 'src/App.svelte': 'outer', 'apps/web/src/App.svelte': 'inner' });
  const { resolveSource } = createSourceResolver({ cwd: p.cwd, viteServer: vite(p.at('apps/web'), graphOf()) });
  assert.deepEqual(resolveSource({ file: 'src/App.svelte', line: 3, framework: 'svelte' }), { file: 'apps/web/src/App.svelte', line: 3, framework: 'svelte' });
  assert.deepEqual(resolveSource(raw('http://localhost:5173/src/App.svelte', 3)), { file: 'apps/web/src/App.svelte' });
});

test('without proof of the original line, only the file is given', () => {
  const p = project({ 'src/App.tsx': 'same\nas\nserved\n' });
  const alone = createSourceResolver({ cwd: p.cwd });
  assert.deepEqual(alone.resolveLocation(raw(`${APP}?t=1`, 42, 15)), { file: 'src/App.tsx' });
  assert.deepEqual(alone.resolveStack(`Error: x\n    at App (${APP}?t=1:42:15)`), { mapped: null, primary: { file: 'src/App.tsx' }, resolvedCount: 0 });
  // A page that leaves out `rawUrl` gets no more.
  assert.deepEqual(alone.resolveSource({ file: APP, line: 42 }), { file: 'src/App.tsx' });

  const app = mod('/src/App.tsx', p.at('src/App.tsx'));
  const { resolveLocation } = createSourceResolver({ cwd: p.cwd, viteServer: vite(p.cwd, graphOf(app)) });
  const at = () => resolveLocation(raw(APP, 2, 1));
  assert.deepEqual(at(), { file: 'src/App.tsx' });
  app.transformResult = { code: 'same\nas\nserved\n', map: null };
  assert.deepEqual(at(), { file: 'src/App.tsx', line: 2, column: 1 });
  app.transformResult = { code: 'import.meta.hot;same\nas\nserved\n', map: null };
  assert.deepEqual(at(), { file: 'src/App.tsx' });
  app.transformResult = { code: 'x', map: shifted('App.tsx', 1, 10) };
  assert.deepEqual(at(), { file: 'src/App.tsx' }, 'past the end of the map');
});

test('in a project of 500 modules, edits of one keep the maps of those that import it', () => {
  const p = project();
  const mods = [];
  const add = (name, ...importers) => {
    const m = mod(`/src/${name}`, p.write(`src/${name}`, name), { importers: new Set(importers), transformResult: { code: 'js', map: shifted(name, 40, 10) } });
    mods.push(m);
    return m;
  };
  const main = add('main.tsx');
  const app = add('App.tsx', main);
  const leaf = add('Leaf.tsx', app);
  while (mods.length < 500) add(`Other${mods.length}.tsx`, app);
  const { resolveLocation, snapshotViteModules } = createSourceResolver({ cwd: p.cwd, viteServer: vite(p.cwd, graphOf(...mods)) });
  const at = (name, t) => resolveLocation(raw(`http://localhost:5173/src/${name}${t ? `?t=${t}` : ''}`, 1, 1));

  for (let edit = 1; edit <= 6; edit++) {
    snapshotViteModules(leaf.file);
    for (const m of [leaf, app, main]) Object.assign(m, { lastHMRTimestamp: edit * 100, transformResult: null });
    leaf.transformResult = { code: 'js', map: shifted('Leaf.tsx', 40, 10 + edit) }; // only the edited module is asked for again
    for (const name of ['main.tsx', 'App.tsx']) assert.deepEqual(at(name, 0), { file: `src/${name}`, line: 11, column: 3 }, `${name} after edit ${edit}`);
    assert.equal(at('Leaf.tsx', edit * 100).line, 11 + edit);
    assert.equal(at('Leaf.tsx', (edit - 1) * 100).line, 10 + edit, 'the version before the edit');
  }
  assert.deepEqual(at('Leaf.tsx', 99999), { file: 'src/Leaf.tsx' });
  assert.deepEqual(at('Leaf.tsx', 0), { file: 'src/Leaf.tsx' }, 'only the latest versions are kept');
});

test('a snapshot never throws into the file watcher of Vite', () => {
  const p = project();
  const broken = [
    { get environments() { throw new Error('gone'); } },
    { environments: { client: { moduleGraph: { getModulesByFile: () => { throw new Error('gone'); } } } } },
    { environments: { client: { moduleGraph: { getModulesByFile: () => [{ get importers() { throw new Error('gone'); } }] } } } },
  ];
  for (const viteServer of broken) {
    const watcher = new EventEmitter();
    let reached = 0;
    watcher.on('change', () => reached++);
    watcher.prependListener('change', createSourceResolver({ cwd: p.cwd, viteServer }).snapshotViteModules);
    assert.doesNotThrow(() => watcher.emit('change', p.at('a.js')));
    assert.equal(reached, 1);
  }
});

// ---------- which frames count ----------
test('/@fs/ URLs are paths on this machine, inside the project or not at all', () => {
  const p = project({ 'packages/ui/Button.tsx': 'x' });
  const other = project({ 'Button.tsx': 'x' });
  const { resolveLocation } = createSourceResolver({ cwd: p.cwd });
  assert.deepEqual(resolveLocation(raw(`http://localhost:5173/@fs${p.at('packages/ui/Button.tsx')}`, 12, 4)), { file: 'packages/ui/Button.tsx' });
  assert.deepEqual(resolveLocation(raw(`/@fs${p.at('packages/ui/Button.tsx')}`, 12, 4)), { file: 'packages/ui/Button.tsx' });
  assert.equal(resolveLocation(raw(`http://localhost:5173/@fs${other.at('Button.tsx')}`, 12, 4)), null);
});

test('only the origin of the page and of Vite can serve project files', () => {
  const p = project({ 'src/App.tsx': 'x' });
  const alone = createSourceResolver({ cwd: p.cwd });
  const at = (resolver, origin, pageOrigin) => resolver.resolveLocation(raw(`${origin}/src/App.tsx`, 10, 2), { pageOrigin });
  assert.equal(at(alone, 'https://cdn.example.com'), null);
  assert.equal(at(alone, 'https://cdn.example.com', 'http://localhost:5173'), null);
  assert.equal(at(alone, 'http://localhost:9999', 'http://localhost:5173'), null);
  assert.deepEqual(at(alone, 'http://localhost:9999'), { file: 'src/App.tsx' }, 'without a page, any loopback origin');
  assert.deepEqual(at(alone, 'https://app.example.com', 'https://app.example.com'), { file: 'src/App.tsx' });
  const withVite = createSourceResolver({ cwd: p.cwd, viteServer: vite(p.cwd, graphOf()) });
  assert.deepEqual(at(withVite, 'http://localhost:5173'), { file: 'src/App.tsx' });
  assert.equal(at(withVite, 'http://localhost:9999'), null);
  assert.equal(originOf('http://localhost:5173/a?b'), 'http://localhost:5173');
  for (const bad of ['file:///a', 'nope', null]) assert.equal(originOf(bad), null);
});

test('the first project frame counts, even without a line', () => {
  const p = project({ 'src/App.tsx': 'x', 'src/utils.ts': 'x' });
  const app = mod('/src/App.tsx', p.at('src/App.tsx'), { transformResult: { code: 'js', map: shifted('App.tsx', 50, 6) } });
  const { resolveSource, resolveStack } = createSourceResolver({ cwd: p.cwd, viteServer: vite(p.cwd, graphOf(app)) });
  const utils = 'http://localhost:5173/src/utils.ts';
  assert.deepEqual(
    resolveSource({ file: utils, line: 3, rawUrl: true, framework: 'react', candidateFrames: [{ file: utils, line: 3 }, { file: APP, line: 4, column: 1 }] }),
    { file: 'src/utils.ts', framework: 'react' },
  );
  const { primary, mapped, resolvedCount } = resolveStack(`Error: x\n    at help (${utils}:3:1)\n    at App (${APP}:4:1)`);
  assert.deepEqual(primary, { file: 'src/utils.ts' });
  assert.equal(resolvedCount, 1);
  assert.equal(mapped, `Error: x\n    at help (${utils}:3:1)\n    at App (src/App.tsx:10:3)`);
});

test('a cut stack is not misread, and a long one ends on a whole line', () => {
  const p = project({ 'src/App.tsx': 'x' });
  const app = mod('/src/App.tsx', p.at('src/App.tsx'), { transformResult: { code: 'js', map: shifted('App.tsx', 50, 10) } });
  const { resolveStack } = createSourceResolver({ cwd: p.cwd, viteServer: vite(p.cwd, graphOf(app)) });
  const tail = `\nf@${APP}:4`; // was :42:15
  for (const inputCap of [2000, 4000]) {
    const text = 'x'.repeat(inputCap - tail.length) + tail;
    assert.deepEqual(resolveStack(text, { inputCap }), { mapped: null, primary: null, resolvedCount: 0 });
    assert.equal(resolveStack(text.slice(1), { inputCap }).resolvedCount, 1, 'the same line in a text that was not cut');
  }
  const long = `Error: x\n${Array.from({ length: 35 }, (_, i) => `    at ${'n'.repeat(60)}${i} (${APP}:5:1)`).join('\n')}`;
  const { mapped } = resolveStack(long.slice(0, 3900));
  assert.ok(mapped.length <= 2000 && mapped.length > 1800);
  for (const line of mapped.split('\n').slice(1)) assert.match(line, /^    at n+\d+ \(src\/App\.tsx:15:3\)$/);
});

// ---------- security ----------
test('source files named credentials are allowed, secret files are never read', () => {
  const p = project({
    'src/CredentialsForm.tsx': 'x', 'src/credentials.ts': 'x', '.env': 'TOP=secret', '.env.local': 'TOP=secret', 'credentials.json': '{}', 'server.key': 'k',
    'src/mapped.js': 'x', '.git/hook.js': 'x', '.screensquire/a.js': 'x',
  });
  symlinkSync(p.at('.env'), p.at('src/innocent.js'));
  symlinkSync(p.at('.env'), p.at('src/mapped.js.map'));
  const read = [];
  const { resolveLocation } = createSourceResolver({ cwd: p.cwd, readFile: (file, enc) => {
    read.push(path.relative(p.cwd, file));
    return readFileSync(file, enc);
  } });
  const both = (rel) => [resolveLocation({ file: p.at(rel), line: 1 }), resolveLocation(raw(`http://localhost:5173/${rel}`, 1, 1))];
  for (const rel of ['src/CredentialsForm.tsx', 'src/credentials.ts']) assert.deepEqual(both(rel), [{ file: rel, line: 1 }, { file: rel }]);
  for (const rel of ['.env', '.env.local', 'credentials.json', 'server.key', 'src/innocent.js', '.git/hook.js', '.screensquire/a.js']) assert.deepEqual(both(rel), [null, null], rel);
  assert.deepEqual(both('src/mapped.js')[1], { file: 'src/mapped.js' });
  assert.deepEqual(read.filter((rel) => rel !== 'src/CredentialsForm.tsx' && rel !== 'src/mapped.js'), []);
});

test('nothing outside the project, remote or oversized is used', (t) => {
  const outside = project({ 'secret.js': 'x', 'secret.map': JSON.stringify(shifted('a.js', 5, 1)) });
  const p = project({
    'a.js': 'x',
    'up.js': `x\n//# sourceMappingURL=../${path.basename(outside.cwd)}/secret.map`,
    'remote.js': 'x\n//# sourceMappingURL=https://evil.example/a.map',
    'huge.js': 'x',
    'huge.js.map': JSON.stringify({ ...shifted('a.js', 5, 1), pad: 'x'.repeat(5 * 1024 * 1024) }),
    'big.js': 'x'.repeat(2 * 1024 * 1024 + 1),
    'big.js.map': JSON.stringify(shifted('a.js', 5, 1)),
    'elsewhere.js': 'x',
    'elsewhere.js.map': JSON.stringify(shifted(outside.at('secret.js'), 5, 1)),
  });
  symlinkSync(outside.at('secret.js'), p.at('link.js'));
  const fetched = t.mock.method(globalThis, 'fetch', () => assert.fail('no network'));
  const { resolveLocation } = createSourceResolver({ cwd: p.cwd });
  for (const file of [p.at('link.js'), 'http://localhost:1/link.js', '../../etc/passwd', '/etc/passwd', 'file:///etc/passwd', 'http://localhost:1/%2e%2e%2f%2e%2e%2fetc/passwd', 'a.js\0', p.cwd, '.']) {
    assert.equal(resolveLocation({ file, line: 1 }), null, file);
    assert.equal(resolveLocation(raw(file, 1, 1)), null, file);
  }
  for (const name of ['up', 'remote', 'huge', 'big', 'elsewhere']) assert.deepEqual(resolveLocation(raw(`http://localhost:1/${name}.js`, 1, 1)), { file: `${name}.js` }, name);
  for (const file of ['vite:client', 'node:fs', 'eval', '<anonymous>', 'chrome-extension://abc/a.js', 'moz-extension://abc/a.js']) assert.equal(resolveLocation(raw(file, 1, 1)), null, file);
  assert.deepEqual(resolveLocation(raw('webpack://app/./a.js', 1, 1)), { file: 'a.js' });
  assert.equal(fetched.mock.callCount(), 0);
});

test('paths in frames and messages lose their folders, routes stay as they are', () => {
  const p = project({ 'src/App.tsx': 'x', 'node_modules/lib/index.js': 'x' });
  const app = mod('/src/App.tsx', p.at('src/App.tsx'), { transformResult: { code: 'js', map: shifted('App.tsx', 50, 10) } });
  const { resolveStack } = createSourceResolver({ cwd: p.cwd, viteServer: vite(p.cwd, graphOf(app)) });
  // One mapped frame, so that there is a text at all.
  const cleaned = (line) => resolveStack(`${line}\n    at App (${APP}:1:1)`).mapped.split('\n')[0];
  for (const [file, expected] of [
    [`http://localhost:5173/@fs${p.at('node_modules/lib/index.js')}`, 'node_modules/lib/index.js'],
    [`http://localhost:5173/@fs${p.at('gone.js')}`, 'gone.js'],
    ['http://localhost:5173/@fs/home/alice/other/node_modules/pkg/index.js', 'node_modules/pkg/index.js'],
    ['/root/x.js', 'x.js'], ['/mnt/data/x.js', 'x.js'], ['/home/alice/x.js', 'x.js'], ['file:///home/alice/x.js', 'x.js'], ['C:\\Users\\alice\\x.js', 'x.js'],
    ['http://localhost:9999/src/App.tsx', 'http://localhost:9999/src/App.tsx'],
  ]) {
    assert.equal(cleaned(`    at f (${file}:10:2)`), `    at f (${expected}:10:2)`);
    assert.equal(cleaned(`f@${file}:10:2`), `f@${expected}:10:2`);
  }
  for (const text of ['No routes matched location "/settings/profile"', 'GET /api/users/42 failed', 'GET http://localhost:5173/home/alice/x failed', 'See /api/home/a/b']) assert.equal(cleaned(text), text);
  for (const [text, expected] of [
    ['Failed to load /home/alice/x.js', 'Failed to load x.js'],
    ['Failed to load C:\\Users\\alice\\x.js:3', 'Failed to load x.js:3'],
    ['Failed to load file:///home/alice/x.js, sorry', 'Failed to load x.js, sorry'],
    ['Failed to load http://localhost:5173/@fs/home/alice/x.js?v=1', 'Failed to load x.js?v=1'],
    ['Failed to load /root/x.js', 'Failed to load x.js'],
    [`Failed to load ${p.at('src/App.tsx')}`, 'Failed to load src/App.tsx'],
  ]) assert.equal(cleaned(text), expected);
});

test('the sources of audit findings are resolved by the hub, never taken from the page', () => {
  const p = project({ 'src/App.tsx': 'x' });
  const { resolveContext } = createSourceResolver({ cwd: p.cwd, viteServer: vite(p.cwd, graphOf(mod('/src/App.tsx', p.at('src/App.tsx'), { transformResult: { code: 'js', map: shifted('App.tsx', 50, 10) } }))) });
  const findings = [
    { rule: 'contrast', source: { file: p.at('src/App.tsx'), line: 3, framework: 'react' } },
    { rule: 'contrast', source: { file: '/home/alice/made-up.tsx', line: 3 } },
    { rule: 'contrast', source: { framework: 'react', candidateFrames: [{ file: APP, line: 2, column: 1 }] } },
    null, 5,
    ...Array.from({ length: 20 }, () => ({ rule: 'contrast', source: { file: p.at('src/App.tsx'), line: 9 } })),
  ];
  const context = { url: 'http://localhost:5173/', auditFindings: findings };
  assert.doesNotMatch(JSON.stringify(stripEnrichedSources(context)), /alice|"source"/);
  const { auditFindings: out } = resolveContext(context);
  assert.deepEqual(out[0].source, { file: 'src/App.tsx', line: 3, framework: 'react' });
  assert.deepEqual([out[1].source?.line, out[3], out[4]], [undefined, null, 5]);
  assert.deepEqual([out[2].source.file, out[2].source.line], ['src/App.tsx', 12]);
  assert.doesNotMatch(JSON.stringify(out), /candidateFrames|alice/);
  assert.deepEqual([out[19].source?.line, 'source' in out[20]], [9, false]);
  for (const auditFindings of [null, 5, 'x', {}, []]) assert.deepEqual(resolveContext({ auditFindings }), { auditFindings });
});

test('a capture never carries home folders or project paths made up by the page', () => {
  const p = project({ 'src/App.tsx': 'x' });
  const app = mod('/src/App.tsx', p.at('src/App.tsx'), { transformResult: { code: 'js', map: shifted('App.tsx', 50, 10) } });
  const { resolveContext } = createSourceResolver({ cwd: p.cwd, viteServer: vite(p.cwd, graphOf(app)) });
  const stack = `Error: x in /home/alice/y.js\n    at f (http://localhost:5173/@fs/home/alice/lib.js:1:1)\n    at App (${APP}:2:1)`;
  const context = {
    url: 'http://localhost:5173/',
    pickedElement: { selector: 'a', source: { file: '/home/alice/secret/App.tsx', line: 3 } },
    elements: Array.from({ length: 40 }, (_, i) => ({ selector: `e${i}`, source: { file: i % 2 ? '/home/alice/Other.tsx' : p.at('src/App.tsx'), line: i + 1, framework: 'react' } })),
    triageProblems: [
      { kind: 'exception', summary: 's', detail: stack, source: { file: '/home/alice/z' }, mappedDetail: '/home/alice/z' },
      { kind: 'network', summary: 's', detail: stack, mappedDetail: '/home/alice/z' },
      null, { kind: 'console', detail: 5 },
    ],
    console: [{ level: 'error', text: stack, mappedText: '/home/alice/z' }, { level: 'log', text: stack, source: { file: '/home/alice/z' } }, null],
  };
  const before = structuredClone(context);
  const out = resolveContext(context);
  assert.deepEqual(context, before, 'the original is left alone');
  const added = [out.pickedElement.source, ...out.elements.map((e) => e.source), ...[...out.triageProblems, ...out.console].map((x) => [x?.source, x?.mappedDetail, x?.mappedText])];
  assert.doesNotMatch(JSON.stringify(added), /alice/);
  assert.equal('source' in out.pickedElement, false);
  assert.deepEqual(out.elements[0].source, { file: 'src/App.tsx', line: 1, framework: 'react' });
  assert.deepEqual(out.elements[28].source, { file: 'src/App.tsx', line: 29, framework: 'react' });
  assert.ok(out.elements.slice(30).every((e) => !('source' in e)));
  const mapped = 'Error: x in y.js\n    at f (lib.js:1:1)\n    at App (src/App.tsx:12:3)';
  assert.deepEqual([out.triageProblems[0].source, out.triageProblems[0].mappedDetail], [{ file: 'src/App.tsx', line: 12, column: 3 }, mapped]);
  assert.deepEqual(out.triageProblems[1], { kind: 'network', summary: 's', detail: stack });
  assert.equal(out.console[0].mappedText, mapped);
  assert.deepEqual(out.console[1], { level: 'log', text: stack });
});

test('a replay carries only what the hub has resolved, for the latest actions and stacks', () => {
  const p = project({ 'src/App.tsx': 'x' });
  const app = mod('/src/App.tsx', p.at('src/App.tsx'), { transformResult: { code: 'js', map: shifted('App.tsx', 50, 10) } });
  const { resolveContext } = createSourceResolver({ cwd: p.cwd, viteServer: vite(p.cwd, graphOf(app)) });
  const stack = `Error: x\n    at App (${APP}:2:1)`;
  const made = { file: '/home/alice/z' };
  const clicks = Array.from({ length: 20 }, (_, i) => ({ kind: 'action', type: 'click', target: `b${i}`, source: { file: p.at('src/App.tsx'), line: i + 1 } }));
  const logs = Array.from({ length: 10 }, (_, i) => (i % 2
    ? { kind: 'console', level: 'error', text: stack, mappedText: 'made up' }
    : { kind: 'exception', summary: 's', detail: stack, mappedDetail: 'made up', source: made }));
  const server = { kind: 'server', hubInstanceId: 'h', serverId: 1, summary: 'page', detail: 'page', source: made, mappedDetail: 'made up', correlated: { path: 'made up' } };
  const context = {
    url: 'http://localhost:5173/', actions: [{ type: 'click', target: 'b', source: made }],
    replay: { windowMs: 60_000, timeline: [...clicks, ...logs, server, { ...server, serverId: 2 }, { kind: 'console', level: 'warn', text: stack, source: made }, null, 5] },
  };
  const before = structuredClone(context);
  assert.doesNotMatch(JSON.stringify(stripEnrichedSources(context)), /alice|made up|"source"/);

  const auth = { at: 't9', summary: 'hub', detail: 'hub detail', mappedDetail: 'hub mapped', source: { file: 'src/db.js', line: 4 }, correlated: { method: 'GET', path: '/x', status: 500 } };
  const lookupServerError = (hub, id) => (hub === 'h' && id === 1 ? auth : null);
  const out = resolveContext(context, { lookupServerError });
  assert.deepEqual(context, before, 'the original is left alone');
  assert.doesNotMatch(JSON.stringify(out), /alice|made up/);
  assert.deepEqual(out.actions, [{ type: 'click', target: 'b' }]);
  const { timeline } = out.replay;
  assert.deepEqual(timeline.slice(0, 20).map((e) => e.source?.line), [...Array(5).fill(undefined), ...Array.from({ length: 15 }, (_, i) => i + 6)]);
  const mapped = 'Error: x\n    at App (src/App.tsx:12:3)';
  assert.deepEqual(timeline.slice(20, 30).map((e) => e.mappedText ?? e.mappedDetail), [undefined, undefined, ...Array(8).fill(mapped)]);
  assert.deepEqual(timeline[30], { kind: 'server', hubInstanceId: 'h', serverId: 1, latestAt: 't9', summary: 'hub', detail: 'hub detail', mappedDetail: 'hub mapped', source: auth.source, correlated: auth.correlated });
  assert.deepEqual(timeline[31], { kind: 'server', hubInstanceId: 'h', serverId: 2, summary: 'page', detail: 'page' });
  assert.deepEqual(timeline.slice(32), [{ kind: 'console', level: 'warn', text: stack }, null, 5]);

  const covered = resolveContext({ ...context, annotations: { tools: { redact: 1 } } }, { lookupServerError }).replay.timeline[30];
  assert.deepEqual(covered, { kind: 'server', hubInstanceId: 'h', serverId: 1, summary: 'page', detail: 'page', source: auth.source, latestAt: 't9' });
  for (const replay of [null, 5, [], { timeline: 'x' }]) assert.deepEqual(resolveContext({ replay, flow: replay }), { replay, flow: replay });

  // A recorded flow is treated just the same.
  const { replay, ...rest } = context;
  const recorded = { ...rest, flow: { mode: 'recorded', keyframes: [], timeline: replay.timeline } };
  assert.doesNotMatch(JSON.stringify(stripEnrichedSources(recorded)), /alice|made up|"source"/);
  assert.deepEqual(resolveContext(recorded, { lookupServerError }).flow, { mode: 'recorded', keyframes: [], timeline });
  assert.deepEqual(resolveContext({ ...recorded, annotations: { tools: { redact: 1 } } }, { lookupServerError }).flow.timeline[30], covered);
});

test('malformed input is ignored entry by entry', () => {
  const p = project({ 'src/App.tsx': 'x' });
  const { resolveContext, resolveSource, resolveStack } = createSourceResolver({ cwd: p.cwd });
  const good = { file: p.at('src/App.tsx'), line: 2 };
  const bad = [5, 'x', [], {}, { file: 5 }, { file: ' ' }, { file: '\0' }, { file: 'x', candidateFrames: [null, 5, { file: {} }] }, { candidateFrames: 'x' }, { file: 'http://[' }, { file: 'http://localhost/%zz' }];
  for (const source of [null, undefined, ...bad]) assert.equal(resolveSource(source), null);
  assert.deepEqual(resolveSource({ ...good, line: '2', column: -1, framework: 'evil' }), { file: 'src/App.tsx' });
  for (const text of [null, 5, {}, '']) assert.deepEqual(resolveStack(text), { mapped: null, primary: null, resolvedCount: 0 });
  const out = resolveContext({ url: 5, pickedElement: 'x', elements: [...bad.map((source) => ({ source })), null, { source: good }], triageProblems: 'x', console: [[]] });
  assert.deepEqual(out.elements.at(-1).source, { file: 'src/App.tsx', line: 2 });
  for (const context of [null, 5, 'x', []]) assert.deepEqual(resolveContext(context), context);
  const lost = createSourceResolver({ cwd: path.join(p.cwd, 'gone') });
  assert.equal(lost.resolveSource(good), null);
  assert.deepEqual(lost.resolveContext({ pickedElement: { source: good } }), { pickedElement: {} });
  assert.deepEqual(stripEnrichedSources({ elements: 5, console: [{ mappedText: 'x' }] }), { elements: 5, console: [{}] });
  assert.equal(formatSourceLocation({ file: 'a', column: 3 }), 'a');
});

// ---------- hub ----------
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const fake = { label: 'Fake', command: process.execPath, args: [path.join(import.meta.dirname, 'fake-agent.js')] };
const configOf = (cwd) => loadConfig(cwd, { port: 0, agent: 'fake', agents: { fake } });
const savedContext = (cwd) => {
  const dir = path.join(cwd, '.screensquire/captures');
  return JSON.parse(readFileSync(path.join(dir, readdirSync(dir).at(-1), 'context.json'), 'utf8'));
};

test('the hub serves the parser, answers on its socket and tells the agent the source', async (t) => {
  const p = project({ 'src/App.tsx': 'x', 'dist/a.js': 'x', 'dist/a.js.map': JSON.stringify(shifted('../src/App.tsx', 50, 10)) });
  const hub = await startHub({ config: configOf(p.cwd), token: 'secret', prefsFile: p.at('prefs.json'), dictationFile: p.at('dictation.json') });
  t.after(() => hub.close());
  const res = await fetch(`${hub.url}/stack.js`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/javascript/);

  const seen = [];
  const connect = (hello) => {
    const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/ws`);
    ws.on('open', () => ws.send(JSON.stringify(hello)));
    ws.on('message', (data) => seen.push(JSON.parse(data)));
    return ws;
  };
  const until = async (match) => {
    for (const end = Date.now() + 8000; Date.now() < end; await new Promise((r) => setTimeout(r, 10))) {
      const hit = seen.find(match);
      if (hit) return hit;
    }
    return assert.fail(`Timed out. Seen: ${JSON.stringify(seen).slice(-1000)}`);
  };
  const stranger = connect({ t: 'resolveSource', reqId: 1, source: { file: 'src/App.tsx' } });
  assert.equal(await new Promise((r) => stranger.on('close', r)), 4401);
  assert.deepEqual(seen, []);

  const ws = connect({ t: 'hello', token: 'secret' });
  t.after(() => ws.close());
  await until((m) => m.t === 'status' && m.ready && !m.busy);
  const origin = 'http://localhost:3000';
  const stack = `Error: boom\n    at App (${origin}/dist/a.js:5:1)`;
  const mapped = 'Error: boom\n    at App (src/App.tsx:15:3)';
  const primary = { file: 'src/App.tsx', line: 15, column: 3 };
  ws.send(JSON.stringify({ t: 'resolveSource', reqId: 'a', origin, source: { ...raw(`${origin}/dist/a.js`, 5, 1), framework: 'react' }, stacks: [{ id: 's', text: stack }] }));
  assert.deepEqual(await until((m) => m.reqId === 'a'), { t: 'sourceResolved', reqId: 'a', source: { ...primary, framework: 'react' }, stacks: [{ id: 's', mapped, primary }] });
  ws.send(JSON.stringify({ t: 'resolveSource', reqId: {}, origin: 5, source: [], stacks: [null, 5, { id: {}, text: {} }] }));
  const nothing = { id: '', mapped: null, primary: null };
  assert.deepEqual(await until((m) => m.t === 'sourceResolved' && m.reqId === null), { t: 'sourceResolved', reqId: null, source: null, stacks: [nothing, nothing, nothing] });

  const context = {
    url: `${origin}/`, pickedElement: { selector: '#a', source: raw(`${origin}/dist/a.js`, 5, 1) },
    triageProblems: [{ kind: 'exception', summary: 'Error: boom', detail: stack, count: 1 }],
  };
  ws.send(JSON.stringify({ t: 'prompt', text: 'fix it', captures: [{ kind: 'screenshot', images: [PNG], context }] }));
  const { text } = await until((m) => m.t === 'append' && m.text.includes('app-data-'));
  const block = JSON.parse(text).find((b) => b.text?.includes('app-data-')).text;
  assert.match(block, /<(app-data-\w+)>[^]*- Source: src\/App\.tsx:15:3\n[^]*<\/\1>/);
  assert.match(block, /<(app-data-\w+)>[^]*  Source: src\/App\.tsx:15:3\n  Stack:\n    at App \(src\/App\.tsx:15:3\)\n[^]*<\/\1>/);
  const saved = savedContext(p.cwd);
  assert.deepEqual(saved.pickedElement.source, primary);
  assert.equal(saved.triageProblems[0].mappedDetail, mapped);
});

test('when resolving fails, or there is no resolver, the capture is saved without any source', async () => {
  for (const resolveContext of [() => { throw new Error('broken'); }, null]) {
    const p = project();
    const chat = new Chat(configOf(p.cwd), { resolveContext });
    const source = { file: '/home/alice/App.tsx', line: 1 };
    const sent = chat.prompt('hi', [{ images: [PNG], context: { url: 'x', pickedElement: { source }, elements: [{ source }], console: [{ level: 'error', text: 't', source, mappedText: '/home/alice/x' }] } }]);
    await sent;
    chat.stop();
    assert.deepEqual(savedContext(p.cwd), { url: 'x', pickedElement: {}, elements: [{}], console: [{ level: 'error', text: 't' }] });
  }
});

test('copyText() only claims success when the clipboard took the text', async (t) => {
  const real = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  t.after(() => Object.defineProperty(globalThis, 'navigator', real));
  const withClipboard = (clipboard) => Object.defineProperty(globalThis, 'navigator', { value: { clipboard }, configurable: true });
  const taken = [];
  withClipboard({ writeText: async (text) => taken.push(text) });
  assert.equal(await copyText('a.js:1'), true);
  assert.deepEqual(taken, ['a.js:1']);
  withClipboard({ writeText: () => Promise.reject(new Error('denied')) });
  assert.equal(await copyText('a.js:1'), false);
  withClipboard(undefined);
  assert.equal(await copyText('a.js:1'), false);
});

test('the package gained no runtime dependency', () => {
  const file = path.join(import.meta.dirname, '../package.json');
  assert.ok(statSync(file).isFile());
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).dependencies), ['modern-screenshot', 'ws']);
});
