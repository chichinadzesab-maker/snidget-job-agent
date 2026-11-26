import zlib from 'node:zlib';
import type { Pool } from './db.ts';
import { countryName } from '../../src/sources/common.ts';
import { ALL_SOURCES } from '../../src/sources/index.ts';
import { titleKeywords } from '../../src/pipeline/keywords.ts';
import type { Profile } from '../../src/types.ts';

// Public, no-login endpoints for the landing page: GET /api/public/try and GET /api/public/stats.
// Free (no AI), real numbers from the shared jobs table. Nothing private is ever returned: only public job
// fields (title, company, location, date, public link) and a short snippet.

export interface PublicReply { status: number; body: unknown; headers?: Record<string, string> }
export interface PublicOpts { ratePerMin?: number; cacheMs?: number; now?: () => number }

export const WINDOW_DAYS = 7;
const MAX_LEN = 80;
const SNIPPET = 140;
const CACHE_MAX = 500;

const US_STATES: Record<string, string> = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware',
  DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas',
  KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi',
  MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York',
  NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island',
  SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington',
  WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
};
const STATE_BY_NAME = new Map(Object.entries(US_STATES).map(([c, n]) => [n.toLowerCase(), c]));

const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const likeEscape = (s: string) => s.replace(/[\\%_]/g, '\\$&');
const SOURCE_LABEL = new Map(ALL_SOURCES.map((s) => [s.name, s.label]));

/** Rejects control characters and over-long text; collapses spaces. */
export function validateText(v: unknown, what: string): { ok: true; value: string } | { ok: false; error: string } {
  if (v === undefined || v === null) return { ok: true, value: '' };
  if (typeof v !== 'string') return { ok: false, error: `That ${what} doesn't look right.` };
  for (const ch of v) { const c = ch.codePointAt(0)!; if (c < 32 || (c >= 127 && c <= 159) || c === 0x2028 || c === 0x2029) return { ok: false, error: `That ${what} has characters we can't use.` }; }
  const t = v.replace(/\s+/g, ' ').trim();
  if (t.length > MAX_LEN) return { ok: false, error: `Please keep the ${what} under ${MAX_LEN} characters.` };
  return { ok: true, value: t };
}

type Place = { kind: 'any' } | { kind: 'remote' } | { kind: 'state'; code: string; name: string } | { kind: 'country'; name: string };
export function parseWhere(w: string): Place {
  const t = w.trim();
  const low = t.toLowerCase();
  if (!low || low === 'anywhere' || low === 'any') return { kind: 'any' };
  if (low === 'remote' || low === 'remote only') return { kind: 'remote' };
  // Two-letter state codes only when typed in capitals ("IN", "OR" are also words).
  if (t.length === 2 && t === t.toUpperCase() && US_STATES[t]) return { kind: 'state', code: t, name: US_STATES[t] };
  const st = STATE_BY_NAME.get(low);
  if (st) return { kind: 'state', code: st, name: US_STATES[st] };
  return { kind: 'country', name: countryName(t) };
}

/** Same expansion as the real pipeline (src/pipeline/keywords.ts): SQL conditions on j.title. */
function titleCondition(q: string, params: unknown[]): string | null {
  const kw = titleKeywords({ targetRoles: [q], searchTerms: [] } as unknown as Profile);
  const parts: string[] = [];
  if (kw.phrases.length) {
    const alt = kw.phrases.map((p) => reEscape(p) + (p.length <= 3 ? '\\M' : '')).join('|');
    params.push(`\\m(?:${alt})`);
    parts.push(`j.title ~* $${params.length}`);
  }
  for (const set of kw.sets) {
    const ands = set.map((w) => { params.push(`\\m${reEscape(w)}`); return `j.title ~* $${params.length}`; });
    parts.push(`(${ands.join(' and ')})`);
  }
  return parts.length ? `(${parts.join(' or ')})` : null;
}

function placeCondition(pl: Place, params: unknown[]): string {
  switch (pl.kind) {
    case 'any': return 'true';
    case 'remote': return `j.work_mode = 'remote'`;
    case 'state': {
      params.push(`(^|[^A-Za-z])${pl.code}($|[^A-Za-z])`, '%' + likeEscape(pl.name) + '%');
      return `(j.location_text ~ $${params.length - 1} or j.location_text ilike $${params.length})`;
    }
    case 'country': {
      params.push(pl.name, '%' + likeEscape(pl.name) + '%');
      const us = /^(united states|usa|us|america)$/i.test(pl.name) ? ` or j.location_text ~ '(^|[^A-Za-z])(USA?)($|[^A-Za-z])'` : '';
      return `($${params.length - 1} = any(j.countries) or j.location_text ilike $${params.length}${us})`;
    }
  }
}

const FRESH = `coalesce(j.posted_at, j.first_seen) > now() - interval '${WINDOW_DAYS} days' and j.last_seen > now() - interval '21 days'`;

function cleanSnippet(s: string): string {
  const t = String(s).replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();
  if (t.length <= SNIPPET) return t;
  return t.slice(0, SNIPPET).replace(/\s+\S*$/, '') + '…';
}

const safeUrl = (u: string | null | undefined) => (u && /^https?:\/\//i.test(u) ? u : '');

function lruSet(m: Map<string, { at: number; v: unknown }>, k: string, v: unknown, at: number) {
  m.delete(k); m.set(k, { at, v });
  while (m.size > CACHE_MAX) m.delete(m.keys().next().value as string);
}

/** Builds the handler. Returns null for paths that are not ours so http.ts can carry on. */
export function createPublic(pool: Pool, opts: PublicOpts = {}) {
  const ratePerMin = opts.ratePerMin ?? 30;
  const cacheMs = opts.cacheMs ?? 5 * 60_000;
  const clock = opts.now ?? Date.now;
  const hits = new Map<string, number[]>();
  const tryCache = new Map<string, { at: number; v: unknown }>();
  let statsCache: { at: number; v: unknown } | null = null;

  const allow = (ip: string, now: number) => {
    if (hits.size > 20_000) hits.clear();
    const list = (hits.get(ip) ?? []).filter((t) => t > now - 60_000);
    if (list.length >= ratePerMin) { hits.set(ip, list); return false; }
    list.push(now); hits.set(ip, list);
    return true;
  };

  async function stats() {
    const now = clock();
    if (statsCache && now - statsCache.at < cacheMs) return statsCache.v;
    const r = (await pool.query(`
      select count(*) filter (where last_seen > now() - interval '1 day')::int as checked_today,
             count(*)::int as checked_week,
             count(*) filter (where first_seen > now() - interval '1 day')::int as new_today,
             count(*) filter (where first_seen > now() - interval '7 days')::int as new_week,
             count(distinct source)::int as sources,
             count(distinct lower(company))::int as companies
        from public.jobs where last_seen > now() - interval '7 days'`)).rows[0];
    const v = {
      jobsCheckedToday: r.checked_today, jobsCheckedThisWeek: r.checked_week, newToday: r.new_today, newThisWeek: r.new_week,
      jobSources: r.sources, companiesHiring: r.companies,
      labels: { today: 'jobs checked in the last 24 hours', week: 'jobs checked in the last 7 days', companies: 'companies with an open job we saw this week' },
      asOf: new Date(now).toISOString(),
    };
    statsCache = { at: now, v };
    return v;
  }

  async function search(q: string, where: string) {
    const now = clock();
    const place = parseWhere(where);
    const key = q.toLowerCase() + '|' + JSON.stringify(place);
    const hit = tryCache.get(key);
    if (hit && now - hit.at < cacheMs) { lruSet(tryCache, key, hit.v, hit.at); return hit.v; }

    const params: unknown[] = [];
    const tc = titleCondition(q, params);
    const whereLabel = place.kind === 'any' ? null : place.kind === 'remote' ? 'Remote' : place.name;
    const base = { query: q, where: whereLabel, windowDays: WINDOW_DAYS, windowLabel: `last ${WINDOW_DAYS} days`, asOf: new Date(now).toISOString() };
    if (!tc) {
      const v = { ...base, count: 0, companies: 0, examples: [], message: q ? 'Try a more specific job title, like "data analyst" or "nurse".' : 'Type a job title to see what is open right now.' };
      lruSet(tryCache, key, v, now);
      return v;
    }
    const cond = `${tc} and ${placeCondition(place, params)} and ${FRESH}`;
    const [c, ex] = await Promise.all([
      pool.query(`select count(*)::int as n, count(distinct lower(j.company))::int as companies from public.jobs j where ${cond}`, params),
      pool.query(`select * from (
          select distinct on (lower(j.company)) j.title, j.company, j.location_text, j.work_mode, j.source, j.url, j.apply_url,
                 coalesce(j.posted_at, j.first_seen) as posted, j.description, j.description_z
            from public.jobs j where ${cond}
           order by lower(j.company), coalesce(j.posted_at, j.first_seen) desc) t
         order by posted desc limit 3`, params),
    ]);
    const n: number = c.rows[0].n, companies: number = c.rows[0].companies;
    const inWhere = whereLabel ? ` (${whereLabel})` : '';
    const message = n === 0 ? `We didn't see any "${q}" jobs${whereLabel ? ' there' : ''} in the last ${WINDOW_DAYS} days. Try a related title or a wider place.`
      : n < 10 ? `Only ${n} so far in the last ${WINDOW_DAYS} days${inWhere}. A small number, but they are real, and new ones appear every day.`
      : `${n.toLocaleString('en-US')} ${q} jobs posted in the last ${WINDOW_DAYS} days${inWhere} across ${companies.toLocaleString('en-US')} ${companies === 1 ? 'company' : 'companies'}.`;
    const v = {
      ...base, count: n, companies, message,
      examples: ex.rows.map((e: any) => ({
        title: String(e.title).slice(0, 160), company: String(e.company).slice(0, 120), location: String(e.location_text || '').slice(0, 120),
        workMode: e.work_mode, postedAt: new Date(e.posted).toISOString(), source: SOURCE_LABEL.get(e.source) ?? e.source,
        url: safeUrl(e.url) || safeUrl(e.apply_url), snippet: cleanSnippet(e.description_z ? zlib.inflateRawSync(e.description_z).toString('utf8').slice(0, 1500) : e.description ?? ''),
      })),
    };
    lruSet(tryCache, key, v, now);
    return v;
  }

  return async function handlePublic(method: string, p: string, url: URL, ip: string): Promise<PublicReply | null> {
    if (!p.startsWith('/api/public/')) return null;
    if (method !== 'GET') return { status: 405, body: { error: 'Use GET.' } };
    if (p !== '/api/public/try' && p !== '/api/public/stats') return { status: 404, body: { error: 'Not found' } };
    if (!allow(ip, clock())) return { status: 429, body: { error: 'That is a lot of searches. Please wait a minute and try again.' }, headers: { 'Retry-After': '60' } };
    try {
      const cacheHdr = { 'Cache-Control': 'public, max-age=60' };
      if (p === '/api/public/stats') return { status: 200, body: await stats(), headers: cacheHdr };
      const q = validateText(url.searchParams.get('q') ?? undefined, 'job title');
      if (!q.ok) return { status: 400, body: { error: q.error } };
      const w = validateText(url.searchParams.get('where') ?? undefined, 'place');
      if (!w.ok) return { status: 400, body: { error: w.error } };
      return { status: 200, body: await search(q.value, w.value), headers: cacheHdr };
    } catch (e) {
      console.error('[public] failed:', (e as Error).message);
      return { status: 503, body: { error: 'Search is taking a nap. Please try again in a moment.' } };
    }
  };
}
