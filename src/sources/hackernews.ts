// Hacker News: the monthly "Ask HN: Who is hiring?" thread (via the official Algolia HN Search API)
// and YC-startup job posts (via the official HN Firebase API). Both APIs are public and free;
// posts are user content, so always link to the HN item.
import { getJson, sleep } from '../http.ts';
import type { Job } from '../types.ts';
import { decodeEntities, htmlToText } from '../text.ts';
import { guessWorkMode, isoFromString, isoFromUnix, makeJob, type Source } from './common.ts';

const ROLE = /\b(engineer|developer|scientist|analyst|designer|manager|lead|head|director|intern|researcher|architect|specialist|consultant|writer|tutor|teacher|admin|devops|sre|founding|recruiter|marketer|product|sales|operations|support|cto|vp)\b/i;
const LOC = /\b(remote|onsite|on-site|hybrid|usa?|uk|eu|europe|anywhere|worldwide|[A-Z][a-z]+,\s*[A-Z]{2})\b/i;

/** First line "Company | Role | Location | REMOTE | ..." -> parts. */
function parseHeader(text: string): { company: string; title: string; location: string } {
  const first = text.split('\n')[0];
  const parts = first.split('|').map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) return { company: '', title: first.slice(0, 120), location: '' };
  const company = parts[0];
  const rest = parts.slice(1);
  const title = rest.find((p) => ROLE.test(p) && !/^https?:/.test(p)) ?? rest[0];
  const location = rest.filter((p) => p !== title && LOC.test(p) && p.length < 80).join(' | ');
  return { company, title: title.slice(0, 160), location };
}

export const hnwhoishiring: Source = {
  name: 'hnwhoishiring',
  label: 'HN Who is hiring',
  homepage: 'https://news.ycombinator.com/submitted?id=whoishiring',
  commercialUse: 'check-terms',
  group: 'Tech job boards',
  async fetch() {
    const list = await getJson<{ hits: any[] }>(
      'https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&hitsPerPage=10',
    );
    const thread = list.hits.find((h) => /who is hiring\?/i.test(h.title ?? ''));
    if (!thread) return [];
    const item = await getJson<{ children: any[] }>(`https://hn.algolia.com/api/v1/items/${thread.objectID}`, 60_000);
    const out: Job[] = [];
    for (const c of item.children ?? []) {
      if (!c.text || !c.author) continue; // deleted / dead
      const text = htmlToText(c.text.replace(/<p>/g, '\n'));
      const h = parseHeader(text);
      out.push(
        makeJob({
          source: 'hnwhoishiring',
          workMode: guessWorkMode(text.split('\n')[0]),
          sourceId: String(c.id),
          url: `https://news.ycombinator.com/item?id=${c.id}`,
          title: h.title,
          company: h.company,
          locationText: h.location,
          descriptionText: text,
          postedAt: isoFromString(c.created_at),
        }),
      );
    }
    return out;
  },
};

export const hnjobs: Source = {
  name: 'hnjobs',
  label: 'HN Jobs (YC startups)',
  homepage: 'https://news.ycombinator.com/jobs',
  commercialUse: 'check-terms',
  group: 'Tech job boards',
  async fetch() {
    const ids = await getJson<number[]>('https://hacker-news.firebaseio.com/v0/jobstories.json');
    const out: Job[] = [];
    for (const id of ids.slice(0, 60)) {
      try {
        const j = await getJson<any>(`https://hacker-news.firebaseio.com/v0/item/${id}.json`);
        if (!j || j.dead || j.deleted || !j.title) continue;
        const title = decodeEntities(j.title);
        const m = title.match(/^(.*?)\s+(?:\(YC [^)]+\)\s+)?(?:is hiring|hiring|is looking for|seeks|wants)\b:?\s*(?:an?\s+)?(.*)$/i);
        const company = (m ? m[1] : title.split(/\s+\(YC/)[0]).replace(/\s*\(YC [^)]+\)\s*$/, '');
        // "Acme (YC W21) is hiring a Senior Engineer" -> role; "Acme (YC S13) Is Hiring" -> keep the whole title.
        const role = m && m[2]?.trim() ? m[2].replace(/^(a|an)\s+/i, '').trim() : title;
        const text = htmlToText(j.text ?? '');
        out.push(
          makeJob({
            source: 'hnjobs',
            workMode: guessWorkMode(`${title} ${text.slice(0, 2000)}`),
            sourceId: String(id),
            url: `https://news.ycombinator.com/item?id=${id}`,
            applyUrl: j.url ?? null,
            title: role,
            company,
            descriptionText: [title, text].filter(Boolean).join('\n\n'),
            postedAt: isoFromUnix(j.time),
          }),
        );
      } catch (e) {
        console.warn(`  hnjobs ${id}: ${(e as Error).message}`);
      }
      await sleep(150);
    }
    return out;
  },
};
