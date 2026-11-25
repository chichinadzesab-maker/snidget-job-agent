import { getJson } from '../http.ts';
import { isoFromString, makeJob, salaryText, type Source } from './common.ts';

// Terms: link back to Remote OK (followed link) and name them as the source.
export const remoteok: Source = {
  name: 'remoteok',
  label: 'Remote OK',
  homepage: 'https://remoteok.com',
  commercialUse: 'allowed-with-credit',
  group: 'Remote job boards',
  async fetch() {
    const data = await getJson<any[]>('https://remoteok.com/api');
    return data
      .filter((j) => j && j.id && j.position)
      .map((j) =>
        makeJob({
          source: 'remoteok',
          workMode: 'remote',
          sourceId: String(j.id),
          url: j.url || `https://remoteok.com/remote-jobs/${j.slug}`,
          applyUrl: j.apply_url || null,
          title: j.position,
          company: j.company,
          locationText: j.location || '',
          salary: salaryText(j.salary_min, j.salary_max, 'USD', 'year'),
          descriptionHtml: j.description,
          postedAt: isoFromString(j.date),
        }),
      );
  },
};
