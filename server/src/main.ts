import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { rowToJob } from '../../src/db.ts';
import { getLLM } from '../../src/llm/index.ts';
import { anthropic } from '../../src/llm/anthropic.ts';
import { gemini } from '../../src/llm/gemini.ts';
import { ALL_SOURCES } from '../../src/sources/index.ts';
import { anthropicBackend, llmBackend } from './ai.ts';
import { loadConfig, type Config } from './config.ts';
import { createPool, migrate, REPO_ROOT, type Pool } from './db.ts';
import { sharedFetch } from './fetch.ts';
import { userGmail } from './gmail-web.ts';
import { openUrl } from '../../src/gmail.ts';
import { startHttp } from './http.ts';
import { mockLlm } from './mock-ai.ts';
import { makeJob } from '../../src/sources/common.ts';
import { upsertJobs } from './repo.ts';
import { localAuthAdmin, localStorage, supabaseAuthAdmin, supabaseStorage } from './storage.ts';
import { runOnce, startWorker, type WorkerDeps } from './worker.ts';
import { outboxMailer, resendMailer, type Mailer } from './email.ts';

// Entry point.
//   node src/main.ts all       API + worker in one process (Fly.io default)
//   node src/main.ts api       only the HTTP API
//   node src/main.ts worker    only the worker
//   node src/main.ts migrate   apply supabase/migrations to DATABASE_URL
//   node src/main.ts fetch     one shared fetch now
//   node src/main.ts fetch-once  cron job (GitHub Actions): shared fetch if due + daily clean-up, then exit
//   node src/main.ts tick-once   cron job (GitHub Actions): one worker pass (runs, AI batches, emails, backup), then exit
//   WORKER_MODE=external          'all' runs only the API (the worker runs as cron jobs, e.g. Render free + GitHub Actions)
//   node src/main.ts preview   the whole platform on this PC (PGlite, fake login/payments), no accounts needed

const log = (s: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${s}`);
const cmd = process.argv[2] ?? 'all';

function loadDotEnv(file: string) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || process.env[m[1]] !== undefined) continue;
    const v = m[2].trim();
    process.env[m[1]] = /^".*"$/.test(v) ? v.slice(1, -1) : v.replace(/(^|\s+)#.*$/, '');
  }
}

async function production() {
  loadDotEnv(path.join(import.meta.dirname, '..', '.env'));
  if (cmd === 'migrate') {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('Set DATABASE_URL (Supabase > Project Settings > Database > connection string, session mode).');
    const pool = createPool(url, 1);
    const done = await migrate(pool, log);
    log(done.length ? `Applied ${done.length} migration(s).` : 'Database is up to date.');
    return pool.end();
  }
  const cfg = loadConfig(process.env, 'production');
  const pool = createPool(cfg.databaseUrl, cfg.dbPoolMax);
  const client = new Anthropic({ apiKey: cfg.ai.apiKey });
  // Testing stage: free Gemini (normal calls). Product: Claude (Message Batches).
  const mainLlm = () => (cfg.ai.provider === 'gemini' ? gemini(cfg.ai.model, cfg.ai.geminiApiKey) : anthropic(cfg.ai.model, client));
  const ai = cfg.ai.provider === 'anthropic' && cfg.ai.batch ? anthropicBackend(client, cfg.ai.model) : llmBackend(mainLlm());
  if (cfg.ai.provider === 'gemini') log('AI: Gemini free tier (testing only; switch AI_PROVIDER to anthropic before real customers)');
  const storage = supabaseStorage(cfg.supabase.url, cfg.supabase.serviceKey);
  const authAdmin = supabaseAuthAdmin(cfg.supabase.url, cfg.supabase.serviceKey);
  const sources = pickSources();
  if (cmd === 'fetch') {
    await sharedFetch(pool, sources, { concurrency: cfg.worker.fetchConcurrency, log });
    return pool.end();
  }
  const mailer = cfg.email.provider === 'resend' ? resendMailer(cfg.email.resendApiKey, cfg.email.from) : undefined;
  const gmailFor = cfg.gmail.enabled && cfg.gmail.sendEnabled ? (uid: string) => userGmail(pool, cfg, uid) : undefined;
  const backupStorage = supabaseStorage(cfg.supabase.url, cfg.supabase.serviceKey, cfg.backup.bucket);
  if (cmd === 'fetch-once' || cmd === 'tick-once') {
    return oneShot(cmd === 'fetch-once' ? 'fetch' : 'tick', { pool, cfg, ai, sources, storage, gmailFor, mailer, backupStorage, log });
  }
  const external = process.env.WORKER_MODE === 'external';
  if (external && cmd === 'worker') throw new Error('WORKER_MODE=external: the worker runs as cron jobs (fetch-once / tick-once), not as a process.');
  await run(cfg, pool, {
    ai, storage, authAdmin, llm: mainLlm, gmailFor, mailer, backupStorage,
    api: cmd === 'all' || cmd === 'api', worker: !external && (cmd === 'all' || cmd === 'worker'),
    kick: external ? githubKick() : undefined,
  });
}

/** FETCH_SOURCES=remotive,companies limits the shared fetch to some sources (tests, debugging); default all. */
/** Sources whose terms forbid or need permission for commercial use stay off in the paid product
 *  (research_notes/night/source-terms.md, research_notes/day/legal.md). Turn one on only with written permission:
 *  EXCLUDE_SOURCES="" (or a shorter list) after the owner has it. */
export const DEFAULT_EXCLUDED = ['remotive', 'arbeitnow', 'adzuna', 'jooble', 'freelancer'];
function pickSources() {
  // Preview with fixture jobs (tests, design work, chaos testing): never download real jobs. That fetch takes minutes
  // and a lot of CPU/RAM on the owner's PC; the 40 fixture jobs are enough.
  if (process.env.PREVIEW_SEED === 'fixture' && process.env.FETCH_SOURCES === undefined) return [];
  const want = (process.env.FETCH_SOURCES ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  const off = (process.env.EXCLUDE_SOURCES ?? DEFAULT_EXCLUDED.join(',')).split(',').map((x) => x.trim()).filter(Boolean);
  const list = want.length ? ALL_SOURCES.filter((x) => want.includes(x.name)) : ALL_SOURCES;
  return list.filter((x) => !off.includes(x.name) && x.commercialUse !== 'forbidden-without-paid-plan');
}

/** One-shot worker with a hard time limit (GitHub Actions jobs are killed at the job timeout; we stop first and
 *  cleanly). Exit codes: 0 done, 1 error, 2 time limit reached (the next run continues where this one stopped:
 *  every step is safe to repeat). Env ONESHOT_LIMIT_MIN (default: fetch 40, tick 12). */
async function oneShot(kind: 'fetch' | 'tick', d: WorkerDeps & { pool: Pool }) {
  const limitMin = Number(process.env.ONESHOT_LIMIT_MIN) || (kind === 'fetch' ? 40 : 12);
  const t0 = Date.now();
  const hard = setTimeout(() => {
    log(`! ${kind}-once reached its time limit of ${limitMin} min; stopping. Unfinished work continues on the next run.`);
    process.exit(2);
  }, limitMin * 60_000);
  hard.unref();
  try {
    const out = await runOnce(d, kind, limitMin * 60_000 * 0.6);
    const mb = Math.round(process.memoryUsage().rss / 1048576), peak = Math.round(process.resourceUsage().maxRSS / 1024);
    log(`${kind}-once done in ${((Date.now() - t0) / 1000).toFixed(1)} s, memory ${mb} MB (peak ${peak} MB): ${JSON.stringify(out)}`);
  } finally {
    clearTimeout(hard);
    await d.pool.end().catch(() => {});
  }
}

/** With WORKER_MODE=external, "Run now" asks GitHub to start the tick workflow at once (instead of waiting for the
 *  next hourly run). Needs GITHUB_DISPATCH_TOKEN (fine-grained token: Actions read/write on this repo only) and
 *  GITHUB_REPO=owner/name; without them runs simply wait for the next tick. At most one request per 2 minutes. */
function githubKick(): { kick(): void } | undefined {
  const token = process.env.GITHUB_DISPATCH_TOKEN, repo = process.env.GITHUB_REPO;
  if (!token || !repo) return undefined;
  const workflow = process.env.GITHUB_TICK_WORKFLOW || 'hourly-tick.yml', ref = process.env.GITHUB_REF_NAME || 'main';
  let last = 0;
  return {
    kick() {
      if (Date.now() - last < 120_000) return;
      last = Date.now();
      fetch(`https://api.github.com/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
        method: 'POST', body: JSON.stringify({ ref }),
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'job-agent-server' },
      }).then((r) => { if (!r.ok) log(`GitHub dispatch failed: HTTP ${r.status}`); }).catch((e) => log(`GitHub dispatch failed: ${e.message}`));
    },
  };
}

async function run(cfg: Config, pool: Pool, o: { ai: any; storage: any; authAdmin: any; llm: () => any; gmailFor?: any; mailer?: Mailer; backupStorage?: any; api: boolean; worker: boolean; kick?: { kick(): void }; onStop?: () => Promise<void> }) {
  const worker = o.worker ? startWorker({ pool, cfg, ai: o.ai, sources: pickSources(), storage: o.storage, gmailFor: o.gmailFor, mailer: o.mailer, backupStorage: o.backupStorage, log }) : undefined;
  const server = o.api ? await startHttp({ pool, cfg, storage: o.storage, authAdmin: o.authAdmin, llm: o.llm, worker: worker ?? o.kick, mailer: o.mailer, log }) : undefined;
  if (server) log(`API listening on http://${cfg.host}:${cfg.port} (${cfg.mode})`);
  if (!worker && o.api) log('Worker: external (cron jobs fetch-once / tick-once)');
  if (worker) log(`Worker started (AI: ${o.ai.kind === 'batch' ? 'Message Batches' : 'direct calls'}, model ${o.ai.model})`);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    log('Stopping…');
    server?.close();
    await worker?.stop();
    await pool.end().catch(() => {});
    await o.onStop?.();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

// ---------------------------------------------------------------- preview mode
async function preview() {
  // Preview can never run in production: no real database, no cloud host, local address only.
  if (process.env.NODE_ENV === 'production' || process.env.FLY_APP_NAME || process.env.DATABASE_URL) {
    throw new Error('Preview mode is only for a local PC (unset DATABASE_URL / NODE_ENV=production).');
  }
  const { startLocalPg } = await import('./pglite.ts');
  const dir = process.env.PREVIEW_DIR || path.join(import.meta.dirname, '..', '.preview-data');
  fs.mkdirSync(dir, { recursive: true });
  const secretsFile = path.join(dir, 'secrets.json');
  const secrets = fs.existsSync(secretsFile) ? JSON.parse(fs.readFileSync(secretsFile, 'utf8')) : {
    session: crypto.randomBytes(32).toString('base64url'), jwt: crypto.randomBytes(32).toString('base64url'),
    webhook: crypto.randomBytes(24).toString('hex'), gmailKey: crypto.randomBytes(32).toString('base64'),
  };
  fs.writeFileSync(secretsFile, JSON.stringify(secrets, null, 2));

  log('Starting the local database (PGlite)…');
  const pg = await startLocalPg(path.join(dir, 'pg'), log);
  const cfg = loadConfig({ ...process.env, GMAIL_TOKEN_KEY: secrets.gmailKey }, 'preview');
  cfg.host = '127.0.0.1';
  cfg.appUrl = `http://localhost:${cfg.port}`;
  cfg.databaseUrl = pg.url;
  cfg.sessionSecret = secrets.session;
  cfg.jwt = { mode: 'hs256', secret: secrets.jwt, jwksUrl: '', issuer: '', audience: 'authenticated' };
  cfg.paddle = { ...cfg.paddle, environment: 'sandbox', webhookSecrets: [secrets.webhook], toleranceSec: 30, prices: { pri_preview_basic: 'basic', pri_preview_pro: 'pro' } };
  cfg.gmail.enabled = false;
  cfg.email = { ...cfg.email, provider: 'outbox', resendApiKey: '' }; // preview never sends real email: see /dev/outbox
  cfg.gmail.sendEnabled = false;
  cfg.worker = { ...cfg.worker, tickMs: 5000, claimLimit: 2 };
  cfg.runNowCooldownMin = Number(process.env.RUN_NOW_COOLDOWN_MIN ?? 1);

  const want = process.env.PREVIEW_AI ?? 'auto';
  const hasClaude = want !== 'mock' && spawnSync('claude --version', { encoding: 'utf8', shell: true, timeout: 20_000 }).status === 0;
  const useClaude = want === 'claude-cli' || (want === 'auto' && hasClaude);
  cfg.ai = { ...cfg.ai, provider: useClaude ? 'claude-cli' : 'mock', model: useClaude ? 'haiku' : 'mock', batch: false, chunkSize: 10 };
  const llm = useClaude ? getLLM({ llm: { provider: 'claude-cli', model: 'haiku', batchSize: 10 } } as any) : mockLlm();
  log(`AI: ${useClaude ? 'Claude Code on this PC (claude-cli, haiku)' : 'mock AI (offline; set PREVIEW_AI=claude-cli to use Claude)'}`);

  await seedJobs(pg.pool);
  const runApp = () => run(cfg, pg.pool, {
    ai: llmBackend(llm), storage: localStorage(path.join(dir, 'storage')), authAdmin: localAuthAdmin(pg.pool), llm: () => llm,
    mailer: outboxMailer(), backupStorage: localStorage(path.join(dir, 'backups')), api: true, worker: true, onStop: () => pg.close(),
  });
  await runApp();
  console.log(`\n  Snidget preview is running:  http://localhost:${cfg.port}\n  App: http://localhost:${cfg.port}/app  (log in with any email; the link is shown on screen)\n  Fake payments: buy a plan in the app; Manage billing opens a fake portal.
  Emails (sign-in links, daily digest) are not sent: see http://localhost:${cfg.port}/dev/outbox\n  Data is kept in server/.preview-data (delete the folder to start fresh). Ctrl+C stops.\n`);
  if (!process.argv.includes('--no-open')) openUrl(`http://localhost:${cfg.port}/login`);
}

/** First start: copy recent jobs from the local app's database (read only) so new users see real jobs at once. */
async function seedJobs(pool: Pool) {
  // Browser tests: a small fixed set of jobs, no network and no copy of the local database.
  if (process.env.PREVIEW_SEED === 'fixture') {
    const titles = ['Data Analyst', 'Python Developer', 'Marketing Manager', 'Graphic Designer', 'Customer Support Agent', 'Backend Engineer', 'Content Writer', 'Accountant'];
    const jobs = Array.from({ length: 40 }, (_, i) => makeJob({
      source: 'fixture', sourceId: String(i), workMode: 'remote', url: `https://boards.greenhouse.io/acme${i}/jobs/${i}`, applyUrl: `https://boards.greenhouse.io/acme${i}/jobs/${i}`,
      title: `${titles[i % titles.length]} ${i}`, company: `Fixture Company ${i}`,
      // Some variety so the job badges (salary, visa, remote anywhere, fresh) show up in the preview and browser tests.
      locationText: i % 2 === 0 ? 'Remote - Worldwide' : i % 6 === 3 ? 'Remote - US' : 'Remote',
      salary: i % 3 === 0 ? `$${70 + i}k - $${95 + i}k` : null,
      descriptionText: `We need a ${titles[i % titles.length].toLowerCase()} with python, sql, figma, marketing or support skills.` +
        (i % 4 === 1 ? ' We offer visa sponsorship for the right person.' : i % 5 === 2 ? ' No visa sponsorship.' : ''),
      postedAt: new Date(Date.now() - (i % 3 === 1 ? 3 * 3_600_000 : 2 * 86_400_000)).toISOString(),
    }));
    const r = await upsertJobs(pool, jobs);
    log(`Fixture jobs: ${r.added} added.`);
    return;
  }
  const n = (await pool.query('select count(*)::int n from public.jobs')).rows[0].n;
  const file = path.join(REPO_ROOT, 'data', 'job-agent.db');
  // Jobs that take applications by email are rare and often older than the newest 30,000: add them too,
  // so the "Open in Gmail" button can be tried in the preview.
  const withEmail = (await pool.query(`select count(*)::int n from public.jobs where coalesce(apply_email, '') <> ''`)).rows[0].n;
  if (process.env.PREVIEW_FETCH !== '1' && withEmail === 0 && fs.existsSync(file)) {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    const rows = db.prepare(`select * from jobs where coalesce(apply_email, '') <> '' and first_seen > datetime('now', '-60 days')`).all();
    db.close();
    if (rows.length) {
      const r = await upsertJobs(pool, rows.map(rowToJob).map((j) => ({ ...j, workMode: j.workMode ?? 'unknown' })));
      log(`Added ${r.added} jobs that take applications by email (read only from data/job-agent.db).`);
    }
  }
  if (n > 0 && process.env.PREVIEW_FETCH !== '1') return;
  if (process.env.PREVIEW_FETCH !== '1' && fs.existsSync(file)) {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    const rows = db.prepare(`select * from jobs where first_seen > datetime('now', '-60 days') order by first_seen desc limit 30000`).all();
    db.close();
    const jobs = rows.map(rowToJob).map((j) => ({ ...j, workMode: j.workMode ?? 'unknown' }));
    const r = await upsertJobs(pool, jobs);
    await pool.query(`insert into public.fetch_runs (source, finished_at, jobs_seen, jobs_added) values ('seed-from-local-db', now(), $1, $2)`, [jobs.length, r.added]);
    log(`Seeded ${r.added} jobs from data/job-agent.db (read only). The daily shared fetch runs later.`);
    return;
  }
  log('Fetching jobs from all sources once (about 3 minutes)…');
  await sharedFetch(pool, ALL_SOURCES, { log });
}

(cmd === 'preview' ? preview() : production()).catch((e) => {
  console.error('Error:', e instanceof Error ? e.message : e);
  process.exit(1);
});
