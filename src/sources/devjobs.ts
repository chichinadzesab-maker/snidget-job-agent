// DevITjobs network: per-country IT job boards that publish a public XML job feed for aggregators
// (job_feed.xml, Indeed-style). One Source per site. Jobs are mostly on-site/hybrid in that country,
// so a site is read only when its country is among the user's countries.
import { allowedCountries } from '../config.ts';
import { getXml } from '../http.ts';
import type { Job } from '../types.ts';
import { guessWorkMode, makeJob, type Source } from './common.ts';
import { tag } from './feed.ts';

function ddmmyyyy(s: string | null): string | null {
  const m = s?.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  return m ? new Date(Date.UTC(+m[3], +m[2] - 1, +m[1])).toISOString() : null;
}

function devjobsSite(name: string, label: string, homepage: string, country: string): Source {
  return {
    name,
    label,
    homepage,
    // Feed is published for job aggregators; listings must link back to the site.
    commercialUse: 'check-terms',
    group: 'Country job boards',
    async fetch(profile) {
      const inCountry = allowedCountries(profile).some((c) => c.toLowerCase() === country.toLowerCase());
      // Every job is stored with countries: [country], so outside that country even remote ones fail the
      // country rule: don't download the (up to ~50 MB) feed for nothing.
      if (!inCountry) return [];
      const xml = await getXml(`${homepage}/job_feed.xml`, 90_000);
      const out: Job[] = [];
      for (const block of xml.split(/<job\s/).slice(1)) {
        const title = tag(block, 'title') ?? tag(block, 'name') ?? '';
        const url = tag(block, 'url') ?? tag(block, 'link') ?? '';
        if (!title || !url) continue;
        const location = tag(block, 'location') ?? tag(block, 'city') ?? '';
        const desc = tag(block, 'description') ?? '';
        const wm = guessWorkMode(`${title} ${location} ${desc.slice(0, 600)}`);
        const workMode = wm === 'unknown' ? 'onsite' : wm;
        out.push(
          makeJob({
            source: name,
            workMode,
            sourceId: (tag(block, 'id') ?? url).replace(/-W\d+$/, ''),
            url,
            applyUrl: tag(block, 'apply_url'),
            title,
            company: tag(block, 'company') ?? '',
            locationText: [location, tag(block, 'country')].filter(Boolean).join(', '),
            countries: [country],
            employmentType: tag(block, 'jobtype'),
            salary: tag(block, 'salary') || null,
            descriptionHtml: desc,
            postedAt: ddmmyyyy(tag(block, 'pubdate')),
          }),
        );
      }
      return out;
    },
  };
}

export const devitjobsus = devjobsSite('devitjobsus', 'DevITjobs US', 'https://devitjobs.com', 'United States');
export const swissdevjobs = devjobsSite('swissdevjobs', 'SwissDevJobs', 'https://swissdevjobs.ch', 'Switzerland');
export const germantechjobs = devjobsSite('germantechjobs', 'GermanTechJobs', 'https://germantechjobs.de', 'Germany');
export const devitjobsnl = devjobsSite('devitjobsnl', 'DevITjobs NL', 'https://devitjobs.nl', 'Netherlands');
