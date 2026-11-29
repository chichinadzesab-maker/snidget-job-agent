import { gated, getJson, getText, sleep } from '../http.ts';
import type { Job, Settings } from '../types.ts';
import { decodeEntities, htmlToText } from '../text.ts';
import { guessWorkMode, isoFromString, makeJob, salaryText, type Source } from './common.ts';

// Company career sites on applicant-tracking systems (ATS) that publish a public, no-login job-board feed.
// The company slugs per platform are in settings.json ("companies"); defaults in ./company-list.ts.
// Every job is stored; the pipeline filters later.

type WorkMode = Job['workMode'];

// Words that read wrong title-cased ("Acme Ai", "Foo Llc").
const SLUG_WORDS: Record<string, string> = {
  ai: 'AI', io: 'IO', hq: 'HQ', llc: 'LLC', inc: 'Inc', ltd: 'Ltd', gmbh: 'GmbH', ag: 'AG', usa: 'USA', us: 'US', uk: 'UK',
};
/** "bending-spoons" -> "Bending Spoons", "acme-ai" -> "Acme AI" (for platforms whose feed has no company name). */
export const prettify = (slug: string) => slug.trim().split(/[-_\s]+/).filter(Boolean)
  .map((w) => SLUG_WORDS[w.toLowerCase()] ?? w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

/** Structured mode when the feed has one; else guessed from title + location; else on-site. */
function mode(structured: WorkMode | undefined | null, ...text: Array<string | null | undefined>): WorkMode {
  if (structured && structured !== 'unknown') return structured;
  const g = guessWorkMode(text.filter(Boolean).join(' '));
  return g === 'unknown' ? 'onsite' : g;
}

const joinLoc = (...parts: Array<string | null | undefined>) => [...new Set(parts.map((p) => (p ?? '').trim()).filter(Boolean))].join(', ');

/** Text of the first <tag>…</tag> in an XML fragment (CDATA unwrapped, entities decoded). */
function xmlTag(xml: string, tag: string): string {
  const m = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`));
  if (!m) return '';
  const v = m[1].trim();
  const cdata = v.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  return cdata ? cdata[1] : decodeEntities(v);
}
const xmlAll = (xml: string, tag: string) => [...xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g'))].map((m) => m[1]);

// ---------- Greenhouse: boards-api.greenhouse.io/v1/boards/{slug}/jobs ----------
async function greenhouse(slug: string): Promise<Job[]> {
  const data = await getJson<{ jobs: any[] }>(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`, 60_000);
  return (data.jobs ?? []).map((j) => {
    const loc: string = j.location?.name ?? '';
    return makeJob({
      source: 'companies',
      workMode: mode(null, loc, j.title),
      sourceId: `gh-${slug}-${j.id}`,
      url: j.absolute_url,
      applyUrl: j.absolute_url,
      title: j.title,
      company: j.company_name ?? prettify(slug),
      locationText: loc,
      // Greenhouse escapes its HTML, so decode before stripping tags.
      descriptionText: htmlToText(decodeEntities(j.content ?? '')),
      postedAt: isoFromString(j.updated_at),
    });
  });
}

// ---------- Lever: api.lever.co/v0/postings/{slug} ----------
const LEVER_MODE: Record<string, WorkMode> = { remote: 'remote', hybrid: 'hybrid', onsite: 'onsite' };
async function lever(slug: string): Promise<Job[]> {
  const data = await getJson<any[]>(`https://api.lever.co/v0/postings/${slug}?mode=json`, 120_000);
  return data.map((j) => {
    const loc = [j.categories?.location, ...(j.categories?.allLocations ?? [])].filter(Boolean);
    const locText = [...new Set(loc)].join('; ');
    const lists = (j.lists ?? []).map((l: any) => `${l.text}\n${htmlToText(l.content)}`).join('\n');
    return makeJob({
      source: 'companies',
      workMode: mode(LEVER_MODE[j.workplaceType], locText, j.text),
      sourceId: `lever-${slug}-${j.id}`,
      url: j.hostedUrl,
      applyUrl: j.applyUrl ?? j.hostedUrl,
      title: j.text,
      company: prettify(slug),
      locationText: locText,
      countries: j.country ? [j.country] : [],
      employmentType: j.categories?.commitment ?? null,
      descriptionText: [j.descriptionPlain, lists, j.additionalPlain].filter(Boolean).join('\n'),
      postedAt: j.createdAt ? new Date(j.createdAt).toISOString() : null,
    });
  });
}

// ---------- Ashby: api.ashbyhq.com/posting-api/job-board/{slug} ----------
const ASHBY_MODE: Record<string, WorkMode> = { Remote: 'remote', Hybrid: 'hybrid', OnSite: 'onsite' };
async function ashby(slug: string): Promise<Job[]> {
  const data = await getJson<{ jobs: any[] }>(`https://api.ashbyhq.com/posting-api/job-board/${slug}`, 60_000);
  return (data.jobs ?? [])
    .filter((j) => j.isListed !== false)
    .map((j) => {
      const loc = [j.location, ...(j.secondaryLocations ?? []).map((s: any) => s.location)].filter(Boolean).join('; ');
      const country = j.address?.postalAddress?.addressCountry;
      return makeJob({
        source: 'companies',
        workMode: mode(ASHBY_MODE[j.workplaceType] ?? (j.isRemote ? 'remote' : null), loc, j.title),
        sourceId: `ashby-${slug}-${j.id}`,
        url: j.jobUrl,
        applyUrl: j.applyUrl ?? j.jobUrl,
        title: j.title,
        company: prettify(slug),
        locationText: country && !loc.includes(country) ? `${loc}, ${country}` : loc,
        countries: country ? [country] : [],
        employmentType: j.employmentType ?? null,
        descriptionText: j.descriptionPlain ?? htmlToText(j.descriptionHtml),
        postedAt: isoFromString(j.publishedAt),
      });
    });
}

// ---------- SmartRecruiters: api.smartrecruiters.com/v1/companies/{id}/postings (public Posting API) ----------
const SR_PAGE = 100;
const SR_MAX = 500; // big employers list thousands; the newest 500 are enough
async function smartrecruiters(slug: string): Promise<Job[]> {
  const out: Job[] = [];
  for (let offset = 0; offset < SR_MAX; offset += SR_PAGE) {
    const data = await getJson<{ totalFound: number; content: any[] }>(
      `https://api.smartrecruiters.com/v1/companies/${slug}/postings?limit=${SR_PAGE}&offset=${offset}`,
      60_000,
    );
    for (const j of data.content ?? []) {
      const l = j.location ?? {};
      const loc = l.fullLocation ?? joinLoc(l.city, l.region, l.country?.toUpperCase());
      const structured: WorkMode | null = l.remote ? 'remote' : l.hybrid ? 'hybrid' : l.remote === false ? 'onsite' : null;
      const company = j.company?.identifier ?? slug;
      const url = `https://jobs.smartrecruiters.com/${company}/${j.id}`;
      out.push(
        makeJob({
          source: 'companies',
          workMode: mode(structured, loc, j.name),
          sourceId: `sr-${slug.toLowerCase()}-${j.id}`,
          url,
          applyUrl: url,
          title: j.name,
          company: j.company?.name ?? prettify(slug),
          locationText: loc,
          countries: l.country ? [String(l.country).toUpperCase()] : [],
          employmentType: j.typeOfEmployment?.label ?? null,
          // The list endpoint has no ad text; give the matcher the structured facts instead.
          descriptionText: [
            j.experienceLevel?.label && `Experience level: ${j.experienceLevel.label}`,
            j.function?.label && `Function: ${j.function.label}`,
            j.department?.label && `Department: ${j.department.label}`,
            j.industry?.label && `Industry: ${j.industry.label}`,
          ].filter(Boolean).join('\n'),
          postedAt: isoFromString(j.releasedDate),
        }),
      );
    }
    if ((data.content ?? []).length < SR_PAGE || offset + SR_PAGE >= (data.totalFound ?? 0)) break;
  }
  return out;
}

// ---------- Recruitee: {slug}.recruitee.com/api/offers/ (public Careers Site API) ----------
async function recruitee(slug: string): Promise<Job[]> {
  const data = await getJson<{ offers: any[] }>(`https://${slug}.recruitee.com/api/offers/`, 60_000);
  return (data.offers ?? []).map((j) => {
    const structured: WorkMode | null = j.remote ? 'remote' : j.hybrid ? 'hybrid' : j.on_site ? 'onsite' : null;
    // Keep a location's own name when it says "Remote in the USA": the city alone ("Austin") read as an on-site job.
    const locs = (j.locations ?? []).map((l: any) => joinLoc(/\bremote\b/i.test(l.name ?? '') ? l.name : null, l.city, l.country)).filter(Boolean);
    const loc = locs.length ? [...new Set(locs)].join('; ') : j.location ?? '';
    const s = j.salary ?? {};
    return makeJob({
      source: 'companies',
      workMode: mode(structured, loc, j.title),
      sourceId: `recruitee-${slug}-${j.id}`,
      url: j.careers_url,
      applyUrl: j.careers_apply_url ?? j.careers_url,
      title: j.title,
      company: j.company_name ?? prettify(slug),
      locationText: loc,
      countries: [...new Set<string>((j.locations ?? []).map((l: any) => l.country).filter(Boolean))],
      employmentType: j.employment_type_code ?? null,
      salary: salaryText(Number(s.min) || null, Number(s.max) || null, s.currency, s.period),
      descriptionText: [htmlToText(j.description), htmlToText(j.requirements)].filter(Boolean).join('\n'),
      postedAt: isoFromString(j.published_at?.replace(' UTC', 'Z').replace(' ', 'T')),
    });
  });
}

// ---------- Workable: apply.workable.com/api/v1/widget/accounts/{slug} (public jobs widget) ----------
// Once Workable answers 429 it keeps refusing for minutes (and asks for long waits), so the remaining
// Workable boards of that run are skipped instead of retried.
let workableBlockedUntil = 0;
async function workableAccount(slug: string): Promise<Job[]> {
  if (Date.now() < workableBlockedUntil) throw new Error('Workable rate limit');
  // Same gate as src/sources/workable.ts: the two Workable sources never hit Workable at the same time.
  const res = await gated('workable', 700, () => fetch(`https://apply.workable.com/api/v1/widget/accounts/${slug}?details=true`, {
    headers: { 'User-Agent': 'job-agent/0.1 (personal job search tool)', Accept: 'application/json' },
    signal: AbortSignal.timeout(60_000),
  }));
  if (res.status === 429) {
    workableBlockedUntil = Date.now() + 10 * 60_000;
    throw new Error('Workable rate limit');
  }
  if (!res.ok) throw new Error(`Workable ${slug} -> HTTP ${res.status}`);
  const data = (await res.json()) as { name?: string; jobs: any[] };
  return (data.jobs ?? []).map((j) => {
    const locs = (j.locations ?? []).filter((l: any) => !l.hidden).map((l: any) => joinLoc(l.city, l.region, l.country));
    const loc = locs.length ? [...new Set(locs)].join('; ') : joinLoc(j.city, j.state, j.country);
    return makeJob({
      source: 'companies',
      // The widget only flags remote ("telecommuting"); hybrid can only be read from the text.
      workMode: j.telecommuting ? 'remote' : mode(null, loc, j.title),
      sourceId: `workable-${slug}-${j.shortcode}`,
      url: j.url ?? j.shortlink,
      applyUrl: j.application_url ?? j.url,
      title: j.title,
      company: data.name ?? prettify(slug),
      locationText: loc,
      countries: [...new Set<string>((j.locations ?? []).map((l: any) => l.country).filter(Boolean))],
      employmentType: j.employment_type || null,
      descriptionHtml: j.description ?? '',
      postedAt: isoFromString(j.published_on ?? j.created_at),
    });
  });
}

// ---------- Teamtailor: {slug}.teamtailor.com/jobs.rss (public RSS feed of every career site) ----------
const TT_MODE: Record<string, WorkMode> = { fully: 'remote', hybrid: 'hybrid', none: 'onsite', temporary: 'remote' };
async function teamtailor(slug: string): Promise<Job[]> {
  const { text } = await getText(`https://${slug}.teamtailor.com/jobs.rss`, 60_000);
  if (!text.includes('<rss')) throw new Error('not an RSS feed');
  const company = xmlTag(text.split('<item>')[0], 'title') || prettify(slug);
  return xmlAll(text, 'item').map((it) => {
    const locs = xmlAll(it, 'tt:location').map((l) => joinLoc(xmlTag(l, 'tt:city') || xmlTag(l, 'tt:name'), xmlTag(l, 'tt:country')));
    const loc = [...new Set(locs)].join('; ');
    const link = xmlTag(it, 'link');
    const title = xmlTag(it, 'title');
    return makeJob({
      source: 'companies',
      workMode: mode(TT_MODE[xmlTag(it, 'remoteStatus')], loc, title),
      sourceId: `tt-${slug}-${xmlTag(it, 'guid') || link}`,
      url: link,
      applyUrl: link,
      title,
      company,
      locationText: loc,
      countries: [...new Set(xmlAll(it, 'tt:country').map((c) => decodeEntities(c.trim())).filter(Boolean))],
      descriptionHtml: xmlTag(it, 'description'),
      postedAt: isoFromString(xmlTag(it, 'pubDate')),
    });
  });
}

// ---------- Personio: {slug}.jobs.personio.de/xml (public XML job feed) ----------
async function personio(slug: string): Promise<Job[]> {
  const { text } = await getText(`https://${slug}.jobs.personio.de/xml?language=en`, 60_000);
  if (!text.includes('workzag-jobs')) throw new Error('not a Personio feed');
  return xmlAll(text, 'position').map((p) => {
    const id = xmlTag(p, 'id');
    const title = xmlTag(p, 'name');
    const offices = [xmlTag(p, 'office'), ...xmlAll(xmlTag(p, 'additionalOffices'), 'office').map((o) => decodeEntities(o.trim()))];
    const loc = [...new Set(offices.filter(Boolean))].join('; ');
    const desc = xmlAll(p, 'jobDescription')
      .map((d) => `${xmlTag(d, 'name')}\n${htmlToText(xmlTag(d, 'value'))}`)
      .join('\n');
    const facts = [
      xmlTag(p, 'seniority') && `Seniority: ${xmlTag(p, 'seniority')}`,
      xmlTag(p, 'yearsOfExperience') && `Years of experience: ${xmlTag(p, 'yearsOfExperience')}`,
      xmlTag(p, 'department') && `Department: ${xmlTag(p, 'department')}`,
    ].filter(Boolean).join('\n');
    const url = `https://${slug}.jobs.personio.de/job/${id}?language=en`;
    return makeJob({
      source: 'companies',
      workMode: mode(null, loc, title),
      sourceId: `personio-${slug}-${id}`,
      url,
      applyUrl: url,
      title,
      company: xmlTag(p, 'subcompany') || prettify(slug),
      locationText: loc,
      employmentType: [xmlTag(p, 'employmentType'), xmlTag(p, 'schedule')].filter(Boolean).join(', ') || null,
      descriptionText: [facts, desc].filter(Boolean).join('\n'),
      postedAt: isoFromString(xmlTag(p, 'createdAt')),
    });
  });
}

// ---------- Breezy HR: {slug}.breezy.hr/json (public career-site feed) ----------
async function breezy(slug: string): Promise<Job[]> {
  const data = await getJson<any[]>(`https://${slug}.breezy.hr/json`, 60_000);
  return data.map((j) => {
    const locs = (j.locations?.length ? j.locations : [j.location]).filter(Boolean);
    const loc = [...new Set(locs.map((l: any) => l.name).filter(Boolean))].join('; ');
    const remote = locs.some((l: any) => l.is_remote);
    return makeJob({
      source: 'companies',
      workMode: remote ? 'remote' : mode(null, loc, j.name),
      sourceId: `breezy-${slug}-${j.id}`,
      url: j.url,
      applyUrl: j.url,
      title: j.name,
      company: j.company?.name ?? prettify(slug),
      locationText: loc,
      countries: [...new Set<string>(locs.map((l: any) => l.country?.name).filter(Boolean))],
      employmentType: j.type?.name ?? null,
      salary: j.salary || null,
      descriptionText: j.department ? `Department: ${j.department}` : '',
      postedAt: isoFromString(j.published_date),
    });
  });
}

// ---------- BambooHR: {slug}.bamboohr.com/careers/list (public careers page data) ----------
// The job list has no company name, and the slug ("brightstarcaresb") is not one. /careers/company-info has the real
// name; it is asked once per board per process (names rarely change) and the slug stays the fallback.
const bambooNames = new Map<string, string>();
export async function bambooName(slug: string): Promise<string> {
  const hit = bambooNames.get(slug);
  if (hit) return hit;
  let name = '';
  try {
    const info = await getJson<{ result?: { name?: unknown } }>(`https://${slug}.bamboohr.com/careers/company-info`, 20_000);
    name = typeof info?.result?.name === 'string' ? htmlToText(info.result.name).replace(/\s+/g, ' ').replace(/[\s,;:-]+$/, '').trim().slice(0, 120) : '';
  } catch { /* the slug is fine as a fallback */ }
  const v = name || prettify(slug);
  if (bambooNames.size > 5000) bambooNames.clear();
  bambooNames.set(slug, v);
  return v;
}

async function bamboohr(slug: string): Promise<Job[]> {
  const data = await getJson<{ result: any[] }>(`https://${slug}.bamboohr.com/careers/list`, 60_000);
  const company = data.result?.length ? await bambooName(slug) : prettify(slug);
  return (data.result ?? []).map((j) => {
    const l = j.atsLocation ?? {};
    const loc = joinLoc(j.location?.city ?? l.city, j.location?.state ?? l.state ?? l.province, l.country);
    const lt = String(j.locationType ?? '');
    const structured: WorkMode | null = j.isRemote || lt === '1' ? 'remote' : lt === '2' ? 'hybrid' : lt === '0' ? 'onsite' : null;
    const url = `https://${slug}.bamboohr.com/careers/${j.id}`;
    return makeJob({
      source: 'companies',
      workMode: mode(structured, loc, j.jobOpeningName),
      sourceId: `bamboo-${slug}-${j.id}`,
      url,
      applyUrl: url,
      title: j.jobOpeningName,
      company,
      locationText: loc,
      countries: l.country ? [l.country] : [],
      employmentType: j.employmentStatusLabel ?? null,
      descriptionText: j.departmentLabel ? `Department: ${j.departmentLabel}` : '',
    });
  });
}

// ---------- Rippling: api.rippling.com/platform/api/ats/v1/board/{slug}/jobs (public job-board API) ----------
async function rippling(slug: string): Promise<Job[]> {
  const data = await getJson<any[]>(`https://api.rippling.com/platform/api/ats/v1/board/${slug}/jobs`, 60_000);
  // One posting per location: merge them so each job appears once.
  const byId = new Map<string, { j: any; locs: string[] }>();
  for (const j of data) {
    const e = byId.get(j.uuid) ?? { j, locs: [] };
    if (j.workLocation?.label) e.locs.push(j.workLocation.label);
    byId.set(j.uuid, e);
  }
  return [...byId.values()].map(({ j, locs }) => {
    const loc = [...new Set(locs)].join('; ');
    return makeJob({
      source: 'companies',
      workMode: mode(null, loc, j.name),
      sourceId: `rippling-${slug}-${j.uuid}`,
      url: j.url,
      applyUrl: j.url,
      title: j.name,
      company: prettify(slug),
      locationText: loc,
      descriptionText: j.department?.label ? `Department: ${j.department.label}` : '',
    });
  });
}

export const PLATFORMS: Record<string, { label: string; fetch: (slug: string) => Promise<Job[]> }> = {
  greenhouse: { label: 'Greenhouse', fetch: greenhouse },
  lever: { label: 'Lever', fetch: lever },
  ashby: { label: 'Ashby', fetch: ashby },
  smartrecruiters: { label: 'SmartRecruiters', fetch: smartrecruiters },
  recruitee: { label: 'Recruitee', fetch: recruitee },
  workable: { label: 'Workable', fetch: workableAccount },
  teamtailor: { label: 'Teamtailor', fetch: teamtailor },
  personio: { label: 'Personio', fetch: personio },
  breezy: { label: 'Breezy HR', fetch: breezy },
  bamboohr: { label: 'BambooHR', fetch: bamboohr },
  rippling: { label: 'Rippling', fetch: rippling },
};

/** Company boards to read: [platform, slug] for every known platform in settings.companies. */
function boards(settings: Settings): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [platform, slugs] of Object.entries(settings.companies ?? {})) {
    if (!PLATFORMS[platform] || !Array.isArray(slugs)) continue;
    for (const slug of new Set(slugs)) if (slug) out.push([platform, slug]);
  }
  return out;
}

// Parallel requests per platform (platforms run side by side). Shared hosts get a lower cap than
// platforms that serve every company from its own sub-domain.
const DEFAULT_CONCURRENCY = 8;
const HOST_CONCURRENCY: Record<string, number> = {
  greenhouse: 10, lever: 8, ashby: 8, smartrecruiters: 4, rippling: 4,
  recruitee: 8, teamtailor: 8, personio: 8, breezy: 8, bamboohr: 12,
};
const WORKABLE_GAP_MS = 1_000;

// These companies always apply through their own forms, so any e-mail in the text is never an apply address.
const noEmail = (jobs: Job[]) => jobs.map((j) => ({ ...j, applyEmail: null }));

/** Last per-platform stats of a fetch (for smoke tests / diagnostics). */
export const lastRunStats: Record<string, { ok: number; failed: number; jobs: number }> = {};

export const companies: Source = {
  name: 'companies',
  label: 'Company sites',
  homepage: 'https://www.greenhouse.com',
  commercialUse: 'allowed-with-credit',
  group: 'Company career sites',
  siteCount: (s) => boards(s).length,
  async fetch(_profile, settings, emit) {
    const queue = boards(settings);
    const out: Job[] = [];
    let total = 0;
    for (const k of Object.keys(lastRunStats)) delete lastRunStats[k];
    const failed: string[] = [];
    const read = async ([platform, slug]: [string, string]) => {
      const st = (lastRunStats[platform] ??= { ok: 0, failed: 0, jobs: 0 });
      try {
        const jobs = noEmail(await PLATFORMS[platform].fetch(slug));
        total += jobs.length;
        // Hosted server: hand each board's jobs over at once (stored and freed); locally: collect them all.
        if (emit) await emit(jobs);
        else out.push(...jobs);
        st.ok++;
        st.jobs += jobs.length;
      } catch {
        st.failed++;
        failed.push(`${platform}/${slug}`);
      }
    };
    /** Runs the boards with `workers` in parallel, waiting `gapMs` after each one. */
    const pool = async (items: Array<[string, string]>, workers: number, gapMs = 0) => {
      let next = 0;
      const worker = async () => {
        while (next < items.length) {
          await read(items[next++]);
          if (gapMs) await sleep(gapMs);
        }
      };
      await Promise.all(Array.from({ length: Math.min(workers, items.length) }, worker));
    };
    // One pool per platform, all running at the same time: every platform has its own host (or one host per
    // company), so a platform's cap protects that host while the total fetch time is that of the slowest platform.
    const byPlatform = new Map<string, Array<[string, string]>>();
    for (const b of queue) byPlatform.set(b[0], [...(byPlatform.get(b[0]) ?? []), b]);
    await Promise.all(
      [...byPlatform].map(([platform, items]) =>
        platform === 'workable'
          ? pool(items, 1, WORKABLE_GAP_MS) // Workable's widget API rate-limits hard (HTTP 429 on bursts)
          : pool(items, HOST_CONCURRENCY[platform] ?? DEFAULT_CONCURRENCY),
      ),
    );
    const ok = queue.length - failed.length;
    console.log(
      `  company sites: ${ok}/${queue.length} boards read, ${total} jobs` +
        (failed.length ? `; ${failed.length} failed (${failed.slice(0, 5).join(', ')}${failed.length > 5 ? ', …' : ''})` : ''),
    );
    return out;
  },
};
