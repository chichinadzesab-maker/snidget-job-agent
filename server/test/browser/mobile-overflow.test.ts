// Phones must never get a page wider than the screen. A phone browser that finds content wider than its layout
// viewport zooms the whole page out, so window.innerWidth grows past the device width (that was a real bug: a hero
// backdrop with a -50vw inset). Checks the landing page, the app and two text pages with real mobile emulation
// (isMobile + touch + a phone pixel ratio), at several scroll positions.
// Run: npm run test:browser
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { Browser, Page } from 'puppeteer-core';
import { findChrome, launch, startPreview, type Preview } from './harness.ts';

const T = 45_000;
const chrome = findChrome();
let srv: Preview, browser: Browser, page: Page;

const PHONES = [320, 375, 412];
const TABLET = 768;

before(async () => {
  assert.ok(chrome, 'No Chrome/Edge found: set CHROME_PATH');
  srv = await startPreview();
  browser = await launch();
  page = await browser.newPage();
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
});
after(async () => {
  await browser?.close().catch(() => {});
  try { browser?.process()?.kill('SIGKILL'); } catch { /* gone */ }
  srv?.stop();
});

async function emulate(width: number) {
  const tablet = width >= TABLET;
  await page.setViewport({ width, height: tablet ? 1024 : 800, isMobile: true, hasTouch: true, deviceScaleFactor: tablet ? 2 : 2.6 });
}

/** Scrolls top, a few points down, bottom; at each one the page must fit the emulated width exactly. */
async function assertFits(path: string, width: number) {
  await page.goto(srv.url + path, { waitUntil: 'networkidle0', timeout: T });
  const bad: string[] = [];
  for (const f of [0, 0.25, 0.5, 0.75, 1]) {
    const m = await page.evaluate(async (frac) => {
      window.scrollTo(0, Math.round((document.documentElement.scrollHeight - innerHeight) * frac));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      // the widest culprit, for a readable failure
      let widest = '';
      let max = innerWidth;
      for (const el of Array.from(document.body.querySelectorAll('*'))) {
        const r = el.getBoundingClientRect();
        if (r.right > max + 1 && getComputedStyle(el).position !== 'fixed') {
          max = r.right;
          widest = `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).join('.') : ''}`;
        }
      }
      return { inner: innerWidth, scroll: document.documentElement.scrollWidth, widest, max: Math.round(max) };
    }, f);
    if (m.inner !== width || m.scroll > m.inner) {
      bad.push(`at ${f * 100}% scroll: innerWidth ${m.inner}, scrollWidth ${m.scroll}` + (m.widest ? ` (widest: ${m.widest} to ${m.max}px)` : ''));
    }
  }
  assert.deepEqual(bad, [], `${path} at ${width}px is wider than the screen:\n  ${bad.join('\n  ')}`);
}

describe('mobile: no horizontal overflow', { timeout: 10 * 60_000 }, () => {
  for (const w of [...PHONES, TABLET]) test(`landing page at ${w}px`, async () => { await emulate(w); await assertFits('/', w); });

  for (const p of ['/help.html', '/terms.html', '/no-such-page']) test(`${p} at 320px`, async () => { await emulate(320); await assertFits(p, 320); });

  test('app (signed in) at phone and tablet widths', async () => {
    await emulate(375);
    await page.goto(srv.url + '/login', { waitUntil: 'networkidle0', timeout: T });
    await page.type('#email', `mobile-${Date.now()}@example.com`);
    await page.$eval('#go', (e) => (e as HTMLElement).click());
    await (await page.waitForSelector('#preview-link', { visible: true, timeout: T }))!.evaluate((e) => (e as HTMLElement).click());
    await (await page.waitForSelector('button::-p-text(Sign in to Snidget)', { visible: true, timeout: T }))!.evaluate((e) => (e as HTMLElement).click());
    await page.waitForFunction(() => location.pathname.startsWith('/app'), { timeout: T });
    const app = new URL(page.url()).pathname;
    for (const w of [...PHONES, TABLET]) { await emulate(w); await assertFits(app, w); }
  });
});

