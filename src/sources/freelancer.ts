// Freelancer.com: official public Projects API (no key needed for reading active projects).
// Terms: Freelancer API terms of use apply; link each project back to freelancer.com.
import { getJson, sleep } from '../http.ts';
import type { Job } from '../types.ts';
import { isoFromUnix, makeJob, type Source } from './common.ts';

export const freelancer: Source = {
  name: 'freelancer',
  label: 'Freelancer.com',
  homepage: 'https://www.freelancer.com',
  commercialUse: 'forbidden-without-paid-plan',
  group: 'Freelance & gigs',
  async fetch(profile) {
    const out = new Map<string, Job>();
    // The same project can come back under another id (client re-posts) or share a truncated URL: keep one.
    const seen = new Set<string>();
    for (const term of profile.searchTerms.slice(0, 10)) {
      try {
        const data = await getJson<{ result?: { projects?: any[] } }>(
          `https://www.freelancer.com/api/projects/0.1/projects/active/?query=${encodeURIComponent(term)}` +
            '&limit=50&full_description=true&job_details=true&sort_field=time_updated',
        );
        for (const p of data.result?.projects ?? []) {
          const id = String(p.id);
          if (out.has(id) || p.deleted || p.nonpublic) continue;
          // Keys only when the data is there (a missing owner/url must not make every project look the same).
          const title = String(p.title ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
          const keys = [p.owner_id && title ? `o|${p.owner_id}|${title}` : '', p.seo_url ? `u|${p.seo_url}` : ''].filter(Boolean);
          if (keys.some((k) => seen.has(k))) continue;
          keys.forEach((k) => seen.add(k));
          const cur = p.currency?.code ?? '';
          const b = p.budget ?? {};
          const range = b.minimum && b.maximum ? `${b.minimum}–${b.maximum}` : String(b.minimum ?? b.maximum ?? '');
          const country = p.local ? p.location?.country?.name : null;
          out.set(
            id,
            makeJob({
              source: 'freelancer',
              workMode: p.local ? 'onsite' : 'remote',
              sourceId: id,
              url: `https://www.freelancer.com/projects/${p.seo_url}`,
              title: p.title,
              company: 'Freelancer.com client',
              locationText: p.local ? p.location?.vicinity || country || '' : 'Remote',
              countries: country ? [country] : [],
              employmentType: `freelance (${p.type === 'hourly' ? 'hourly' : 'fixed price'})`,
              salary: range ? `${range} ${cur}${p.type === 'hourly' ? ' / hour' : ''}` : null,
              descriptionText: [p.description, (p.jobs ?? []).map((j: any) => j.name).join(', ')].filter(Boolean).join('\n\nSkills: '),
              postedAt: isoFromUnix(p.time_submitted ?? p.submitdate),
            }),
          );
        }
      } catch (e) {
        console.warn(`  freelancer "${term}": ${(e as Error).message}`);
      }
      await sleep(1000);
    }
    return [...out.values()];
  },
};
