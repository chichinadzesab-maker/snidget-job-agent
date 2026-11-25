import { getJson } from '../http.ts';
import type { Job } from '../types.ts';
import { guessWorkMode, isoFromUnix, makeJob, type Source } from './common.ts';

// Mostly Germany: remote, hybrid and office jobs. Useful when Germany is among the user's countries.
export const arbeitnow: Source = {
  name: 'arbeitnow',
  label: 'Arbeitnow',
  homepage: 'https://www.arbeitnow.com',
  commercialUse: 'check-terms',
  group: 'Country job boards',
  async fetch() {
    const out: Job[] = [];
    for (let page = 1; page <= 3; page++) {
      const data = await getJson<{ data: any[] }>(`https://www.arbeitnow.com/api/job-board-api?page=${page}`);
      for (const j of data.data ?? []) {
        const mode = j.remote ? 'remote' : guessWorkMode(`${j.title} ${j.location}`);
        out.push(
          makeJob({
            source: 'arbeitnow',
            workMode: mode === 'unknown' ? 'onsite' : mode,
            sourceId: j.slug,
            url: j.url,
            title: j.title,
            company: j.company_name,
            // The feed has no country field; nearly all jobs are in Germany.
            locationText: /germany|deutschland/i.test(j.location ?? '') ? j.location : `${j.location ?? ''}, Germany`,
            employmentType: (j.job_types ?? []).join(', '),
            descriptionHtml: j.description,
            postedAt: isoFromUnix(j.created_at),
          }),
        );
      }
    }
    return out;
  },
};
