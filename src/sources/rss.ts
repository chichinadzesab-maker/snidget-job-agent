// Job boards that publish RSS / Atom feeds. One generic reader, one config per site; each site is
// its own Source so it can be toggled and counted separately.
import { getXml, sleep } from '../http.ts';
import { allowedCountries } from '../config.ts';
import type { Job, Profile } from '../types.ts';
import { htmlToText } from '../text.ts';
import { guessWorkMode, isoFromString, makeJob, type Source } from './common.ts';
import { idFromUrl, parseFeed, tag, type FeedItem } from './feed.ts';

type JobFields = Omit<Parameters<typeof makeJob>[0], 'source' | 'sourceId' | 'url'> & { url?: string; sourceId?: string };

interface FeedSite {
  name: string;
  label: string;
  homepage: string;
  group: string;
  commercialUse: Source['commercialUse'];
  /** Feed URLs to read (may use the profile's search terms). */
  urls: (profile: Profile) => string[];
  map: (it: FeedItem) => JobFields | null;
  /** Pause between feed requests of this site. */
  delayMs?: number;
  /** Skip the site for this profile (e.g. a country board when the user can't work there). */
  enabled?: (profile: Profile) => boolean;
}

/** True when the user can work in one of these countries. */
const inCountry = (...names: string[]) => (p: Profile) =>
  allowedCountries(p).some((c) => names.includes(c.toLowerCase()));

const terms = (p: Profile, n: number) => p.searchTerms.slice(0, n).map((t) => encodeURIComponent(t));

/** Remote / hybrid / on-site from text; falls back to `dflt` when nothing is said. */
function mode(text: string, dflt: Job['workMode'] = 'unknown'): Job['workMode'] {
  const m = guessWorkMode(text);
  if (m !== 'unknown') return m;
  if (/віддален|удален|дистанц/i.test(text)) return 'remote';
  return dflt;
}

/** "X is hiring ... / Title at Company" helpers. */
function splitAt(title: string): { title: string; company: string } {
  const m = title.match(/^(.*)\s+at\s+([^,]+?)(?:,\s*(.*))?$/);
  return m ? { title: m[1].trim(), company: m[2].trim() } : { title, company: '' };
}

/** Madgex job boards (Science Careers, Chronicle, ...): "Employer: Title", description = salary, snippet, location. */
function madgex(name: string, label: string, base: string, group: string, enabled?: FeedSite['enabled']): FeedSite {
  return {
    enabled,
    name,
    label,
    homepage: base.replace(/\/jobsrss\/$/, '/'),
    group,
    commercialUse: 'check-terms',
    urls: (p) => [base, ...terms(p, 6).map((t) => `${base}?keywords=${t}`)],
    delayMs: 800,
    map(it) {
      const i = it.title.indexOf(': ');
      const company = i > 0 ? it.title.slice(0, i) : '';
      const title = i > 0 ? it.title.slice(i + 2) : it.title;
      const lines = htmlToText(it.html).split('\n').map((l) => l.trim()).filter(Boolean);
      const location = lines.length > 1 ? lines[lines.length - 1].replace(/\.\.\.$/, '') : '';
      const salary = lines[0]?.endsWith(':') ? lines[0].slice(0, -1).trim() : null;
      return {
        title,
        company,
        url: it.link,
        sourceId: (it.link.match(/\/(?:job|listing)\/(\d+)/) ?? [])[1],
        locationText: location,
        salary: salary && !/^competitive|^see |^not specified/i.test(salary) ? salary : null,
        // These boards list mostly campus / office jobs; the text says so when a job is remote.
        workMode: mode(`${title} ${location} ${lines.slice(1, -1).join(' ')}`, 'onsite'),
        descriptionText: lines.join('\n'),
        postedAt: isoFromString(it.date),
      };
    },
  };
}

/** MathJobs.org and AcademicJobsOnline.org (same platform, RSS 1.0 with ads:* tags). */
function ams(name: string, label: string, homepage: string, url: string): FeedSite {
  return {
    name,
    label,
    homepage,
    group: 'Non-profit & research',
    commercialUse: 'check-terms',
    urls: () => [url],
    map(it) {
      const city = tag(it.raw, 'ads:City') ?? '';
      const country = tag(it.raw, 'ads:Country') ?? '';
      const loc = [city, tag(it.raw, 'ads:State'), country].filter(Boolean).join(', ');
      return {
        title: it.title,
        company: tag(it.raw, 'dc:creator') ?? '',
        url: it.link.replace(/\?rss$/, ''),
        sourceId: tag(it.raw, 'ads:ID') ?? undefined,
        locationText: loc,
        countries: country ? [country] : [],
        workMode: mode(`${it.title} ${loc}`, 'onsite'),
        descriptionText: htmlToText(it.html),
        postedAt: isoFromString(it.date),
      };
    },
  };
}

/** Jobindex.dk family (Denmark): public RSS of search results. Title "Role, Company". */
function jobindexSite(name: string, label: string, base: string): FeedSite {
  return {
    name,
    label,
    homepage: base,
    group: 'Country job boards',
    commercialUse: 'check-terms',
    enabled: inCountry('denmark', 'danmark'),
    urls: (p) => [`${base}/jobsoegning.rss`, ...terms(p, 6).map((t) => `${base}/jobsoegning.rss?q=${t}`)],
    delayMs: 800,
    map(it) {
      const k = it.title.lastIndexOf(', ');
      const text = htmlToText(it.html);
      return {
        title: k > 0 ? it.title.slice(0, k) : it.title,
        company: k > 0 ? it.title.slice(k + 2) : '',
        sourceId: (it.guid.match(/(\d+)\/?$/) ?? [])[1],
        locationText: 'Denmark',
        countries: ['Denmark'],
        workMode: mode(`${it.title} ${text.slice(0, 1500)}`, 'onsite'),
        descriptionText: [text, it.categories.join(', ')].filter(Boolean).join('\n'),
        postedAt: isoFromString(it.date),
      };
    },
  };
}

const SITES: FeedSite[] = [
  // ---------- Remote job boards ----------
  {
    // RSS offered publicly per category; listing must link back to WWR.
    name: 'weworkremotely',
    label: 'We Work Remotely',
    homepage: 'https://weworkremotely.com',
    group: 'Remote job boards',
    commercialUse: 'check-terms',
    urls: () => [
      'https://weworkremotely.com/remote-jobs.rss',
      'https://weworkremotely.com/categories/remote-programming-jobs.rss',
      'https://weworkremotely.com/categories/all-other-remote-jobs.rss',
      'https://weworkremotely.com/categories/remote-customer-support-jobs.rss',
      'https://weworkremotely.com/categories/remote-design-jobs.rss',
    ],
    delayMs: 1000,
    map(it) {
      const i = it.title.indexOf(': ');
      const region = tag(it.raw, 'region') ?? '';
      const country = tag(it.raw, 'country') ?? '';
      return {
        title: i > 0 ? it.title.slice(i + 2) : it.title,
        company: i > 0 ? it.title.slice(0, i) : '',
        workMode: 'remote',
        locationText: [region, country].filter(Boolean).join(', ') || 'Remote',
        countries: country ? country.split(/,\s*/) : [],
        employmentType: tag(it.raw, 'type'),
        descriptionHtml: it.html,
        postedAt: isoFromString(it.date),
      };
    },
  },
  {
    // Public RSS feed; terms: credit and link back.
    name: 'nodesk',
    label: 'NoDesk',
    homepage: 'https://nodesk.co',
    group: 'Remote job boards',
    commercialUse: 'check-terms',
    urls: () => ['https://nodesk.co/remote-jobs/index.xml'],
    map: (it) => ({ ...splitAt(it.title), workMode: 'remote', locationText: 'Remote', descriptionHtml: it.html, postedAt: isoFromString(it.date) }),
  },
  {
    // Public RSS feed of remote jobs open worldwide; no explicit terms page.
    name: 'realworkfromanywhere',
    label: 'Real Work From Anywhere',
    homepage: 'https://www.realworkfromanywhere.com',
    group: 'Remote job boards',
    commercialUse: 'check-terms',
    urls: () => ['https://www.realworkfromanywhere.com/rss.xml'],
    map(it) {
      const t = splitAt(it.title);
      return {
        title: t.title.replace(/\s*\(remote\)\s*$/i, ''),
        company: tag(it.raw, 'author') || t.company,
        workMode: 'remote',
        locationText: 'Worldwide',
        descriptionHtml: it.html,
        postedAt: isoFromString(it.date),
      };
    },
  },

  // ---------- Tech job boards ----------
  {
    // Python Software Foundation job board; public RSS.
    name: 'pythonorg',
    label: 'Python.org Jobs',
    homepage: 'https://www.python.org/jobs/',
    group: 'Tech job boards',
    commercialUse: 'check-terms',
    urls: () => ['https://www.python.org/jobs/feed/rss/'],
    map(it) {
      const k = it.title.lastIndexOf(', ');
      const text = htmlToText(it.html);
      const location = text.split('\n')[0] ?? '';
      return {
        title: k > 0 ? it.title.slice(0, k) : it.title,
        company: k > 0 ? it.title.slice(k + 2) : '',
        locationText: location,
        workMode: mode(location),
        descriptionText: text,
        postedAt: isoFromString(it.date), // the feed carries no date today (checked 2026-11); used if it ever does
      };
    },
  },
  {
    // Laravel job board; public RSS with job:* tags.
    name: 'larajobs',
    label: 'LaraJobs',
    homepage: 'https://larajobs.com',
    group: 'Tech job boards',
    commercialUse: 'check-terms',
    urls: () => ['https://larajobs.com/feed'],
    map(it) {
      const loc = tag(it.raw, 'job:location') ?? '';
      return {
        title: it.title,
        company: tag(it.raw, 'job:company') || tag(it.raw, 'dc:creator') || '',
        locationText: loc,
        workMode: mode(loc),
        employmentType: tag(it.raw, 'job:job_type'),
        salary: tag(it.raw, 'job:salary') || null,
        descriptionText: [loc, tag(it.raw, 'job:tags')].filter(Boolean).join('\n'),
        postedAt: isoFromString(it.date),
      };
    },
  },
  {
    // Dribbble design jobs; public RSS (title + company + place only).
    name: 'dribbble',
    label: 'Dribbble Jobs',
    homepage: 'https://dribbble.com/jobs',
    group: 'Tech job boards',
    commercialUse: 'check-terms',
    urls: () => ['https://dribbble.com/jobs.rss'],
    map(it) {
      const m = it.title.match(/^(.*?) is hiring for a position of (.*) in (.*)$/);
      const loc = m ? m[3] : '';
      return {
        title: m ? m[2] : it.title,
        company: m ? m[1] : tag(it.raw, 'dc:creator') ?? '',
        url: it.link.replace(/\?source=feed$/, ''),
        sourceId: (it.link.match(/jobs\/(\d+)/) ?? [])[1],
        locationText: loc,
        workMode: mode(loc),
        descriptionText: it.title,
        postedAt: isoFromString(it.date),
      };
    },
  },
  {
    name: 'elixirjobs',
    label: 'Elixir Jobs',
    homepage: 'https://elixirjobs.net',
    group: 'Tech job boards',
    commercialUse: 'check-terms',
    urls: () => ['https://elixirjobs.net/rss'],
    map(it) {
      const text = htmlToText(it.html);
      const place = (text.match(/Job place:\s*(\w+)/i) ?? [])[1] ?? '';
      return {
        title: it.title,
        company: '',
        workMode: mode(place),
        locationText: place,
        employmentType: (text.match(/Job type:\s*([^\n]+)/i) ?? [])[1] ?? null,
        descriptionText: text,
        postedAt: isoFromString(it.date),
      };
    },
  },
  {
    // Official WordPress.org jobs board; public RSS.
    name: 'wordpressjobs',
    label: 'WordPress Jobs',
    homepage: 'https://jobs.wordpress.net',
    group: 'Tech job boards',
    commercialUse: 'check-terms',
    urls: () => ['https://jobs.wordpress.net/feed/'],
    map(it) {
      const br = it.title.match(/^\[([^\]]+)\]\s*(.*)$/);
      return {
        title: br ? br[2] : it.title,
        company: br ? br[1] : '',
        url: it.link,
        sourceId: (it.guid.match(/p=(\d+)/) ?? [])[1],
        workMode: mode(`${it.title} ${htmlToText(it.html).slice(0, 1500)}`, 'remote'),
        descriptionHtml: it.html,
        postedAt: isoFromString(it.date),
      };
    },
  },
  {
    // Crypto / web3 jobs; public RSS (allowed in robots.txt).
    name: 'cryptojobslist',
    label: 'Crypto Jobs List',
    homepage: 'https://cryptojobslist.com',
    group: 'Tech job boards',
    commercialUse: 'check-terms',
    urls: () => ['https://cryptojobslist.com/rss'],
    map(it) {
      const loc = tag(it.raw, 'media:location') ?? '';
      const html = it.html.replace(/<img[^>]*>/g, '').replace(/<p>Tags:[\s\S]*?(?=<p>)/, '');
      return {
        title: it.title,
        company: tag(it.raw, 'dc:creator') ?? '',
        locationText: loc,
        workMode: mode(`${loc} ${it.link}`),
        descriptionHtml: html,
        postedAt: isoFromString(it.date),
      };
    },
  },
  {
    // Ukraine's main IT job board (many remote roles). Public RSS with search.
    name: 'djinni',
    label: 'Djinni',
    homepage: 'https://djinni.co',
    group: 'Tech job boards',
    commercialUse: 'check-terms',
    urls: (p) => ['https://djinni.co/jobs/rss/', ...terms(p, 4).map((t) => `https://djinni.co/jobs/rss/?all_keywords=${t}`)],
    delayMs: 1000,
    map(it) {
      const text = htmlToText(it.html);
      return {
        title: it.title,
        company: '',
        sourceId: (it.link.match(/jobs\/(\d+)/) ?? [])[1],
        workMode: mode(`${it.title} ${text.slice(0, 2000)}`),
        employmentType: it.categories.filter(Boolean).join(', ') || null,
        descriptionText: text,
        postedAt: isoFromString(it.date),
      };
    },
  },
  {
    // DOU.ua (Ukraine IT community) vacancies; public RSS with search. Title: "Role в Company, salary, city".
    name: 'dou',
    label: 'DOU.ua Jobs',
    homepage: 'https://jobs.dou.ua',
    group: 'Tech job boards',
    commercialUse: 'check-terms',
    urls: (p) => [
      'https://jobs.dou.ua/vacancies/feeds/',
      'https://jobs.dou.ua/vacancies/feeds/?remote',
      ...terms(p, 4).map((t) => `https://jobs.dou.ua/vacancies/feeds/?search=${t}`),
    ],
    delayMs: 1000,
    map(it) {
      const m = it.title.match(/^(.*?) в (.*?)(?:, (.*))?$/);
      const rest = m?.[3] ?? '';
      const parts = rest.split(', ').filter(Boolean);
      const salary = parts.find((x) => /\d/.test(x) && /[$€₴]|грн|usd/i.test(x)) ?? null;
      const loc = parts.filter((x) => x !== salary).join(', ');
      return {
        title: m ? m[1] : it.title,
        company: m ? m[2] : '',
        url: it.link.replace(/\?utm_source=jobsrss$/, ''),
        sourceId: (it.link.match(/vacancies\/(\d+)/) ?? [])[1],
        salary,
        locationText: loc,
        workMode: mode(`${loc} ${it.title}`),
        descriptionHtml: it.html,
        postedAt: isoFromString(it.date),
      };
    },
  },
  {
    // HasGeek's Indian tech job board; public Atom feed.
    name: 'hasjob',
    label: 'Hasjob',
    homepage: 'https://hasjob.co',
    group: 'Tech job boards',
    commercialUse: 'check-terms',
    urls: () => ['https://hasjob.co/feed'],
    map(it) {
      const loc = tag(it.raw, 'location') ?? '';
      const t = splitAt(it.title);
      return {
        title: t.title,
        company: t.company,
        locationText: loc,
        countries: /remote|anywhere/i.test(loc) ? [] : ['India'],
        workMode: mode(`${loc} ${it.title}`, 'onsite'),
        descriptionHtml: it.html,
        postedAt: isoFromString(it.date),
      };
    },
  },

  // ---------- Country job boards ----------
  jobindexSite('jobindex', 'Jobindex', 'https://www.jobindex.dk'),
  jobindexSite('itjobbank', 'IT-Jobbank', 'https://www.it-jobbank.dk'),
  {
    // Berlin Startup Jobs: English-language startup jobs in Berlin; public WordPress RSS per category.
    name: 'berlinstartupjobs',
    label: 'Berlin Startup Jobs',
    homepage: 'https://berlinstartupjobs.com',
    group: 'Country job boards',
    commercialUse: 'check-terms',
    urls: () => [
      'https://berlinstartupjobs.com/feed/',
      'https://berlinstartupjobs.com/engineering/feed/',
      'https://berlinstartupjobs.com/skill-areas/data-science/feed/',
    ],
    delayMs: 800,
    map(it) {
      const k = it.title.lastIndexOf(' // ');
      const text = htmlToText(it.html.replace(/<a[^>]*>Read more[\s\S]*?<\/a>/i, ''));
      return {
        title: k > 0 ? it.title.slice(0, k) : it.title,
        company: k > 0 ? it.title.slice(k + 4) : '',
        sourceId: (it.guid.match(/p=(\d+)/) ?? [])[1],
        locationText: 'Berlin, Germany',
        countries: ['Germany'],
        workMode: mode(`${it.title} ${text}`, 'onsite'),
        descriptionText: [text, it.categories.join(', ')].filter(Boolean).join('\n'),
        postedAt: isoFromString(it.date),
      };
    },
  },
  madgex('icaewjobs', 'ICAEW Jobs', 'https://jobs.icaew.com/jobsrss/', 'Country job boards', inCountry('united kingdom', 'uk')),
  madgex('pharmajournaljobs', 'Pharmaceutical Journal Jobs', 'https://jobs.pharmaceutical-journal.com/jobsrss/', 'Country job boards', inCountry('united kingdom', 'uk')),
  madgex('insidehousingjobs', 'Inside Housing Jobs', 'https://jobs.insidehousing.co.uk/jobsrss/', 'Country job boards', inCountry('united kingdom', 'uk')),

  // ---------- Non-profit & research ----------
  ams('mathjobs', 'MathJobs.org', 'https://www.mathjobs.org', 'https://www.mathjobs.org/jobs?joblst------rss'),
  ams('academicjobsonline', 'AcademicJobsOnline', 'https://academicjobsonline.org', 'https://academicjobsonline.org/ajo?joblist-0-0-0-----rss--'),
  madgex('sciencecareers', 'Science Careers', 'https://jobs.sciencecareers.org/jobsrss/', 'Non-profit & research'),
  madgex('chronicle', 'Chronicle Jobs', 'https://jobs.chronicle.com/jobsrss/', 'Non-profit & research'),
  madgex('insidehighered', 'Inside Higher Ed Careers', 'https://careers.insidehighered.com/jobsrss/', 'Non-profit & research'),
  madgex('amstat', 'ASA JobWeb (AmStat)', 'https://jobs.amstat.org/jobsrss/', 'Non-profit & research'),
  madgex('rscjobs', 'RSC Chemistry World Jobs', 'https://jobs.rsc.org/jobsrss/', 'Non-profit & research'),
  madgex('economistjobs', 'The Economist Jobs', 'https://jobs.economist.com/jobsrss/', 'Non-profit & research'),
  // jobs.ft.com redirects here: the Financial Times' executive / senior job board (UK + international).
  madgex('ftexecappointments', 'FT Executive Appointments', 'https://www.exec-appointments.com/jobsrss/', 'Country job boards'),
];

function feedSource(site: FeedSite): Source {
  return {
    name: site.name,
    label: site.label,
    homepage: site.homepage,
    commercialUse: site.commercialUse,
    group: site.group,
    async fetch(profile) {
      if (site.enabled && !site.enabled(profile)) return [];
      const out = new Map<string, Job>();
      const urls = site.urls(profile);
      for (const [i, url] of urls.entries()) {
        try {
          for (const it of parseFeed(await getXml(url))) {
            if (!it.title || !it.link) continue;
            const p = site.map(it);
            if (!p) continue;
            const link = p.url ?? it.link;
            const sourceId = p.sourceId || idFromUrl(it.guid || link);
            if (out.has(sourceId)) continue;
            out.set(sourceId, makeJob({ ...p, source: site.name, sourceId, url: link }));
          }
        } catch (e) {
          console.warn(`  ${site.name} ${url}: ${(e as Error).message}`);
        }
        if (i < urls.length - 1) await sleep(site.delayMs ?? 500);
      }
      return [...out.values()];
    },
  };
}

export const FEED_SOURCES: Source[] = SITES.map(feedSource);
