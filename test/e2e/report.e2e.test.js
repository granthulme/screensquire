// Reporting a problem with ScreenSquire: the link in Settings, and the review page for a report by an agent. Nothing may reach GitHub.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { chromium } from 'playwright';
import { gitSite } from './git-site.js';

const skip = process.env.SCREENSQUIRE_E2E_SKIP === '1' && 'SCREENSQUIRE_E2E_SKIP=1';
const TOKEN = 'e2e-test-token';
const FIXTURE = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Acme private title</title><body style="margin:0">
<script type="module" src="/__screensquire/widget.js"></script></body></html>`;

let browser;
let site;
const siteTeardown = [];
before(async () => {
  if (skip) return;
  browser = await chromium.launch();
  site = await gitSite({ after: (fn) => siteTeardown.push(fn) }, { fixture: FIXTURE, token: TOKEN, knowsItsUrl: true });
});
after(async () => {
  await browser?.close();
  for (const fn of siteTeardown) await fn();
});

async function open(t, options = {}) {
  const context = await browser.newContext({ viewport: { width: 1000, height: 760 }, ...options });
  t.after(() => context.close());
  context.setDefaultTimeout(5000);
  const toGitHub = [];
  const other = [];
  await context.route((url) => url.origin !== new URL(site.url).origin, async (route) => {
    const req = route.request();
    if (!req.url().startsWith('https://github.com/')) {
      other.push(req.url());
      return route.abort();
    }
    toGitHub.push({ url: req.url(), referer: (await req.allHeaders()).referer });
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>GitHub</title>' });
  });
  return { context, page: await context.newPage(), toGitHub, other };
}
const bodyOf = (url) => new URL(url).searchParams.get('body');

describe('reporting a problem', { skip }, () => {
  test('Settings links to a new issue with the versions only, also without a hub', async (t) => {
    for (const colorScheme of ['dark', 'light']) {
      const { context, page, toGitHub, other } = await open(t, { colorScheme, viewport: { width: 360, height: 740 } });
      await page.goto(`${site.url}/#client=acme`);
      await page.locator('.fab').click();
      await page.locator('button[aria-label="Settings"]').click();
      const link = page.getByRole('link', { name: 'Report a problem' });
      await page.locator('.settings', { hasText: /v\d+\.\d+\.\d+ · Node v/ }).waitFor();
      const body = bodyOf(await link.getAttribute('href'));
      assert.match(body, /- ScreenSquire: \d+\.\d+\.\d+\n- Node: v\d+\.\d+\.\d+\n- Browser: Chrome \d+ on \w+$/);
      assert.doesNotMatch(await link.getAttribute('href'), /acme|localhost|127\.0\.0\.1/i);

      await link.scrollIntoViewIfNeeded();
      const look = await link.evaluate((el) => {
        const sheet = el.closest('.settings');
        const line = parseFloat(getComputedStyle(el).lineHeight);
        return { overflow: sheet.scrollWidth - sheet.clientWidth, underline: getComputedStyle(el).textDecorationLine, isOneLine: el.getBoundingClientRect().height < line * 2 };
      });
      assert.deepEqual(look, { overflow: 0, underline: 'none', isOneLine: true });
      if (process.env.REPORT_SHOTS) await page.screenshot({ path: `${process.env.REPORT_SHOTS}/settings-${colorScheme}.png` });

      await link.focus();
      await page.evaluate(() => document.querySelector('[data-screensquire]').shadowRoot.querySelector('.settings a[data-id=report]').setAttribute('data-old', ''));
      await page.locator('button[data-id="prune"]').evaluate((el) => el.click()); // draws the sheet again
      await page.waitForFunction(() => {
        const root = document.querySelector('[data-screensquire]').shadowRoot;
        return !root.querySelector('a[data-old]') && root.querySelector('button[data-id="prune"]')?.disabled === false;
      });
      assert.equal(await page.evaluate(() => document.querySelector('[data-screensquire]').shadowRoot.activeElement?.dataset.id), 'report', 'focus survives the redraw');
      if (colorScheme === 'dark') {
        const [issue] = await Promise.all([context.waitForEvent('page'), page.keyboard.press('Enter')]);
        await issue.waitForURL('https://github.com/**');
        assert.deepEqual([toGitHub.length, toGitHub[0].referer, bodyOf(toGitHub[0].url)], [1, undefined, body]);
      }
      assert.deepEqual(other, []);
    }
    const { page } = await open(t);
    await page.routeWebSocket(/.*/, () => {});
    await page.goto(site.url);
    await page.locator('.fab').click();
    await page.locator('button[aria-label="Settings"]').click();
    const body = bodyOf(await page.getByRole('link', { name: 'Report a problem' }).getAttribute('href'));
    assert.match(body, /- Browser: Chrome/);
    assert.doesNotMatch(body, /Node|- ScreenSquire/);
  });

  test('a report by an agent can be read here before it goes to GitHub', async (t) => {
    const res = await fetch(`${site.url}/__screensquire/mcp`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'report_problem', arguments: { title: 'The audit <b>stops</b>', whatHappened: `It stopped. ${'long'.repeat(60)}`, details: 'Error: x\n  at <App>' } } }),
    });
    const report = JSON.parse((await res.json()).result.content[0].text);
    for (const [colorScheme, width] of [['light', 1000], ['dark', 360]]) {
      const { page, toGitHub, other } = await open(t, { colorScheme, viewport: { width, height: 740 } });
      const problems = [];
      page.on('console', (m) => problems.push(m.text()));
      page.on('pageerror', (e) => problems.push(e.message));
      await page.goto(report.reviewUrl);
      assert.equal(await page.locator('h2').textContent(), 'The audit <b>stops</b>');
      const shown = await page.locator('pre').textContent();
      assert.equal(shown, report.body);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth <= 0), true);
      assert.equal(await page.locator('pre').evaluate((el) => getComputedStyle(el).whiteSpace), 'pre-wrap', 'the style is allowed');
      assert.equal(await page.locator('script').count(), 0);
      if (process.env.REPORT_SHOTS) await page.screenshot({ path: `${process.env.REPORT_SHOTS}/review-${colorScheme}.png`, fullPage: true });
      assert.deepEqual([toGitHub, problems], [[], []]);
      await page.getByRole('link', { name: 'Continue on GitHub' }).click();
      await page.waitForURL('https://github.com/**');
      assert.deepEqual([toGitHub.length, toGitHub[0].referer, bodyOf(toGitHub[0].url)], [1, undefined, shown]);
      assert.deepEqual(other, []);
    }
  });
});
