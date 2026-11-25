// Job-search APIs that need a free key from the provider. Each reads its key from an env var or
// secrets/<name>-key.txt and returns [] silently until one is added (needsKey: true).
import { createHash } from 'node:crypto';
import { allowedCountries } from '../config.ts';
import { requestJson, sleep } from '../http.ts';
import type { Job, Profile } from '../types.ts';
import { guessWorkMode, isoFromString, makeJob, salaryText, type Source } from './common.ts';
import { readKey } from './feed.ts';

const lc = (p: Profile) => allowedCountries(p).map((c) => c.toLowerCase());
const hash = (s: string) => createHash('sha1').update(s).digest('hex').slice(0, 16);
const basic = (user: string, pass = '') => 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
const warn = (name: string, what: string, e: unknown) => console.warn(`  ${name} ${what}: ${(e as Error).message}`);

// ---------------------------------------------------------------------------------------------
// Adzuna (developer.adzuna.com). Key file: "app_id:app_key". Terms: free tier, attribution
// ("Jobs by Adzuna") required; commercial use needs their agreement.
const ADZUNA_COUNTRIES: Record<string, string> = {
  'united kingdom': 'gb', uk: 'gb', 'united states': 'us', usa: 'us', austria: 'at', australia: 'au',
  belgium: 'be', brazil: 'br', canada: 'ca', switzerland: 'ch', germany: 'de', spain: 'es', france: 'fr',
  india: 'in', italy: 'it', mexico: 'mx', netherlands: 'nl', 'new zealand': 'nz', poland: 'pl',
  singapore: 'sg', 'south africa': 'za',
};
export const adzuna: Source = {
  name: 'adzuna',
  label: 'Adzuna',
  homepage: 'https://www.adzuna.com',
  commercialUse: 'forbidden-without-paid-plan',
  group: 'Country job boards',
  needsKey: true,
  async fetch(profile) {
    const key = readKey('adzuna', 'ADZUNA_KEY');
    if (!key || !key.includes(':')) return [];
    const [appId, appKey] = key.split(':', 2).map((s) => s.trim());
    const codes = [...new Set(lc(profile).map((c) => ADZUNA_COUNTRIES[c]).filter(Boolean))].slice(0, 3);
    const out = new Map<string, Job>();
    for (const cc of codes) {
      for (const term of profile.searchTerms.slice(0, 6)) {
        try {
          const data = await requestJson<{ results?: any[] }>(
            `https://api.adzuna.com/v1/api/jobs/${cc}/search/1?app_id=${encodeURIComponent(appId)}&app_key=${encodeURIComponent(appKey)}` +
              `&what=${encodeURIComponent(term)}&results_per_page=50&max_days_old=30`,
          );
          for (const j of data.results ?? []) {
            const id = `${cc}-${j.id}`;
            if (out.has(id)) continue;
            const area: string[] = j.location?.area ?? [];
            const wm = guessWorkMode(`${j.title} ${j.location?.display_name ?? ''} ${j.description ?? ''}`);
            out.set(
              id,
              makeJob({
                source: 'adzuna',
                workMode: wm === 'unknown' ? 'onsite' : wm,
                sourceId: id,
                url: j.redirect_url,
                title: j.title,
                company: j.company?.display_name ?? '',
                locationText: j.location?.display_name ?? area.join(', '),
                countries: area[0] ? [area[0]] : [],
                employmentType: [j.contract_time, j.contract_type].filter(Boolean).join(', ') || null,
                salary: salaryText(j.salary_min, j.salary_max, null, 'year'),
                descriptionHtml: j.description,
                postedAt: isoFromString(j.created),
              }),
            );
          }
        } catch (e) {
          warn('adzuna', `${cc} "${term}"`, e);
        }
        await sleep(1000);
      }
    }
    return [...out.values()];
  },
};

// ---------------------------------------------------------------------------------------------
// Jooble (jooble.org/api/about). Key from the partner sign-up. Terms: partner API; link to Jooble.
export const jooble: Source = {
  name: 'jooble',
  label: 'Jooble',
  homepage: 'https://jooble.org',
  commercialUse: 'check-terms',
  group: 'Country job boards',
  needsKey: true,
  async fetch(profile) {
    const key = readKey('jooble', 'JOOBLE_KEY');
    if (!key) return [];
    const locations = [...allowedCountries(profile).slice(0, 3), ...(profile.preferences.workModes.includes('remote') ? ['Remote'] : [])];
    const out = new Map<string, Job>();
    for (const location of locations) {
      for (const term of profile.searchTerms.slice(0, 5)) {
        try {
          const data = await requestJson<{ jobs?: any[] }>(`https://jooble.org/api/${encodeURIComponent(key)}`, {
            body: location === 'Remote' ? { keywords: `${term} remote`, page: '1' } : { keywords: term, location, page: '1' },
          });
          for (const j of data.jobs ?? []) {
            const id = String(j.id ?? hash(j.link));
            if (out.has(id)) continue;
            const wm = guessWorkMode(`${j.title} ${j.location} ${j.type ?? ''} ${j.snippet ?? ''}`);
            out.set(
              id,
              makeJob({
                source: 'jooble',
                workMode: wm,
                sourceId: id,
                url: j.link,
                title: j.title,
                company: j.company ?? '',
                locationText: j.location ?? '',
                employmentType: j.type || null,
                salary: j.salary || null,
                descriptionHtml: j.snippet,
                postedAt: isoFromString(j.updated),
              }),
            );
          }
        } catch (e) {
          // The key is part of the URL: never print the URL.
          console.warn(`  jooble ${location} "${term}": ${(e as Error).message.replace(key, '***')}`);
        }
        await sleep(1000);
      }
    }
    return [...out.values()];
  },
};

// ---------------------------------------------------------------------------------------------
// Careerjet v4 (careerjet.com/partners/api). Key used as Basic-auth user. Requires the end user's IP
// and user agent: set CAREERJET_USER_IP (defaults to 127.0.0.1 for a local single-user agent).
const CAREERJET_LOCALES: Record<string, string> = {
  'united kingdom': 'en_GB', uk: 'en_GB', 'united states': 'en_US', usa: 'en_US', germany: 'de_DE',
  france: 'fr_FR', spain: 'es_ES', italy: 'it_IT', netherlands: 'nl_NL', poland: 'pl_PL', canada: 'en_CA',
  australia: 'en_AU', india: 'en_IN', ireland: 'en_IE', 'new zealand': 'en_NZ', singapore: 'en_SG',
  'south africa': 'en_ZA', austria: 'de_AT', switzerland: 'de_CH', belgium: 'fr_BE', ukraine: 'uk_UA',
  russia: 'ru_RU', turkey: 'tr_TR', brazil: 'pt_BR', mexico: 'es_MX', sweden: 'sv_SE', norway: 'no_NO',
  denmark: 'da_DK', finland: 'fi_FI', portugal: 'pt_PT', 'czech republic': 'cs_CZ', hungary: 'hu_HU',
  georgia: 'en_GB',
};
export const careerjet: Source = {
  name: 'careerjet',
  label: 'Careerjet',
  homepage: 'https://www.careerjet.com',
  commercialUse: 'check-terms',
  group: 'Country job boards',
  needsKey: true,
  async fetch(profile) {
    const key = readKey('careerjet', 'CAREERJET_KEY');
    if (!key) return [];
    const targets = allowedCountries(profile).slice(0, 3).map((c) => ({ country: c, locale: CAREERJET_LOCALES[c.toLowerCase()] ?? 'en_GB' }));
    const out = new Map<string, Job>();
    for (const t of targets) {
      for (const term of profile.searchTerms.slice(0, 5)) {
        try {
          const q = new URLSearchParams({
            locale_code: t.locale,
            keywords: term,
            location: t.country,
            sort: 'date',
            page_size: '50',
            user_ip: process.env.CAREERJET_USER_IP || '127.0.0.1',
            user_agent: 'job-agent/0.1 (personal job search tool)',
          });
          const data = await requestJson<{ type?: string; jobs?: any[] }>(`https://search.api.careerjet.net/v4/query?${q}`, {
            headers: { Authorization: basic(key) },
          });
          for (const j of data.jobs ?? []) {
            const id = hash(j.url);
            if (out.has(id)) continue;
            out.set(
              id,
              makeJob({
                source: 'careerjet',
                workMode: guessWorkMode(`${j.title} ${j.locations} ${j.description}`),
                sourceId: id,
                url: j.url,
                title: j.title,
                company: j.company ?? '',
                locationText: j.locations ?? '',
                salary: j.salary || null,
                descriptionHtml: j.description,
                postedAt: isoFromString(j.date),
              }),
            );
          }
        } catch (e) {
          warn('careerjet', `${t.country} "${term}"`, e);
        }
        await sleep(1000);
      }
    }
    return [...out.values()];
  },
};

// ---------------------------------------------------------------------------------------------
// Reed.co.uk Jobseeker API (reed.co.uk/developers/jobseeker). UK jobs. Key as Basic-auth user.
export const reed: Source = {
  name: 'reed',
  label: 'Reed.co.uk',
  homepage: 'https://www.reed.co.uk',
  commercialUse: 'check-terms',
  group: 'Country job boards',
  needsKey: true,
  async fetch(profile) {
    const key = readKey('reed', 'REED_KEY');
    if (!key) return [];
    const uk = lc(profile).some((c) => c === 'united kingdom' || c === 'uk');
    const remote = profile.preferences.workModes.includes('remote');
    if (!uk && !remote) return [];
    const out = new Map<string, Job>();
    for (const term of profile.searchTerms.slice(0, 8)) {
      try {
        const kw = uk ? term : `${term} remote`;
        const data = await requestJson<{ results?: any[] }>(
          `https://www.reed.co.uk/api/1.0/search?keywords=${encodeURIComponent(kw)}&resultsToTake=100`,
          { headers: { Authorization: basic(key) } },
        );
        for (const j of data.results ?? []) {
          const id = String(j.jobId);
          if (out.has(id)) continue;
          const wm = guessWorkMode(`${j.jobTitle} ${j.locationName} ${j.jobDescription ?? ''}`);
          if (!uk && wm !== 'remote') continue;
          const d = String(j.date ?? '').match(/^(\d\d)\/(\d\d)\/(\d{4})$/);
          out.set(
            id,
            makeJob({
              source: 'reed',
              workMode: wm === 'unknown' ? 'onsite' : wm,
              sourceId: id,
              url: j.jobUrl,
              title: j.jobTitle,
              company: j.employerName ?? '',
              locationText: `${j.locationName ?? ''}, United Kingdom`,
              countries: ['United Kingdom'],
              salary: salaryText(j.minimumSalary, j.maximumSalary, j.currency ?? 'GBP', 'year'),
              descriptionHtml: j.jobDescription,
              postedAt: d ? `${d[3]}-${d[2]}-${d[1]}T00:00:00.000Z` : null,
            }),
          );
        }
      } catch (e) {
        warn('reed', `"${term}"`, e);
      }
      await sleep(800);
    }
    return [...out.values()];
  },
};

// ---------------------------------------------------------------------------------------------
// USAJOBS (developer.usajobs.gov): US federal jobs, public domain data. Key file: "email:key"
// (the e-mail registered with the key is sent as User-Agent, as the API requires).
export const usajobs: Source = {
  name: 'usajobs',
  label: 'USAJOBS',
  homepage: 'https://www.usajobs.gov',
  commercialUse: 'allowed-with-credit',
  group: 'Country job boards',
  needsKey: true,
  async fetch(profile) {
    const raw = readKey('usajobs', 'USAJOBS_KEY');
    if (!raw || !raw.includes(':')) return [];
    if (!lc(profile).some((c) => c === 'united states' || c === 'usa')) return [];
    const i = raw.indexOf(':');
    const email = raw.slice(0, i).trim();
    const key = raw.slice(i + 1).trim();
    const out = new Map<string, Job>();
    for (const term of profile.searchTerms.slice(0, 8)) {
      try {
        const data = await requestJson<any>(
          `https://data.usajobs.gov/api/search?Keyword=${encodeURIComponent(term)}&ResultsPerPage=100&DatePosted=30`,
          { headers: { 'User-Agent': email, 'Authorization-Key': key} },
        );
        for (const it of data.SearchResult?.SearchResultItems ?? []) {
          const m = it.MatchedObjectDescriptor ?? {};
          const id = String(it.MatchedObjectId ?? m.PositionID);
          if (out.has(id)) continue;
          const d = m.UserArea?.Details ?? {};
          const pay = m.PositionRemuneration?.[0] ?? {};
          out.set(
            id,
            makeJob({
              source: 'usajobs',
              workMode: d.RemoteIndicator ? 'remote' : d.TeleworkEligible ? 'hybrid' : 'onsite',
              sourceId: id,
              url: m.PositionURI,
              applyUrl: m.ApplyURI?.[0] ?? null,
              title: m.PositionTitle,
              company: [m.OrganizationName, m.DepartmentName].filter(Boolean).join(', '),
              locationText: m.PositionLocationDisplay ?? '',
              countries: ['United States'],
              employmentType: (m.PositionSchedule ?? []).map((s: any) => s.Name).join(', ') || null,
              salary: salaryText(Number(pay.MinimumRange) || null, Number(pay.MaximumRange) || null, 'USD', pay.Description ?? null),
              descriptionText: [d.JobSummary, m.QualificationSummary, d.MajorDuties?.join?.('\n')].filter(Boolean).join('\n\n'),
              postedAt: isoFromString(m.PublicationStartDate),
            }),
          );
        }
      } catch (e) {
        warn('usajobs', `"${term}"`, e);
      }
      await sleep(800);
    }
    return [...out.values()];
  },
};

// ---------------------------------------------------------------------------------------------
// Findwork.dev (findwork.dev/developers): tech jobs aggregator. Header "Authorization: Token <key>".
export const findwork: Source = {
  name: 'findwork',
  label: 'Findwork',
  homepage: 'https://findwork.dev',
  commercialUse: 'check-terms',
  group: 'Tech job boards',
  needsKey: true,
  async fetch(profile) {
    const key = readKey('findwork', 'FINDWORK_KEY');
    if (!key) return [];
    const out = new Map<string, Job>();
    for (const term of profile.searchTerms.slice(0, 8)) {
      try {
        const data = await requestJson<{ results?: any[] }>(
          `https://findwork.dev/api/jobs/?search=${encodeURIComponent(term)}&sort_by=date`,
          { headers: { Authorization: `Token ${key}` } },
        );
        for (const j of data.results ?? []) {
          const id = String(j.id);
          if (out.has(id)) continue;
          out.set(
            id,
            makeJob({
              source: 'findwork',
              workMode: j.remote ? 'remote' : guessWorkMode(j.location ?? ''),
              sourceId: id,
              url: j.url,
              title: j.role,
              company: j.company_name ?? '',
              locationText: j.location ?? (j.remote ? 'Remote' : ''),
              employmentType: j.employment_type ?? null,
              descriptionHtml: j.text,
              postedAt: isoFromString(j.date_posted),
            }),
          );
        }
      } catch (e) {
        warn('findwork', `"${term}"`, e);
      }
      await sleep(1000);
    }
    return [...out.values()];
  },
};

// ---------------------------------------------------------------------------------------------
// ReliefWeb (apidoc.reliefweb.int): humanitarian / NGO / UN jobs worldwide. Since 2025 the API only
// accepts an approved "appname" (request one from ReliefWeb); put it in secrets/reliefweb-key.txt.
// Terms: content belongs to the posting organisations; credit ReliefWeb and link to the job.
export const reliefweb: Source = {
  name: 'reliefweb',
  label: 'ReliefWeb Jobs',
  homepage: 'https://reliefweb.int/jobs',
  commercialUse: 'allowed-with-credit',
  group: 'Non-profit & research',
  needsKey: true,
  async fetch(profile) {
    const appname = readKey('reliefweb', 'RELIEFWEB_APPNAME');
    if (!appname) return [];
    const out = new Map<string, Job>();
    const queries: (string | null)[] = [null, ...profile.searchTerms.slice(0, 6)];
    for (const q of queries) {
      try {
        const data = await requestJson<{ data?: any[] }>(`https://api.reliefweb.int/v2/jobs?appname=${encodeURIComponent(appname)}`, {
          body: { limit: 100, preset: 'latest', profile: 'full', ...(q ? { query: { value: q } } : {}) },
        });
        for (const it of data.data ?? []) {
          const f = it.fields ?? {};
          const id = String(it.id);
          if (out.has(id)) continue;
          const countries: string[] = (f.country ?? []).map((c: any) => c.name);
          const cities: string[] = (f.city ?? []).map((c: any) => c.name);
          const text = `${f.title} ${cities.join(' ')} ${(f['body-html'] ?? f.body ?? '').slice(0, 3000)}`;
          const wm = guessWorkMode(text);
          out.set(
            id,
            makeJob({
              source: 'reliefweb',
              workMode: wm === 'unknown' ? 'onsite' : wm,
              sourceId: id,
              url: f.url_alias || f.url || `https://reliefweb.int/job/${id}`,
              title: f.title,
              company: (f.source ?? []).map((s: any) => s.name).join(', '),
              locationText: [...cities, ...countries].join(', '),
              countries,
              employmentType: (f.type ?? []).map((t: any) => t.name).join(', ') || null,
              descriptionHtml: [f['body-html'] ?? f.body, f['how_to_apply-html'] ?? f.how_to_apply].filter(Boolean).join('<br><br>'),
              postedAt: isoFromString(f.date?.created),
            }),
          );
        }
      } catch (e) {
        warn('reliefweb', q ? `"${q}"` : 'latest', e);
      }
      await sleep(1000);
    }
    return [...out.values()];
  },
};

// ---------------------------------------------------------------------------------------------
// hh.ru API (api.hh.ru/openapi): HeadHunter, the largest board in Russia and CIS, with areas for
// Georgia (28), Armenia (13), Azerbaijan (9), Kazakhstan (40), etc. Vacancy search now needs an
// application token (register an app at dev.hh.ru). Key file: the access token. HH_USER_AGENT env
// must be "AppName/1.0 (contact@email)" as hh.ru requires.
const HH_AREAS: Record<string, string> = {
  georgia: '28', armenia: '13', azerbaijan: '9', kazakhstan: '40', uzbekistan: '97', kyrgyzstan: '48',
  belarus: '16', russia: '113',
};
export const headhunter: Source = {
  name: 'headhunter',
  label: 'hh.ru (HeadHunter)',
  homepage: 'https://hh.ru',
  commercialUse: 'check-terms',
  group: 'Country job boards',
  needsKey: true,
  async fetch(profile) {
    const token = readKey('headhunter', 'HH_TOKEN');
    const ua = process.env.HH_USER_AGENT;
    if (!token || !ua) return [];
    const areas = [...new Set(lc(profile).map((c) => HH_AREAS[c]).filter(Boolean))];
    const remote = profile.preferences.workModes.includes('remote');
    const queries = [
      ...areas.flatMap((a) => [`area=${a}`, ...profile.searchTerms.slice(0, 4).map((t) => `area=${a}&text=${encodeURIComponent(t)}`)]),
      ...(remote ? profile.searchTerms.slice(0, 4).map((t) => `schedule=remote&text=${encodeURIComponent(t)}`) : []),
    ];
    const out = new Map<string, Job>();
    for (const q of queries) {
      try {
        const data = await requestJson<{ items?: any[] }>(`https://api.hh.ru/vacancies?${q}&per_page=100&period=30`, {
          headers: { Authorization: `Bearer ${token}`, 'HH-User-Agent': ua },
        });
        for (const v of data.items ?? []) {
          const id = String(v.id);
          if (out.has(id)) continue;
          const sched: string = v.schedule?.id ?? '';
          const formats: string[] = (v.work_format ?? []).map((w: any) => w.id);
          const workMode =
            sched === 'remote' || formats.includes('REMOTE') ? 'remote' : formats.includes('HYBRID') ? 'hybrid' : 'onsite';
          out.set(
            id,
            makeJob({
              source: 'headhunter',
              workMode,
              sourceId: id,
              url: v.alternate_url,
              applyUrl: v.apply_alternate_url ?? null,
              title: v.name,
              company: v.employer?.name ?? '',
              locationText: v.area?.name ?? '',
              employmentType: v.employment?.name ?? null,
              salary: salaryText(v.salary?.from, v.salary?.to, v.salary?.currency, 'month'),
              descriptionHtml: [v.snippet?.responsibility, v.snippet?.requirement].filter(Boolean).join('<br>'),
              postedAt: isoFromString(v.published_at),
            }),
          );
        }
      } catch (e) {
        warn('headhunter', q, e);
      }
      await sleep(600);
    }
    return [...out.values()];
  },
};

export const KEYED_SOURCES: Source[] = [adzuna, jooble, careerjet, reed, usajobs, findwork, reliefweb, headhunter];
