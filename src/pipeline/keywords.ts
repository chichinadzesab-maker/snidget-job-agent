import type { Profile } from '../types.ts';

// Turns what the user typed ("mathematics related and ai engineering") into title keywords that real job titles
// contain ("Machine Learning Engineer", "Data Scientist", "Mathematician"). Free, no AI. Kept strict on purpose:
// a bare generic word like "engineer" never matches alone, and close titles are whole phrases ("financial analyst"),
// never a bare field word ("finance") that would pull in every job of that department.

export const FILLER = new Set(['and', 'or', 'of', 'in', 'for', 'to', 'the', 'a', 'an', 'with', 'related', 'like', 'similar', 'type', 'based',
  'around', 'something', 'anything', 'field', 'fields', 'jobs', 'job', 'work', 'role', 'roles', 'position', 'positions', 'kind', 'kinds',
  'my', 'i', 'want', 'looking', 'any', 'etc', 'junior', 'senior', 'entry', 'level', 'remote']);
// Too common to match a title on their own.
const GENERIC = new Set(['engineer', 'developer', 'manager', 'analyst', 'specialist', 'assistant', 'consultant', 'officer', 'lead',
  'intern', 'associate', 'coordinator', 'director', 'executive', 'designer', 'writer', 'scientist', 'research', 'technician', 'software',
  'engineering', 'development', 'management', 'science', 'technology', 'tech', 'data', 'it']);
// Generic words that still mean one clear kind of job when typed all alone ("designer").
const OK_ALONE = new Set(['designer']);

/** Close titles for common fields. A group applies when the typed text contains one of its triggers (as a word). */
const GROUPS: Array<{ triggers: string[]; titles: string[] }> = [
  { triggers: ['math', 'maths', 'mathematics', 'mathematician', 'mathematical', 'statistics', 'statistician'],
    titles: ['mathematician', 'mathematics', 'applied mathematics', 'quantitative', 'quantitative analyst', 'quantitative researcher', 'statistician',
      'statistics', 'data scientist', 'applied scientist', 'operations research', 'actuary', 'actuarial'] },
  { triggers: ['ai', 'ml', 'artificial intelligence', 'machine learning', 'deep learning', 'llm', 'nlp'],
    titles: ['ai engineer', 'artificial intelligence', 'machine learning', 'ml engineer', 'deep learning', 'applied scientist', 'research scientist',
      'data scientist', 'nlp', 'llm', 'generative ai', 'computer vision', 'mlops'] },
  { triggers: ['data scientist', 'data science'],
    titles: ['data scientist', 'machine learning', 'ml engineer', 'applied scientist', 'data analyst', 'statistician', 'ai engineer'] },
  // Bare "analytics" only when the user typed it (then it is a typed phrase): as a close title it caught "Financial Manager for Analytics".
  { triggers: ['data analyst', 'data analysis', 'data analytics', 'analytics'],
    titles: ['data analyst', 'data analytics', 'analytics analyst', 'business intelligence', 'bi analyst', 'bi developer', 'reporting analyst', 'analytics engineer'] },
  { triggers: ['data engineer', 'data engineering'], titles: ['data engineer', 'analytics engineer', 'etl', 'big data'] },
  { triggers: ['backend', 'back-end', 'back end'], titles: ['backend', 'back-end', 'back end', 'software engineer', 'api engineer', 'server engineer'] },
  { triggers: ['frontend', 'front-end', 'front end'], titles: ['frontend', 'front-end', 'front end', 'ui engineer', 'web developer'] },
  { triggers: ['fullstack', 'full-stack', 'full stack'], titles: ['fullstack', 'full-stack', 'full stack', 'software engineer', 'web developer'] },
  { triggers: ['devops', 'sre'], titles: ['devops', 'site reliability', 'platform engineer', 'infrastructure engineer', 'cloud engineer'] },
  // Designers are two different jobs: screens (UX/UI/product) and print/brand (graphic). A bare "designer" title is
  // not a close title for either (it caught "PCB designer").
  { triggers: ['ux', 'ui', 'ux designer', 'ui designer', 'ux/ui', 'ui/ux', 'product designer', 'product design', 'user experience', 'interaction design'],
    titles: ['ux', 'ux designer', 'ui designer', 'ui/ux', 'product designer', 'interaction designer', 'user experience'] },
  { triggers: ['graphic', 'graphic designer', 'graphic design', 'visual designer', 'visual design', 'brand designer'],
    titles: ['graphic designer', 'graphic design', 'graphic artist', 'visual designer', 'brand designer', 'communication designer', 'communications designer'] },
  // No bare "marketing", "growth" or "seo": they caught internships and "Head of Growth" for "marketing manager".
  // A user who types just "marketing" still gets every marketing title (the typed word is a phrase).
  { triggers: ['marketing'],
    titles: ['marketing manager', 'head of marketing', 'marketing director', 'director of marketing', 'growth marketing', 'digital marketing',
      'product marketing', 'content marketing', 'performance marketing'] },
  // Accounting and finance are neighbours, not the same job: "accountant" never brings "Finance Specialist".
  { triggers: ['accountant', 'accounting', 'bookkeeper', 'bookkeeping', 'cpa'],
    titles: ['accountant', 'accounting', 'bookkeeper', 'bookkeeping', 'accounts payable', 'accounts receivable'] },
  { triggers: ['finance', 'financial analyst', 'fp&a'],
    titles: ['financial analyst', 'finance analyst', 'finance manager', 'fp&a', 'financial planning'] },
];

// Words whose "-ing" is the job itself: "marketing" is not "market" (+s = "Markets").
const PROTECTED = new Set(['marketing', 'accounting', 'consulting', 'advertising', 'banking', 'pricing', 'nursing', 'staffing']);

export function stem(w: string): string {
  if (PROTECTED.has(w)) return w;
  if (w.length > 6 && w.endsWith('ing')) return w.slice(0, -3); // engineering -> engineer
  if (w.length > 4 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1); // analysts -> analyst
  return w;
}

export const words = (s: string): string[] => s.toLowerCase().split(/[^a-z0-9+#]+/).filter(Boolean);
const stems = (s: string) => words(s).map(stem);

/** Two-word sets: the words must come in the typed order with at most this many words between them. */
export const SET_GAP = 2;

export interface TitleKeywords {
  /** Whole phrases to find in a title (typed roles that were split + close titles). */
  phrases: string[];
  /** Every word of a set must be in the title: "ai engineering" -> {ai, engineer}. A 2-word set must keep its order
   *  with at most SET_GAP words between ("product manager" matches "Product Marketing Manager", not
   *  "Manager, Product Support"); 3+ words may come in any order. */
  sets: string[][];
}

const cache = new WeakMap<Profile, TitleKeywords>();

export function titleKeywords(profile: Profile): TitleKeywords {
  const hit = cache.get(profile);
  if (hit) return hit;
  const typed = [...new Set([...profile.targetRoles, ...profile.searchTerms].map((s) => s.trim()).filter(Boolean))];
  const phrases = new Set<string>();
  const sets = new Map<string, string[]>();

  for (const t of typed) {
    const low = t.toLowerCase();
    // Split a long sentence at "and", "or", commas, slashes, "&", "related to"...
    const segments = low.split(/\s*(?:,|;|\/|&|\+|\||\band\b|\bor\b|\brelated(?: to)?\b|\bsimilar(?: to)?\b)\s*/).map((s) => s.trim()).filter(Boolean);
    for (const seg of segments) {
      const meaningful = words(seg).filter((w) => !FILLER.has(w));
      if (!meaningful.length) continue;
      if (meaningful.length === 1) {
        const w = meaningful[0];
        if ((!GENERIC.has(w) || OK_ALONE.has(w)) && w.length > 1) phrases.add(w);
        if (w === 'math' || w === 'maths') phrases.add('mathematics');
      } else {
        phrases.add(meaningful.join(' '));
        const st = [...new Set(meaningful.map(stem))];
        // A set made only of generic words ("software engineering") would match half the board: skip it.
        if (st.some((w) => !GENERIC.has(w) && !GENERIC.has(w + 'ing'))) sets.set(st.join(' '), st);
      }
    }
    const lowWords = new Set(words(low));
    for (const g of GROUPS) {
      if (g.triggers.some((tr) => (/[\s\-/&]/.test(tr) ? low.includes(tr) : lowWords.has(tr)))) for (const x of g.titles) phrases.add(x);
    }
  }
  const res = { phrases: [...phrases], sets: [...sets.values()] };
  cache.set(profile, res);
  return res;
}

/** True when the title's words contain the set (see TitleKeywords.sets for the order rule). */
export function setMatches(titleStems: string[], set: string[]): boolean {
  if (set.length !== 2) { const ts = new Set(titleStems); return set.every((w) => ts.has(w)); }
  for (let i = 0; i < titleStems.length; i++) {
    if (titleStems[i] !== set[0]) continue;
    for (let j = i + 1; j < titleStems.length && j - i - 1 <= SET_GAP; j++) if (titleStems[j] === set[1]) return true;
  }
  return false;
}

/** Strength of the title match: 0 = none, 4 = close title / keyword, 3 = all keywords of a typed role present. */
export function titleExpandedScore(title: string, kw: TitleKeywords, hasWord: (h: string, n: string) => boolean): number {
  for (const p of kw.phrases) if (hasWord(title, p)) return 4;
  if (kw.sets.length) {
    const ts = stems(title);
    for (const s of kw.sets) if (setMatches(ts, s)) return 3;
  }
  return 0;
}
