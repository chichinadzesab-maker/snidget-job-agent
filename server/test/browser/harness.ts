// Browser-test harness: starts the preview server on a free port with a temp data folder, finds an installed
// Chromium (Edge locally, Chrome in CI) and always cleans both up. Nothing here touches real data or the network.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import puppeteer, { type Browser, type Page } from 'puppeteer-core';

export function findChrome(): string | null {
  const c = [
    process.env.CHROME_PATH,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean) as string[];
  return c.find((p) => fs.existsSync(p)) ?? null;
}

export function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.once('error', rej);
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); });
  });
}

export function killTree(p: ChildProcess | undefined) {
  if (!p?.pid || p.exitCode !== null) return;
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore' });
    else p.kill('SIGKILL');
  } catch { /* already gone */ }
}

export interface Preview { url: string; dir: string; log: string[]; stop(): void }

export async function startPreview(): Promise<Preview> {
  const port = await freePort();
  const base = process.env.BROWSER_TEST_DIR || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'snidget-browser-'));
  const log: string[] = [];
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/main.ts', 'preview', '--no-open'], {
    cwd: path.join(import.meta.dirname, '..', '..'),
    env: { ...process.env, PORT: String(port), PREVIEW_DIR: dir, PREVIEW_AI: 'mock', PREVIEW_SEED: 'fixture', FETCH_SOURCES: 'none', RUN_NOW_COOLDOWN_MIN: '0', NODE_ENV: '', DATABASE_URL: '' },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  child.stdout.on('data', (b) => log.push(String(b)));
  child.stderr.on('data', (b) => log.push(String(b)));
  const stop = () => { killTree(child); try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may keep a lock a moment */ } };
  const url = `http://localhost:${port}`;
  const t0 = Date.now();
  for (;;) {
    if (child.exitCode !== null) { stop(); throw new Error('Preview server exited early:\n' + log.join('')); }
    try { const r = await fetch(url + '/api/auth/config'); if (r.ok) break; } catch { /* not up yet */ }
    if (Date.now() - t0 > 90_000) { stop(); throw new Error('Preview server did not start in 90 s:\n' + log.join('')); }
    await new Promise((r) => setTimeout(r, 300));
  }
  return { url, dir, log, stop };
}

export async function launch(): Promise<Browser> {
  const exe = findChrome();
  if (!exe) throw new Error('No Chrome/Edge found. Set CHROME_PATH to a Chromium-based browser.');
  return puppeteer.launch({
    executablePath: exe, headless: true, timeout: 60_000, protocolTimeout: 60_000,
    userDataDir: fs.mkdtempSync(path.join(process.env.BROWSER_TEST_DIR || os.tmpdir(), 'snidget-chrome-')),
    args: ['--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-dev-shm-usage'],
  });
}

/** Collects every problem a customer's browser would show: console errors, uncaught errors, CSP violations, 5xx. */
export function watch(page: Page, problems: string[], ignore: RegExp[] = []) {
  const add = (m: string) => { if (!ignore.some((r) => r.test(m))) problems.push(`${page.url()} :: ${m}`); };
  // "Failed to load resource" has no URL: the response handler below reports those with the address instead.
  page.on('console', (m) => { if (m.type() === 'error' && !/^Failed to load resource/.test(m.text())) add('console.error: ' + m.text()); });
  page.on('pageerror', (e) => add('pageerror: ' + (e instanceof Error ? e.message : String(e))));
  page.on('response', (r) => { if (r.status() >= 400 && !r.url().endsWith('/favicon.ico')) add(`HTTP ${r.status()} ${r.url().replace(/token=[^&]+/, 'token=…')}`); });
  page.on('requestfailed', (r) => { if (!/net::ERR_ABORTED/.test(r.failure()?.errorText ?? '')) add(`request failed ${r.url()} ${r.failure()?.errorText}`); });
  // securitypolicyviolation is not always logged as a console error: report it explicitly from inside the page.
  return page.evaluateOnNewDocument(() => {
    document.addEventListener('securitypolicyviolation', (e) => console.error(`CSP violation: ${e.violatedDirective} blocked ${e.blockedURI}`));
  });
}
