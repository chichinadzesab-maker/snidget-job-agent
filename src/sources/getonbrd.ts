// Get on Board: Latin American tech job board (Chile, Mexico, Colombia, Peru... plus many remote jobs).
// Public documented API (https://www.getonbrd.com/api-doc); search per profile term.
import { getJson, sleep } from '../http.ts';
import type { Job } from '../types.ts';
import { isoFromUnix, makeJob, salaryText, type Source } from './common.ts';

export const getonbrd: Source = {
  name: 'getonbrd',
  label: 'Get on Board',
  homepage: 'https://www.getonbrd.com',
  commercialUse: 'check-terms',
  group: 'Tech job boards',
  async fetch(profile) {
    const out = new Map<string, Job>();
    for (const term of profile.searchTerms.slice(0, 10)) {
      try {
        const data = await getJson<{ data?: any[] }>(
          `https://www.getonbrd.com/api/v0/search/jobs?query=${encodeURIComponent(term)}&per_page=50&expand=["company"]`,
        );
        for (const j of data.data ?? []) {
          if (out.has(j.id)) continue;
          const a = j.attributes ?? {};
          const countries: string[] = a.countries ?? [];
          const rm: string = a.remote_modality ?? '';
          const workMode = a.remote && rm !== 'hybrid' ? 'remote' : rm === 'hybrid' ? 'hybrid' : 'onsite';
          const sections = [
            a.description_headline, a.description, a.projects, a.functions_headline, a.functions,
            a.desirable_headline, a.desirable, a.benefits_headline, a.benefits,
          ].filter(Boolean);
          out.set(
            j.id,
            makeJob({
              source: 'getonbrd',
              workMode,
              sourceId: j.id,
              url: j.links?.public_url ?? `https://www.getonbrd.com/jobs/${j.id}`,
              title: a.title,
              company: a.company?.data?.attributes?.name ?? '',
              locationText: [workMode === 'remote' ? `Remote${a.remote_zone ? ` (${a.remote_zone})` : ''}` : '', countries.join(', ')]
                .filter(Boolean)
                .join(' – '),
              // Fully remote jobs list the hiring company's countries, not a restriction.
              countries: workMode === 'remote' ? [] : countries,
              salary: salaryText(a.min_salary, a.max_salary, 'USD', 'month'),
              descriptionHtml: sections.join('<br>'),
              postedAt: isoFromUnix(a.published_at),
            }),
          );
        }
      } catch (e) {
        console.warn(`  getonbrd "${term}": ${(e as Error).message}`);
      }
      await sleep(800);
    }
    return [...out.values()];
  },
};
