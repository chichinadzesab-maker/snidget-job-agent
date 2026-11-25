import type { Profile } from '../types.ts';

// Turns what the user typed ("mathematics related and ai engineering") into title keywords that real job titles
// contain ("Machine Learning Engineer", "Data Scientist", "Mathematician"). Free, no AI. Kept strict on purpose:
// a bare generic word like "engineer" never matches alone.

const FILLER = new Set(['and', 'or', 'of', 'in', 'for', 'to', 'the', 'a', 'an', 'with', 'related', 'like', 'similar', 'type', 'based',
  'around', 'something', 'anything', 'field', 'fields', 'jobs', 'job', 'work', 'role', 'roles', 'position', 'positions', 'kind', 'kinds',
  'my', 'i', 'want', 'looking', 'any', 'etc', 'junior', 'senior', 'entry', 'level', 'remote']);
// Too common to match a title on their own.
const GENERIC = new Set(['engineer', 'developer', 'manager', 'analyst', 'specialist', 'assistant', 'consultant', 'officer', 'lead',
  'intern', 'associate', 'coordinator', 'director', 'executive', 'designer', 'writer', 'scientist', 'research', 'technician', 'software',
  'engineering', 'development', 'management', 'science', 'technology', 'tech', 'data', 'it']);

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
  { triggers: ['data analyst', 'data analysis', 'analytics'],
    titles: ['data analyst', 'analytics', 'business intelligence', 'bi analyst', 'data scientist', 'analytics engineer'] },
  { triggers: ['data engineer', 'data engineering'], titles: ['data engineer', 'analytics engineer', 'etl', 'big data'] },
  { triggers: ['backend', 'back-end', 'back end'], titles: ['backend', 'back-end', 'back end', 'software engineer', 'api engineer', 'server engineer'] },
  { triggers: ['frontend', 'front-end', 'front end'], titles: ['frontend', 'front-end', 'front end', 'ui engineer', 'web developer'] },
  { triggers: ['fullstack', 'full-stack', 'full stack'], titles: ['fullstack', 'full-stack', 'full stack', 'software engineer', 'web developer'] },
  { triggers: ['devops', 'sre'], titles: ['devops', 'site reliability', 'platform engineer', 'infrastructure engineer', 'cloud engineer'] },
  { triggers: ['designer', 'design', 'ux', 'ui'], titles: ['designer', 'ux', 'ui designer', 'product designer', 'visual designer'] },
  { triggers: ['marketing'], titles: ['marketing', 'growth', 'content marketing', 'seo'] },
  { triggers: ['accountant', 'accounting', 'finance'], titles: ['accountant', 'accounting', 'finance', 'financial analyst', 'bookkeeper'] },
];

export function stem(w: string): string {
  if (w.length > 6 && w.endsWith('ing')) return w.slice(0, -3); // engineering -> engineer
  if (w.length > 4 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1); // analysts -> analyst
  return w;
}

export const words = (s: string): string[] => s.toLowerCase().split(/[^a-z0-9+#]+/).filter(Boolean);
const stems = (s: string) => words(s).map(stem);

export interface TitleKeywords {
  /** Whole phrases to find in a title (typed roles that were split + close titles). */
  phrases: string[];
  /** Every word of a set must be in the title (any order): "ai engineering" -> {ai, engineer}. */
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
        if (!GENERIC.has(meaningful[0]) && meaningful[0].length > 1) phrases.add(meaningful[0]);
        if (meaningful[0] === 'math' || meaningful[0] === 'maths') phrases.add('mathematics');
      } else {
        phrases.add(meaningful.join(' '));
        const st = [...new Set(meaningful.map(stem))];
        // A set made only of generic words ("software engineering") would match half the board: skip it.
        if (st.some((w) => !GENERIC.has(w) && !GENERIC.has(w + 'ing'))) sets.set(st.join(' '), st);
      }
    }
    const lowWords = new Set(words(low));
    for (const g of GROUPS) {
      if (g.triggers.some((tr) => (tr.includes(' ') || tr.includes('-') ? low.includes(tr) : lowWords.has(tr)))) for (const x of g.titles) phrases.add(x);
    }
  }
  const res = { phrases: [...phrases], sets: [...sets.values()] };
  cache.set(profile, res);
  return res;
}

/** Strength of the title match: 0 = none, 4 = close title / keyword, 3 = all keywords of a typed role present. */
export function titleExpandedScore(title: string, kw: TitleKeywords, hasWord: (h: string, n: string) => boolean): number {
  for (const p of kw.phrases) if (hasWord(title, p)) return 4;
  if (kw.sets.length) {
    const ts = new Set(stems(title));
    for (const s of kw.sets) if (s.every((w) => ts.has(w))) return 3;
  }
  return 0;
}
