import zlib from 'node:zlib';
import type { Pool } from './db.ts';
import { countryName } from '../../src/sources/common.ts';
import { ALL_SOURCES } from '../../src/sources/index.ts';
import { FILLER, SET_GAP, titleKeywords, words } from '../../src/pipeline/keywords.ts';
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

// Snidget is for US job seekers: "Anywhere" (the default) means the United States plus remote jobs open to the US.
// "Worldwide" is the explicit choice for everything. 'us' = any place in the US, 'remote' = remote and open to the US.
type Place = { kind: 'us' } | { kind: 'world' } | { kind: 'remote' } | { kind: 'state'; code: string; name: string } | { kind: 'country'; name: string };
export function parseWhere(w: string): Place {
  const t = w.trim();
  const low = t.toLowerCase().replace(/\.+/g, '');
  if (!low || low === 'anywhere' || low === 'any' || /^(united states( of america)?|usa?|america)$/.test(low)) return { kind: 'us' };
  if (/^(worldwide|world|everywhere|global|anywhere in the world|all countries)$/.test(low)) return { kind: 'world' };
  if (/^(remote|remote only|remote \(us\)|remote us|remote usa)$/.test(low)) return { kind: 'remote' };
  // Two-letter state codes only when typed in capitals ("IN", "OR" are also words).
  if (t.length === 2 && t === t.toUpperCase() && US_STATES[t]) return { kind: 'state', code: t, name: US_STATES[t] };
  const st = STATE_BY_NAME.get(low);
  if (st) return { kind: 'state', code: st, name: US_STATES[st] };
  return { kind: 'country', name: countryName(t) };
}

// Word endings a title may add to a keyword ("analyst" -> "Analysts", stem "nurs" -> "Nurse", "engineer" -> "Engineering").
// Always followed by an end-of-word, so "market" never matches "Marketing" or "Markets" by prefix.
const PHRASE_END = '(?:s|es)?\\M';
const STEM_END = '(?:e|s|es|ed|er|ers|ing)?\\M';

/** Same expansion as the real pipeline (src/pipeline/keywords.ts): SQL conditions on j.title. */
export function titleCondition(q: string, params: unknown[]): string | null {
  const kw = titleKeywords({ targetRoles: [q], searchTerms: [] } as unknown as Profile);
  const parts: string[] = [];
  if (kw.phrases.length) {
    const alt = kw.phrases.map((p) => reEscape(p).replace(/ /g, '\\W+')).join('|');
    params.push(`\\m(?:${alt})${PHRASE_END}`);
    parts.push(`j.title ~* $${params.length}`);
  }
  for (const set of kw.sets) {
    const w = set.map((x) => `\\m${reEscape(x)}${STEM_END}`);
    if (set.length === 2) {
      // Typed order, at most SET_GAP words between: "product manager" is not "Manager, Product Support".
      params.push(`${w[0]}\\W+(?:\\w+\\W+){0,${SET_GAP}}${w[1]}`);
      parts.push(`j.title ~* $${params.length}`);
    } else {
      const ands = w.map((re) => { params.push(re); return `j.title ~* $${params.length}`; });
      parts.push(`(${ands.join(' and ')})`);
    }
  }
  return parts.length ? `(${parts.join(' or ')})` : null;
}

/** Match quality for ordering the examples: 0 = the typed role is the title's main noun ("Senior Data Analyst",
 *  "Registered Nurse (Nights)"), 1 = the typed role appears as a phrase, 2 = a close title or the words of the role. */
function rankExpr(q: string, params: unknown[]): string {
  const ws = words(q).filter((w) => !FILLER.has(w));
  if (!ws.length) return '2';
  const ph = ws.map(reEscape).join('\\W+');
  params.push(`^[^,(|–—:-]*\\m${ph}${PHRASE_END}(?:\\s+(?:i{1,3}|iv|[1-5]))?\\s*($|[,(|–—:/-])`, `\\m${ph}${PHRASE_END}`);
  return `(case when j.title ~* $${params.length - 1} then 0 when j.title ~* $${params.length} then 1 else 2 end)`;
}

// ----- Is a job in (or open to) the United States? Built from what the sources really send (checked on a
// production sample): a countries array (often empty), free location text such as "Austin, TX", "Remote - US",
// "Dallas, Texas", "San Francisco", or "Anywhere in the World".
const STATE_CODES = Object.keys(US_STATES).join('|');
const STATE_NAMES = Object.values(US_STATES).join('|') + '|Georgia'; // the country Georgia is excluded below
const US_CITIES = 'New York|NYC|San Francisco|Bay Area|Silicon Valley|Los Angeles|Chicago|Boston|Seattle|Austin|Dallas|Houston|Atlanta|Denver|Miami|'
  + 'Philadelphia|San Diego|San Jose|Phoenix|Nashville|Pittsburgh|Detroit|Minneapolis|Salt Lake City|Raleigh|Charlotte|Brooklyn|Manhattan|'
  + 'Palo Alto|Mountain View|Menlo Park|Sunnyvale|Santa Clara|Redwood City|Oakland|Cambridge, MA|Washington,? D\\.?C\\.?';
const FOREIGN = 'India|Canada|Ontario|Quebec|British Columbia|Alberta|Mexico City|Brazil|Brasil|United Kingdom|UK|England|Scotland|Wales|Ireland|'
  + 'Germany|Deutschland|France|Spain|Portugal|Italy|Netherlands|Belgium|Poland|Ukraine|Romania|Serbia|Czechia|Czech Republic|Hungary|Austria|'
  + 'Switzerland|Sweden|Norway|Denmark|Finland|Estonia|Latvia|Lithuania|Greece|Turkey|T[uü]rkiye|Israel|Egypt|Nigeria|Kenya|South Africa|'
  + 'UAE|United Arab Emirates|Dubai|Saudi Arabia|Qatar|Pakistan|Bangladesh|Sri Lanka|Philippines|Malaysia|Singapore|Indonesia|Vietnam|Thailand|'
  + 'China|Hong Kong|Taiwan|Japan|Korea|Australia|New Zealand|Argentina|Colombia|Chile|Peru|Uruguay|Costa Rica|Guatemala|'
  + 'LATAM|Latin America|South America|EMEA|APAC|APJ|Europe|European Union|Asia|Africa|Middle East|'
  + 'Berlin|Munich|Madrid|Barcelona|Amsterdam|Toronto|Montreal|Montréal|Bangalore|Bengaluru|Hyderabad|Pune|Chennai|'
  + 'Mumbai|Noida|Gurugram|Gurgaon|New Delhi|Kyiv|Kiev|Lviv|Krakow|Kraków|Tel Aviv|Sydney|Tokyo|Shanghai|Beijing|Manila|Penang|'
  + 'Kuala Lumpur|S[aã]o Paulo|Ho Chi Minh|Tbilisi|Batumi|Kutaisi';
const NON_LATIN = '[\\u0370-\\u03FF\\u0400-\\u04FF\\u0590-\\u06FF\\u0900-\\u0DFF\\u0E00-\\u0E7F\\u10A0-\\u10FF\\u3040-\\u30FF\\u4E00-\\u9FFF\\uAC00-\\uD7AF]';
const US_COUNTRY = `exists (select 1 from unnest(j.countries) c where c ~* '(united states|^usa?$)')`;
/** Says "US" in so many words: in the countries or as "USA", "U.S.", "United States" in the place. */
const US_EXPLICIT = `(${US_COUNTRY} or j.location_text ~ '(^|[^A-Za-z])(USA?|U\\.S\\.(A\\.)?|United States)($|[^A-Za-z])')`;
/** Looks like a US place: a state code after a comma ("Austin, TX"), a state name, or a big US city. */
const US_PLACE = `(j.location_text ~ '(^|,\\s*)(${STATE_CODES})($|\\s*[,;(]|\\s+\\d{5})' or j.location_text ~* '\\m(${STATE_NAMES}|${US_CITIES})\\M')`;
/** Remote and open to the whole world (or to North America). */
const WORLDWIDE = `(j.location_text ~* '(worldwide|anywhere|north america|\\mamericas\\M|\\mglobal(ly)?\\M)' or exists (select 1 from unnest(j.countries) c where c ~* '(worldwide|anywhere)'))`;
/** Another country is named and the US is not: "Chennai, TN, India", "Paris, France", (m/f/d), Cyrillic places, LATAM in the title. */
const FOREIGN_PLACE = `(not ${US_EXPLICIT} and (
    (cardinality(j.countries) > 0 and not exists (select 1 from unnest(j.countries) c where c ~* '(united states|^usa?$|worldwide|anywhere)'))
    or j.location_text ~* '\\m(${FOREIGN})\\M' or j.location_text ~ '${NON_LATIN}' or j.location_text ~* '^\\s*georgia\\s*$'
    or j.title ~* '\\m(LATAM|Latin America|EMEA|APAC|India|Canada|UK|Europe|Philippines|Malaysia|Brazil)\\M' or j.title ~* '\\((m|w|f|d)/(m|w|f|d)(/(m|w|f|d))?\\)'))`;
export const US_OPEN = `((${US_EXPLICIT} or ${US_PLACE} or ${WORLDWIDE}) and not ${FOREIGN_PLACE})`;

function placeCondition(pl: Place, params: unknown[]): string {
  switch (pl.kind) {
    case 'world': return 'true';
    case 'us': return US_OPEN;
    case 'remote': return `(j.work_mode = 'remote' and ${US_OPEN})`;
    case 'state': {
      params.push(`(^|[^A-Za-z])${pl.code}($|[^A-Za-z])`, '%' + likeEscape(pl.name) + '%');
      return `((j.location_text ~ $${params.length - 1} or j.location_text ilike $${params.length}) and not ${FOREIGN_PLACE})`;
    }
    case 'country': {
      params.push(pl.name, '%' + likeEscape(pl.name) + '%');
      return `($${params.length - 1} = any(j.countries) or j.location_text ilike $${params.length})`;
    }
  }
}

// Posted in the window and still on the employer's site: the pipeline re-checks every board daily, so a job not
// seen for 3 days has most likely closed (a 410 "gone" link in the audit was 3 weeks stale).
export const LAST_SEEN_DAYS = 3;
const FRESH = `coalesce(j.posted_at, j.first_seen) > now() - interval '${WINDOW_DAYS} days' and j.last_seen > now() - interval '${LAST_SEEN_DAYS} days'`;

/** Company names that are only a board's slug ("Brightstarcaresb"), or missing: shown last among equal matches. */
const NAME_RANK = `(case when coalesce(j.company, '') = '' then 2
    when j.source_id like 'bamboo-%' and position(lower(j.company) in lower(j.source_id)) > 0 then 1
    when j.company ~ '^[A-Z][a-z0-9]{8,}$' and position(lower(j.company) in lower(replace(j.source_id, '-', ''))) > 0 then 1 else 0 end)`;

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

  // The counters scan the whole jobs table (~10 s on the Free database: no last_seen index on purpose, see 0005).
  // Stale-while-revalidate: once a value exists, visitors always get it at once; an old one is refreshed in the
  // background (one query at a time). Only the very first call after a start waits, and warm() makes that the server.
  let statsLoading: Promise<unknown> | null = null;
  async function stats() {
    const now = clock();
    if (statsCache && now - statsCache.at < cacheMs) return statsCache.v;
    if (statsCache) { refreshStats(); return statsCache.v; }
    return refreshStats();
  }
  function refreshStats(): Promise<unknown> {
    statsLoading ??= loadStats().finally(() => { statsLoading = null; });
    statsLoading.catch((e) => console.error('[public] stats refresh failed:', (e as Error).message));
    return statsLoading;
  }
  async function loadStats() {
    const now = clock();
    const r = (await pool.query(`
      select count(*) filter (where last_seen > now() - interval '1 day')::int as checked_today,
             count(*)::int as checked_week,
             count(*) filter (where first_seen > now() - interval '1 day' and coalesce(posted_at, first_seen) > now() - interval '1 day')::int as new_today,
             count(*) filter (where first_seen > now() - interval '7 days' and coalesce(posted_at, first_seen) > now() - interval '7 days')::int as new_week,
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
    const whereLabel = place.kind === 'us' ? 'United States' : place.kind === 'world' ? 'Worldwide' : place.kind === 'remote' ? 'Remote (US)' : place.name;
    const base = { query: q, where: whereLabel, windowDays: WINDOW_DAYS, windowLabel: `last ${WINDOW_DAYS} days`, asOf: new Date(now).toISOString() };
    if (!tc) {
      const v = { ...base, count: 0, companies: 0, examples: [], message: q ? 'Try a more specific job title, like "data analyst" or "nurse".' : 'Type a job title to see what is open right now.' };
      lruSet(tryCache, key, v, now);
      return v;
    }
    // Jobs hidden for everyone after reports (migration 0017) are never shown or counted here.
    const cond = `${tc} and ${placeCondition(place, params)} and ${FRESH} and not exists (select 1 from public.hidden_jobs hj where hj.job_id = j.id)`;
    const exParams = [...params];
    const rank = rankExpr(q, exParams);
    const [c, ex] = await Promise.all([
      pool.query(`select count(*)::int as n, count(distinct lower(j.company))::int as companies from public.jobs j where ${cond}`, params),
      pool.query(`select * from (
          select distinct on (lower(j.company)) j.title, j.company, j.location_text, j.work_mode, j.source, j.url, j.apply_url,
                 coalesce(j.posted_at, j.first_seen) as posted, j.description, j.description_z, ${rank} as rank, ${NAME_RANK} as name_rank
            from public.jobs j where ${cond}
           order by lower(j.company), ${rank}, ${NAME_RANK}, coalesce(j.posted_at, j.first_seen) desc) t
         order by rank, name_rank, posted desc limit 3`, exParams),
    ]);
    const n: number = c.rows[0].n, companies: number = c.rows[0].companies;
    const inWhere = whereLabel ? ` (${whereLabel})` : '';
    const zeroWhere = place.kind === 'us' ? ' in the US' : place.kind === 'remote' ? ' open to the US' : place.kind === 'world' ? '' : ' there';
    const wider = place.kind === 'world' ? 'a related title' : place.kind === 'us' ? 'a related title, or pick Worldwide' : 'a related title or a wider place';
    const message = n === 0 ? `We didn't see any "${q}" jobs${zeroWhere} in the last ${WINDOW_DAYS} days. Try ${wider}.`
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

  const handlePublic = async function handlePublic(method: string, p: string, url: URL, ip: string): Promise<PublicReply | null> {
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
  /** Loads the landing-page counters ahead of the first visitor (called once at server start; errors are only logged). */
  return Object.assign(handlePublic, { warm: () => refreshStats().then(() => undefined, () => undefined) });
}
