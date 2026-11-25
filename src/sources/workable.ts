import { allowedCountries } from '../config.ts';
import { gated, getJson, sleep } from '../http.ts';
import type { Job } from '../types.ts';
import { isoFromString, makeJob, titleWanted, type Source } from './common.ts';

// Workable's public job search covers tens of thousands of companies worldwide,
// with work type (remote / hybrid / on-site) and country for every job.
const MODE: Record<string, Job['workMode']> = { remote: 'remote', hybrid: 'hybrid', on_site: 'onsite' };

export const workable: Source = {
  name: 'workable',
  label: 'Workable',
  homepage: 'https://jobs.workable.com',
  commercialUse: 'check-terms',
  group: 'Company career sites',
  async fetch(profile) {
    const modes = profile.preferences.workModes;
    const countries = allowedCountries(profile);
    const queries: string[] = [];
    for (const term of profile.searchTerms.slice(0, 10)) {
      const q = `query=${encodeURIComponent(term)}`;
      // Remote jobs anywhere (eligibility is checked later), plus every job in the user's countries.
      if (modes.includes('remote')) queries.push(`${q}&workplace=remote`);
      for (const c of countries) queries.push(`${q}&location=${encodeURIComponent(c)}`);
    }

    const out: Job[] = [];
    for (const qs of queries) {
      try {
        const data = await gated('workable', 700, () => getJson<{ jobs?: any[] }>(`https://jobs.workable.com/api/v1/jobs?${qs}`));
        for (const j of data.jobs ?? []) {
          if (!titleWanted(j.title ?? '', profile)) continue;
          const country = j.location?.countryName ?? '';
          const place = [j.location?.city, country].filter(Boolean).join(', ');
          out.push({
            ...makeJob({
              source: 'workable',
              workMode: MODE[j.workplace] ?? 'unknown',
              sourceId: j.id,
              url: j.url,
              applyUrl: j.url,
              title: j.title,
              company: j.company?.title ?? '',
              locationText: (j.locations ?? []).join('; ') || place,
              countries: country ? [country] : [],
              employmentType: j.employmentType ?? null,
              descriptionHtml: [j.description, j.requirementsSection].filter(Boolean).join('\n'),
              postedAt: isoFromString(j.created),
            }),
            // Workable jobs are applied to through Workable's form, never by e-mail.
            applyEmail: null,
          });
        }
      } catch (e) {
        console.warn(`  workable ${qs}: ${(e as Error).message}`);
      }
    }
    return out;
  },
};
