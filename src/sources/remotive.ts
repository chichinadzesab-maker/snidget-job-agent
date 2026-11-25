import { getJson } from '../http.ts';
import { isoFromString, makeJob, type Source } from './common.ts';

// Terms: credit Remotive and link back; max ~4 calls/day; data delayed 24h.
// Reuse in a product that collects sign-ups needs their paid API.
export const remotive: Source = {
  name: 'remotive',
  label: 'Remotive',
  homepage: 'https://remotive.com',
  commercialUse: 'forbidden-without-paid-plan',
  group: 'Remote job boards',
  async fetch() {
    const data = await getJson<{ jobs: any[] }>('https://remotive.com/api/remote-jobs');
    return data.jobs.map((j) =>
      makeJob({
        source: 'remotive',
          workMode: 'remote',
        sourceId: String(j.id),
        url: j.url,
        title: j.title,
        company: j.company_name,
        locationText: j.candidate_required_location,
        employmentType: j.job_type,
        salary: j.salary || null,
        descriptionHtml: j.description,
        postedAt: isoFromString(j.publication_date, true),
      }),
    );
  },
};
