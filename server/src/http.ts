import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { applyCv, cvFailureMessage, looksLikeCv, NOT_A_CV, pdfToText, readCv } from '../../src/cv.ts';
import type { LLM } from '../../src/llm/index.ts';
import { ALL_SOURCES } from '../../src/sources/index.ts';
import type { Config } from './config.ts';
import { hmacHex, safeEqual } from './crypto.ts';
import { REPO_ROOT, tx, type Pool } from './db.ts';
import { disconnectGmail, finishGmailAuth, startGmailAuth } from './gmail-web.ts';
import { JwtError, signHs256, verifyJwt, type JwtOptions } from './jwt.ts';
import { planOut, profileFromRow, profileToRow, settingsFromRow, settingsToRow, type PlanRow } from './mappers.ts';
import { loginPage, previewCheckoutPage, previewPortalPage } from './pages.ts';
import { fakeId, priceForPlan, signPaddle } from './paddle.ts';
import { enabledProviders, methodsForPlan, providerById, type SubRow } from './billing/index.ts';
import { entitledNow, processEvent } from './billing/core.ts';
import { checkoutFailureMessage, confirmReturn, recordConsent, requireConsent } from './billing/checkout.ts';
import { createWebhookGuard, MAX_WEBHOOK_BYTES, type WebhookGuard } from './billing/guard.ts';
import { startBillingJobs } from './billing/jobs.ts';
import { addUsage, isLockedMatch, planFor, rateLimit, reportRows, runsToday, searchBlock, searchesUsed, totals, usageToday, VISIBLE_MATCHES } from './repo.ts';
import type { AuthAdmin, Storage } from './storage.ts';
import { checkUnsubscribe, loginEmail, sendEmail, type Mailer } from './email.ts';
import { canSendLogin } from './budget.ts';
import { anonymiseUser, createAnalyticsRoutes, track, trackOnce, trackSignIn } from './analytics.ts';
import { regroupByScore } from '../../src/report.ts';
import { outboxPage, signInConfirmPage, unsubscribePage } from './pages.ts';
import { createPublic } from './public.ts';
import { FeedbackError, feedbackRoute, jobExtras, votesByJob } from './feedback.ts';
import { ReportError, reportRoute } from './reports.ts';

// HTTP API + pages. Same endpoints and JSON as the local src/ui/server.ts, but per logged-in user,
// plus auth, billing, account export/delete. Contract: research_notes/night/api-contract.md.

export interface AppDeps {
  pool: Pool;
  cfg: Config;
  storage: Storage;
  authAdmin: AuthAdmin;
  llm: () => LLM; // CV reading
  worker?: { kick(): void };
  jwks?: { keys: any[] }; // tests
  fetchImpl?: typeof fetch;
  mailer?: Mailer; // login links (production) + preview outbox
  log?: (s: string) => void;
  /** Payment webhook limits (tests pass looser ones). */
  webhookGuard?: WebhookGuard;
  /** Load the landing-page counters right after start (production server only; tests leave it off). */
  warmPublic?: boolean;
}

interface User { id: string; email: string; csrf: string; via: 'cookie' | 'bearer' }

const SITE_DIR = path.join(REPO_ROOT, 'site');
const UI_DIR = path.join(REPO_ROOT, 'src', 'ui');
const TYPES: Record<string, string> = {
  '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp', '.txt': 'text/plain', '.xml': 'application/xml', '.woff2': 'font/woff2',
};
const SESSION_DAYS = 7;
// Report / email pages show text that came from job sites: defense in depth, no script can ever run there.
const NO_SCRIPT_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";
// Normal pages (site, login, app). Inline scripts/styles are still used by the pages, so 'unsafe-inline' stays for those two
// (the report pages above are the strict ones); everything else is pinned to the exact hosts the pages load.
//  jsdelivr = supabase-js on /login, *.supabase.co = auth API. PayPal and Dodo checkouts are full-page redirects (no
//  script, frame or connect host needed). The Paddle hosts (Paddle.js, its checkout frame, ProfitWell) are added only
//  while Paddle is configured (keys set), so a switched-off provider can't load anything.
export function pageCsp(paddle: boolean): string {
  const pd = (s: string) => (paddle ? ' ' + s : '');
  return [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net" + pd('https://cdn.paddle.com https://*.paddle.com https://public.profitwell.com'),
    "style-src 'self' 'unsafe-inline'" + pd('https://*.paddle.com'),
    "img-src 'self' data: https:",
    "font-src 'self' data:" + pd('https://*.paddle.com'),
    "connect-src 'self' https://*.supabase.co wss://*.supabase.co" + pd('https://*.paddle.com https://*.profitwell.com'),
    paddle ? 'frame-src https://*.paddle.com' : "frame-src 'none'",
    "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'",
  ].join('; ');
}
export const permissionsPolicy = (paddle: boolean) => 'camera=(), microphone=(), geolocation=(), usb=(), serial=(), bluetooth=(), '
  + (paddle ? 'payment=(self "https://buy.paddle.com" "https://sandbox-buy.paddle.com")' : 'payment=()');
const CSP_CACHE = { on: pageCsp(true), off: pageCsp(false) };
const MAX_JSON = 1024 * 1024;
const MAX_CV = 10 * 1024 * 1024;

/** Where to go after sign-in: only paths inside /app (same rule as the login page); anything else is dropped. */
export function safeNext(v: unknown): string | null {
  return typeof v === 'string' && v.length <= 300 && /^\/app(\/|$|#|\?)/.test(v) && !/[\\\r\n]/.test(v) ? v : null;
}

class HttpError extends Error {
  status: number; extra: object;
  constructor(status: number, message: string, extra: object = {}) { super(message); this.status = status; this.extra = extra; }
}

async function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new HttpError(413, `Too large (max ${Math.round(limit / 1048576)} MB).`);
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

function send(res: http.ServerResponse, code: number, body: unknown, type = 'application/json', headers: Record<string, string | string[]> = {}) {
  if (res.headersSent) return;
  res.writeHead(code, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store', ...headers });
  res.end(type === 'application/json' && typeof body !== 'string' ? JSON.stringify(body) : (body as any));
}

const decode = (v: string) => { try { return decodeURIComponent(v); } catch { return ''; } }; // a broken cookie must not cause a 500
const parseCookies = (h = '') => Object.fromEntries(h.split(';').map((p) => p.trim().split('=')).filter((x) => x.length >= 2).map(([k, ...v]) => [k, decode(v.join('='))]));

/** Client IP for rate limits. Only headers that the hosting proxy itself sets are trusted:
 *  - Fly.io: Fly-Client-IP.
 *  - Render (env RENDER=true): True-Client-IP, set by Render's Cloudflare edge. Verified on 2026-11-26: a client-sent
 *    True-Client-IP is overwritten with the real address, while the first X-Forwarded-For entry can be forged.
 *  CLIENT_IP_HEADER overrides the header name for other hosts. Without any of these, the socket address is used. */
export function clientIp(req: http.IncomingMessage, env: NodeJS.ProcessEnv = process.env): string {
  const name = env.CLIENT_IP_HEADER?.toLowerCase() || (env.FLY_APP_NAME ? 'fly-client-ip' : env.RENDER === 'true' ? 'true-client-ip' : '');
  const v = name ? req.headers[name] : undefined;
  const ip = (Array.isArray(v) ? v[0] : v)?.split(',')[0]?.trim();
  return ip || req.socket.remoteAddress || '?';
}

/** Small in-memory sliding-window limiter (per process; enough for one API machine). */
export function memoryLimiter(max: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  return (key: string, now = Date.now()): boolean => {
    if (hits.size > 50_000) hits.clear(); // never grows without bound
    const list = (hits.get(key) ?? []).filter((t) => t > now - windowMs);
    if (list.length >= max) { hits.set(key, list); return false; }
    list.push(now); hits.set(key, list);
    return true;
  };
}

/** State-changing auth endpoints accept JSON only (see POST /api/auth/session). */
function requireJsonType(req: http.IncomingMessage) {
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) throw new HttpError(415, 'Send JSON (Content-Type: application/json).');
}

/** Drops the query string (sign-in tokens, unsubscribe tokens, OAuth codes) before a URL is written to the logs. */
export const logUrl = (u: string | undefined) => String(u ?? '').split('?')[0];

export function createApp(d: AppDeps): http.RequestListener {
  const { pool, cfg } = d;
  const publicApi = createPublic(pool); // landing-page "try it" + live counters (no login)
  if (d.warmPublic) setTimeout(() => void publicApi.warm(), 1000).unref(); // the first visitor must not wait ~10 s for the counters
  const fetchImpl = d.fetchImpl ?? fetch;
  const preview = cfg.mode === 'preview';
  const secure = cfg.appUrl.startsWith('https://');
  // Server-sent magic links: always in preview (shown on screen + outbox), in production when an email provider is set.
  const serverLogin = preview || (!!d.mailer && cfg.email.provider === 'resend');
  const brand = { brand: cfg.email.brand, postalAddress: cfg.email.postalAddress, appUrl: cfg.appUrl };
  // Sign-in emails per client IP (the per-address limit alone lets one client mail thousands of different addresses).
  const magicIpLimit = memoryLimiter(20, 60 * 60_000);
  // CV uploads are parsed (CPU) BEFORE the daily upload limit counts them, so a broken or password-protected PDF never
  // used a try up. This caps the raw uploads per user so nobody can keep the PDF reader busy with junk files.
  const cvUploadLimit = memoryLimiter(20, 60 * 60_000);
  const analyticsRoute = createAnalyticsRoutes();
  // Billing: provider context (emails + owner alerts go through the mailer) and the webhook flood guard.
  const bctx = () => ({ cfg, pool, fetchImpl, mailer: d.mailer, log: d.log });
  const webhookGuard = d.webhookGuard ?? createWebhookGuard();
  const jwtOpts: JwtOptions = { mode: cfg.jwt.mode, secret: cfg.jwt.secret, jwksUrl: cfg.jwt.jwksUrl, issuer: cfg.jwt.issuer || undefined, audience: cfg.jwt.audience, jwks: d.jwks, fetchImpl };

  // ---------------------------------------------------------------- sessions (httpOnly cookie, HMAC-signed)
  const signSession = (uid: string, email: string) => {
    const payload = Buffer.from(JSON.stringify({ u: uid, e: email, x: Date.now() + SESSION_DAYS * 86_400_000, c: crypto.randomBytes(16).toString('hex') })).toString('base64url');
    return `${payload}.${hmacHex(cfg.sessionSecret, payload)}`;
  };
  const readSession = (v: string | undefined) => {
    if (!v) return null;
    const [payload, sig] = v.split('.');
    if (!payload || !sig || !safeEqual(sig, hmacHex(cfg.sessionSecret, payload))) return null;
    try {
      const s = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      return s.x > Date.now() ? s as { u: string; e: string; x: number; c: string } : null;
    } catch { return null; }
  };
  const cookie = (value: string, maxAgeSec: number) =>
    `sid=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure ? '; Secure' : ''}`;

  async function currentUser(req: http.IncomingMessage): Promise<User | null> {
    const auth = req.headers.authorization;
    if (auth?.startsWith('Bearer ')) {
      try {
        const c = await verifyJwt(auth.slice(7), jwtOpts);
        return { id: c.sub, email: String(c.email ?? ''), csrf: '', via: 'bearer' };
      } catch { return null; }
    }
    const s = readSession(parseCookies(req.headers.cookie).sid);
    if (!s) return null;
    // Signed out sessions stay dead even if someone kept a copy of the cookie.
    if ((await pool.query('select 1 from public.login_tokens_used where token_hash = $1', [sessionKey(s.c)])).rowCount) return null;
    return { id: s.u, email: s.e, csrf: s.c, via: 'cookie' };
  }
  const sessionKey = (nonce: string) => crypto.createHash('sha256').update('session:' + nonce).digest('hex');

  async function requireUser(req: http.IncomingMessage, method: string): Promise<User> {
    const u = await currentUser(req);
    if (!u) throw new HttpError(401, 'Please sign in.', { login: '/login' });
    // CSRF: cookie sessions must send the page's token on every change (the UI sends x-token on all calls).
    if (u.via === 'cookie' && method !== 'GET' && !safeEqual(String(req.headers['x-token'] ?? ''), u.csrf)) {
      throw new HttpError(403, 'Bad token, reload the page.');
    }
    const ok = await pool.query('select 1 from public.profiles where id = $1', [u.id]);
    if (!ok.rowCount) throw new HttpError(401, "I can't find that account. Please sign in again.", { login: '/login' });
    return u;
  }

  // ---------------------------------------------------------------- state helpers
  async function gmailStatus(uid: string, plan: PlanRow) {
    const g = (await pool.query('select google_email from public.gmail_connections where user_id = $1 and revoked_at is null', [uid])).rows[0];
    return { clientFile: cfg.gmail.enabled && plan.allow_gmail, email: g?.google_email ?? null };
  }

  async function me(u: User) {
    const plan = await planFor(pool, u.id);
    const sub = (await pool.query('select * from public.subscriptions where user_id = $1', [u.id])).rows[0];
    const usage = await usageToday(pool, u.id);
    return {
      mode: preview ? 'preview' : 'production',
      user: { id: u.id, email: u.email || (await pool.query('select email from public.profiles where id = $1', [u.id])).rows[0]?.email || '' },
      plan: planOut(plan),
      subscription: sub ? { planId: sub.plan_id, status: sub.status, currentPeriodEnd: sub.current_period_end, cancelAtPeriodEnd: sub.cancel_at_period_end, provider: sub.provider,
        // PayPal has no merchant billing page: Account shows its own Cancel button (POST /api/billing/cancel).
        selfCancel: !preview && sub.provider === 'paypal' && (sub.status === 'active' || sub.status === 'past_due') && !sub.cancel_at_period_end && !!sub.provider_subscription_id,
        // Open payment dispute: paid features are paused until it ends (billing/core.ts).
        disputed: !!sub.disputed_at } : null,
      usage: { day: new Date().toISOString().slice(0, 10), candidates: usage.candidates, aiJobs: usage.ai_jobs, drafts: usage.drafts, sends: usage.sends, runs: await runsToday(pool, u.id),
        // Free: searches used of plan.totalRuns (lifetime); null on plans without a total limit.
        searchesUsed: plan.total_runs != null ? await searchesUsed(pool, u.id) : null },
      features: { digest: !!d.mailer, schedule: plan.allow_schedule !== false, gmail: cfg.gmail.enabled && plan.allow_gmail, gmailSending: cfg.gmail.enabled && cfg.gmail.sendEnabled && plan.allow_gmail, billing: preview || enabledProviders(cfg).length > 0 },
    };
  }

  async function profileJson(uid: string) {
    const row = (await pool.query('select * from public.profiles where id = $1', [uid])).rows[0];
    const p = profileFromRow(row);
    delete (p as any).dir;
    return { profile: p, isExample: !String(row.name ?? '').trim() };
  }

  const aiForSettings = () => ({ provider: (cfg.ai.provider === 'claude-cli' ? 'claude-cli' : 'anthropic') as 'anthropic' | 'claude-cli', model: cfg.ai.model, chunkSize: cfg.ai.chunkSize });

  async function state(u: User) {
    const { profile, isExample } = await profileJson(u.id);
    const srow = (await pool.query('select * from public.user_settings where user_id = $1', [u.id])).rows[0];
    const settings = settingsFromRow(srow, aiForSettings());
    const plan = await planFor(pool, u.id);
    const cv = (await pool.query('select 1 from public.cv_files where user_id = $1 and is_active', [u.id])).rowCount;
    const last = (await pool.query(`select finished_at, stats from public.runs where user_id = $1 and status = 'done' order by id desc limit 1`, [u.id])).rows[0];
    const report = (await pool.query('select 1 from public.daily_summaries where user_id = $1 limit 1', [u.id])).rowCount;
    const sched = plan.allow_schedule !== false; // daily automatic search + daily email (paid plans)
    return {
      hosted: true,
      profileId: u.id,
      profile: { ...profile, cvFile: cv ? profile.cvFile : '' },
      isExample,
      settings: { ...settings, companies: undefined },
      cv: !!cv,
      gmail: await gmailStatus(u.id, plan),
      ai: { anthropicKey: true },
      sources: ALL_SOURCES.filter((s) => s.name !== 'freelancer').map((s) => ({
        name: s.name, label: s.label, group: s.group ?? 'Other job sites', homepage: s.homepage,
        sites: s.siteCount?.(settings) ?? 1, needsKey: !!s.needsKey,
      })),
      // Free: no daily automatic search (a Pro perk); a schedule saved earlier simply does not run (allowed: false).
      schedule: { on: !srow.paused && sched, allowed: sched, nextRun: srow.paused || !sched ? null : `daily at ${String(srow.run_hour).padStart(2, '0')}:00 (${srow.timezone})`, hour: srow.run_hour, timezone: srow.timezone },
      totals: await totals(pool, u.id, settings.limits.minScore),
      lastRun: last ? { finishedAt: last.finished_at, stats: last.stats } : null,
      hasReport: !!report,
      // Online: "email me" = the daily digest email (not Gmail). available=false when no email provider is set up.
      digest: { available: !!d.mailer, allowed: sched, on: settings.emailReportToSelf && sched },
      me: await me(u),
    };
  }

  async function runStatus(uid: string) {
    const r = (await pool.query('select * from public.runs where user_id = $1 order by id desc limit 1', [uid])).rows[0];
    if (!r) return { running: false, lines: [], exitCode: null, startedAt: '', status: null, waitingForAi: false };
    const lines = (await pool.query('select message from public.run_logs where run_id = $1 order by id', [r.id])).rows.map((x) => x.message);
    if (r.status === 'queued') lines.unshift('Waiting for a free worker…');
    if (r.error && r.status !== 'running') lines.push(r.status === 'queued' ? `Will retry: ${r.error}` : r.error);
    return {
      running: r.status === 'queued' || r.status === 'running', lines,
      exitCode: r.status === 'done' ? 0 : r.status === 'failed' || r.status === 'canceled' ? 1 : null,
      startedAt: (r.started_at ?? r.created_at)?.toISOString?.() ?? '', status: r.status, waitingForAi: r.phase === 'ai',
    };
  }

  async function exportAccount(uid: string) {
    const q = async (sql: string) => (await pool.query(sql, [uid])).rows;
    return {
      exportedAt: new Date().toISOString(),
      profile: (await q('select * from public.profiles where id = $1'))[0],
      settings: (await q('select * from public.user_settings where user_id = $1'))[0],
      subscription: (await q('select plan_id, status, provider, current_period_end, cancel_at_period_end, created_at from public.subscriptions where user_id = $1'))[0],
      // Locked jobs (Free: beyond the 20 best of a search) are left out here too, like everywhere else.
      matches: await q(`select m.*, j.title, j.company, j.url from public.matches m join public.jobs j on j.id = m.job_id
        where m.user_id = $1 and (m.verdict = 'skip' or m.job_id in (select v.job_id from (${VISIBLE_MATCHES}) v where v.visible))`),
      applications: await q('select * from public.applications where user_id = $1'),
      marks: await q('select * from public.marks where user_id = $1'),
      jobReports: await q('select job_id, reason, created_at from public.job_reports where user_id = $1'),
      matchFeedback: await q('select job_id, vote, reason, title, company, location, created_at from public.match_feedback where user_id = $1'),
      runs: await q('select id, status, trigger, started_at, finished_at, stats, error, created_at from public.runs where user_id = $1'),
      usage: await q('select * from public.usage_counters where user_id = $1'),
      cvFiles: await q('select storage_path, file_name, size_bytes, created_at from public.cv_files where user_id = $1'),
      dailySummaries: await q('select day, counts, headline, created_at from public.daily_summaries where user_id = $1'),
      gmail: await q('select google_email, connected_at, last_used_at from public.gmail_connections where user_id = $1'),
    };
  }

  // ---------------------------------------------------------------- preview: fake Paddle events
  async function sendPreviewEvent(uid: string, type: string, sub: Record<string, unknown>) {
    const body = JSON.stringify({ event_id: fakeId('evt'), event_type: type, occurred_at: new Date().toISOString(), notification_id: fakeId('ntf'), data: { ...sub, custom_data: { user_id: uid } } });
    const res = await fetchImpl(`http://127.0.0.1:${cfg.port}/webhooks/paddle`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Paddle-Signature': signPaddle(body, cfg.paddle.webhookSecrets[0]) }, body,
    });
    if (!res.ok) throw new Error(`webhook answered ${res.status}`);
  }
  async function previewSub(uid: string, overrides: { planId?: string; status?: string; scheduled?: string | null; periodDays?: number }) {
    const cur = (await pool.query('select * from public.subscriptions where user_id = $1', [uid])).rows[0];
    const planId = overrides.planId ?? cur?.plan_id ?? 'basic';
    const now = Date.now();
    const ends = new Date(now + (overrides.periodDays ?? 30) * 86_400_000).toISOString();
    return {
      id: cur?.provider_subscription_id ?? fakeId('sub'), customer_id: cur?.provider_customer_id ?? fakeId('ctm'),
      status: overrides.status ?? 'active', items: [{ price: { id: priceForPlan(cfg, planId) } }],
      current_billing_period: overrides.status === 'canceled' ? null : { starts_at: new Date(now).toISOString(), ends_at: ends },
      scheduled_change: overrides.scheduled ? { action: overrides.scheduled, effective_at: ends, resume_at: null } : null,
    };
  }

  // ---------------------------------------------------------------- static files
  // Cache-Control for the public website when the link has no ?v= (links WITH ?v= get VERSIONED below): pages are
  // short-lived; scripts and styles are fresh for 5 minutes and may be shown from cache for a day while the
  // browser checks for a new copy; images and fonts change rarely. Last-Modified lets repeat visits get a 304.
  const SITE_CACHE = { page: 'public, max-age=60', code: 'public, max-age=300, stale-while-revalidate=86400', media: 'public, max-age=86400, stale-while-revalidate=604800' };
  const siteCache = (file: string) => {
    const ext = path.extname(file).toLowerCase();
    return ext === '.html' || ext === '.txt' || ext === '.xml' ? SITE_CACHE.page : ext === '.js' || ext === '.css' || ext === '.json' ? SITE_CACHE.code : SITE_CACHE.media;
  };
  // Files are read once and kept in memory (the site + app are well under 1 MB); a changed file (other size or
  // time) is read again. The ETag is a content hash, so a redeploy that did not change a file still answers 304
  // (Render gives every file a new modification time on each deploy, which made Last-Modified alone miss).
  const fileCache = new Map<string, { mtimeMs: number; size: number; body: Buffer; etag: string; modified: string }>();
  function loadFile(file: string) {
    let st: fs.Stats;
    try { st = fs.statSync(file); } catch { return null; }
    if (!st.isFile()) return null;
    const hit = fileCache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
    const body = fs.readFileSync(file);
    const mtime = new Date(st.mtimeMs); mtime.setMilliseconds(0);
    const entry = { mtimeMs: st.mtimeMs, size: st.size, body, etag: `"${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 20)}"`, modified: mtime.toUTCString() };
    if (fileCache.size >= 500) fileCache.clear(); // only real files under site/ and src/ui/ get here; never grows without bound
    fileCache.set(file, entry);
    return entry;
  }
  // A link with ?v=... names one exact version of the file (the pages bump it on every change), so the browser may
  // keep that copy for a year without asking again. RULE: change the ?v= value whenever the file changes.
  const VERSIONED = 'public, max-age=31536000, immutable';
  const isVersioned = (req?: http.IncomingMessage) => { try { return !!req && !!new URL(req.url ?? '/', 'http://x').searchParams.get('v'); } catch { return false; } };
  function serveFile(res: http.ServerResponse, file: string, cache: number | string = 300, req?: http.IncomingMessage) {
    const f = loadFile(file);
    if (!f) return send(res, 404, 'Not found', 'text/plain');
    const type = TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
    const ext = path.extname(file).toLowerCase();
    const cc = isVersioned(req) && ext !== '.html' ? VERSIONED : typeof cache === 'number' ? `public, max-age=${cache}` : cache;
    const inm = req?.headers['if-none-match'];
    const since = req?.headers['if-modified-since'] ? Date.parse(String(req.headers['if-modified-since'])) : NaN;
    const fresh = inm !== undefined ? String(inm).split(',').some((t) => t.trim().replace(/^W\//, '') === f.etag) : !isNaN(since) && Date.parse(f.modified) <= since;
    if (fresh) { res.writeHead(304, { 'Cache-Control': cc, ETag: f.etag, 'Last-Modified': f.modified }); return res.end(); }
    res.writeHead(200, { 'Content-Type': type.startsWith('text/') ? `${type}; charset=utf-8` : type, 'Cache-Control': cc, ETag: f.etag, 'Last-Modified': f.modified, 'Content-Length': String(f.body.length) });
    res.end(req?.method === 'HEAD' ? undefined : f.body);
  }

  // Extensionless / differently spelled page names that should land on a real page (301), and the branded 404.
  const SITE_ALIASES: Record<string, string> = {
    index: '/', home: '/', pricing: '/#pricing', plans: '/#pricing', refunds: '/refund.html', 'privacy-policy': '/privacy.html',
    'terms-of-service': '/terms.html', tos: '/terms.html', support: '/help.html', faq: '/help.html', subprocessor: '/subprocessors.html',
  };
  function sitePageFor(p: string): string | null {
    const name = p.replace(/\/+$/, '').slice(1).toLowerCase().replace(/\.html?$/, '');
    if (!/^[a-z][a-z-]{0,40}$/.test(name) || name === '404') return null;
    if (SITE_ALIASES[name]) return SITE_ALIASES[name];
    return loadFile(path.join(SITE_DIR, `${name}.html`)) ? `/${name}.html` : null;
  }
  function notFoundPage(res: http.ServerResponse) {
    const f = loadFile(path.join(SITE_DIR, '404.html'));
    if (!f) return send(res, 404, 'Not found', 'text/plain');
    return send(res, 404, f.body, 'text/html', { 'Cache-Control': 'public, max-age=60', 'X-Robots-Tag': 'noindex' });
  }

  // ---------------------------------------------------------------- magic-link tokens
  /** Checks signature and expiry; returns the signed payload. */
  function checkMagicToken(tok: string) {
    const [payload, sig] = tok.split('.');
    if (!payload || !sig || !safeEqual(sig, hmacHex(cfg.sessionSecret, 'magic:' + payload))) throw new HttpError(400, "This sign-in link doesn't work. It may be cut off. Please ask for a new one.");
    const t = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (t.x < Date.now()) throw new HttpError(400, 'This sign-in link has expired (they last 15 minutes). Please ask for a new one.');
    return { payload, t };
  }
  /** Uses the link up (POST), or only makes a preview JSON token (jsonMode). The token itself is the secret. */
  async function finishMagic(tok: string, jsonMode: boolean) {
    const { payload, t } = checkMagicToken(tok);
    const tokenHash = crypto.createHash('sha256').update(payload).digest('hex');
    if (!jsonMode) {
      await pool.query('delete from public.login_tokens_used where expires_at < now()');
      const used = await pool.query(`insert into public.login_tokens_used (token_hash, expires_at) values ($1, to_timestamp($2 / 1000.0))
                                     on conflict do nothing`, [tokenHash, t.x]);
      if (!used.rowCount) return 'used' as const;
    }
    let uid: string;
    try { uid = await d.authAdmin.ensureUser(t.e); }
    catch (e) {
      // Supabase hiccup: give the link back, so the person can click it again instead of needing a new email.
      if (!jsonMode) await pool.query('delete from public.login_tokens_used where token_hash = $1', [tokenHash]);
      throw e;
    }
    if (jsonMode) {
      const now = Math.floor(Date.now() / 1000);
      return { accessToken: signHs256({ sub: uid, email: t.e, aud: 'authenticated', role: 'authenticated', iat: now, exp: now + 3600 }, cfg.jwt.secret) };
    }
    await trackSignIn(pool, uid);
    return { uid, email: String(t.e), dest: safeNext(t.d) ?? '/app' };
  }

  // ---------------------------------------------------------------- router
  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://x');
    const p = url.pathname;
    const method = req.method ?? 'GET';
    const json = async () => {
      const raw = (await readBody(req, MAX_JSON)).toString('utf8');
      try { return JSON.parse(raw || '{}'); } catch { throw new HttpError(400, 'Bad JSON'); }
    };

    if (p === '/health') return send(res, 200, { ok: true, mode: cfg.mode });

    // Analytics beacon (no login) and the owner-only stats page: logic in analytics.ts.
    if (p === '/api/e' || p === '/admin/stats') {
      const a = await analyticsRoute(req, p, method, url.searchParams, { pool, appUrl: cfg.appUrl, ip: clientIp(req), adminEmails: process.env.ADMIN_EMAILS, user: () => currentUser(req), readBody });
      if (a) return send(res, a.status, a.body, a.type, a.headers);
    }

    // Old address (e.g. the onrender.com host) -> the real domain, for page visits only. Never POSTs, API, webhooks, Gmail or unsubscribe.
    if (cfg.redirectOtherHosts && (method === 'GET' || method === 'HEAD') && !/^\/(api|webhooks|gmail|unsubscribe)(\/|$)/.test(p)
      && String(req.headers.host ?? '').toLowerCase() !== new URL(cfg.appUrl).host.toLowerCase()) {
      return send(res, 308, '', 'text/plain', { Location: cfg.appUrl + (req.url ?? '/') });
    }

    // Payment webhooks (/webhooks/paddle, /webhooks/paypal, /webhooks/dodo): no login, never redirected (see above),
    // raw body first, signature before anything else. Only verified events are stored.
    const wh = method === 'POST' ? /^\/webhooks\/(paddle|paypal|dodo)$/.exec(p) : null;
    if (wh) {
      const prov = providerById(wh[1])!;
      const ctx = bctx();
      // Cheap checks first (size, per-IP limit, headers), so forged floods never reach a paid verify call.
      const reject = async (status: number, reason: string) => {
        d.log?.(`${prov.id} webhook rejected: ${reason}`);
        await webhookGuard.rejected(ctx, prov.id, status, reason);
        return send(res, status, { error: status === 401 ? 'invalid signature' : status === 429 ? 'slow down' : status === 413 ? 'too large' : status >= 500 ? 'try again later' : 'bad request' });
      };
      const pre = webhookGuard.before(prov.id, clientIp(req), req.headers['content-length']);
      if (pre) { req.resume(); return reject(pre.status, pre.reason); }
      const bad = prov.precheck?.(req);
      if (bad) { req.resume(); return reject(401, bad); }
      let raw: Buffer;
      try { raw = await readBody(req, MAX_WEBHOOK_BYTES); } catch { return reject(413, 'too large'); }
      if (prov.id === 'paypal' && !webhookGuard.allowVerify('paypal')) return reject(503, 'verify budget used up (PayPal retries later)');
      const v = await prov.verifyAndParseWebhook(ctx, req, raw);
      if (!v.ok) return reject(v.status, v.reason);
      const r = await processEvent(ctx, prov, v.event, v.payload);
      return send(res, r.status, { ok: r.status === 200, outcome: r.outcome });
    }

    if (method === 'GET' && p === '/gmail/callback') {
      const code = url.searchParams.get('code'), st = url.searchParams.get('state');
      if (!code || !st) return send(res, 302, '', 'text/plain', { Location: `/app?gmail=error&reason=${encodeURIComponent(url.searchParams.get('error') ?? 'cancelled')}` });
      try {
        await finishGmailAuth(pool, cfg, code, st, (await currentUser(req))?.id ?? null);
        return send(res, 302, '', 'text/plain', { Location: '/app?gmail=connected' });
      } catch (e) {
        return send(res, 302, '', 'text/plain', { Location: `/app?gmail=error&reason=${encodeURIComponent((e as Error).message.slice(0, 200))}` });
      }
    }

    // ---- daily email unsubscribe (no login: the signed token proves the link came from our email).
    // GET shows a confirm button (link scanners must not unsubscribe people); POST does it (also RFC 8058 one-click).
    if (p === '/unsubscribe' && (method === 'GET' || method === 'POST')) {
      const uidQ = String(url.searchParams.get('u') ?? ''), tok = String(url.searchParams.get('t') ?? '');
      if (!checkUnsubscribe(cfg.sessionSecret, uidQ, tok)) return send(res, 400, unsubscribePage('bad', '', ''), 'text/html');
      if (method === 'GET') return send(res, 200, unsubscribePage('ask', uidQ, tok), 'text/html');
      await readBody(req, MAX_JSON);
      await pool.query('update public.user_settings set email_report_to_self = false where user_id = $1', [uidQ]);
      return send(res, 200, unsubscribePage('done', uidQ, tok), 'text/html');
    }

    // ---- preview only: every email the server "sent" (nothing leaves the PC)
    if (preview && method === 'GET' && (p === '/dev/outbox' || p.startsWith('/dev/outbox/'))) {
      const id = p.slice('/dev/outbox/'.length);
      if (id) {
        const r = (await pool.query('select html from public.email_log where id = $1', [Number(id) || 0])).rows[0];
        return r?.html ? send(res, 200, r.html, 'text/html', { 'Content-Security-Policy': NO_SCRIPT_CSP }) : send(res, 404, 'Not found', 'text/plain');
      }
      const rows = (await pool.query('select id, kind, to_email, subject, status, error, headers, text_body, created_at from public.email_log order by id desc limit 100')).rows;
      return send(res, 200, outboxPage(rows), 'text/html');
    }

    // ---- pages
    // GET and HEAD alike: link checkers, crawlers and `curl -I` send HEAD. There is no User-Agent gating anywhere;
    // HEAD on /login and /app used to fall through to the 404 below, which is what a bare `curl -I` saw.
    const getOrHead = method === 'GET' || method === 'HEAD';
    if (getOrHead && (p === '/app' || p === '/app/')) {
      res.setHeader('X-Robots-Tag', 'noindex');
      const u = await currentUser(req);
      if (!u || u.via !== 'cookie') return send(res, 302, '', 'text/plain', { Location: '/login' });
      const html = loadFile(path.join(UI_DIR, 'index.html'))!.body.toString('utf8').replaceAll('__TOKEN__', u.csrf);
      return send(res, 200, html, 'text/html');
    }
    let m: RegExpMatchArray | null;
    if (getOrHead && (m = p.match(/^\/app\/ui\/(assets\/)?([\w.-]+\.(css|js|jpg|jpeg|png|svg|webp))$/)) && !m[2].startsWith('.')) {
      return serveFile(res, path.join(UI_DIR, m[1] ? 'assets' : '', m[2]), 300, req);
    }
    if (getOrHead && p === '/login') {
      res.setHeader('X-Robots-Tag', 'noindex');
      const f = path.join(UI_DIR, 'login.html');
      return fs.existsSync(f) ? serveFile(res, f, 0, req) : send(res, 200, loginPage(), 'text/html');
    }
    if (method === 'GET' && p === '/report') {
      const u = await currentUser(req);
      if (!u) return send(res, 302, '', 'text/plain', { Location: '/login' });
      const r = (await pool.query('select report_html from public.daily_summaries where user_id = $1 order by day desc limit 1', [u.id])).rows[0];
      return r?.report_html ? send(res, 200, r.report_html, 'text/html', { 'Content-Security-Policy': NO_SCRIPT_CSP }) : send(res, 404, 'No report yet.', 'text/plain');
    }
    if (preview && p.startsWith('/preview/')) return handlePreview(req, res, url, method);
    if (getOrHead && !p.startsWith('/api/')) {
      if (p === '/') return serveFile(res, path.join(SITE_DIR, 'index.html'), SITE_CACHE.page, req);
      if (p === '/index.html') return send(res, 301, '', 'text/plain', { Location: '/' + url.search, 'Cache-Control': 'public, max-age=3600' });
      // RFC 9116 security contact (the only file served from a dot-folder).
      if (p === '/.well-known/security.txt') return serveFile(res, path.join(SITE_DIR, '.well-known', 'security.txt'), 3600, req);
      if (p !== '/404.html' && (m = p.match(/^\/((?:assets\/)?[\w-][\w.-]*)$/)) && TYPES[path.extname(m[1]).toLowerCase()] && loadFile(path.join(SITE_DIR, m[1]))) {
        return serveFile(res, path.join(SITE_DIR, m[1]), siteCache(m[1]), req);
      }
      // Guessable names -> the real page (301): /terms, /Terms.html, /terms/, /terms.html/ -> /terms.html; /pricing -> /#pricing.
      const to = sitePageFor(p);
      if (to && to !== p) return send(res, 301, '', 'text/plain', { Location: to + url.search, 'Cache-Control': 'public, max-age=3600' });
      return notFoundPage(res);
    }
    if (!p.startsWith('/api/')) return send(res, 404, { error: 'Not found' });
    { const r = await publicApi(method, p, url, clientIp(req)); if (r) return send(res, r.status, r.body, 'application/json', r.headers); }

    // ---- auth (no login needed)
    if (p.startsWith('/api/auth/')) {
      switch (`${method} ${p}`) {
        case 'GET /api/auth/config':
          return send(res, 200, preview ? { mode: 'preview', magicLink: 'server', googleLogin: false }
            : { mode: 'supabase', magicLink: serverLogin ? 'server' : 'supabase', supabaseUrl: cfg.supabase.url, supabaseAnonKey: cfg.supabase.anonKey, googleLogin: cfg.googleLogin,
                googleServer: cfg.googleLogin && !!cfg.googleLoginClient.id && !!cfg.googleLoginClient.secret });

        // ---- Google sign-in done by us (not via Supabase), so Google's screen names snidget.online, not supabase.co.
        // PKCE + a signed, short-lived state cookie (no database row: the person has no account yet).
        case 'GET /api/auth/google/start': {
          const g = cfg.googleLoginClient;
          if (!cfg.googleLogin || !g.id || !g.secret) throw new HttpError(404, 'Not found');
          const state = crypto.randomBytes(16).toString('base64url'), verifier = crypto.randomBytes(32).toString('base64url');
          const body = Buffer.from(JSON.stringify({ s: state, v: verifier, n: safeNext(url.searchParams.get('next')) ?? '/app', x: Date.now() + 10 * 60_000 })).toString('base64url');
          const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
          const to = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
            client_id: g.id, redirect_uri: cfg.appUrl + '/api/auth/google/callback', response_type: 'code', scope: 'openid email profile',
            state, code_challenge: challenge, code_challenge_method: 'S256', prompt: 'select_account',
          });
          return send(res, 302, '', 'text/plain', {
            Location: to, 'Cache-Control': 'no-store',
            'Set-Cookie': `g_oauth=${body}.${hmacHex(cfg.sessionSecret, 'google:' + body)}; Path=/api/auth/google; HttpOnly; SameSite=Lax; Max-Age=600${secure ? '; Secure' : ''}`,
          });
        }
        case 'GET /api/auth/google/callback': {
          const g = cfg.googleLoginClient;
          const fail = (why: string) => { console.error(`[auth] google sign-in failed: ${why}`); return send(res, 302, '', 'text/plain', { Location: '/login?google=error', 'Set-Cookie': `g_oauth=; Path=/api/auth/google; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}` }); };
          if (!cfg.googleLogin || !g.id || !g.secret) throw new HttpError(404, 'Not found');
          if (url.searchParams.get('error')) return fail('user cancelled or Google refused: ' + url.searchParams.get('error'));
          const [body, sig] = String(parseCookies(req.headers.cookie).g_oauth ?? '').split('.');
          if (!body || !sig || !safeEqual(sig, hmacHex(cfg.sessionSecret, 'google:' + body))) return fail('missing or forged state cookie');
          let st: { s: string; v: string; n: string; x: number };
          try { st = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return fail('bad state cookie'); }
          if (st.x < Date.now() || !safeEqual(String(url.searchParams.get('state') ?? ''), st.s)) return fail('state expired or does not match');
          const code = url.searchParams.get('code');
          if (!code) return fail('no code');
          const tr = await (d.fetchImpl ?? fetch)('https://oauth2.googleapis.com/token', {
            method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(15_000),
            body: new URLSearchParams({ code, client_id: g.id, client_secret: g.secret, redirect_uri: cfg.appUrl + '/api/auth/google/callback', grant_type: 'authorization_code', code_verifier: st.v }),
          }).catch((e) => ({ ok: false, status: 0, json: async () => ({ error: String(e) }) }) as any);
          const tok: any = await tr.json().catch(() => ({}));
          if (!tr.ok || !tok.id_token) return fail(`token exchange ${tr.status} ${tok.error ?? ''}`);
          // The ID token comes straight from Google's token endpoint over TLS, so its claims can be read without a
          // signature check (OpenID Connect Core 3.1.3.7); we still check issuer, audience, expiry and a verified email.
          let claims: any;
          try { claims = JSON.parse(Buffer.from(String(tok.id_token).split('.')[1], 'base64url').toString('utf8')); } catch { return fail('unreadable id_token'); }
          const email = String(claims.email ?? '').trim().toLowerCase();
          if (!['https://accounts.google.com', 'accounts.google.com'].includes(claims.iss) || claims.aud !== g.id || !(claims.exp * 1000 > Date.now())) return fail('id_token claims');
          if (!email || claims.email_verified !== true) return fail('email missing or not verified');
          const uid = await d.authAdmin.ensureUser(email);
          await trackSignIn(pool, uid);
          return send(res, 302, '', 'text/plain', {
            Location: safeNext(st.n) ?? '/app', 'Cache-Control': 'no-store',
            'Set-Cookie': [cookie(signSession(uid, email), SESSION_DAYS * 86400), `g_oauth=; Path=/api/auth/google; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`] as any,
          });
        }
        case 'POST /api/auth/magic-link': {
          if (!serverLogin) throw new HttpError(400, 'Use Supabase login in the browser (signInWithOtp), then POST /api/auth/session.');
          requireJsonType(req);
          const { email, next } = await json();
          const e = String(email ?? '').trim().toLowerCase();
          if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) || e.length > 200) throw new HttpError(400, "That email doesn't look right. Check for typos.");
          if (!preview && !magicIpLimit(clientIp(req))) throw new HttpError(429, 'Too many sign-in links from this network. Please wait an hour.');
          // At most 5 links per address per hour (stops using us to spam someone's inbox).
          const recent = (await pool.query(`select count(*)::int n from public.email_log where kind = 'login' and status <> 'failed' and lower(to_email) = $1 and created_at > now() - interval '1 hour'`, [e])).rows[0].n;
          if (recent >= 5) throw new HttpError(429, 'Too many sign-in links for this email. Please wait an hour, or use the newest link you got.');
          const payload = Buffer.from(JSON.stringify({ e, x: Date.now() + 15 * 60_000, n: crypto.randomBytes(8).toString('hex'), ...(safeNext(next) ? { d: safeNext(next) } : {}) })).toString('base64url');
          const link = `/api/auth/callback?token=${payload}.${hmacHex(cfg.sessionSecret, 'magic:' + payload)}`;
          if (d.mailer) {
            // Free email plan: sign-in emails may use the whole daily/monthly limit (digests stop earlier).
            if (!preview && !(await canSendLogin(pool, cfg))) throw new HttpError(503, "I can't send sign-in emails right now: we've hit today's email limit. Please try again in a few hours.");
            const r = await sendEmail(pool, d.mailer, 'login', null, loginEmail(brand, e, cfg.appUrl + link));
            if (!r.ok && !preview) throw new HttpError(502, "I couldn't send the email just now. Please try again in a minute.");
          }
          return send(res, 200, preview ? { ok: true, previewLink: link } : { ok: true });
        }
        case 'GET /api/auth/callback': {
          // Only shows a button: email link scanners open links, so opening must not use the single-use token up.
          if (!serverLogin) throw new HttpError(404, 'Not found');
          const tok = String(url.searchParams.get('token') ?? '');
          if (preview && url.searchParams.get('format') === 'json') return send(res, 200, await finishMagic(tok, true));
          checkMagicToken(tok);
          return send(res, 200, signInConfirmPage(tok), 'text/html', { 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin' } /* same-origin, not no-referrer: no-referrer makes the button's POST carry Origin: null, which the login-CSRF check must refuse */);
        }
        case 'POST /api/auth/callback': {
          if (!serverLogin) throw new HttpError(404, 'Not found');
          // Login CSRF: SameSite does not stop a cross-site form from SETTING a cookie, so an attacker could sign a victim into the
          // attacker's own account (with the attacker's own valid link). Browsers send Origin on form POSTs: it must be us.
          // "Us" = the official address, or the very host this request came to (same-origin; covers preview/test ports).
          const origin = req.headers.origin;
          const sameHost = (() => { try { return !!origin && origin !== 'null' && new URL(origin).host === req.headers.host; } catch { return false; } })();
          if (origin !== undefined && origin !== new URL(cfg.appUrl).origin && !sameHost) throw new HttpError(403, 'Please open the sign-in link and press the button again.');
          const tok = new URLSearchParams((await readBody(req, MAX_JSON)).toString('utf8')).get('token') ?? '';
          const r = await finishMagic(tok, false);
          if (r === 'used') return send(res, 302, '', 'text/plain', { Location: '/login?used=1' });
          if ('accessToken' in r) throw new HttpError(500, 'Unexpected sign-in state');
          return send(res, 302, '', 'text/plain', { Location: r.dest, 'Set-Cookie': cookie(signSession(r.uid, r.email), SESSION_DAYS * 86400) });
        }
        case 'POST /api/auth/session': {
          // Login CSRF: a cross-site text/plain form could post an attacker's own token here and sign the victim into the
          // attacker's account. Only JSON is accepted: a cross-site page cannot send that type without a CORS preflight
          // (which this server never answers), so only our own pages get here.
          requireJsonType(req);
          const { accessToken } = await json();
          let c;
          try { c = await verifyJwt(String(accessToken ?? ''), jwtOpts); }
          catch (e) {
            if (!(e instanceof JwtError)) console.error('[auth] session check failed:', (e as Error).message); // e.g. the JWKS download; not shown to the visitor
            throw new HttpError(401, e instanceof JwtError ? `Login failed: ${e.message}` : 'Login failed. Please try again in a minute.');
          }
          const ok = await pool.query('select 1 from public.profiles where id = $1', [c.sub]);
          if (!ok.rowCount) throw new HttpError(401, "I can't find that account. Please sign in again.");
          await trackSignIn(pool, c.sub);
          return send(res, 200, { ok: true }, 'application/json', { 'Set-Cookie': cookie(signSession(c.sub, String(c.email ?? '')), SESSION_DAYS * 86400) });
        }
        case 'POST /api/auth/logout': {
          const s = readSession(parseCookies(req.headers.cookie).sid);
          if (s) {
            await pool.query(`insert into public.login_tokens_used (token_hash, expires_at) values ($1, to_timestamp($2 / 1000.0)) on conflict do nothing`, [sessionKey(s.c), s.x]);
          }
        }
          return send(res, 200, { ok: true }, 'application/json', { 'Set-Cookie': cookie('', 0) });
      }
      throw new HttpError(404, 'Not found');
    }

    // ---- everything else needs a user
    const u = await requireUser(req, method);
    const uid = u.id;
    // Thumbs up/down + weekly progress: logic in feedback.ts.
    { const f = await feedbackRoute(pool, uid, `${method} ${p}`, json).catch((e) => { throw e instanceof FeedbackError ? new HttpError(e.status, e.message) : e; });
      if (f !== undefined) return send(res, 200, f); }
    // Report this job: logic in reports.ts.
    { const r = await reportRoute({ pool, cfg, mailer: d.mailer, log: d.log }, uid, `${method} ${p}`, json).catch((e) => { throw e instanceof ReportError ? new HttpError(e.status, e.message) : e; });
      if (r !== undefined) return send(res, 200, r); }
    switch (`${method} ${p}`) {
      case 'GET /api/state': return send(res, 200, await state(u));
      case 'GET /api/me': return send(res, 200, await me(u));

      case 'GET /api/jobs': {
        const minScore = (await pool.query('select min_score from public.user_settings where user_id = $1', [uid])).rows[0]?.min_score ?? 60;
        const rows = regroupByScore(await reportRows(pool, uid, null), minScore);
        const votes = await votesByJob(pool, uid);
        return send(res, 200, rows.map((r) => ({
          id: r.job.id, workMode: r.job.workMode, title: r.job.title, company: r.job.company, location: r.job.locationText,
          salary: r.job.salary, url: r.job.url, source: r.job.source, score: r.score, verdict: r.verdict,
          eligibility: r.eligibility, reasons: r.reasons, missing: r.missing, channel: r.channel,
          status: r.status, target: r.target, mark: r.mark, foundAt: r.foundAt, ...jobExtras(r.job, r.score, votes),
        })));
      }

      case 'POST /api/jobs/mark': {
        const { jobId, mark } = await json();
        if (![null, 'applied', 'interviewing', 'offer', 'rejected', 'hidden'].includes(mark)) throw new HttpError(400, 'Bad mark');
        // Job ids look like "source:id"; refuse control characters (Postgres rejects NUL) and absurd lengths.
        if (typeof jobId !== 'string' || !/^[^\u0000-\u001f\u007f]{1,300}$/.test(jobId)) throw new HttpError(400, 'Bad job');
        // A locked job (Free: beyond the 20 best of its search) can't be marked: a mark would unlock it.
        if (mark && await isLockedMatch(pool, uid, jobId)) throw new HttpError(404, 'Job not found');
        if (!mark) await pool.query('delete from public.marks where user_id = $1 and job_id = $2', [uid, jobId]);
        else {
          const r = await pool.query(`insert into public.marks (user_id, job_id, mark) select $1, id, $3 from public.jobs where id = $2
                                      on conflict (user_id, job_id) do update set mark = excluded.mark, created_at = now()`, [uid, jobId, mark]);
          if (!r.rowCount) throw new HttpError(404, 'Job not found');
          if (mark === 'applied') await track(pool, 'job_applied', uid, { how: 'marked' });
        }
        return send(res, 200, { ok: true });
      }

      case 'POST /api/profile': {
        const body = await json();
        const row = profileToRow(body);
        // The browser's own time zone wins over a guess from the CV (schedules use it).
        let zone: string | null = null;
        if (typeof body?.timezone === 'string' && body.timezone) { try { new Intl.DateTimeFormat('en-US', { timeZone: body.timezone }); zone = body.timezone; } catch { /* ignore unknown zone */ } }
        if (zone) await pool.query('update public.user_settings set timezone = $2 where user_id = $1', [uid, zone]);
        const cols = Object.keys(row);
        await pool.query(`update public.profiles set ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} where id = $1`, [uid, ...Object.values(row)]);
        await trackOnce(pool, 'onboarding_done', uid);
        return send(res, 200, { ok: true });
      }

      case 'POST /api/settings': {
        const s = await json();
        const plan = await planFor(pool, uid);
        const old = (await pool.query('select bold, max_candidates_per_run, max_emails_per_run, apply_mode from public.user_settings where user_id = $1', [uid])).rows[0];
        const { row, clamped: lowered } = settingsToRow(s, plan, cfg.gmail.enabled && cfg.gmail.sendEnabled);
        // Only tell the user about limits they changed themselves; untouched defaults are lowered silently.
        const sent: Record<string, unknown> = { 'limits.maxCandidatesPerRun': s?.limits?.maxCandidatesPerRun, 'limits.maxEmailsPerRun': s?.limits?.maxEmailsPerRun, applyMode: s?.applyMode };
        const stored: Record<string, unknown> = { 'limits.maxCandidatesPerRun': old.max_candidates_per_run, 'limits.maxEmailsPerRun': old.max_emails_per_run, applyMode: old.apply_mode };
        const clamped = lowered.filter((k) => String(sent[k]) !== String(stored[k]));
        const cols = Object.keys(row);
        await pool.query(`update public.user_settings set ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} where user_id = $1`,
          [uid, ...Object.values(row).map((v) => (typeof v === 'object' && v !== null ? JSON.stringify(v) : v))]);
        const reopened = row.bold && !old.bold ? (await pool.query(`delete from public.matches where user_id = $1 and verdict = 'skip'`, [uid])).rowCount : 0;
        return send(res, 200, { ok: true, reopened, clamped });
      }

      case 'POST /api/cv':
      case 'POST /api/cv/retry': {
        const retry = p === '/api/cv/retry';
        const objectPath = `${uid}/cv.pdf`;
        let data: Buffer;
        if (retry) {
          // Read the CV again from the saved file, no new upload.
          const saved = await d.storage.get(objectPath);
          if (!saved) throw new HttpError(404, "I can't find your saved CV. Please upload it again.");
          data = saved;
          if (!(await rateLimit(pool, uid, 'cv-retry', cfg.cvParsesPerDay * 3, 86400))) throw new HttpError(429, "That's the most tries for today. Please try again tomorrow, or fill in your details by hand.");
        } else {
          if (!cvUploadLimit(uid)) throw new HttpError(429, 'That is a lot of uploads. Please wait an hour and try again.');
          data = await readBody(req, MAX_CV);
          if (data.subarray(0, 4).toString() !== '%PDF') throw new HttpError(400, "That file isn't a PDF. Please choose a PDF of your CV.");
          // A damaged or password-protected file: say so, keep the saved CV, and don't use up a daily upload.
          try { await pdfToText(data); } catch (e) { return send(res, 200, { ok: true, filled: false, warning: cvFailureMessage(e), retry: false }); }
          if (!(await rateLimit(pool, uid, 'cv', cfg.cvParsesPerDay, 86400))) throw new HttpError(429, `You can upload ${cfg.cvParsesPerDay} CVs a day. Please try again tomorrow.`);
        }
        // The file becomes "your CV" only when it is one (or when it can't be judged yet: scanned, or the AI was busy).
        const storeCv = async () => {
          if (retry) return;
          await d.storage.put(objectPath, data, 'application/pdf');
          await tx(pool, async (c) => {
            await c.query('update public.cv_files set is_active = false where user_id = $1 and storage_path <> $2', [uid, objectPath]);
            await c.query(`insert into public.cv_files (user_id, storage_path, file_name, size_bytes, is_active) values ($1,$2,'cv.pdf',$3,true)
                           on conflict (storage_path) do update set size_bytes = excluded.size_bytes, is_active = true, created_at = now()`, [uid, objectPath, data.length]);
          });
        };
        const { profile, isExample } = await profileJson(uid);
        try {
          // CV reads use the AI too: count their tokens for the monthly AI budget guard (server/src/budget.ts).
          const base = d.llm(); let inTok = 0, outTok = 0;
          const counted: typeof base = { ...base, json: (o: any) => base.json({ ...o, onUsage: (u: { inTok: number; outTok: number }) => { inTok += u.inTok; outTok += u.outTok; o.onUsage?.(u); } }) } as any;
          const cv = await readCv(data, counted).finally(() => (inTok || outTok ? addUsage(pool, uid, { inTok, outTok }).catch(() => {}) : undefined));
          // A recipe, an invoice, a random document: keep the profile AND the saved CV as they are.
          if (!looksLikeCv(cv)) { await track(pool, 'cv_not_a_cv', uid); return send(res, 200, { ok: true, filled: false, warning: NOT_A_CV, retry: false, notCv: true }); }
          await storeCv();
          const filled = applyCv(profile, cv, isExample);
          const row = profileToRow(filled);
          const cols = Object.keys(row);
          await pool.query(`update public.profiles set ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} where id = $1`, [uid, ...Object.values(row)]);
          await track(pool, 'cv_uploaded', uid);
          return send(res, 200, { ok: true, filled: true });
        } catch (e) {
          const msg = cvFailureMessage(e);
          const busy = !/^Could not read text/.test((e as Error).message) && /AI is busy/.test(msg);
          await storeCv().catch(() => {}); // scanned or AI busy: keep the file so "Try again" (and applications) can use it
          return send(res, 200, { ok: true, filled: false, warning: msg, retry: busy });
        }
      }

      case 'POST /api/run': {
        const open = await pool.query(`select 1 from public.runs where user_id = $1 and status in ('queued','running')`, [uid]);
        if (open.rowCount) throw new HttpError(409, 'Already running');
        // No CV and no job titles yet: nothing to search for. Say so before queuing (the worker would only fail).
        { const row = (await pool.query('select * from public.profiles where id = $1', [uid])).rows[0];
          const pf = row ? profileFromRow(row) : null;
          if (!pf || (!pf.targetRoles.length && !pf.searchTerms.length && !pf.skills.length)) {
            throw new HttpError(400, 'Upload your CV first, so I know which jobs to look for.', { need: 'cv' });
          } }
        const plan = await planFor(pool, uid);
        // Free: 3 searches in total (1 a day); Pro: 2 a day; Max: 3 a day (plans table, 0016).
        const block = await searchBlock(pool, uid, plan);
        if (block) throw new HttpError(429, block.message, { limit: block.code });
        if (!(await rateLimit(pool, uid, 'run', 1, cfg.runNowCooldownMin * 60))) throw new HttpError(429, `Please wait ${cfg.runNowCooldownMin} minutes between searches. New jobs need a moment to show up anyway.`);
        // A double click must not queue two runs: the insert itself checks again, under a per-user try-lock (never waits),
        // so two requests that passed the checks above at the same moment cannot both insert.
        const ins = await pool.query(`insert into public.runs (user_id, status, trigger)
          select $1::uuid, 'queued', 'manual' where pg_try_advisory_xact_lock(hashtext('run:' || $1::uuid::text))
            and not exists (select 1 from public.runs where user_id = $1::uuid and status in ('queued','running'))`, [uid]);
        if (!ins.rowCount) throw new HttpError(409, 'Already running');
        d.worker?.kick();
        await track(pool, 'search_started', uid);
        return send(res, 200, { ok: true });
      }
      case 'GET /api/run': return send(res, 200, await runStatus(uid));

      case 'POST /api/schedule': {
        const { time, timezone } = await json();
        const mm = String(time ?? '').match(/^(\d{1,2}):(\d{2})$/);
        if (!mm || Number(mm[1]) > 23 || Number(mm[2]) > 59) throw new HttpError(400, 'Time like 10:00');
        if ((await planFor(pool, uid)).allow_schedule === false) throw new HttpError(403, 'The daily automatic search comes with Pro. Until then, press Find jobs now whenever you like.', { limit: 'schedule' });
        let tz: string | null = null;
        if (timezone) {
          try { new Intl.DateTimeFormat('en-US', { timeZone: String(timezone) }); tz = String(timezone); } catch { throw new HttpError(400, 'Unknown time zone'); }
        }
        await pool.query('update public.user_settings set run_hour = $2, timezone = coalesce($3, timezone), paused = false where user_id = $1', [uid, Number(mm[1]), tz]);
        return send(res, 200, { ok: true });
      }
      case 'DELETE /api/schedule':
        await pool.query('update public.user_settings set paused = true where user_id = $1', [uid]);
        return send(res, 200, { ok: true });

      case 'POST /api/gmail-auth': {
        const plan = await planFor(pool, uid);
        if (!cfg.gmail.enabled) throw new HttpError(403, 'Gmail connection is not available yet.');
        if (!plan.allow_gmail) throw new HttpError(403, 'Gmail drafts come with the paid plans.');
        const { profile } = await profileJson(uid);
        return send(res, 200, { ok: true, redirect: await startGmailAuth(pool, cfg, uid, profile.email || undefined) });
      }
      case 'GET /api/gmail-auth-url': return send(res, 200, { url: null });
      case 'DELETE /api/gmail':
        await disconnectGmail(pool, cfg, uid, fetchImpl);
        return send(res, 200, { ok: true });
      case 'POST /api/anthropic-key':
      case 'POST /api/google-client':
        throw new HttpError(410, 'Not needed in the online version.');
      case 'GET /api/schedule':
        return send(res, 200, (await state(u)).schedule);

      case 'GET /api/billing/plans': {
        const plans = (await pool.query('select * from public.plans order by price_cents')).rows as PlanRow[];
        return send(res, 200, plans.map((pl) => {
          // Preview: the fake Paddle checkout stands in for every method, so both buttons can be tried.
          const methods = pl.price_cents <= 0 ? [] : preview
            ? (priceForPlan(cfg, pl.id) ? [{ provider: 'paddle', method: 'card' }, { provider: 'paypal', method: 'paypal' }] : [])
            : methodsForPlan(cfg, pl.id);
          return { ...planOut(pl), purchasable: methods.length > 0, methods };
        }));
      }
      case 'POST /api/billing/checkout': {
        const body = await json();
        const { planId, provider } = body;
        const plan = (await pool.query('select * from public.plans where id = $1 and price_cents > 0', [planId])).rows[0];
        if (!plan) throw new HttpError(400, "This plan isn't available right now. Please try again later.");
        // Auto-renewal consent (California ARL): the unticked box must have been ticked; recorded below.
        const noConsent = requireConsent(body);
        if (noConsent) throw new HttpError(400, noConsent);
        if (preview) {
          if (!priceForPlan(cfg, plan.id)) throw new HttpError(400, "This plan isn't available right now. Please try again later.");
          await recordConsent(pool, cfg, { userId: uid, planId: plan.id, provider: 'preview', priceCents: plan.price_cents, ip: clientIp(req) });
          await track(pool, 'plan_checkout_opened', uid, { plan: String(plan.id) });
          return send(res, 200, { kind: 'redirect', url: `/preview/checkout?plan=${encodeURIComponent(plan.id)}` });
        }
        const offered = methodsForPlan(cfg, plan.id);
        const pick = provider ? offered.find((m) => m.provider === provider) : offered[0];
        if (!pick) throw new HttpError(offered.length ? 400 : 503, offered.length ? "This payment method isn't available right now. Please pick another one." : "Payments aren't open yet. Please try again later.");
        // One paid subscription at a time: a second one would charge twice. Switching = cancel first (paid month is kept).
        const cur = (await pool.query('select * from public.subscriptions where user_id = $1', [uid])).rows[0] as SubRow | undefined;
        if (cur?.provider_subscription_id && entitledNow(cur) && cur.status !== 'canceled' && !cur.cancel_at_period_end) {
          throw new HttpError(409, cur.provider === 'paddle'
            ? 'You already have a paid plan. To switch, open "Cancel, pause or manage billing" in Account.'
            : 'You already have a paid plan. To switch, cancel it in Account first (you keep it until the end of the paid month), then pick the new plan.');
        }
        await track(pool, 'plan_checkout_opened', uid, { plan: String(plan.id), provider: pick.provider });
        const email = (await pool.query('select email from public.profiles where id = $1', [uid])).rows[0]?.email ?? u.email ?? '';
        const consentId = await recordConsent(pool, cfg, { userId: uid, planId: plan.id, provider: pick.provider, priceCents: plan.price_cents, ip: clientIp(req) });
        let co;
        try {
          co = await providerById(pick.provider)!.createCheckout(bctx(), { id: uid, email }, plan.id);
        } catch (err) {
          // Friendly words for the buyer, the real error for the owner (throttled alert).
          throw new HttpError(502, await checkoutFailureMessage(bctx(), pick.provider, offered.map((m) => m.method), err));
        }
        if (co.kind === 'redirect' && co.ref) {
          await pool.query('update public.checkout_consents set provider_subscription_id = $2 where id = $1', [consentId, co.ref]);
          const { ref: _ref, ...out } = co;
          return send(res, 200, out);
        }
        return send(res, 200, co);
      }
      case 'POST /api/billing/confirm': {
        // Back from PayPal (?subscription_id=I-...): read the subscription from PayPal ourselves and switch the plan on
        // at once (same path and idempotency as the webhook). The query value is only a lookup key: it must belong to
        // this user (custom_id), be one of our plans at our price and be ACTIVE, or nothing happens.
        const { provider, subscriptionId } = await json();
        if (!(await rateLimit(pool, uid, 'billing-confirm', 30, 3600))) throw new HttpError(429, 'Please wait a little and reload the page.');
        return send(res, 200, await confirmReturn(bctx(), uid, String(provider ?? ''), String(subscriptionId ?? '')));
      }
      case 'POST /api/billing/portal': {
        const sub = (await pool.query('select * from public.subscriptions where user_id = $1', [uid])).rows[0] as SubRow | undefined;
        if (preview) {
          if (sub?.provider !== 'paddle') throw new HttpError(400, 'You have no paid plan yet.');
          return send(res, 200, { url: '/preview/portal' });
        }
        const prov = providerById(sub?.provider);
        if (!prov || (!sub?.provider_customer_id && !sub?.provider_subscription_id)) throw new HttpError(400, 'You have no paid plan yet.');
        try {
          const m = await prov.manage({ cfg, pool, fetchImpl }, sub!);
          if (m.kind === 'cancel') return send(res, 200, { cancel: true });
          return send(res, 200, { url: m.url });
        } catch (err) {
          console.error('billing portal failed:', err instanceof Error ? err.message : err);
          throw new HttpError(502, "I couldn't open the billing page right now. Try again in a minute, or email hello@snidget.online.");
        }
      }
      case 'POST /api/billing/cancel': {
        // For providers without a billing page (PayPal). Stops future charges now; access stays until the paid period ends.
        await json();
        const sub = (await pool.query('select * from public.subscriptions where user_id = $1', [uid])).rows[0] as SubRow | undefined;
        const prov = providerById(sub?.provider);
        if (!prov?.cancel || !sub?.provider_subscription_id || !entitledNow(sub)) throw new HttpError(400, 'There is no plan to cancel here.');
        if (sub.cancel_at_period_end || sub.status === 'canceled') return send(res, 200, { ok: true, already: true });
        try {
          await prov.cancel({ cfg, pool, fetchImpl }, sub.provider_subscription_id, 'Cancelled by the customer in Snidget');
        } catch (err) {
          console.error('billing cancel failed:', err instanceof Error ? err.message : err);
          throw new HttpError(502, "I couldn't cancel right now. Try again in a minute, or email hello@snidget.online and I'll do it for you.");
        }
        // Shown at once; the provider's "cancelled" webhook then records the final state.
        await pool.query('update public.subscriptions set cancel_at_period_end = true where user_id = $1', [uid]);
        await track(pool, 'plan_canceled', uid, { plan: String(sub.plan_id), provider: String(sub.provider) });
        return send(res, 200, { ok: true });
      }

      case 'GET /api/account/export':
        return send(res, 200, JSON.stringify(await exportAccount(uid), null, 2), 'application/json', {
          'Content-Disposition': `attachment; filename="my-job-agent-data-${new Date().toISOString().slice(0, 10)}.json"`,
        });
      case 'DELETE /api/account': {
        const { confirm } = await json();
        if (confirm !== 'DELETE') throw new HttpError(400, 'Type DELETE to confirm, then press the button again.');
        await deleteAccount(d, uid);
        return send(res, 200, { ok: true }, 'application/json', { 'Set-Cookie': cookie('', 0) });
      }
    }
    throw new HttpError(404, 'Not found');
  }

  // ---------------------------------------------------------------- preview-only pages (fake Paddle)
  async function handlePreview(req: http.IncomingMessage, res: http.ServerResponse, url: URL, method: string) {
    const u = await currentUser(req);
    if (!u || u.via !== 'cookie') return send(res, 302, '', 'text/plain', { Location: '/login' });
    const form = async () => {
      const f = new URLSearchParams((await readBody(req, MAX_JSON)).toString('utf8'));
      if (!safeEqual(f.get('csrf') ?? '', u.csrf)) throw new HttpError(403, 'Bad token, reload the page.');
      return f;
    };
    if (method === 'GET' && url.pathname === '/preview/checkout') {
      const plan = (await pool.query('select * from public.plans where id = $1 and price_cents > 0', [url.searchParams.get('plan')])).rows[0];
      if (!plan) throw new HttpError(400, 'Unknown plan');
      return send(res, 200, previewCheckoutPage(plan, u.email, u.csrf), 'text/html');
    }
    if (method === 'POST' && url.pathname === '/preview/checkout') {
      const f = await form();
      if (f.get('result') !== 'paid') return send(res, 302, '', 'text/plain', { Location: '/app?checkout=declined' });
      const sub = await previewSub(u.id, { planId: f.get('plan') ?? 'basic' });
      await sendPreviewEvent(u.id, 'subscription.created', sub);
      await sendPreviewEvent(u.id, 'transaction.completed', { id: fakeId('txn'), customer_id: sub.customer_id, subscription_id: sub.id, status: 'completed' });
      return send(res, 302, '', 'text/plain', { Location: '/app?checkout=success' });
    }
    if (method === 'GET' && url.pathname === '/preview/portal') {
      const sub = (await pool.query('select * from public.subscriptions where user_id = $1', [u.id])).rows[0];
      return send(res, 200, previewPortalPage(sub, u.csrf), 'text/html');
    }
    if (method === 'POST' && url.pathname === '/preview/portal') {
      const f = await form();
      const cur = (await pool.query('select * from public.subscriptions where user_id = $1', [u.id])).rows[0];
      const a = f.get('action');
      const map: Record<string, [string, Parameters<typeof previewSub>[1]]> = {
        cancel_at_end: ['subscription.updated', { scheduled: 'cancel' }],
        resume: ['subscription.updated', {}],
        past_due: ['subscription.past_due', { status: 'past_due' }],
        renew: ['subscription.updated', {}],
        cancel_now: ['subscription.canceled', { status: 'canceled' }],
        switch: ['subscription.updated', { planId: cur?.plan_id === 'pro' ? 'basic' : 'pro' }],
      };
      if (!map[a ?? '']) throw new HttpError(400, 'Unknown action');
      const [type, o] = map[a!];
      await sendPreviewEvent(u.id, type, await previewSub(u.id, o));
      return send(res, 302, '', 'text/plain', { Location: '/preview/portal' });
    }
    throw new HttpError(404, 'Not found');
  }

  return (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    const paddleOn = enabledProviders(cfg).some((p) => p.id === 'paddle'); // read per request (preview changes cfg)
    res.setHeader('Content-Security-Policy', paddleOn ? CSP_CACHE.on : CSP_CACHE.off); // report pages replace it with the stricter NO_SCRIPT_CSP
    res.setHeader('Permissions-Policy', permissionsPolicy(paddleOn));
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups'); // Paddle/payment popups keep working
    // includeSubDomains: every snidget.online subdomain is HTTPS-only. Deliberately no 'preload' (hard to undo).
    if (secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    handle(req, res).catch((e) => {
      if (e instanceof HttpError) return send(res, e.status, { error: e.message, ...e.extra });
      d.log?.(`HTTP ${req.method} ${logUrl(req.url)}: ${(e as Error).stack ?? e}`);
      send(res, 500, { error: 'Something broke on my side, not yours. Please try again in a minute.' });
    });
  };
}

/** Deletes everything about a user: Gmail token (revoked), CV files, then the login (all rows cascade). */
export async function deleteAccount(d: Pick<AppDeps, 'pool' | 'cfg' | 'storage' | 'authAdmin' | 'fetchImpl'>, uid: string) {
  await disconnectGmail(d.pool, d.cfg, uid, d.fetchImpl ?? fetch);
  await d.storage.removePrefix(`${uid}/`);
  // Login emails were logged by address (before the account existed): remove those too.
  const email = (await d.pool.query('select email from auth.users where id = $1', [uid])).rows[0]?.email;
  if (email) await d.pool.query('delete from public.email_log where lower(to_email) = lower($1)', [email]);
  // Payment events have no foreign key (they can arrive before the user is known). The payment provider keeps the
  // billing records (PayPal, Dodo or Paddle), so our copies go too.
  await d.pool.query('delete from public.webhook_events where user_id = $1', [uid]);
  await d.pool.query('delete from public.checkout_consents where user_id = $1', [uid]); // auto-renewal consent records
  await anonymiseUser(d.pool, uid); // analytics: the counts stay, the link to this person goes
  await d.authAdmin.deleteUser(uid);
}

export function startHttp(d: AppDeps): Promise<http.Server> {
  const server = http.createServer(createApp({ ...d, warmPublic: d.warmPublic ?? d.cfg.mode === 'production' }));
  server.requestTimeout = 120_000;
  // Nightly PayPal reconcile + first-renewal reminders (this process has the PayPal keys). Off in preview/tests.
  if (d.cfg.mode === 'production') startBillingJobs({ cfg: d.cfg, pool: d.pool, fetchImpl: d.fetchImpl ?? fetch, mailer: d.mailer, log: d.log }, server);
  return new Promise((resolve) => server.listen(d.cfg.port, d.cfg.host, () => resolve(server)));
}
