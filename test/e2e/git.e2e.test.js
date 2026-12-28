// Commits and pushes from the real widget in Chromium, in repositories that are not on GitHub.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { chromium } from 'playwright';
import { gitSite } from './git-site.js';

const skip = process.env.SCREENSQUIRE_E2E_SKIP === '1' && 'SCREENSQUIRE_E2E_SKIP=1';
const fixture = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Git</title><body><p>App</p>
<script type="module" src="/__screensquire/widget.js"></script></body></html>`;

describe('committing from the widget', { skip }, () => {
  let browser;
  before(async () => {
    try {
      browser = await chromium.launch();
    } catch (err) {
      if (!/Executable doesn't exist/.test(err.message)) throw err;
      throw new Error('Chromium is not installed. Run: pnpm exec playwright install chromium (or set SCREENSQUIRE_E2E_SKIP=1 to skip).');
    }
  });
  after(() => browser?.close());

  async function open(t, setup) {
    const site = await gitSite(t, { fixture, setup });
    const context = await browser.newContext({ viewport: { width: 1000, height: 760 } });
    t.after(() => context.close());
    context.setDefaultTimeout(5000);
    const page = await context.newPage();
    await page.goto(site.url);
    await page.locator('.fab').click();
    await page.locator('button.send[aria-label=Send]:not(:disabled)').waitFor();
    const sheet = page.locator('form.sheet');
    return {
      ...site,
      page,
      sheet,
      button: (label) => page.locator('.repo').getByRole('button', { name: label, exact: true }),
      submit: (label) => sheet.getByRole('button', { name: label, exact: true }),
      pushBox: sheet.getByRole('checkbox', { name: 'Push to origin/main' }),
      note: sheet.locator('.commit-note'),
      submitted: () => sheet.waitFor({ state: 'detached' }),
      said: (text) => page.locator('.notice', { hasText: text }).waitFor(),
    };
  }

  test('without a remote, commits stay local', async (t) => {
    const { page, run, sheet, button, submit, note, submitted, said } = await open(t, ({ cwd }) => writeFileSync(path.join(cwd, 'app.txt'), 'v2\n'));
    assert.equal(await button('Commit (1)').getAttribute('title'), 'Commit locally on main');
    await button('Commit (1)').click();
    assert.match(await sheet.locator('header').textContent(), /^Commit on main/);
    assert.equal(await note.textContent(), 'No remote configured. Commits stay local.');
    assert.equal(await sheet.locator('.field-check').count(), 0);
    await sheet.getByLabel('Commit message').fill('Local change');
    await submit('Commit 1 file on main').click();
    await submitted();
    await said(`Committed ${run('rev-parse', 'HEAD').slice(0, 7)} on main.`);
    assert.equal(await page.locator('.notice a').count(), 0);
    assert.equal(run('log', '-1', '--format=%s'), 'Local change');
    assert.equal(await button('Commit').isDisabled(), true);
  });

  test('with a remote that is not GitHub, commits can wait and are pushed later', async (t) => {
    let bare;
    const { page, cwd, run, sheet, button, submit, pushBox, note, submitted, said } = await open(t, ({ cwd: work, dir, run: git }) => {
      bare = path.join(dir, 'bare.git');
      writeFileSync(path.join(work, 'other.txt'), 'v1\n');
      git('add', '.');
      git('commit', '-qm', 'other');
      git('init', '-q', '--bare', bare);
      git('remote', 'add', 'origin', bare);
      git('push', '-q', '-u', 'origin', 'main');
      writeFileSync(path.join(work, 'app.txt'), 'v2\n');
      writeFileSync(path.join(work, 'other.txt'), 'v2\n');
    });
    const pushed = () => execFileSync('git', ['rev-parse', 'main'], { cwd: bare, encoding: 'utf8', stdio: 'pipe' }).trim();
    const start = pushed();
    const noGitHub = async () => assert.doesNotMatch(await sheet.textContent(), /GitHub/);

    // One of two files, without pushing.
    await button('Commit (2)').click();
    await noGitHub();
    assert.equal(await pushBox.isChecked(), true);
    assert.equal(await note.count(), 0);
    await submit('Commit 2 files and push to origin/main').waitFor();
    await sheet.getByRole('checkbox', { name: 'other.txt' }).uncheck();
    await pushBox.uncheck();
    await sheet.getByLabel('Commit message').fill('Only app');
    await submit('Commit 1 file on main').click();
    await submitted();
    const first = run('rev-parse', 'HEAD');
    await said(`Committed ${first.slice(0, 7)} on main.`);
    assert.equal(pushed(), start);

    // The commit that waits is shown next to the file that is still changed.
    assert.match(await button('Commit (1)').getAttribute('title'), /1 commit ready to push/);
    await button('Commit (1)').click();
    assert.equal(await note.textContent(), '1 earlier commit will also be pushed.');
    await pushBox.uncheck();
    assert.equal(await note.isVisible(), false);
    await sheet.getByRole('checkbox', { name: 'other.txt' }).uncheck();
    assert.equal(await submit('Select files to commit').isDisabled(), true);
    await pushBox.check();
    assert.equal(await note.textContent(), '1 earlier commit ready to push.');
    await noGitHub();
    await submit('Push 1 commit to origin/main').click();
    await submitted();
    await said('Pushed to origin/main.');
    assert.equal(pushed(), first);
    assert.equal(run('rev-parse', 'HEAD'), first);
    assert.equal(run('status', '--porcelain'), 'M other.txt');

    // Nothing changed, one commit waiting.
    run('commit', '-qam', 'From the terminal');
    await page.reload(); // the panel opens again by itself
    await page.locator('button.send[aria-label=Send]:not(:disabled)').waitFor();
    assert.match(await button('Push (1)').getAttribute('title'), /^Push 1 commit to origin\/main$/);
    await button('Push (1)').click();
    await sheet.getByText('Everything is committed. 1 commit has not been pushed to origin yet.').waitFor();
    assert.equal(await pushBox.count(), 0);
    await noGitHub();
    const go = submit('Push 1 commit to origin/main');
    assert.equal(await go.evaluate((el) => el.getRootNode().activeElement === el), true);
    await go.click();
    await submitted();
    await button('Commit').waitFor();
    assert.equal(pushed(), execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim());
    assert.equal(await page.locator('.notice', { hasText: 'Pushed to origin/main.' }).count(), 2);
    assert.equal(await page.locator('.notice a').count(), 0);
  });
});
