import { allowedCountries } from '../config.ts';
import { requestJson, sleep } from '../http.ts';
import type { Job } from '../types.ts';
import { guessWorkMode, makeJob, titleWanted, type Source } from './common.ts';

// hr.ge: Georgia's big job board. Uses the same public JSON API the hr.ge website itself calls
// (robots.txt allows all). Few requests: <= 10 list calls + <= MAX_DETAILS ad pages, concurrency 3.
// Terms (https://hr.ge/assets/documents/terms-1.ka.pdf) are the advertiser contract; they have no
// rule on automated reading, but art. 22 limits commercial re-use of site content -> 'check-terms'.
const API = 'https://api.p.hr.ge/public-portal/tenant/1/api/v3';
const MAX_DETAILS = 60;
const CONCURRENCY = 3;

interface Item { announcementId: number; title: string; customerName: string; publishDate: string; isWorkFromHome?: boolean }

async function search(query: string | null, start: number, limit: number): Promise<Item[]> {
  const body: Record<string, unknown> = { Start: start, Limit: limit };
  if (query) body.Query = query;
  const j = await requestJson(`${API}/announcement-search`, { method: 'POST', body });
  return j?.data?.announcements?.items ?? [];
}

export const hrge: Source = {
  name: 'hrge',
  label: 'hr.ge',
  homepage: 'https://www.hr.ge',
  commercialUse: 'check-terms',
  group: 'Country job boards',
  async fetch(profile) {
    if (!allowedCountries(profile).some((c) => c.toLowerCase() === 'georgia')) return [];

    // 1. Lists: newest ads + one search per search term (their search also understands English words).
    const seen = new Map<number, Item>();
    const queries: Array<string | null> = [null, ...profile.searchTerms.slice(0, 8)];
    for (const q of queries) {
      try {
        for (const it of await search(q, 0, 50)) if (!seen.has(it.announcementId)) seen.set(it.announcementId, it);
      } catch (e) {
        console.warn(`  hr.ge list: ${(e as Error).message}`);
      }
      await sleep(400);
    }

    // 2. Open the newest ads that are not excluded by title (titles are mostly Georgian).
    const picked = [...seen.values()]
      .filter((r) => titleWanted(r.title, profile))
      .sort((a, b) => (b.publishDate ?? '').localeCompare(a.publishDate ?? ''))
      .slice(0, MAX_DETAILS);

    const out: Job[] = [];
    let next = 0;
    const worker = async () => {
      while (next < picked.length) {
        const r = picked[next++];
        try {
          const a = (await requestJson(`${API}/announcement/${r.announcementId}`))?.data?.announcement;
          if (!a || a.expired) continue;
          const salary = a.salaryFrom ? `${a.salaryFrom}${a.salaryTo ? `-${a.salaryTo}` : ''} GEL` : null;
          const base = String(a.description ?? '');
          const text = [base, a.contactEmail ? `Contact email: ${a.contactEmail}` : ''].join('\n');
          out.push(
            makeJob({
              source: 'hrge',
              sourceId: String(r.announcementId),
              workMode: a.isWorkFromHome ? 'remote' : guessWorkMode(`${a.title} ${base.slice(0, 2000)}`) === 'remote' ? 'remote' : 'onsite',
              url: `https://www.hr.ge/announcement/${r.announcementId}`,
              title: a.title ?? r.title,
              company: a.customerName ?? r.customerName ?? '',
              locationText: (a.addresses ?? []).join(', ') || 'Georgia',
              countries: ['Georgia'],
              salary,
              descriptionHtml: text,
              postedAt: a.renewalDate || a.publishDate ? new Date(`${a.renewalDate || a.publishDate}Z`).toISOString() : null,
            }),
          );
        } catch (e) {
          console.warn(`  hr.ge ${r.announcementId}: ${(e as Error).message}`);
        }
        await sleep(300);
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    return out;
  },
};
