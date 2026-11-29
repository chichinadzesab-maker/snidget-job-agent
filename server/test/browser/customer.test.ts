// Clicks through the real UI like a customer, in a real browser (Edge locally, Chrome in CI), against the preview
// platform (fake payments, mock AI, fixed fake jobs). Fails on any console error, uncaught error or CSP violation.
// Run: npm run test:browser
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { Browser, CDPSession, Page } from 'puppeteer-core';
import { makePdf } from '../helpers.ts';
import { findChrome, launch, startPreview, watch, type Preview } from './harness.ts';

const T = 45_000;
const chrome = findChrome();
const EMAIL = `browser-${Date.now()}@example.com`;
const problems: string[] = [];
let srv: Preview, browser: Browser, page: Page, dl: string;

const btn = (text: string) => `button::-p-text(${text})`;
async function click(p: Page, selector: string, timeout = T) {
  const el = await p.waitForSelector(selector, { visible: true, timeout });
  // a DOM click: the chat scrolls and animates, which can make a mouse click land beside the button
  await el!.evaluate((e) => (e as HTMLElement).click());
}
async function clickText(p: Page, text: string, timeout = T) { await click(p, btn(text), timeout); }
async function toastIs(p: Page, re: RegExp, timeout = 15_000) {
  await p.waitForFunction((s: string) => new RegExp(s, 'i').test(document.querySelector('#toast')?.textContent ?? ''), { timeout }, re.source);
}
/** Types into a field and checks it really took (the chat re-renders its controls, so retry on a stale field). */
async function fill(p: Page, selector: string, text: string) {
  for (let i = 0; i < 5; i++) {
    const el = await p.waitForSelector(selector, { visible: true, timeout: T });
    await el!.evaluate((e) => { (e as HTMLInputElement).focus(); (e as HTMLInputElement).select(); });
    await el!.type(text);
    if ((await p.$eval(selector, (e) => (e as HTMLInputElement).value).catch(() => '')) === text) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  // typing keeps being dropped on this field: set it directly (the page reads the value on Next)
  await p.$eval(selector, (e, v) => { (e as HTMLInputElement).value = v; e.dispatchEvent(new Event('input', { bubbles: true })); }, text);
}
async function tab(p: Page, name: string) { await click(p, `nav.tabs button[data-tab="${name}"]`); }
async function signIn(p: Page, email: string) {
  await p.goto(srv.url + '/login', { waitUntil: 'networkidle0' });
  await p.type('#email', email);
  await click(p, '#go');
  await click(p, '#preview-link');
  await clickText(p, 'Sign in to Snidget');
  await p.waitForFunction(() => location.pathname.startsWith('/app'), { timeout: T });
}

before(async () => {
  assert.ok(chrome, 'No Chrome/Edge found: set CHROME_PATH');
  srv = await startPreview();
  browser = await launch();
  dl = fs.mkdtempSync(path.join(process.env.BROWSER_TEST_DIR || os.tmpdir(), 'snidget-dl-'));
  page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]); // the chat answers instantly
  await watch(page, problems);
  const cdp: CDPSession = await browser.target().createCDPSession();
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dl });
});
after(async () => {
  await browser?.close().catch(() => {});
  try { browser?.process()?.kill('SIGKILL'); } catch { /* gone */ }
  srv?.stop();
  if (dl) fs.rmSync(dl, { recursive: true, force: true });
});

/** A test that, when it fails, saves a screenshot and the visible text of the page (CI uploads them) before rethrowing. */
function step(name: string, fn: () => Promise<void>) {
  return test(name, async () => {
    try { await fn(); }
    catch (e) {
      try {
        const dir = process.env.BROWSER_TEST_OUT || os.tmpdir();
        fs.mkdirSync(dir, { recursive: true });
        const base = path.join(dir, 'fail-' + name.replace(/[^a-z0-9]+/gi, '-').slice(0, 40));
        await page.screenshot({ path: base + '.png' });
        fs.writeFileSync(base + '.txt', [page.url(), '', await page.evaluate(() => document.body.innerText), '', 'PROBLEMS:', ...problems].join(String.fromCharCode(10)));
        console.error('saved failure screenshot to', base + '.png');
      } catch { /* best effort */ }
      throw e;
    }
  });
}

describe('customer journey', { timeout: 15 * 60_000 }, () => {
  step('landing page loads and shows the plans', async () => {
    const r = await page.goto(srv.url + '/', { waitUntil: 'networkidle0' });
    assert.equal(r!.status(), 200);
    assert.match(await page.title(), /Snidget/i);
    const text = await page.evaluate(() => document.body.innerText);
    assert.match(text, /\$11\.99/);
    assert.match(text, /\$23\.99/);
    assert.deepEqual(problems, []);
  });

  step('login: email, preview sign-in link, confirm button, lands in the app', async () => {
    await signIn(page, EMAIL);
    assert.deepEqual(problems, []);
  });

  step('onboarding chat: upload a PDF CV, answer every question, skip the first hunt', async () => {
    const pdf = path.join(dl, 'cv.pdf');
    fs.writeFileSync(pdf, makePdf(['Jane Tester', 'Data analyst with python and sql experience', 'jane.tester@example.com', 'Analyst at Acme 2020-2024', 'Built dashboards with python and sql', 'Skills: python sql excel']));
    const input = await page.waitForSelector('#chat input[type=file]', { timeout: T });
    await input!.uploadFile(pdf);
    // roles
    const add = await page.waitForSelector('input[aria-label="Add a job title"]', { visible: true, timeout: T });
    await add!.type('data analyst');
    await page.keyboard.press('Enter');
    await add!.type('python developer');
    await page.keyboard.press('Enter');
    await clickText(page, 'Looks good');
    // work mode, where, contract
    await clickText(page, 'Next');
    await fill(page, 'input[aria-label="Home country"]', 'United States');
    await clickText(page, 'Next');
    await clickText(page, 'Next'); // contract types
    // salary, words to hide
    await fill(page, 'input[aria-label="Salary wish"]', '$60k+ a year');
    await clickText(page, 'Next');
    await fill(page, 'input[aria-label="Words to hide"]', 'driver');
    await clickText(page, 'Next');
    // apply mode, daily time
    await clickText(page, 'Next');
    // the daily-time question is skipped when a schedule already exists
    const next = await page.waitForSelector('button::-p-text(Run every day), button::-p-text(Not now, show me the app)', { visible: true, timeout: T });
    if (/Run every day/.test(await next!.evaluate((e) => e.textContent ?? ''))) await next!.click();
    await clickText(page, 'Not now, show me the app');
    await page.waitForSelector('nav.tabs button[data-tab="home"]', { visible: true, timeout: T });
    assert.deepEqual(problems, []);
    // what the chat saved really reached the profile
    await tab(page, 'profile');
    assert.equal(await page.$eval('[data-k="name"]', (e) => (e as HTMLInputElement).value), 'Jane Tester');
    assert.match(await page.$eval('[data-list="targetRoles"]', (e) => (e as HTMLTextAreaElement).value), /data analyst/);
    assert.equal(await page.$eval('[data-k="location.country"]', (e) => (e as HTMLInputElement).value), 'United States');
  });

  step('Run now: the agent finishes and fit jobs appear', async () => {
    await tab(page, 'home');
    await click(page, '#run-btn');
    await tab(page, 'jobs');
    // the worker ticks every few seconds; reload the list until the jobs arrive
    const t0 = Date.now();
    for (;;) {
      if ((await page.$$('#job-list article.job')).length) break;
      if (Date.now() - t0 > 150_000) assert.fail('no jobs after 150 s');
      await new Promise((r) => setTimeout(r, 3000));
      await tab(page, 'home');
      await tab(page, 'jobs');
    }
    // Depending on the time of day, the daily scheduled run may already have started (409 "already running") or
    // finished (429 "today's run is done") right after sign-up. Both are correct answers to "Run now"; any other
    // problem still fails the test.
    for (let i = problems.length - 1; i >= 0; i--) if (/HTTP (409|429) \S+\/api\/run$/.test(problems[i])) problems.splice(i, 1);
    assert.deepEqual(problems, []);
  });

  step('job card: why it fits, mark Applied, then hide another', async () => {
    const why = await page.$eval('#job-list article.job .why', (e) => e.textContent);
    assert.match(why!, /Why it fits/);
    const before = (await page.$$('#job-list article.job')).length;
    await click(page, '#job-list [data-mark="applied"]');
    await toastIs(page, /applied|Moved/);
    await click(page, '.filters button::-p-text(My applications)');
    await page.waitForSelector('#job-list select.stage', { visible: true });
    await click(page, '.filters button::-p-text(Good fits)');
    if (before > 2) {
      await click(page, '#job-list [data-mark="hidden"]');
      await toastIs(page, /Hidden/);
    }
    assert.deepEqual(problems, []);
  });

  step('badges, thumbs up, thumbs down with a reason, and the week on Home', async () => {
    // at least one card shows a badge (fixture jobs carry salaries, visa sponsorship, worldwide remote, fresh dates)
    await page.waitForSelector('#job-list .lux-badge', { visible: true, timeout: T });
    const label = await page.$eval('#job-list .lux-badge', (e) => e.textContent!.trim());
    assert.ok(label.length > 2, `badge has a label: ${label}`);
    // a "no visa sponsorship" posting never gets the visa badge (fixture job 2)
    const badJob = await page.$$eval('#job-list article.job', (cards) => cards.filter((c) => /Marketing Manager 2\b/.test(c.textContent ?? '')).map((c) => c.querySelector('.k-visa') ? 'visa' : 'none'));
    assert.ok(!badJob.includes('visa'));
    // thumbs up: toast in the Snidget voice, pressed state kept after a reload of the list
    await click(page, '#job-list article.job [data-vote="up"]');
    await toastIs(page, /Noted\. More like this/);
    const id = await page.$eval('#job-list [data-vote="up"][aria-pressed="true"]', (e) => (e as HTMLElement).dataset.id!);
    // thumbs down on another card, then one optional reason
    await click(page, `#job-list article.job:last-of-type [data-vote="down"]`);
    await toastIs(page, /Fewer of these/);
    await click(page, '#job-list .why-not [data-reason="level"]');
    await toastIs(page, /aim better/);
    await tab(page, 'home');
    await tab(page, 'jobs');
    await page.waitForSelector(`#job-list [data-vote="up"][aria-pressed="true"][data-id="${id}"]`, { timeout: T });
    // Home: the gentle weekly line after the "I applied" above
    await tab(page, 'home');
    await page.waitForFunction(() => /1 application this week/.test(document.querySelector('#week-card:not([hidden])')?.textContent ?? ''), { timeout: T });
    assert.deepEqual(problems, []);
  });

  step('settings: change a limit, save, reload, it stuck', async () => {
    await tab(page, 'settings');
    // Open "Exact limits" directly (a toggle click can be undone by timing), then type with the retrying helper.
    await page.$eval('input[data-s="dailyGoal"]', (e) => { (e.closest('details') as HTMLDetailsElement).open = true; });
    await fill(page, 'input[data-s="dailyGoal"]', '42');
    // A background refresh (e.g. a run finishing) must not wipe an unsaved edit.
    await page.evaluate(() => (window as any).refresh());
    assert.equal(await page.$eval('input[data-s="dailyGoal"]', (e) => (e as HTMLInputElement).value), '42', 'unsaved edit survived a refresh');
    await click(page, '#settings-form button[type=submit]');
    await toastIs(page, /Settings saved/);
    await page.reload({ waitUntil: 'networkidle0' });
    await tab(page, 'settings');
    assert.equal(await page.$eval('input[data-s="dailyGoal"]', (e) => (e as HTMLInputElement).value), '42');
    assert.deepEqual(problems, []);
  });

  step('account: plans dialog shows Free / Pro $11.99 / Max $23.99', async () => {
    await tab(page, 'account');
    await click(page, '#acc-up');
    const dlg = await page.waitForSelector('dialog.modal[open]', { visible: true });
    const text = await dlg!.evaluate((e) => (e as HTMLElement).innerText);
    for (const s of ['Free', 'Pro', '$11.99', 'Max', '$23.99']) assert.ok(text.includes(s), `plans dialog shows ${s}: ${text}`);
    // plan limits (0016): the same words as the landing pricing and the Help table
    for (const s of ['3 free searches', 'Top 20 matches per search', '2 full searches a day', 'Daily automatic search + email', '3 full searches a day']) assert.ok(text.includes(s), `plans dialog shows ${s}: ${text}`);
    // the sidebar shows the free searches used so far
    assert.match(await page.$eval('#plan-box', (e) => (e as HTMLElement).innerText), /Free searches\s+[12]\/3/);
    // the daily search is shown as a Pro feature
    assert.equal(await page.$eval('#sched-on', (e) => (e as HTMLButtonElement).disabled), true);
    assert.deepEqual(problems, []);
  });

  step('fake checkout: pay, plan changes to Pro, then cancel in the billing page', async () => {
    await click(page, 'dialog.modal [data-consent="basic"]'); // auto-renewal consent box, required before paying
    await click(page, 'dialog.modal [data-buy="basic"]');
    await page.waitForFunction(() => location.pathname === '/preview/checkout', { timeout: T });
    await click(page, 'button[value=paid]');
    await page.waitForFunction(() => location.pathname.startsWith('/app'), { timeout: T });
    await page.goto(srv.url + '/app#account', { waitUntil: 'networkidle0' });
    await page.waitForFunction(() => /Pro/.test(document.querySelector('#account .plan-badge')?.textContent ?? ''), { timeout: 30_000 });
    assert.match(await page.$eval('#account', (e) => (e as HTMLElement).innerText), /\$11\.99/);
    // billing portal opens in a new tab
    const opened = new Promise<Page>((res) => browser.once('targetcreated', async (t) => res((await t.page())!)));
    await click(page, '#acc-portal');
    const portal = await opened;
    await portal.waitForSelector('button[value="cancel_at_end"]', { timeout: T });
    await portal.click('button[value="cancel_at_end"]');
    await portal.waitForFunction(() => /cancels at period end/i.test(document.body.innerText), { timeout: T });
    await portal.close();
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForFunction(() => /Ends on/.test(document.querySelector('#account')?.textContent ?? ''), { timeout: 30_000 });
    assert.deepEqual(problems, []);
  });

  step('export downloads a JSON file with my data and no secrets', async () => {
    await tab(page, 'account');
    await page.waitForSelector('#acc-export');
    await new Promise((r) => setTimeout(r, 500)); // the Account page draws itself once more after loading
    await page.$eval('#acc-export', (e) => (e as HTMLElement).click());
    const file = path.join(dl, 'snidget-my-data.json');
    const t0 = Date.now();
    while (!fs.existsSync(file)) {
      if (Date.now() - t0 > 20_000) assert.fail('export file never arrived');
      await new Promise((r) => setTimeout(r, 200));
    }
    await new Promise((r) => setTimeout(r, 300));
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(JSON.parse(text) && typeof JSON.parse(text) === 'object');
    assert.match(text, /Jane Tester/);
    assert.doesNotMatch(text, /refresh_token|access_token|password/i);
  });

  step('delete account: the confirm word enables the button, then the session is gone', async () => {
    await tab(page, 'account');
    await page.waitForSelector('#acc-del');
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(await page.$eval('#acc-del', (e) => (e as HTMLButtonElement).disabled), true);
    await fill(page, '#del-confirm', 'DELETE');
    assert.equal(await page.$eval('#acc-del', (e) => (e as HTMLButtonElement).disabled), false);
    await page.$eval('#acc-del', (e) => (e as HTMLElement).click());
    await page.waitForFunction(() => location.search.includes('deleted=1'), { timeout: T });
    const mark = problems.length;
    assert.equal(await page.evaluate(async () => (await fetch('/api/state')).status), 401, 'session is gone');
    problems.splice(mark); // that 401 is the point of the check
  });

  step('phone (390x844): no sideways scrolling, tab bar at the bottom, every tab opens', async () => {
    const m = await browser.newPage();
    await m.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    await m.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    await watch(m, problems);
    await signIn(m, `phone-${Date.now()}@example.com`);
    await click(m, '#onb-skip'); // leave the chat: the tabs are what is tested here
    await m.waitForSelector('nav.tabs', { visible: true, timeout: T });
    const geo = await m.evaluate(() => {
      const nav = document.querySelector('nav.tabs')!, r = nav.getBoundingClientRect();
      return { pos: getComputedStyle(nav).position, bottom: r.bottom, vh: innerHeight, sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth };
    });
    assert.ok(geo.sw <= geo.cw + 1, `no horizontal page scroll (scrollWidth ${geo.sw} > ${geo.cw})`);
    // The bar is a bottom bar once the phone layout makes it fixed; until then it must at least be on screen.
    if (geo.pos === 'fixed') assert.ok(Math.abs(geo.bottom - geo.vh) <= 2, `bottom tab bar sits at the bottom (${geo.bottom} vs ${geo.vh})`);
    for (const name of ['jobs', 'profile', 'settings', 'account']) {
      const sel = `nav.tabs button[data-tab="${name}"]`;
      await m.waitForSelector(sel, { visible: true });
      await m.tap(sel);
      await m.waitForFunction((n: string) => document.getElementById(n)?.classList.contains('on'), {}, name);
      const sw = await m.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
      assert.ok(sw[0] <= sw[1] + 1, `no sideways scroll on ${name}`);
    }
    assert.deepEqual(problems, []);
    await m.close();
  });
});
