// Source locations against a real Vite dev server, with React 19 and Svelte 5 as their own compilers build them.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import react from '@vitejs/plugin-react';
import { chromium } from 'playwright';
import { compile } from 'svelte/compiler';
import { createServer } from 'vite';
import screensquire from '../../src/vite.js';

const skip = process.env.SCREENSQUIRE_E2E_SKIP === '1' && 'SCREENSQUIRE_E2E_SKIP=1';
const repoRoot = path.join(import.meta.dirname, '../..');

const child = (version) => `type Props = { onDone?: () => void };

export function ChildButton({ onDone }: Props) {
  const fail = () => {
    throw new Error('Child boom ${version}');
  };
  return (
    <button id="child" onClick={onDone ?? fail}>
      Child ${version}
    </button>
  );
}
`;
const FILES = {
  '.gitignore': '.vite-cache/\n.xdg/\n',
  'index.html': `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Vite fixture</title>
<style>body{margin:20px;background:#fff;font:16px sans-serif}button,section{display:block;width:200px;height:40px;margin:10px 0}</style></head>
<body><div id="root"></div><div id="svelte"></div>
<section id="astro" data-astro-source-file="@ROOT@/src/pages/index.astro" data-astro-source-loc="7:3">Astro</section>
<script type="module" src="/src/main.tsx"></script></body></html>`,
  'src/main.tsx': `import { createRoot } from 'react-dom/client';
import { mount } from 'svelte';
import { App } from './App';
import SvelteCard from './SvelteCard.svelte';

createRoot(document.getElementById('root')!).render(<App label="Parent" />);
mount(SvelteCard, { target: document.getElementById('svelte')! });
// What the dev toolbar of Astro 5 does once it has read them.
addEventListener('load', () => {
  for (const name of ['data-astro-source-file', 'data-astro-source-loc']) document.getElementById('astro')!.removeAttribute(name);
});
`,
  'src/App.tsx': `import { ChildButton } from './ChildButton';

interface Props {
  label: string;
}

function fail(count: number): never {
  throw new Error(\`Parent boom \${count}\`);
}
let clicks = 0;

export function App({ label }: Props) {
  return (
    <main>
      <h1>Fixture</h1>
      <button id="parent" onClick={() => fail(++clicks)}>
        {label}
      </button>
      <ChildButton />
    </main>
  );
}
`,
  'src/ChildButton.tsx': child(1),
  'src/SvelteCard.svelte': `<script>
  let { label = 'Svelte' } = $props();
</script>

<div>
  <button id="card">{label}</button>
</div>
`,
  'src/pages/index.astro': '---\n---\n<p>Astro</p>\n',
};
// "file:line" of the first line that holds `text`.
const where = (file, text, content = FILES[file]) => `${file}:${content.split('\n').findIndex((l) => l.includes(text)) + 1}`;

const inlineSvelte5 = () => ({
  name: 'inline-svelte-5',
  transform(code, id) {
    if (!id.endsWith('.svelte')) return null;
    const { js } = compile(code, { dev: true, filename: id, rootDir: fixtureDir });
    return { code: js.code, map: js.map };
  },
});

let fixtureDir;
let server;
let browser;
let url;
const savedEnv = {};

// Started by the first test, not in before(): that also runs when a name filter leaves out all tests here, and after() then
// does not.
let started;
async function start() {
  const tmp = path.join(import.meta.dirname, '.tmp');
  mkdirSync(tmp, { recursive: true });
  fixtureDir = mkdtempSync(path.join(tmp, 'vite-'));
  for (const [name, content] of Object.entries(FILES)) {
    mkdirSync(path.dirname(path.join(fixtureDir, name)), { recursive: true });
    writeFileSync(path.join(fixtureDir, name), content.replace('@ROOT@', fixtureDir));
  }
  execFileSync('git', ['init', '-q'], { cwd: fixtureDir }); // or the turn's snapshot would be one of ScreenSquire's own repository
  for (const [name, value] of Object.entries({ XDG_CONFIG_HOME: path.join(fixtureDir, '.xdg'), SCREENSQUIRE: '1' })) {
    savedEnv[name] = process.env[name];
    process.env[name] = value;
  }
  const fake = { label: 'Fake', command: process.execPath, args: [path.join(repoRoot, 'test/fake-agent.js')] };
  server = await createServer({
    configFile: false,
    root: fixtureDir,
    cacheDir: path.join(fixtureDir, '.vite-cache'),
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, fs: { allow: [fixtureDir, repoRoot] } },
    // Known from the start, or finding them would reload the page in the middle of a test.
    optimizeDeps: { include: ['react', 'react-dom/client', 'react/jsx-dev-runtime', 'svelte', 'svelte/internal/client', 'svelte/internal/disclose-version'] },
    plugins: [react(), inlineSvelte5(), screensquire({ cwd: fixtureDir, agent: 'fake', agents: { fake } })],
  });
  await server.listen();
  [url] = server.resolvedUrls.local;
  browser = await chromium.launch();
}
after(async () => {
  await browser?.close();
  await server?.close();
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function open(t) {
  await (started ??= start());
  const context = await browser.newContext({ viewport: { width: 1000, height: 760 }, permissions: ['clipboard-read', 'clipboard-write'] });
  t.after(() => context.close());
  context.setDefaultTimeout(8000);
  const page = await context.newPage();
  await page.addInitScript(() => {
    navigator.mediaDevices.getDisplayMedia = () => Promise.reject(new DOMException('Declined', 'NotAllowedError'));
  });
  await page.goto(url);
  for (const id of ['#parent', '#child', '#card']) await page.locator(id).waitFor();
  await page.locator('.fab').click();
  await page.locator('button.send[aria-label=Send]:not(:disabled)').waitFor();
  return page;
}
// Picks an element and returns the texts of the badge on the way.
async function pick(page, selector) {
  await page.locator('.bar .tool-btn', { hasText: 'Pick' }).click();
  await page.locator('.el-picker-shield').waitFor();
  const box = await page.locator(selector).boundingBox();
  const at = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.move(...at);
  const badge = await page.locator('.el-picker-badge').evaluate((el) => ({ name: el.querySelector('b')?.textContent, source: el.querySelector('.el-picker-src')?.textContent }));
  await page.mouse.click(...at);
  await page.keyboard.press('Enter');
  await page.locator('.chip').waitFor();
  return badge;
}
const openPreview = (page) => page.locator('.chip > button').first().click();
const closePreview = (page) => page.locator('.sheet').getByRole('button', { name: 'Close', exact: true }).click();
// The resolved location, once it has replaced the short form without a line.
async function previewSource(page) {
  await openPreview(page);
  await page.locator('.preview-src-path', { hasText: /:\d+/ }).waitFor();
  return page.locator('.preview-src-path').textContent();
}
async function send(page) {
  const sent = await page.locator('.agent').count();
  await page.locator('button.send').click();
  const answer = page.locator('.agent').nth(sent);
  await answer.filter({ hasText: 'app-data-' }).waitFor();
  await page.locator('button.send[aria-label=Send]').waitFor();
  return answer.textContent();
}
const row = (page, text) => page.locator('.triage-row', { hasText: text });
async function expandTriage(page) {
  if ((await page.locator('.triage-toggle').getAttribute('aria-expanded')) !== 'true') await page.locator('.triage-toggle').click();
}
async function details(page, text) {
  await expandTriage(page);
  const entry = row(page, text);
  await entry.locator('summary').click();
  await entry.locator('.triage-loc span', { hasText: /:\d+/ }).first().waitFor();
  return { entry, location: await entry.locator('.triage-loc span').first().textContent(), stack: await entry.locator('pre').textContent() };
}
const startsWith = (actual, expected) => assert.ok(actual.startsWith(`${expected}:`), `${actual} is not at ${expected}`);

test('a React 19 element is traced to its line, from the badge to the agent', { skip }, async (t) => {
  const page = await open(t);
  const expected = where('src/App.tsx', 'id="parent"');
  assert.deepEqual(await pick(page, '#parent'), { name: 'App', source: 'src/App.tsx' }, 'no line: it is not known yet');
  const location = await previewSource(page);
  startsWith(location, expected);
  const data = JSON.parse(await page.locator('.sheet pre').textContent());
  assert.equal(data.pickedElement.source.rawUrl, undefined);
  await page.locator('.sheet').getByRole('button', { name: 'Copy source location' }).click();
  await page.locator('.preview-copy-msg', { hasText: 'Copied' }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), location);
  await closePreview(page);
  assert.ok((await send(page)).includes(`- Source: ${location} (react)`));
});

test('a React 19 error is traced to its line, in the details and for the agent', { skip }, async (t) => {
  const page = await open(t);
  await page.locator('#parent').click();
  const { entry, location, stack } = await details(page, 'Parent boom 1');
  const expected = where('src/App.tsx', 'throw new Error');
  startsWith(location, expected);
  assert.match(stack, new RegExp(`at fail \\(${location}\\)`));
  assert.match(stack, new RegExp(`${where('src/App.tsx', 'id="parent"')}:\\d+`), 'the caller too');
  assert.doesNotMatch(stack, new RegExp(fixtureDir));

  const toggle = entry.locator('.triage-detail-bar > button');
  assert.equal(await toggle.textContent(), 'Show raw');
  await toggle.click();
  assert.match(await entry.locator('pre').textContent(), /http:\/\/127\.0\.0\.1:\d+\/src\/App\.tsx/);
  assert.equal(await toggle.textContent(), 'Show mapped');
  await toggle.click();
  assert.equal(await entry.locator('pre').textContent(), stack);

  await page.getByRole('button', { name: 'Attach & fix', exact: true }).click();
  await page.locator('.chip').waitFor();
  const answer = await send(page);
  assert.ok(answer.includes(`  Source: ${location}`));
  assert.ok(answer.includes(`at fail (${location})`));
});

test('a real Svelte 5 element has its component name and line', { skip }, async (t) => {
  const page = await open(t);
  const expected = where('src/SvelteCard.svelte', 'id="card"');
  assert.deepEqual(await pick(page, '#card'), { name: 'SvelteCard', source: expected });
  const location = await previewSource(page);
  startsWith(location, expected);
  await closePreview(page);
  const answer = await send(page);
  assert.ok(answer.includes(`- Source: ${location} (svelte)`));
  assert.ok(answer.includes('- Components: SvelteCard'));
});

test('an Astro source survives the removal of its attributes', { skip }, async (t) => {
  const page = await open(t);
  await page.waitForFunction(() => !document.querySelector('#astro').hasAttribute('data-astro-source-loc'));
  assert.equal((await pick(page, '#astro')).source, 'src/pages/index.astro:7');
  assert.equal(await previewSource(page), 'src/pages/index.astro:7:3');
});

test('what the audit finds is traced to its line, in React 19 and in Svelte 5', { skip }, async (t) => {
  const page = await open(t);
  await page.addStyleTag({ content: '#parent,#card{color:#aaa;background:#fff}' });
  const expected = [where('src/App.tsx', 'id="parent"'), where('src/SvelteCard.svelte', 'id="card"')];
  await page.getByRole('button', { name: 'Audit accessibility and layout', exact: true }).click();
  const sources = page.locator('.audit-row[data-rule=contrast] .audit-src');
  await sources.filter({ hasText: /App\.tsx:\d+:\d+$/ }).waitFor(); // the hub's answer, as the page does not know the line
  assert.equal(await sources.count(), 2);
  const listed = await sources.allTextContents();
  expected.forEach((at, i) => startsWith(listed[i], at));
  await page.getByRole('button', { name: /^Attach & fix/ }).click();
  await page.locator('.chip', { hasText: 'Audit' }).waitFor();
  const answer = await send(page);
  for (const at of listed) assert.ok(answer.includes(`  Source: ${at}`), at);
});

// Last, because it changes the fixture.
test('after a hot update, every version of every module still has its own lines', { skip }, async (t) => {
  const page = await open(t);
  await page.evaluate(() => (window.__sameDocument = true));
  await page.locator('#child').click();
  await page.locator('.fab-badge', { hasText: '1' }).waitFor({ state: 'attached' });

  const edited = `// one\n// two\n// three\n${child(2)}`;
  writeFileSync(path.join(fixtureDir, 'src/ChildButton.tsx'), edited);
  await page.locator('#child', { hasText: 'Child 2' }).waitFor();
  assert.equal(await page.evaluate(() => window.__sameDocument), true, 'the page was not reloaded');

  await pick(page, '#parent');
  startsWith(await previewSource(page), where('src/App.tsx', 'id="parent"'));
  await closePreview(page);
  await page.locator('#parent').click();
  await page.locator('#child').click();
  startsWith((await details(page, 'Parent boom')).location, where('src/App.tsx', 'throw new Error'));
  startsWith((await details(page, 'Child boom 1')).location, where('src/ChildButton.tsx', 'throw new Error'));
  const after = where('src/ChildButton.tsx', 'throw new Error', edited);
  startsWith((await details(page, 'Child boom 2')).location, after);
  assert.notEqual(after, where('src/ChildButton.tsx', 'throw new Error'));
  assert.equal(readFileSync(path.join(fixtureDir, 'src/App.tsx'), 'utf8'), FILES['src/App.tsx']);
});
