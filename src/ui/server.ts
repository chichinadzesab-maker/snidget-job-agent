import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { ROOT, PROFILES_DIR, REPORTS_DIR, SECRETS_DIR, SETTINGS_FILE, ensureDir } from '../paths.ts';
import { listProfiles, loadSettings } from '../config.ts';
import { applyCv, cvFailureMessage, readCv } from '../cv.ts';
import { getLLM } from '../llm/index.ts';
import { ANTHROPIC_KEY_FILE, anthropicKey } from '../llm/anthropic.ts';
import { ALL_SOURCES } from '../sources/index.ts';
import { regroupByScore } from '../report.ts';
import { jobBadges, remoteRegion } from '../pipeline/badges.ts';
import { forgetSkipped, lastRun, openDb, reportRows, setMark, totals } from '../db.ts';
import { gmailAuth, openUrl } from '../gmail.ts';

// Local control panel: http://localhost:4317 (only reachable from this PC).

const PORT = Number(process.env.PORT) || 4317;
const TOKEN = crypto.randomBytes(16).toString('hex'); // blocks other websites from calling this API
const URL_ = `http://localhost:${PORT}`;
const CLIENT_FILE = path.join(SECRETS_DIR, 'google-oauth-client.json');
const TOKEN_FILE = path.join(SECRETS_DIR, 'gmail-token.json');
const TASK = 'JobAgentDaily';

const run = { running: false, lines: [] as string[], exitCode: null as number | null, startedAt: '' };
let authUrl: string | null = null; // Google sign-in link while a Gmail connection is in progress

const profileId = () => listProfiles()[0] ?? 'me';
const profileFile = (id = profileId()) => path.join(PROFILES_DIR, id, 'profile.json');

function readProfile(): { profile: any; isExample: boolean } {
  const f = profileFile();
  if (fs.existsSync(f)) {
    const profile = JSON.parse(fs.readFileSync(f, 'utf8'));
    return { profile, isExample: !String(profile.name ?? '').trim() };
  }
  const ex = path.join(PROFILES_DIR, 'example', 'profile.json');
  return { profile: JSON.parse(fs.readFileSync(ex, 'utf8')), isExample: true };
}

function scheduleStatus(): { on: boolean; nextRun: string | null } {
  if (process.platform !== 'win32') return { on: false, nextRun: null };
  const r = spawnSync('schtasks', ['/Query', '/TN', TASK, '/FO', 'LIST'], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) return { on: false, nextRun: null };
  const m = r.stdout.match(/Next Run Time:\s*(.+)/i);
  return { on: true, nextRun: m ? m[1].trim() : null };
}

function state() {
  const db = openDb();
  const settings = loadSettings();
  const { profile, isExample } = readProfile();
  const id = profileId();
  const cv = path.join(PROFILES_DIR, id, profile.cvFile || 'cv.pdf');
  const gmailEmail = fs.existsSync(TOKEN_FILE) ? JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8')).email : null;
  return {
    profileId: id,
    profile,
    isExample,
    settings,
    cv: fs.existsSync(cv),
    // clientFile = the app's own Google sign-in is set up (done once by the app owner, not by users)
    gmail: { clientFile: fs.existsSync(CLIENT_FILE), email: gmailEmail },
    ai: { anthropicKey: !!anthropicKey() },
    sources: ALL_SOURCES.map((s) => ({
      name: s.name, label: s.label, group: s.group ?? 'Other job sites', homepage: s.homepage,
      sites: s.siteCount?.(settings) ?? 1, needsKey: !!s.needsKey,
    })),
    schedule: scheduleStatus(),
    totals: totals(db, id, settings.limits.minScore),
    lastRun: lastRun(db, id),
    hasReport: fs.existsSync(path.join(REPORTS_DIR, 'latest.html')),
  };
}

function startRun() {
  if (run.running) return false;
  Object.assign(run, { running: true, lines: [], exitCode: null, startedAt: new Date().toISOString() });
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/cli.ts', 'run'], {
    cwd: ROOT, windowsHide: true,
  });
  const add = (d: Buffer) => run.lines.push(...d.toString().split(/\r?\n/).filter((l) => l.length));
  child.stdout.on('data', add);
  child.stderr.on('data', add);
  child.on('close', (code) => Object.assign(run, { running: false, exitCode: code }));
  child.on('error', (e) => { run.lines.push(`Error: ${e.message}`); run.running = false; run.exitCode = 1; });
  return true;
}

async function readBody(req: http.IncomingMessage, limit = 15 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new Error('File too large');
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

const send = (res: http.ServerResponse, code: number, body: unknown, type = 'application/json') => {
  res.writeHead(code, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : String(body));
};

async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
  // DNS-rebinding guard: a foreign site resolved to 127.0.0.1 still sends its own Host header.
  if (req.headers.host !== `localhost:${PORT}` && req.headers.host !== `127.0.0.1:${PORT}`) return send(res, 403, { error: 'Bad host' });
  const url = new URL(req.url ?? '/', URL_);
  const p = url.pathname;

  if (req.method === 'GET' && p === '/') {
    const html = fs.readFileSync(path.join(import.meta.dirname, 'index.html'), 'utf8').replace('__TOKEN__', TOKEN);
    return send(res, 200, html, 'text/html');
  }
  if (req.method === 'GET' && p === '/report') {
    const f = path.join(REPORTS_DIR, 'latest.html');
    return fs.existsSync(f) ? send(res, 200, fs.readFileSync(f, 'utf8'), 'text/html') : send(res, 404, 'No report yet.', 'text/plain');
  }
  // Panel files (css/js/images) from src/ui/. Strict name pattern: no "..", no other folders.
  const asset = req.method === 'GET' && p.match(/^\/ui\/((?:assets\/)?[\w-]+\.(css|js|jpg|png|svg|webp))$/);
  if (asset) {
    const f = path.join(import.meta.dirname, asset[1]);
    if (!fs.existsSync(f)) return send(res, 404, 'Not found', 'text/plain');
    const types: Record<string, string> = { css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', jpg: 'image/jpeg', png: 'image/png', svg: 'image/svg+xml', webp: 'image/webp' };
    res.writeHead(200, { 'Content-Type': types[asset[2]], 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    return res.end(fs.readFileSync(f));
  }
  if (!p.startsWith('/api/')) return send(res, 404, { error: 'Not found' });
  if (req.headers['x-token'] !== TOKEN) return send(res, 403, { error: 'Bad token, reload the page.' });

  const json = async () => JSON.parse((await readBody(req)).toString('utf8') || '{}');

  switch (`${req.method} ${p}`) {
    case 'GET /api/state':
      return send(res, 200, state());

    case 'GET /api/jobs': {
      const rows = regroupByScore(reportRows(openDb(), profileId(), 0), loadSettings().limits.minScore);
      return send(res, 200, rows.map((r) => ({
        id: r.job.id, workMode: r.job.workMode, title: r.job.title, company: r.job.company, location: r.job.locationText,
        salary: r.job.salary, url: r.job.url, source: r.job.source, score: r.score, verdict: r.verdict,
        eligibility: r.eligibility, reasons: r.reasons, missing: r.missing, channel: r.channel,
        status: r.status, target: r.target, mark: r.mark, foundAt: r.foundAt,
        badges: jobBadges(r.job, { score: r.score }), remoteRegion: remoteRegion(r.job), // no thumbs up/down in the local app (yet)
      })));
    }

    case 'POST /api/jobs/mark': {
      const { jobId, mark } = await json();
      if (![null, 'applied', 'interviewing', 'offer', 'rejected', 'hidden'].includes(mark)) return send(res, 400, { error: 'Bad mark' });
      setMark(openDb(), profileId(), jobId, mark);
      return send(res, 200, { ok: true });
    }

    case 'POST /api/profile': {
      // The online version also sends the browser time zone; the local app keeps it in settings, not in the profile.
      const { timezone: _tz, ...incoming } = await json();
      const id = listProfiles()[0] ?? 'me';
      ensureDir(path.join(PROFILES_DIR, id));
      fs.writeFileSync(profileFile(id), JSON.stringify({ ...incoming, cvFile: incoming.cvFile || 'cv.pdf' }, null, 2));
      return send(res, 200, { ok: true });
    }

    case 'POST /api/cv':
    case 'POST /api/cv/retry': {
      // Saves the CV, then fills the profile from it (fields the CV does not have stay empty).
      // /retry reads the already saved CV again, without a new upload.
      const id = profileId();
      const { profile, isExample } = readProfile();
      const cvFile = profile.cvFile || 'cv.pdf';
      let data: Buffer;
      if (p === '/api/cv/retry') {
        const f = path.join(PROFILES_DIR, id, cvFile);
        if (!fs.existsSync(f)) return send(res, 404, { error: 'I could not find your saved CV. Please upload it again.' });
        data = fs.readFileSync(f);
      } else {
        data = await readBody(req);
        if (data.subarray(0, 4).toString() !== '%PDF') return send(res, 400, { error: 'Please choose a PDF file.' });
        ensureDir(path.join(PROFILES_DIR, id));
        fs.writeFileSync(path.join(PROFILES_DIR, id, cvFile), data);
      }
      try {
        const cv = await readCv(data, getLLM(loadSettings()));
        const filled = applyCv({ ...profile, cvFile }, cv, isExample);
        fs.writeFileSync(profileFile(id), JSON.stringify(filled, null, 2));
        return send(res, 200, { ok: true, filled: true });
      } catch (e) {
        if (isExample) fs.writeFileSync(profileFile(id), JSON.stringify({ ...profile, cvFile }, null, 2));
        return send(res, 200, { ok: true, filled: false, warning: cvFailureMessage(e), retry: !/^Could not read text/.test((e as Error).message) });
      }
    }

    case 'POST /api/anthropic-key': {
      const { key } = await json();
      if (!/^sk-ant-[\w-]{20,}$/.test(String(key ?? '').trim())) return send(res, 400, { error: 'That does not look like a Claude API key (starts with sk-ant-).' });
      ensureDir(SECRETS_DIR);
      fs.writeFileSync(ANTHROPIC_KEY_FILE, String(key).trim());
      return send(res, 200, { ok: true });
    }

    case 'DELETE /api/gmail': {
      if (fs.existsSync(TOKEN_FILE)) fs.unlinkSync(TOKEN_FILE);
      return send(res, 200, { ok: true });
    }

    case 'POST /api/settings': {
      const s = await json();
      const wasBold = loadSettings().bold;
      // Company lists are not edited in the UI: keep only what settings.json itself had, so the
      // built-in list (which grows over time) keeps applying.
      const onDisk = fs.existsSync(SETTINGS_FILE) ? JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) : {};
      if (onDisk.companies) s.companies = onDisk.companies; else delete s.companies;
      fs.writeFileSync(SETTINGS_FILE, JSON.stringify(s, null, 2));
      // Turning bold mode on: let the AI look again at jobs the careful judge skipped.
      const reopened = s.bold && !wasBold ? forgetSkipped(openDb(), profileId()) : 0;
      return send(res, 200, { ok: true, reopened });
    }

    case 'POST /api/google-client': {
      const text = (await readBody(req, 100_000)).toString('utf8');
      let j: any;
      try { j = JSON.parse(text); } catch { return send(res, 400, { error: 'That is not the JSON file from Google.' }); }
      const c = j.installed ?? j.web;
      if (!c?.client_id || !c?.client_secret) return send(res, 400, { error: 'File has no client_id. Download the "Desktop app" client JSON.' });
      ensureDir(SECRETS_DIR);
      fs.writeFileSync(CLIENT_FILE, text);
      return send(res, 200, { ok: true });
    }

    case 'POST /api/gmail-auth': {
      try {
        const email = await gmailAuth((u) => (authUrl = u), readProfile().profile.email || undefined);
        return send(res, 200, { ok: true, email });
      } catch (e) {
        return send(res, 400, { error: (e as Error).message });
      } finally {
        authUrl = null;
      }
    }

    case 'GET /api/gmail-auth-url':
      return send(res, 200, { url: authUrl });

    case 'POST /api/run':
      return startRun() ? send(res, 200, { ok: true }) : send(res, 409, { error: 'Already running' });

    case 'GET /api/run':
      return send(res, 200, run);

    case 'POST /api/schedule': {
      const { time } = await json();
      if (!/^\d{1,2}:\d{2}$/.test(time ?? '')) return send(res, 400, { error: 'Time like 10:00' });
      const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
        path.join(ROOT, 'scripts', 'schedule-daily.ps1'), '-Time', time], { encoding: 'utf8', windowsHide: true });
      return r.status === 0 ? send(res, 200, { ok: true }) : send(res, 400, { error: (r.stderr || r.stdout).slice(0, 400) });
    }

    case 'DELETE /api/schedule': {
      spawnSync('schtasks', ['/Delete', '/TN', TASK, '/F'], { windowsHide: true });
      return send(res, 200, { ok: true });
    }
  }
  return send(res, 404, { error: 'Not found' });
}

const openBrowser = () => openUrl(URL_);

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => send(res, 500, { error: (e as Error).message }));
});
server.on('error', (e: any) => {
  if (e.code === 'EADDRINUSE') {
    console.log(`Already running at ${URL_}, opening it.`);
    openBrowser();
    process.exit(0);
  }
  throw e;
});
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Job Agent control panel: ${URL_}\nKeep this window open while you use it. Close it to stop.`);
  if (!process.argv.includes('--no-open')) openBrowser();
});
