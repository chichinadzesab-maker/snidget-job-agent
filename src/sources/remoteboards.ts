// Remote job boards with public JSON APIs: Working Nomads, Remote First Jobs, 4 Day Week.
import { getJson, sleep } from '../http.ts';
import type { Job } from '../types.ts';
import { isoFromString, makeJob, salaryText, type Source } from './common.ts';

// Working Nomads: public "exposed jobs" API linked from their site (latest curated remote jobs).
export const workingnomads: Source = {
  name: 'workingnomads',
  label: 'Working Nomads',
  homepage: 'https://www.workingnomads.com',
  commercialUse: 'check-terms',
  group: 'Remote job boards',
  async fetch() {
    const data = await getJson<any[]>('https://www.workingnomads.com/api/exposed_jobs/');
    return (data ?? []).map((j) =>
      makeJob({
        source: 'workingnomads',
        workMode: 'remote',
        sourceId: (String(j.url).match(/\/(\d+)\/?$/) ?? [])[1] ?? j.url,
        url: j.url,
        title: j.title,
        company: j.company_name ?? '',
        locationText: j.location || 'Remote',
        employmentType: j.category_name ?? null,
        descriptionHtml: j.description,
        postedAt: isoFromString(j.pub_date),
      }),
    );
  },
};

// Remote First Jobs: free public JSON API (100 jobs/page, 5 pages max, 24h delay).
// Terms: credit + link to RemoteFirstJobs; do not resubmit their jobs to third-party job sites.
export const remotefirstjobs: Source = {
  name: 'remotefirstjobs',
  label: 'Remote First Jobs',
  homepage: 'https://remotefirstjobs.com',
  commercialUse: 'allowed-with-credit',
  group: 'Remote job boards',
  async fetch(profile) {
    const out = new Map<string, Job>();
    const queries = [
      ...[0, 1, 2].map((p) => `page=${p}`),
      ...profile.searchTerms.slice(0, 8).map((t) => `query=${encodeURIComponent(t)}`),
    ];
    for (const q of queries) {
      try {
        const data = await getJson<{ jobs?: any[] }>(`https://remotefirstjobs.com/api/search-jobs?${q}`);
        for (const j of data.jobs ?? []) {
          if (out.has(j.id)) continue;
          const locs: string[] = j.locations ?? [];
          out.set(
            j.id,
            makeJob({
              source: 'remotefirstjobs',
              workMode: 'remote',
              sourceId: j.id,
              url: j.url,
              title: j.title,
              company: j.company_name ?? '',
              locationText: locs.length ? locs.join(', ') : 'Remote',
              countries: locs,
              salary: salaryText(j.salary_min, j.salary_max, 'USD', 'year'),
              descriptionHtml: j.description,
              postedAt: isoFromString(j.published_at, true),
            }),
          );
        }
      } catch (e) {
        console.warn(`  remotefirstjobs ${q}: ${(e as Error).message}`);
      }
      await sleep(1000);
    }
    return [...out.values()];
  },
};

// 4 Day Week: public v2 API (60 req/min). Terms: "link back to https://4dayweek.io".
export const fourdayweek: Source = {
  name: 'fourdayweek',
  label: '4 Day Week',
  homepage: 'https://4dayweek.io',
  commercialUse: 'allowed-with-credit',
  group: 'Remote job boards',
  async fetch(profile) {
    const out = new Map<string, Job>();
    const queries = [
      ...[1, 2, 3].map((p) => `page=${p}&limit=100&posted_after=60`),
      ...profile.searchTerms.slice(0, 6).map((t) => `q=${encodeURIComponent(t)}&limit=100&posted_after=60`),
    ];
    for (const q of queries) {
      try {
        const data = await getJson<{ data?: any[] }>(`https://4dayweek.io/api/v2/jobs?${q}`);
        for (const j of data.data ?? []) {
          if (out.has(j.id)) continue;
          const locs: any[] = j.locations ?? [];
          const arr: string = j.work_arrangement ?? '';
          const countries = [...new Set(locs.map((l) => l.country).filter(Boolean))] as string[];
          out.set(
            j.id,
            makeJob({
              source: 'fourdayweek',
              workMode: arr === 'remote' || arr === 'hybrid' || arr === 'onsite' ? arr : 'unknown',
              sourceId: j.id,
              url: j.url,
              title: j.title,
              company: j.company?.name ?? '',
              locationText: countries.join(', ') || (arr === 'remote' ? 'Remote' : ''),
              countries: arr === 'remote' && j.company?.hires_worldwide ? [] : countries,
              employmentType: [j.contract_type, j.schedule_type].filter(Boolean).join(', ') || null,
              salary: salaryText(
                j.salary_min ? Math.round(j.salary_min / 100) : null,
                j.salary_max ? Math.round(j.salary_max / 100) : null,
                j.salary_currency ?? 'USD',
                j.salary_period ?? 'year',
              ),
              descriptionText: j.description,
              postedAt: isoFromString(j.posted_at),
            }),
          );
        }
      } catch (e) {
        console.warn(`  fourdayweek ${q}: ${(e as Error).message}`);
      }
      await sleep(1200);
    }
    return [...out.values()];
  },
};
