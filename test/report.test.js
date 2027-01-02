import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig, writeUserDictation, writeUserMcp } from '../src/config.js';
import { startHub } from '../src/hub.js';
import { collectEnvSecretValues } from '../src/log-redact.js';
import { validateToolArgs } from '../src/mcp.js';
import { createReportStore } from '../src/report.js';
import { createSourceResolver } from '../src/sourcemap.js';
import { DEFAULT_MCP_TOOLS, OFF_MCP_TOOLS, READ_ONLY_MCP_TOOLS, resolveEffectiveMcp } from '../widget/prefs.js';
import { ISSUES_URL, MAX_ISSUE_URL, buildIssue, describeBrowser } from '../widget/report.js';

const GAP = '\u200b';
const bodyOf = (url) => new URL(url).searchParams.get('body');

// ---------- the issue ----------
test('the address is fixed, and holds exactly the title and the body that are shown', () => {
  const issue = buildIssue({ title: 'A & B #1 ?x=y', whatHappened: 'https://evil.example/?a=b&body=c\nünï 🎉', isAgentDraft: true });
  assert.ok(issue.url.startsWith(`${ISSUES_URL}/new?`));
  const url = new URL(issue.url);
  assert.deepEqual([...url.searchParams.keys()], ['title', 'body']);
  assert.equal(url.searchParams.get('title'), issue.title);
  assert.equal(bodyOf(issue.url), issue.urlBody);
  assert.deepEqual([issue.urlBody, issue.isShortened], [issue.body, false]);
  assert.equal(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).bugs.url, ISSUES_URL);
});

test('from Settings there are hints, and an environment of known facts only', () => {
  const { url, body } = buildIssue({ environment: { screensquire: '0.4.0', node: 'v22.1.0', browser: 'Chrome 143 on Linux', system: 'x\n# y', other: 'secret' } });
  assert.deepEqual([...new URL(url).searchParams.keys()], ['body']);
  assert.match(body, /### What happened\n\n<!-- .+ -->\n\n### What did you expect\?\n\n<!-- .+ -->\n\n### Steps to reproduce\n\n<!-- .+ -->\n\n### Environment\n\n- ScreenSquire: 0\.4\.0\n- Node: v22\.1\.0\n- Browser: Chrome 143 on Linux$/);
  assert.doesNotMatch(buildIssue({ environment: { screensquire: undefined, node: 22, browser: '<b>' } }).body, /Environment/);
  assert.doesNotMatch(buildIssue({ title: 'T', whatHappened: 'W', isAgentDraft: true }).body, /<!--|Details|Steps/);
});

test('a long report is shortened for the address only, the least important first, and never in the middle of a character', () => {
  const environment = { screensquire: '0.4.0', node: 'v22.1.0' };
  const check = (sections) => {
    const issue = buildIssue({ title: 'T', environment, isAgentDraft: true, ...sections });
    assert.ok(issue.url.length <= MAX_ISSUE_URL, String(issue.url.length));
    assert.equal(bodyOf(issue.url), issue.urlBody);
    assert.equal(issue.isShortened, true);
    assert.doesNotMatch(issue.url, /%EF%BF%BD/);
    assert.match(issue.urlBody, /- Node: v22\.1\.0\n\nWritten by an AI agent/);
    assert.doesNotMatch(issue.body, /shortened/);
    return issue.urlBody;
  };
  const full = check({ whatHappened: 'w'.repeat(2000), expected: 'e'.repeat(1000), steps: 's'.repeat(2000), details: '`'.repeat(2000) });
  assert.ok(full.includes('w'.repeat(2000)) && full.includes('e'.repeat(1000)) && full.includes('s'.repeat(2000)));
  const fences = check({ whatHappened: 'w', details: `${'x'.repeat(7000)}\`\`\`\`` }).match(/^`{3,}$/gm);
  assert.equal(fences.length, 2);
  assert.equal(fences[0], fences[1]);
  // Nine characters in the address for each one here.
  const cjk = check({ whatHappened: '漢'.repeat(1000), steps: '字'.repeat(1000) });
  assert.match(cjk, /### Steps to reproduce\n\n… \(shortened\)/);
  assert.ok(cjk.match(/漢/g).length > 500);
  const keepWhat = check({ whatHappened: '漢'.repeat(300), steps: '字'.repeat(1000) });
  assert.ok(keepWhat.includes(`### What happened\n\n${'漢'.repeat(300)}\n\n`));
  assert.match(keepWhat, /### Steps to reproduce\n\n字{100,}… \(shortened\)/);
  const trimExpected = check({ whatHappened: '漢'.repeat(300), expected: '待'.repeat(1000), steps: '字'.repeat(1000) });
  assert.ok(trimExpected.includes(`### What happened\n\n${'漢'.repeat(300)}\n\n`));
  assert.match(trimExpected, /### What did you expect\?\n\n待{100,}… \(shortened\)/);
  assert.match(trimExpected, /### Steps to reproduce\n\n… \(shortened\)/);
  const trimWhat = check({ whatHappened: '漢'.repeat(1000), expected: '待'.repeat(1000), steps: '字'.repeat(1000) });
  assert.match(trimWhat, /### What happened\n\n漢{500,}… \(shortened\)/);
  assert.match(trimWhat, /### What did you expect\?\n\n… \(shortened\)/);
  assert.match(trimWhat, /### Steps to reproduce\n\n… \(shortened\)/);
  for (const pad of ['', 'a']) assert.match(check({ whatHappened: pad + '🎉'.repeat(1000) }), /🎉… \(shortened\)/);
  assert.match(buildIssue({ title: 'T', whatHappened: 'a\ud83cb', isAgentDraft: true }).body, /a\ufffdb/);
  const { title } = buildIssue({ title: `${'t'.repeat(119)}🎉` });
  assert.equal(title, 't'.repeat(119));
});

test('what a report says notifies nobody, links no other issue and hides nothing', () => {
  const prose = (text) => /### What happened\n\n([^]*?)\n\nWritten by/.exec(buildIssue({ whatHappened: text, isAgentDraft: true }).body)[1];
  for (const [text, expected] of [
    ['@name and (@org/team)', `@${GAP}name and (@${GAP}org/team)`],
    ['Fixes #12, owner/repo#12, GH-12', `Fixes #${GAP}12, owner/repo#${GAP}12, GH-${GAP}12`],
    ['<Button> <!-- x </p> <?x', `<${GAP}Button> <${GAP}!-- x <${GAP}/p> <${GAP}?x`],
    ['```js\nx\n~~~', `${GAP}\`\`\`js\nx\n${GAP}~~~`],
    ['## Heading\n# Heading\na@b.com a < b `x`', '## Heading\n# Heading\na@b.com a < b `x`'],
  ]) assert.equal(prose(text), expected);
  const details = 'at <App> @x #1\n```\nout\n`````\n@y';
  assert.ok(buildIssue({ details, isAgentDraft: true }).body.includes(`\n\`\`\`\`\`\`\n${details}\n\`\`\`\`\`\`\n`));
});

test('the browser is told in our own words', () => {
  const ua = (rest, system = 'X11; Linux x86_64') => `Mozilla/5.0 (${system}) ${rest}`;
  const chrome = 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
  for (const [text, expected] of [
    [ua(chrome), 'Chrome 143 on Linux'],
    [ua(`${chrome} Edg/143.0.1`, 'Windows NT 10.0; Win64; x64'), 'Edge 143 on Windows'],
    [ua('Gecko/20100101 Firefox/146.0', 'Macintosh; Intel Mac OS X 10.15; rv:146.0'), 'Firefox 146 on macOS'],
    [ua('AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Safari/605.1.15', 'Macintosh; Intel Mac OS X 10_15_7'), 'Safari 19 on macOS'],
    [ua('AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Mobile/15E148 Safari/604.1', 'iPhone; CPU iPhone OS 19_1 like Mac OS X'), 'Safari 19 on iOS'],
    [ua(chrome.replace('Safari', 'Mobile Safari'), 'Linux; Android 16'), 'Chrome 143 on Android'],
    ['Firefox/9999999 <script>', 'Firefox 9999'], ['curl/8', null], ['', null], [undefined, null], [{}, null],
  ]) assert.equal(describeBrowser(text), expected, String(text));
});

// ---------- cleaning ----------
function makeStore(t, options = {}) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ss-report-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, 'acme-secret-app');
  mkdirSync(cwd);
  const store = createReportStore({
    version: '0.4.0', cwd, sanitizeText: createSourceResolver({ cwd }).sanitizeText, isLoopback: (h) => h === '127.0.0.1',
    getHubUrl: () => 'http://127.0.0.1:4747/', getSecretValues: () => collectEnvSecretValues({ MY_TOKEN: 'correct-horse-battery', NAME: 'visible-value' }), ...options,
  });
  const clean = (text) => store.create({ title: 'T', whatHappened: 'W', details: text }).body.split('### Details\n\n```\n')[1].split('\n```')[0];
  return { store, cwd, dir, clean };
}

test('secrets are taken out, also when something invisible splits them, and before anything is cut', (t) => {
  const { clean, store } = makeStore(t);
  const key = 'sk-abcdefghijklmnopqrstuvwxyz123456';
  for (const text of [`key ${key}`, 'Authorization: Bearer abcdefgh12345678', 'see correct-horse-battery', 'API_KEY=abc123def', 'password: "hunter22"',
    `key ${key.slice(0, 9)}\x1b[31m${key.slice(9)}`, `key ${key.slice(0, 9)}\u200b${key.slice(9)}`, `key ${key.slice(0, 9)}\u200d${key.slice(9)}`, 'see correct-\u2060horse-\x1b[0mbattery']) {
    const out = clean(text);
    assert.match(out, /\[redacted\]/, text);
    assert.doesNotMatch(out, /abcdef|battery|abc123|hunter/, text);
  }
  assert.equal(clean('visible-value\x07 👨‍👩‍👧 \x1b[1mbold\x1b[0m\r\nnext\u202e'), 'visible-value 👨‍👩‍👧 bold\nnext');
  const { reviewUrl, title } = store.create({ title: `a\n b ${key}`, whatHappened: '漢'.repeat(700), details: `${'x'.repeat(200)} ${key}` });
  assert.equal(title, 'a b [redacted]');
  assert.doesNotMatch(store.page(reviewUrl.split('/').at(-1)), /sk-|abcdef/);
});

test('the folder of the project is never named, and other paths of this computer are shortened', (t) => {
  const { clean, cwd, dir } = makeStore(t);
  for (const [text, expected] of [
    [cwd, '[project]'], [`in ${cwd}/ now`, 'in [project] now'], [`in ${cwd}.`, 'in [project].'], [`"${cwd}"`, '"[project]"'], [`file://${cwd}`, '[project]'],
    [`/@fs${cwd}`, '[project]'], [`http://localhost:5173/@fs${cwd}`, '[project]'], [`${cwd}/src/App.tsx:3`, 'src/App.tsx:3'],
  ]) assert.equal(clean(text), expected, text);
  for (const text of [`at x (${cwd}/src/a.js:1:2)`, `${cwd}/.env`, `${cwd}/(group)/page.js`]) assert.doesNotMatch(clean(text), /acme/, text);
  assert.doesNotMatch(clean(`${cwd}-two/x.js`), /\[project\]/);
  assert.doesNotMatch(clean(`${homedir()}/notes/x.txt`), new RegExp(homedir()));
  // Started through a link: both names count.
  const link = path.join(dir, 'linked-name');
  symlinkSync(cwd, link);
  const linked = makeStore(t, { cwd: link, sanitizeText: createSourceResolver({ cwd: link }).sanitizeText });
  assert.equal(linked.clean(`${link} ${cwd}`), '[project] [project]');
});

test('of an address only a plain local origin stays', (t) => {
  const { clean } = makeStore(t);
  for (const [text, expected] of [
    ['GET http://localhost:5173/clients/acme?x=1#y failed', 'GET http://localhost:5173 failed'], ['(see http://127.0.0.1:4747/a).', '(see http://127.0.0.1:4747).'],
    ['ws://[::1]:3000/x, then', 'ws://[::1]:3000, then'], ['http://user:pass12@localhost:3000/a', 'http://localhost:3000'],
    ['https://wiki.corp.internal/a_(b)!', '[address]!'], ['http://acme.localhost:3000/x', '[address]'], ['postgres://u:p@db.internal/acme', '[address]'],
    ['_https://corp.internal/x', '_[address]'], ['1https://corp.internal', '1[address]'], ['[docs](https://corp.internal/x)', '[docs]([address])'],
    ['http://localhost.evil.example/x', '[address]'], ['and/or 3:4 a://', 'and/or 3:4 a://'],
  ]) assert.equal(clean(text), expected, text);
});

test('a report needs words, and comes with what to do next', (t) => {
  const { store } = makeStore(t);
  assert.throws(() => store.create({ title: '\u200b', whatHappened: 'x' }), /"title"/);
  assert.throws(() => store.create({ title: 'x', whatHappened: '\x07' }), /"whatHappened"/);
  const long = '漢'.repeat(2000);
  const out = store.create({ title: 'Marker-title', whatHappened: long });
  assert.deepEqual([out.submitted, out.repository], [false, 'granthulme/screensquire']);
  assert.ok(out.body.includes(long), 'only the address is short');
  assert.match(out.reviewUrl, /^http:\/\/127\.0\.0\.1:4747\/report\/[0-9a-f]{32}$/);
  assert.match(out.next, /only if the user has asked[^]*gh issue create --repo granthulme\/screensquire[^]*reviewUrl/);
  assert.doesNotMatch(out.next, /Marker/);
  for (const getHubUrl of [() => null, () => 'http://192.168.1.5:4747', () => 'nonsense']) {
    const other = makeStore(t, { getHubUrl }).store.create({ title: 'T', whatHappened: 'W' });
    assert.equal(other.reviewUrl, undefined);
    assert.match(other.next, /Settings → Diagnostics/);
    assert.doesNotMatch(other.next, /reviewUrl/);
  }
});

test('twenty drafts are kept, each for a day', (t) => {
  let now = 1000;
  const { store } = makeStore(t, { now: () => now });
  const create = (title) => store.create({ title, whatHappened: 'W' }).reviewUrl.split('/').at(-1);
  const ids = Array.from({ length: 21 }, (_, i) => create(`Title ${i}`));
  assert.equal(store.page(ids[0]), null);
  assert.match(store.page(ids[1]), /Title 1</);
  now += 24 * 3600 * 1000;
  assert.equal(store.page(ids[20]), null);
  const last = create('x');
  store.clear();
  assert.equal(store.page(last), null);
});

// ---------- the tool and the page ----------
test('report_problem takes only its own arguments, and is on where reading tools are', () => {
  const all = { title: 't', whatHappened: 'w', expected: 'e', steps: 's', details: 'd' };
  assert.deepEqual(validateToolArgs('report_problem', all), all);
  for (const bad of [{}, { title: 't' }, { ...all, title: ' ' }, { ...all, title: 'x'.repeat(121) }, { ...all, whatHappened: 1 }, { ...all, steps: 'x'.repeat(2001) }, { ...all, pageId: 'p' }, { ...all, labels: [] }]) {
    assert.throws(() => validateToolArgs('report_problem', bad), /rgument/, JSON.stringify(bad).slice(0, 80));
  }
  assert.equal(validateToolArgs('get_page_context', { pageId: 'p' }).pageId, 'p');
  const has = (policy) => resolveEffectiveMcp(policy).effectiveTools.includes('report_problem');
  const { report_problem: _, ...older } = { ...DEFAULT_MCP_TOOLS };
  assert.ok(READ_ONLY_MCP_TOOLS.includes('report_problem') && has({}) && has({ user: { mode: 'full' } }));
  assert.equal(has({ user: { mode: 'custom', tools: older } }), false);
  assert.equal(has({ project: { tools: { report_problem: false } } }), false);
  assert.equal(has({ project: { mode: 'custom', tools: { get_page_context: true } } }), false);
});

test('the tool works without a page, and its review page is only for a browser on this computer', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ss-report-hub-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const base of ['', '/__screensquire']) {
    const prefsFile = path.join(dir, `p${base.length}`, 'preferences.json');
    const dictationFile = path.join(path.dirname(prefsFile), 'dictation.json');
    writeUserDictation(dictationFile, { url: 'http://127.0.0.1:9/v1', apiKeys: { 'http://127.0.0.1:9': 'dictation-key-value' } });
    let hubUrl = null;
    const hub = await startHub({ config: loadConfig(dir, { port: 0 }), token: 'tok-of-this-hub', prefsFile, dictationFile, base, register: false, getHubUrl: () => hubUrl });
    t.after(() => hub.close());
    hubUrl = `${hub.url}${base}`;
    const rpc = async (method, params) => (await fetch(`${hubUrl}/mcp`, { method: 'POST', headers: { authorization: 'Bearer tok-of-this-hub', 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json();
    const call = (args) => rpc('tools/call', { name: 'report_problem', arguments: args });
    assert.ok((await rpc('tools/list')).result.tools.some((x) => x.name === 'report_problem'));
    assert.equal((await call({ title: 'T', whatHappened: 'W', pageId: 'p' })).error.code, -32602);
    assert.equal((await call({ title: '\u200b', whatHappened: 'W' })).result.isError, true);
    const report = JSON.parse((await call({ title: '"><script>alert(1)</script>', whatHappened: 'Said tok-of-this-hub and dictation-key-value </pre><img src=x onerror=\'a\'>' })).result.content[0].text);
    assert.doesNotMatch(report.body, /tok-of-this-hub|dictation-key-value/);

    // fetch() cannot set every header.
    const get = (url, { method = 'GET', headers = {} } = {}) => new Promise((resolve, reject) => {
      http.request(url, { method, headers }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c)).on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      }).on('error', reject).end();
    });
    const ok = await get(report.reviewUrl);
    assert.equal(ok.status, 200);
    assert.doesNotMatch(ok.text, /<script|<img|style=|onerror='/);
    assert.match(ok.text, /&#60;script&#62;/);
    const style = /<style>([^]*?)<\/style>/.exec(ok.text)[1];
    assert.ok(ok.headers['content-security-policy'].includes(`'sha256-${createHash('sha256').update(style).digest('base64')}'`));
    const link = /href="([^"]+)" rel="noreferrer"/.exec(ok.text)[1].replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n));
    assert.ok(link.startsWith(`${ISSUES_URL}/new?`));
    assert.equal(bodyOf(link), report.body);

    const answers = [
      [200, ok],
      [403, await get(report.reviewUrl, { headers: { origin: 'http://localhost:3000' } })],
      [403, await get(report.reviewUrl, { headers: { 'x-forwarded-for': '1.2.3.4' } })],
      [404, await get(`${hubUrl}/report/${'0'.repeat(32)}`)],
      [404, await get(`${hubUrl}/report/`)],
      ...(await Promise.all(['HEAD', 'OPTIONS', 'POST'].map(async (method) => [405, await get(report.reviewUrl, { method })]))),
    ];
    for (const [status, res] of answers) {
      assert.equal(res.status, status);
      if (status === 405) assert.equal(res.headers.allow, 'GET');
      assert.match(res.headers['content-security-policy'], /^default-src 'none'; style-src 'sha256-[^']+'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'$/);
      assert.deepEqual(['referrer-policy', 'cache-control', 'x-content-type-options', 'x-frame-options', 'access-control-allow-origin'].map((k) => res.headers[k]), ['no-referrer', 'no-store', 'nosniff', 'DENY', undefined]);
    }
    assert.equal((await get(report.reviewUrl, { headers: { host: 'evil.example' } })).status, 403);

    writeUserMcp(path.join(path.dirname(prefsFile), 'mcp.json'), { mode: 'custom', autoAttach: true, tools: { ...OFF_MCP_TOOLS, get_page_context: true } });
    const refused = (await call({ title: 'T', whatHappened: 'W' })).result;
    assert.ok(refused.isError && /disabled/.test(refused.content[0].text));
  }
});
