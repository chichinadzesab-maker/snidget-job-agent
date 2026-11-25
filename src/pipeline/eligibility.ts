import { allowedCountries } from '../config.ts';
import type { Eligibility, Job, Profile } from '../types.ts';

// Fast rule-based check (work type + country) before any AI is used.
// The AI re-checks the description later.

const WORLDWIDE = /\b(worldwide|anywhere|global(ly)?|international|all countries|any country|any location|work from anywhere)\b/i;
const REGIONS_MAYBE = /\b(emea|europe|eastern europe|caucasus|cet|eet|asia|middle east)\b/i;
const US_CONTEXT = /\b(usa|u\.s\.a?\.?|united states|us only|atlanta|savannah|augusta)\b|,\s*ga\b/i;

/** Other names a country appears under in job locations (cities included for the main ones). */
const ALIASES: Record<string, string[]> = {
  'united states': ['usa', 'u.s.', 'us', 'united states of america', 'new york', 'san francisco', 'seattle', 'austin', 'boston', 'chicago'],
  'united kingdom': ['uk', 'u.k.', 'england', 'scotland', 'wales', 'great britain', 'london', 'manchester', 'edinburgh'],
  georgia: ['tbilisi', 'kutaisi', 'batumi', 'rustavi', 'sakartvelo'],
  germany: ['deutschland', 'berlin', 'munich', 'münchen', 'hamburg', 'frankfurt', 'cologne', 'köln'],
  netherlands: ['the netherlands', 'holland', 'amsterdam', 'rotterdam'],
  'united arab emirates': ['uae', 'dubai', 'abu dhabi'],
  canada: ['toronto', 'vancouver', 'montreal'],
  france: ['paris'],
  spain: ['madrid', 'barcelona'],
  ireland: ['dublin'],
  poland: ['warsaw', 'kraków', 'krakow'],
  turkey: ['türkiye', 'turkiye', 'istanbul', 'ankara'],
  armenia: ['yerevan'],
  azerbaijan: ['baku'],
  switzerland: ['zurich', 'zürich', 'geneva'],
  singapore: [],
  japan: ['tokyo'],
  india: ['bangalore', 'bengaluru', 'mumbai', 'delhi', 'hyderabad', 'pune'],
};

// One compiled pattern per country (name + aliases), built once.
const countryRe = new Map<string, RegExp>();
function countryPattern(c: string): RegExp {
  let re = countryRe.get(c);
  if (!re) {
    const alt = [c, ...(ALIASES[c] ?? [])].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    re = new RegExp(`(^|[^a-z])(?:${alt})([^a-z]|$)`, 'i');
    countryRe.set(c, re);
  }
  return re;
}

function mentions(text: string, country: string): boolean {
  const t = ` ${text.toLowerCase()} `;
  const c = country.toLowerCase();
  const hit = countryPattern(c).test(t);
  // "Georgia" next to US places is the US state.
  if (hit && c === 'georgia' && US_CONTEXT.test(text) && !/tbilisi|kutaisi|batumi/i.test(text)) return false;
  return hit;
}

export function ruleEligibility(job: Job, profile: Profile): { eligibility: Eligibility; why: string } {
  const modes = profile.preferences.workModes;
  const countries = allowedCountries(profile);
  const loc = `${job.locationText} ${job.countries.join(', ')}`.trim();
  const inAllowed = (s: string) => countries.some((c) => mentions(s, c));

  // 1. Work type
  if (job.workMode !== 'unknown' && !modes.includes(job.workMode)) {
    return { eligibility: 'no', why: `${job.workMode} work not wanted` };
  }

  // 2. Remote: must be open worldwide or to one of the user's countries
  if (job.workMode === 'remote') {
    if (job.countries.length) {
      if (job.countries.some(inAllowed)) return { eligibility: 'yes', why: 'country listed' };
      if (job.countries.some((c) => WORLDWIDE.test(c))) return { eligibility: 'yes', why: 'worldwide' };
      if (job.countries.some((c) => REGIONS_MAYBE.test(c))) return { eligibility: 'maybe', why: 'region' };
      return { eligibility: 'no', why: `remote only in ${job.countries.slice(0, 3).join(', ')}` };
    }
    if (!loc) return { eligibility: 'maybe', why: 'no location given' };
    if (WORLDWIDE.test(loc)) return { eligibility: 'yes', why: 'worldwide' };
    if (inAllowed(loc)) return { eligibility: 'yes', why: 'country listed' };
    // Just "Remote" / "Distributed" with no place: the AI decides from the description.
    if (!loc.replace(/remote|distributed|home[- ]based|work from home|fully|100%|[-–,;/()\s]/gi, '')) {
      return { eligibility: 'maybe', why: 'location not specific' };
    }
    if (REGIONS_MAYBE.test(loc)) return { eligibility: 'maybe', why: 'region' };
    return { eligibility: 'no', why: `remote only in ${job.locationText.slice(0, 50)}` };
  }

  // 3. Hybrid / office / unknown: the job must be located in one of the user's countries
  if (!loc) return { eligibility: 'maybe', why: 'no location given' };
  if (inAllowed(loc)) return { eligibility: job.workMode === 'unknown' ? 'maybe' : 'yes', why: 'in your country' };
  if (job.workMode === 'unknown' && WORLDWIDE.test(loc) && modes.includes('remote')) return { eligibility: 'maybe', why: 'maybe remote' };
  return { eligibility: 'no', why: `located in ${job.locationText.slice(0, 50)}` };
}
