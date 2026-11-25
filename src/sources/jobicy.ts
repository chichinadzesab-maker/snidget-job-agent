import { getJson, sleep } from '../http.ts';
import type { Job } from '../types.ts';
import { isoFromString, makeJob, salaryText, type Source } from './common.ts';

// Terms: credit Jobicy with a direct link; apply buttons must go to the original job URL.
export const jobicy: Source = {
  name: 'jobicy',
  label: 'Jobicy',
  homepage: 'https://jobicy.com',
  commercialUse: 'allowed-with-credit',
  group: 'Remote job boards',
  async fetch(profile) {
    const urls = [
      'https://jobicy.com/api/v2/remote-jobs?count=100',
      ...profile.searchTerms
        .slice(0, 4)
        .map((t) => `https://jobicy.com/api/v2/remote-jobs?count=50&tag=${encodeURIComponent(t)}`),
    ];
    const out: Job[] = [];
    for (const url of urls) {
      try {
        const data = await getJson<{ jobs?: any[] }>(url);
        for (const j of data.jobs ?? []) {
          const geo: string = j.jobGeo ?? '';
          out.push(
            makeJob({
              source: 'jobicy',
          workMode: 'remote',
              sourceId: String(j.id),
              url: j.url,
              title: j.jobTitle,
              company: j.companyName,
              locationText: geo,
              countries: /anywhere|worldwide/i.test(geo) ? [] : geo.split(','),
              employmentType: Array.isArray(j.jobType) ? j.jobType.join(', ') : j.jobType,
              salary: salaryText(j.salaryMin, j.salaryMax, j.salaryCurrency, j.salaryPeriod),
              descriptionHtml: j.jobDescription,
              postedAt: isoFromString(j.pubDate),
            }),
          );
        }
      } catch (e) {
        console.warn(`  jobicy: ${(e as Error).message}`);
      }
      await sleep(400);
    }
    return out;
  },
};
