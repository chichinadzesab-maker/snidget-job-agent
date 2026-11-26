import type { Job } from '../types.ts';

// Badges on job cards: facts read from the posting with plain text rules (no AI, no cost).
// Conservative on purpose: a badge that is wrong costs trust, a missing one costs nothing.
// Rules + research: docs/FEATURES-FEEDBACK-BADGES.md. Tests: server/test/feedback.test.ts.

export type BadgeKind = 'salary' | 'visa' | 'remote' | 'fresh' | 'email' | 'fit';
export interface Badge { kind: BadgeKind; label: string; title: string }

/** Most valuable first. A card shows at most MAX_BADGES. */
const ORDER: BadgeKind[] = ['salary', 'visa', 'remote', 'fresh', 'email', 'fit'];
export const MAX_BADGES = 3;

type BadgeJob = Pick<Job, 'title' | 'description' | 'salary' | 'workMode' | 'locationText' | 'postedAt' | 'applyEmail'>;

export function jobBadges(job: BadgeJob, opts: { score?: number | null; now?: number } = {}): Badge[] {
  const now = opts.now ?? Date.now();
  const text = String(job.description ?? '').slice(0, 8000);
  const out: Badge[] = [];

  const pay = salaryLabel(job.salary) ?? salaryLabel(salaryInText(text));
  if (pay) out.push({ kind: 'salary', label: pay.label, title: `Salary shown: ${pay.raw}` });

  if (offersVisa(text)) out.push({ kind: 'visa', label: 'Visa sponsor', title: 'The posting says it sponsors visas' });

  if (job.workMode === 'remote' && !remoteRegion(job) && ANYWHERE.test(`${job.locationText} ${text}`)) {
    out.push({ kind: 'remote', label: 'Remote anywhere', title: 'Remote, open to people in any country' });
  }

  const posted = job.postedAt ? Date.parse(job.postedAt) : NaN;
  if (Number.isFinite(posted) && now - posted <= 86_400_000 && now - posted > -3_600_000) {
    out.push({ kind: 'fresh', label: 'Fresh', title: 'Posted in the last 24 hours' });
  }

  if (job.applyEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(job.applyEmail)) {
    out.push({ kind: 'email', label: 'Easy apply', title: `Apply by email to ${job.applyEmail}. No account, no long form.` });
  }

  const sc = Number(opts.score);
  if (Number.isFinite(sc) && sc >= 90) out.push({ kind: 'fit', label: 'Fit 90+', title: `Match score ${Math.round(sc)} of 100` });

  return out.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind)).slice(0, MAX_BADGES);
}

// ---------------------------------------------------------------- salary

const CUR = String.raw`(?:[$€£₾]|USD|EUR|GBP|CAD|AUD|CHF|GEL|US\$|CA\$|A\$)`;
const NUM = String.raw`\d{1,3}(?:[,.\s]\d{3})+|\d+(?:\.\d+)?`;
const AMOUNT = String.raw`${CUR}\s?(?:${NUM})\s?[kK]?|(?:${NUM})\s?[kK]?\s?${CUR}`;
const RANGE = new RegExp(String.raw`(${AMOUNT})(?:\s?(?:-|–|—|to)\s?(${AMOUNT}|(?:${NUM})\s?[kK]?))?`);
const PER = /(?:\/|\bper\s|\ba\s)\s?(hour|hr|h|year|yr|annum|month|mo)\b|\b(hourly|annually|yearly|monthly)\b/i;
const PAY_WORDS = /\b(salary|salaries|compensation|pay|paid|base|wage|rate|ote|per (?:year|hour|month|annum)|annual|hourly|range)\b/i;
const NOT_PAY = /\b(million|billion|mn|bn|funding|raised|revenue|series [a-e]|valuation|arr|budget|bonus pool)\b/i;

/** "$90,000 - $120,000" -> "$90k–120k"; "€45/hour" -> "€45/hr". null when there is no number. */
export function salaryLabel(raw: string | null | undefined): { label: string; raw: string } | null {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!s || !/\d/.test(s) || NOT_PAY.test(s)) return null;
  const m = s.match(RANGE);
  if (!m) return null;
  const cur = (m[1].match(new RegExp(CUR)) ?? m[2]?.match(new RegExp(CUR)) ?? [''])[0];
  let a = amount(m[1]);
  const b = m[2] ? amount(m[2]) : null;
  if (a != null && b != null && b >= 1000 && a < 1000 && /k/i.test(m[2])) a *= 1000; // "$90-120k"
  if (a == null || a <= 0) return null;
  const per = s.slice(m.index ?? 0).match(PER);
  const unit = per ? ({ hour: '/hr', hr: '/hr', h: '/hr', hourly: '/hr', month: '/mo', mo: '/mo', monthly: '/mo' } as Record<string, string>)[(per[1] ?? per[2]).toLowerCase()] ?? '' : '';
  // A yearly salary below 1,000 is not a salary we can read ("$5 gift card"); hourly/monthly may be small.
  if (!unit && a < 1000 && !/k/i.test(m[1])) return null;
  const sym = cur.length === 1 || cur === '₾' ? cur : cur.endsWith('$') ? cur : cur + ' ';
  const label = `${sym}${short(a)}${b != null && b > a ? '–' + short(b) : ''}${unit}`;
  return { label: label.slice(0, 22), raw: s.slice(0, 120) };
}

function amount(x: string): number | null {
  const k = /\d\s?[kK]\b|\d[kK]/.test(x);
  const digits = x.replace(new RegExp(CUR, 'g'), '').replace(/[kK]/g, '').trim();
  // "90,000" / "90.000" / "90 000" are thousands separators; "45.50" is a decimal.
  const n = /^\d{1,3}(?:[,.\s]\d{3})+$/.test(digits) ? Number(digits.replace(/[,.\s]/g, '')) : Number(digits.replace(',', '.'));
  if (!Number.isFinite(n)) return null;
  return k ? n * 1000 : n;
}

function short(n: number): string {
  if (n >= 1000) { const k = n / 1000; return (k >= 100 || Number.isInteger(k) ? Math.round(k) : Math.round(k * 10) / 10) + 'k'; }
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

/** A pay range written in the description, only next to pay words ("Salary: $90k - $110k"). */
export function salaryInText(text: string): string | null {
  for (const sentence of sentences(text)) {
    if (!PAY_WORDS.test(sentence) || NOT_PAY.test(sentence)) continue;
    const m = sentence.match(RANGE);
    if (m && salaryLabel(sentence)) return sentence.slice(Math.max(0, (m.index ?? 0) - 10), (m.index ?? 0) + m[0].length + 20);
  }
  return null;
}

// ---------------------------------------------------------------- visa

const VISA_WORD = /\b(visa|visas|sponsor|sponsors|sponsored|sponsorship|h-?1b|work permit|work authori[sz]ation)\b/i;
const NEGATION = /\b(no|not|cannot|can ?not|unable|never|without|nor|none)\b|n['’]t\b/i;
const VISA_OFFER = [
  /\b(?:offer|offers|offering|provide|provides|providing|include|includes|including)\b[^.]{0,40}\b(?:visa|sponsorship|work permit)/i,
  /\b(?:visa|h-?1b|work permit)\s+(?:sponsorship|support|assistance|help)\b[^.]{0,30}\b(?:available|offered|provided|possible|included)\b/i,
  /\b(?:visa|h-?1b)\s+(?:sponsorship|support|assistance)\s*(?::|-|–)\s*(?:yes|available|offered|provided)\b/i,
  /\b(?:we|will|can|happy to|able to|glad to)\s+(?:\w+\s+){0,2}sponsor\b/i,
  /\bsponsorship\s+(?:is\s+)?(?:available|offered|provided|possible)\b/i,
  /\b(?:visa|h-?1b)\s+sponsorship\s+(?:for|to)\s+(?:the\s+)?(?:right|successful|selected|qualified)\b/i,
  /\b(?:relocation|visa)\s*(?:&|and|\+|\/)\s*(?:relocation|visa)\s+(?:support|assistance|package|help)\b/i,
];

/** True only when the posting offers sponsorship and nothing in it says otherwise ("no visa sponsorship"). */
export function offersVisa(text: string): boolean {
  let offer = false;
  for (const s of sentences(text)) {
    if (!VISA_WORD.test(s)) continue;
    if (NEGATION.test(s)) return false; // any "we don't sponsor" anywhere wins
    if (/\b(?:require|requires|need|needs)\b[^.]{0,30}\bsponsor/i.test(s)) continue; // "Will you require sponsorship?" is a question, not an offer
    if (VISA_OFFER.some((re) => re.test(s))) offer = true;
  }
  return offer;
}

// ---------------------------------------------------------------- remote

const ANYWHERE = /\b(anywhere|worldwide|world-wide|globally|global remote|remote[- ]global|any country|any location|all countries|fully distributed|all time ?zones)\b/i;
// "US" is matched in capitals only, so the word "us" ("join us from anywhere") is not a country.
const REGIONS: Array<[RegExp, string]> = [
  [/\b(?:US|USA|U\.S\.(?:A\.)?)(?![A-Za-z])|\b(?:[Uu]nited [Ss]tates|UNITED STATES)\b/, 'US'],
  [/\b(?:canada|canadian)\b/i, 'Canada'],
  [/\b(?:UK|U\.K\.)(?![A-Za-z])|\b(?:[Uu]nited [Kk]ingdom|[Bb]ritain|[Ee]ngland)\b/, 'UK'],
  [/\b(?:EU|EMEA)\b|\b(?:europe|european union)\b/i, 'Europe'],
  [/\b(?:LATAM|LatAm)\b|\b(?:latin america|south america)\b/i, 'Latin America'],
  [/\bAPAC\b|\basia[- ]pacific\b/i, 'Asia-Pacific'],
  [/\b(?:germany|deutschland)\b/i, 'Germany'],
  [/\b(?:india)\b/i, 'India'],
  [/\b(?:australia)\b/i, 'Australia'],
];

/** "US only" style limit of a remote job, or null when it is open more widely (or we can't tell). */
export function remoteRegion(job: Pick<Job, 'workMode' | 'locationText' | 'description'>): string | null {
  if (job.workMode !== 'remote') return null;
  const loc = String(job.locationText ?? '');
  const text = String(job.description ?? '').slice(0, 8000);
  // Location field: "Remote - US", "US Remote", "Remote (USA)", "Remote, United States". Several regions = not one limit.
  const inLoc = REGIONS.filter(([re]) => re.test(loc)).map(([, n]) => n);
  if (inLoc.length === 1 && !ANYWHERE.test(loc)) return inLoc[0];
  // Description: "must be located in the US", "US-based candidates only", "anywhere in the US", "within the United States".
  for (const s of sentences(text)) {
    if (!/\b(only|must|required?|based in|located in|reside|residing|live in|living in|within|anywhere in|eligible to work in)\b/i.test(s)) continue;
    if (!/\b(remote|candidates?|applicants?|located|reside|residing|based|live|living|work)\b/i.test(s)) continue;
    const hit = REGIONS.filter(([re]) => re.test(s)).map(([, n]) => n);
    if (hit.length === 1) return hit[0];
  }
  return null;
}

// ---------------------------------------------------------------- helpers

function sentences(text: string): string[] {
  return String(text ?? '').split(/(?<=[.!?;])\s+|\n+|•/).map((s) => s.trim()).filter(Boolean).slice(0, 400);
}
