import crypto from 'node:crypto';
import type http from 'node:http';
import type { Q } from './db.ts';
import { buildReport, renderAdminHtml } from './analytics-report.ts';

// First-party, cookie-free analytics. Design and legal notes: docs/ANALYTICS.md.
//  - Website events come from the tiny script src/ui/a.js through POST /api/e (no login, strict validation).
//  - Product events (signed_up, cv_uploaded, ...) are written by the server itself with track().
//  - A visitor is sha256(today's random salt + ip + user agent). The salt lives one UTC day, then it is deleted,
//    so nobody (including us) can link a visit to a person or to another day. The IP itself is never stored.

/** Events the browser may send. Everything else (the product events) is server-only. */
export const BROWSER_EVENTS = new Set(['pageview', 'try_it_used', 'cta_clicked', 'pricing_viewed', 'login_viewed', 'login_link_requested']);
/** Events only the server may write. */
export const SERVER_EVENTS = new Set(['signed_up', 'cv_uploaded', 'cv_not_a_cv', 'onboarding_done', 'search_started', 'search_finished',
  'job_applied', 'plan_checkout_opened', 'plan_upgraded', 'plan_canceled']);
export type ServerEvent = 'signed_up' | 'cv_uploaded' | 'cv_not_a_cv' | 'onboarding_done' | 'search_started' | 'search_finished'
  | 'job_applied' | 'plan_checkout_opened' | 'plan_upgraded' | 'plan_canceled';

const MAX_BODY = 2048;
export const RETENTION_MONTHS = 13;
const BOT = /bot|crawl|spider|slurp|headless|phantom|puppeteer|playwright|lighthouse|pingdom|uptime|monitor|preview|facebookexternalhit|curl|wget|python|node-fetch|axios|go-http|java\/|okhttp|libwww|httpclient|scrapy/i;

export const isBot = (ua: string | undefined) => !ua || ua.length > 500 || BOT.test(ua);
export const deviceOf = (ua: string) => (/Mobi|Android|iPhone|iPad|iPod/i.test(ua) ? 'mobile' : 'desktop');

// ---------------------------------------------------------------- salt + hash
let saltCache: { day: string; salt: string } | null = null;
const today = () => new Date().toISOString().slice(0, 10);

/** Today's salt (created on first use, shared through the database so a restart does not split a visitor in two). */
export async function dailySalt(q: Q, day = today()): Promise<string> {
  if (saltCache?.day === day) return saltCache.salt;
  await q.query('insert into public.analytics_salts (day, salt) values ($1, $2) on conflict (day) do nothing', [day, crypto.randomBytes(24).toString('hex')]);
  const salt = (await q.query('select salt from public.analytics_salts where day = $1', [day])).rows[0].salt as string;
  await q.query('delete from public.analytics_salts where day < $1', [day]); // yesterday's salt is gone for good
  saltCache = { day, salt };
  return salt;
}
export const visitorHash = (salt: string, ip: string, ua: string) =>
  crypto.createHash('sha256').update(`${salt}|${ip}|${ua}`).digest('hex').slice(0, 32);
export const _resetSaltCache = () => { saltCache = null; };

// ---------------------------------------------------------------- server-side product events
/** Never throws and never waits for anything important: analytics must not break the product. */
export async function track(q: Q, name: ServerEvent, uid: string | null, props: Record<string, string | number | boolean> = {}): Promise<void> {
  try {
    if (!SERVER_EVENTS.has(name)) return;
    await q.query('insert into public.analytics_events (name, user_id, props) values ($1, $2, $3)', [name, uid, JSON.stringify(cleanProps(props) ?? {})]);
  } catch { /* ignore */ }
}
/** Only the first time for this person. */
export async function trackOnce(q: Q, name: ServerEvent, uid: string): Promise<void> {
  try {
    await q.query(`insert into public.analytics_events (name, user_id) select $1, $2::uuid
                   where not exists (select 1 from public.analytics_events where name = $1 and user_id = $2::uuid)`, [name, uid]);
  } catch { /* ignore */ }
}
/** After any sign-in: a brand-new login (created in the last 10 minutes) counts as "signed_up", once. */
export async function trackSignIn(q: Q, uid: string): Promise<void> {
  try {
    await q.query(`insert into public.analytics_events (name, user_id) select 'signed_up', u.id from auth.users u
                   where u.id = $1 and u.created_at > now() - interval '10 minutes'
                     and not exists (select 1 from public.analytics_events e where e.name = 'signed_up' and e.user_id = u.id)`, [uid]);
  } catch { /* ignore */ }
}
/** Account deletion: the person's rows lose the link to them (the counts stay, nobody can be identified). */
export async function anonymiseUser(q: Q, uid: string): Promise<void> {
  await q.query('update public.analytics_events set user_id = null where user_id = $1', [uid]);
}
/** Retention: 13 months. Also called by the daily cleanup (maintenance.ts). */
export async function purgeAnalytics(q: Q): Promise<number> {
  const r = await q.query('delete from public.analytics_events where ts < now() - make_interval(months => $1)', [RETENTION_MONTHS]);
  return r.rowCount ?? 0;
}

/** plan_upgraded / plan_canceled from a Paddle subscription event. */
export async function trackBilling(q: Q, eventType: string, data: any, uid: string, planId: string | undefined): Promise<void> {
  try {
    const canceled = eventType === 'subscription.canceled' || data?.scheduled_change?.action === 'cancel';
    if (canceled) return void (await track(q, 'plan_canceled', uid, { plan: planId ?? '?' }));
    const active = data?.status === 'active' || data?.status === 'trialing';
    if (!active || !/^subscription\.(created|activated|updated)$/.test(eventType)) return;
    // once per person and plan per day: created + activated + updated arrive together
    await q.query(`insert into public.analytics_events (name, user_id, props) select 'plan_upgraded', $1::uuid, $2::jsonb
                   where not exists (select 1 from public.analytics_events where name = 'plan_upgraded' and user_id = $1::uuid
                                     and props->>'plan' = $3 and ts > now() - interval '1 day')`, [uid, JSON.stringify({ plan: planId ?? '?' }), planId ?? '?']);
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------- validation
const clip = (v: unknown, n: number) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
const TAG = /^[\w\-. +]{1,60}$/;
const tag = (v: unknown) => { const s = clip(v, 60); return TAG.test(s) ? s : null; };

export function cleanPath(v: unknown): string {
  const s = clip(v, 200).split(/[?#]/)[0];
  return /^\/[\w\-./~%]*$/.test(s) ? s : '/other';
}
export function cleanProps(v: unknown): Record<string, string | number | boolean> | null {
  if (v == null || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: Record<string, string | number | boolean> = {};
  for (const [k, val] of Object.entries(v as object).slice(0, 5)) {
    if (!/^\w{1,30}$/.test(k)) continue;
    if (typeof val === 'string') out[k] = val.slice(0, 60);
    else if (typeof val === 'boolean' || (typeof val === 'number' && Number.isFinite(val))) out[k] = val;
  }
  return JSON.stringify(out).length <= 500 ? out : null;
}
/** "https://www.google.com/search?q=x" -> "google.com"; our own host -> null. */
export function refDomain(ref: unknown, ownHost: string): string | null {
  try {
    const h = new URL(clip(ref, 300)).hostname.toLowerCase().replace(/^www\./, '');
    return !h || h === ownHost.replace(/^www\./, '') || h.length > 100 ? null : h;
  } catch { return null; }
}
export function countryOf(h: http.IncomingHttpHeaders): string | null {
  const c = String(h['cf-ipcountry'] ?? '').toUpperCase();
  return /^[A-Z]{2}$/.test(c) && c !== 'XX' && c !== 'T1' ? c : null; // XX = unknown, T1 = Tor
}

/** Per-key sliding window (in memory, one API process). */
function limiter(max: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  return (key: string, now = Date.now()) => {
    if (hits.size > 50_000) hits.clear();
    const list = (hits.get(key) ?? []).filter((t) => t > now - windowMs);
    if (list.length >= max) { hits.set(key, list); return false; }
    list.push(now); hits.set(key, list); return true;
  };
}

export interface RouteResult { status: number; body: string; type: string; headers?: Record<string, string> }
export interface RouteDeps {
  pool: Q; appUrl: string; ip: string; adminEmails?: string;
  user: () => Promise<{ email: string; via: string } | null>;
  readBody: (req: http.IncomingMessage, limit: number) => Promise<Buffer>;
}

export function createAnalyticsRoutes() {
  const perVisitor = limiter(60, 60_000);
  const perIp = limiter(180, 60_000);
  const none = (status: number, text = ''): RouteResult => ({ status, body: text, type: 'text/plain' });

  async function beacon(req: http.IncomingMessage, d: RouteDeps): Promise<RouteResult> {
    const ua = String(req.headers['user-agent'] ?? '');
    // Privacy signals and bots: not counted, and not an error for the page.
    if (req.headers.dnt === '1' || req.headers['sec-gpc'] === '1' || isBot(ua)) return none(204);
    const own = new URL(d.appUrl);
    const origin = req.headers.origin;
    if (origin) { try { if (new URL(origin).host !== own.host && new URL(origin).host !== req.headers.host) return none(403); } catch { return none(403); } }
    if (!perIp(d.ip)) return none(429);
    let body: any;
    try {
      const raw = await d.readBody(req, MAX_BODY);
      body = JSON.parse(raw.toString('utf8') || '{}');
    } catch (e) { return none((e as any)?.status === 413 ? 413 : 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return none(400);
    const name = clip(body.n, 40);
    if (!BROWSER_EVENTS.has(name)) return none(400);
    const salt = await dailySalt(d.pool);
    const vh = visitorHash(salt, d.ip, ua);
    if (!perVisitor(vh)) return none(429);
    const u = (body.u && typeof body.u === 'object') ? body.u : {};
    const props = cleanProps(body.props);
    if (body.props != null && !props) return none(400);
    await d.pool.query(
      `insert into public.analytics_events (name, path, ref_domain, utm_source, utm_medium, utm_campaign, device, country, visitor_hash, props)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [name, cleanPath(body.p), refDomain(body.r, own.hostname), tag(u.s), tag(u.m), tag(u.c), deviceOf(ua), countryOf(req.headers), vh, JSON.stringify(props ?? {})]);
    return none(204);
  }

  /** Returns null when the request is not an analytics route. */
  return async function route(req: http.IncomingMessage, p: string, method: string, query: URLSearchParams, d: RouteDeps): Promise<RouteResult | null> {
    if (p === '/api/e') return method === 'POST' ? beacon(req, d) : none(405);
    if (p === '/admin/stats' && method === 'GET') {
      const admins = (d.adminEmails ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
      const u = await d.user();
      // Anyone else gets the same "not found" as a page that does not exist.
      if (!u || u.via !== 'cookie' || !admins.includes(u.email.toLowerCase())) return none(404, 'Not found');
      const days = [7, 30, 90].includes(Number(query.get('days'))) ? Number(query.get('days')) : 7;
      return { status: 200, type: 'text/html', body: renderAdminHtml(await buildReport(d.pool, days)),
        headers: { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'", 'X-Robots-Tag': 'noindex' } };
    }
    return null;
  };
}
