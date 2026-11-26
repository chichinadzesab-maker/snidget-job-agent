import type { Eligibility, Job, Profile, Settings } from '../types.ts';
import { hasWord } from '../text.ts';
import { ruleEligibility } from './eligibility.ts';
import { titleExpandedScore, titleKeywords } from './keywords.ts';
import { tasteNudge, type TasteItem } from './taste.ts';

export interface Candidate { job: Job; score: number; ruleElig: Eligibility }
export interface Rejected { job: Job; ruleElig: Eligibility; reason: string }

/** Free keyword scoring: only the best few jobs go to the AI, which keeps cost near zero.
 *  taste (the user's thumbs up/down, taste.ts) only re-orders the kept jobs; it never drops one. */
export function prefilter(jobs: Job[], profile: Profile, settings: Settings, taste: TasteItem[] | null = null) {
  const maxAgeMs = settings.limits.maxJobAgeDays * 86_400_000;
  const candidates: Candidate[] = [];
  const rejected: Rejected[] = [];

  for (const job of jobs) {
    const { eligibility, why } = ruleEligibility(job, profile);
    if (job.postedAt && Date.now() - Date.parse(job.postedAt) > maxAgeMs) {
      rejected.push({ job, ruleElig: eligibility, reason: 'too old' });
      continue;
    }
    if (eligibility === 'no') {
      rejected.push({ job, ruleElig: eligibility, reason: why });
      continue;
    }
    const base = keywordScore(job, profile, eligibility);
    if (base <= 0) {
      rejected.push({ job, ruleElig: eligibility, reason: base < 0 ? 'avoided title word' : 'no keyword match' });
      continue;
    }
    const score = Math.max(1, base + tasteNudge(job, taste)); // a thumbs down lowers a job, never removes it
    candidates.push({ job, score, ruleElig: eligibility });
  }

  candidates.sort((a, b) => b.score - a.score);
  // Spread the AI's attention over many companies: at most N per company per run.
  const perCompany = new Map<string, number>();
  const top: Candidate[] = [];
  const deferred: Candidate[] = []; // evaluated in later runs
  for (const c of candidates) {
    const key = c.job.company.toLowerCase();
    const n = perCompany.get(key) ?? 0;
    if (top.length < settings.limits.maxCandidatesPerRun && n < settings.limits.maxPerCompany * 2) {
      top.push(c);
      perCompany.set(key, n + 1);
    } else deferred.push(c);
  }
  return { top, deferred, rejected };
}

function keywordScore(job: Job, profile: Profile, elig: Eligibility): number {
  const title = job.title.toLowerCase();
  const text = job.description.toLowerCase().slice(0, 8000);
  if (profile.preferences.avoidInTitle.some((w) => hasWord(title, w))) return -1;

  let score = 0;
  for (const role of profile.targetRoles) if (hasWord(title, role)) score += 6;
  // Typed roles can be long sentences: also match their keywords and close titles (see keywords.ts).
  score += titleExpandedScore(title, titleKeywords(profile), hasWord);
  let bodyHits = 0;
  for (const term of new Set([...profile.searchTerms, ...profile.skills])) {
    if (hasWord(title, term)) score += 4;
    else if (bodyHits < 8 && hasWord(text, term)) { score += 1; bodyHits++; }
  }
  if (score > 0 && elig === 'yes') score += 2;
  return score;
}
