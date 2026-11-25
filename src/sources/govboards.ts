// Public employment-service job APIs: Germany (Bundesagentur für Arbeit) and Sweden (Arbetsförmedlingen).
// Both list jobs located in that country, so they are read only when the country is among the user's countries.
import { allowedCountries } from '../config.ts';
import { requestJson, sleep } from '../http.ts';
import type { Job, Profile } from '../types.ts';
import { guessWorkMode, isoFromString, makeJob, salaryText, type Source } from './common.ts';

const wants = (p: Profile, ...names: string[]) =>
  allowedCountries(p).some((c) => names.includes(c.toLowerCase()));

// Bundesagentur für Arbeit "Jobsuche" API (documented at jobsuche.api.bund.dev; public client key
// "jobboerse-jobsuche"). Public-sector open data; reuse terms not formally stated, so check before selling.
export const arbeitsagentur: Source = {
  name: 'arbeitsagentur',
  label: 'Arbeitsagentur Jobbörse',
  homepage: 'https://www.arbeitsagentur.de/jobsuche/',
  commercialUse: 'check-terms',
  group: 'Country job boards',
  async fetch(profile) {
    if (!wants(profile, 'germany', 'deutschland')) return [];
    const out = new Map<string, Job>();
    for (const term of profile.searchTerms.slice(0, 10)) {
      try {
        const data = await requestJson<{ ergebnisliste?: any[] }>(
          `https://rest.arbeitsagentur.de/jobboerse/jobsuche-service/pc/v6/jobs?was=${encodeURIComponent(term)}` +
            '&angebotsart=1&veroeffentlichtseit=30&size=100&page=1',
          { headers: { 'X-API-Key': 'jobboerse-jobsuche' } },
        );
        for (const j of data.ergebnisliste ?? []) {
          const ref: string = j.referenznummer ?? j.refnr;
          if (!ref || out.has(ref)) continue;
          const loc = j.stellenlokationen?.[0]?.adresse ?? j.arbeitsort ?? {};
          const place = [loc.ort, loc.region?.replace(/_/g, ' ').toLowerCase()].filter(Boolean).join(', ');
          const title: string = j.stellenangebotsTitel ?? j.titel ?? j.beruf ?? '';
          const wm = guessWorkMode(title);
          const homeOffice = j.homeofficemoeglich === true;
          out.set(
            ref,
            makeJob({
              source: 'arbeitsagentur',
              workMode: wm !== 'unknown' ? wm : homeOffice ? (Number(j.homeofficeprozent) >= 100 ? 'remote' : 'hybrid') : 'onsite',
              sourceId: ref,
              url: `https://www.arbeitsagentur.de/jobsuche/jobdetail/${encodeURIComponent(ref)}`,
              applyUrl: j.externeURL ?? j.externeUrl ?? null,
              title,
              company: j.firma ?? j.arbeitgeber ?? '',
              locationText: `${place}${place ? ', ' : ''}Germany`,
              countries: ['Germany'],
              employmentType: j.arbeitszeitVollzeit === false ? 'part-time' : j.arbeitszeitVollzeit ? 'full-time' : null,
              salary: salaryText(j.gehaltsspanneVon, j.gehaltsspanneBis, 'EUR', 'year'),
              descriptionText: [title, j.hauptberuf, (j.alleBerufe ?? []).join(', ')].filter(Boolean).join('\n'),
              postedAt: isoFromString(j.datumErsteVeroeffentlichung ?? j.aktuelleVeroeffentlichungsdatum),
            }),
          );
        }
      } catch (e) {
        console.warn(`  arbeitsagentur "${term}": ${(e as Error).message}`);
      }
      await sleep(800);
    }
    return [...out.values()];
  },
};

// JobTech / Arbetsförmedlingen JobSearch API (jobtechdev.se): open data, ads published under CC0.
export const jobtechse: Source = {
  name: 'jobtechse',
  label: 'Platsbanken (Arbetsförmedlingen)',
  homepage: 'https://arbetsformedlingen.se/platsbanken/',
  commercialUse: 'allowed-with-credit',
  group: 'Country job boards',
  async fetch(profile) {
    if (!wants(profile, 'sweden', 'sverige')) return [];
    const out = new Map<string, Job>();
    for (const term of profile.searchTerms.slice(0, 10)) {
      try {
        const data = await requestJson<{ hits?: any[] }>(
          `https://jobsearch.api.jobtechdev.se/search?q=${encodeURIComponent(term)}&limit=100`,
        );
        for (const j of data.hits ?? []) {
          if (out.has(j.id)) continue;
          const a = j.workplace_address ?? {};
          const text: string = j.description?.text ?? '';
          const remoteFlag = j.workplace_model?.label ?? '';
          const wm = guessWorkMode(`${remoteFlag} ${j.headline} ${text.slice(0, 1500)}`);
          out.set(
            j.id,
            makeJob({
              source: 'jobtechse',
              workMode: wm === 'unknown' ? 'onsite' : wm,
              sourceId: j.id,
              url: j.webpage_url ?? `https://arbetsformedlingen.se/platsbanken/annonser/${j.id}`,
              applyUrl: j.application_details?.url ?? null,
              title: j.headline,
              company: j.employer?.name ?? j.employer?.workplace ?? '',
              locationText: [a.city ?? a.municipality, a.region, a.country].filter(Boolean).join(', '),
              countries: ['Sweden'],
              employmentType: [j.employment_type?.label, j.working_hours_type?.label].filter(Boolean).join(', ') || null,
              salary: j.salary_description ?? null,
              descriptionText: text,
              postedAt: isoFromString(j.publication_date),
            }),
          );
        }
      } catch (e) {
        console.warn(`  jobtechse "${term}": ${(e as Error).message}`);
      }
      await sleep(500);
    }
    return [...out.values()];
  },
};
