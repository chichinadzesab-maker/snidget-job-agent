import { getJson, sleep } from '../http.ts';
import type { Job } from '../types.ts';
import { isoFromUnix, makeJob, salaryText, type Source } from './common.ts';

// Himalayas gives explicit country restrictions per job (empty = open worldwide), and its
// `country` filter returns only jobs open to that country, the best source for eligibility.
const PAGES_PER_TERM = 3; // 20 jobs per page

export const himalayas: Source = {
  name: 'himalayas',
  label: 'Himalayas',
  homepage: 'https://himalayas.app',
  commercialUse: 'allowed-with-credit',
  group: 'Remote job boards',
  async fetch(profile) {
    const out: Job[] = [];
    const country = encodeURIComponent(profile.location.country);
    for (const term of profile.searchTerms.slice(0, 12)) {
      for (let page = 1; page <= PAGES_PER_TERM; page++) {
      try {
        const data = await getJson<{ jobs: any[] }>(
          `https://himalayas.app/jobs/api/search?q=${encodeURIComponent(term)}&country=${country}&page=${page}`,
        );
        for (const j of data.jobs ?? []) {
          const countries: string[] = j.locationRestrictions ?? [];
          out.push(
            makeJob({
              source: 'himalayas',
          workMode: 'remote',
              sourceId: j.guid,
              url: j.guid,
              applyUrl: j.applicationLink || null,
              title: j.title,
              company: j.companyName,
              locationText: countries.length ? countries.join(', ') : 'Worldwide',
              countries,
              employmentType: j.employmentType,
              salary: salaryText(j.minSalary, j.maxSalary, j.currency, j.salaryPeriod),
              descriptionHtml: j.description,
              postedAt: isoFromUnix(j.pubDate),
            }),
          );
        }
        if ((data.jobs ?? []).length < 20) break; // last page
      } catch (e) {
        console.warn(`  himalayas "${term}" p${page}: ${(e as Error).message}`);
        break;
      }
      await sleep(1500);
      }
    }
    return out;
  },
};
