import type { Job, Profile, Settings } from '../types.ts';
import { dedupeKey, findApplyEmail, hasWord, htmlToText } from '../text.ts';

export interface Source {
  name: string;
  label: string; // shown in reports ("via Remotive")
  homepage: string;
  /** Terms for reusing the feed in a paid product. Check before going commercial. */
  commercialUse: 'allowed-with-credit' | 'forbidden-without-paid-plan' | 'check-terms';
  /** Settings groups the sources by this: 'Remote job boards', 'Country job boards', 'Tech job boards',
   *  'Freelance & gigs', 'Non-profit & research', 'Company career sites'. */
  group?: string;
  /** How many distinct job sites this source searches (a company-boards source counts each company). Default 1. */
  siteCount?: (settings: Settings) => number;
  /** Needs a free API key from the site (read from secrets/<name>-key.txt or an env var). Off until one is added. */
  needsKey?: boolean;
  /** emit (optional, hosted server): a big source may hand over jobs in parts while it reads (and then return only
   *  the rest), so the caller can store them and free the memory instead of holding every job until the end. */
  fetch(profile: Profile, settings: Settings, emit?: (jobs: Job[]) => Promise<void>): Promise<Job[]>;
}

/** Guesses remote / hybrid / on-site from free text such as "Remote - EMEA" or "Hybrid, Berlin". */
export function guessWorkMode(text: string): Job['workMode'] {
  const t = text.toLowerCase();
  if (/\bhybrid\b/.test(t)) return 'hybrid';
  // "4 days in clinic, 1 day remote" is hybrid, not remote.
  if (/\b(\d|one|two|three|four)\s+days?\s+(a week\s+)?(in|at|on)\s+(the\s+)?(office|clinic|site|studio|store|hospital|campus)\b/.test(t)
    && /\b(remote|work from home|wfh)\b/.test(t)) return 'hybrid';
  if (/\b(remote|home[- ]based|work from home|anywhere|distributed)\b|დისტანციურ/.test(t)) return 'remote';
  if (/\b(on[- ]?site|in[- ]office|office[- ]based)\b/.test(t)) return 'onsite';
  return 'unknown';
}

/** Big feeds: drop titles the user never wants (e.g. "senior") before storing anything. */
export function titleWanted(title: string, profile: Profile): boolean {
  return !profile.preferences.avoidInTitle.some((w) => hasWord(title, w));
}

export function makeJob(p: {
  source: string;
  sourceId: string;
  workMode: Job['workMode'];
  url: string;
  applyUrl?: string | null;
  title: string;
  company: string;
  locationText?: string | null;
  countries?: string[];
  employmentType?: string | null;
  salary?: string | null;
  descriptionHtml?: string | null;
  descriptionText?: string | null;
  postedAt?: string | null;
}): Job {
  const description = p.descriptionText ?? htmlToText(p.descriptionHtml);
  const title = htmlToText(p.title);
  const company = htmlToText(p.company);
  return {
    id: `${p.source}:${p.sourceId}`,
    workMode: p.workMode,
    source: p.source,
    sourceId: p.sourceId,
    url: p.url,
    applyUrl: p.applyUrl ?? null,
    applyEmail: findApplyEmail(description),
    title,
    company,
    locationText: (p.locationText ?? '').trim(),
    countries: (p.countries ?? []).map((c) => countryName(String(c).trim())).filter(Boolean),
    employmentType: p.employmentType ?? null,
    salary: p.salary ?? null,
    description,
    postedAt: p.postedAt ?? null,
    // Without a company name, title alone would merge different employers' jobs.
    dedupeKey: company ? dedupeKey(title, company) : `${p.source}:${p.sourceId}`,
  };
}

const REGION_NAMES = new Intl.DisplayNames(['en'], { type: 'region' });
/** "GE" / "us" (ISO codes, as SmartRecruiters and Lever send them) -> "Georgia" / "United States", so the
 *  country rules can match them. Anything else is returned unchanged. */
export function countryName(c: string): string {
  if (!/^[A-Za-z]{2}$/.test(c)) return c;
  try {
    const n = REGION_NAMES.of(c.toUpperCase());
    return n && n !== c.toUpperCase() && n !== 'Unknown Region' ? n : c;
  } catch {
    return c;
  }
}

export function isoFromUnix(sec: number | null | undefined): string | null {
  return sec ? new Date(sec * 1000).toISOString() : null;
}

export function isoFromString(s: string | null | undefined, assumeUtc = false): string | null {
  if (!s) return null;
  const d = new Date(assumeUtc && !/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s + 'Z' : s);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

export function salaryText(min?: number | null, max?: number | null, cur?: string | null, period?: string | null): string | null {
  if (!min && !max) return null;
  const f = (n: number) => n.toLocaleString('en-US');
  const range = min && max && min !== max ? `${f(min)}–${f(max)}` : f((min || max)!);
  return `${range} ${cur ?? ''}${period ? ' / ' + period : ''}`.trim();
}
