import { allowedCountries } from '../config.ts';
import { getText, sleep } from '../http.ts';
import type { Job } from '../types.ts';
import { decodeEntities, hasWord, htmlToText } from '../text.ts';
import { guessWorkMode, makeJob, titleWanted, type Source } from './common.ts';

// jobs.ge: Georgia's largest job board. Many ads ask candidates to e-mail a CV, so these jobs
// often become ready-made Gmail drafts. The full text is on the Georgian page.
const BASE = 'https://jobs.ge';
const MAX_DETAILS = 80; // job pages opened per run

const MONTHS: Record<string, number> = {
  january: 0, february: 1, march: 2, april: 3, may: 4, june: 5, july: 6, august: 7,
  september: 8, october: 9, november: 10, december: 11,
};
function dateFrom(s: string): string | null {
  const m = s.trim().toLowerCase().match(/^(\d{1,2})\s+([a-z]+)/);
  if (!m || MONTHS[m[2]] === undefined) return null;
  const now = new Date();
  const d = new Date(Date.UTC(now.getUTCFullYear(), MONTHS[m[2]], Number(m[1])));
  if (d.getTime() > now.getTime() + 86_400_000) d.setUTCFullYear(d.getUTCFullYear() - 1);
  return d.toISOString();
}

interface Row { id: string; title: string; company: string; published: string | null }

function parseList(html: string): Row[] {
  const rows: Row[] = [];
  for (const tr of html.split('<tr>').slice(1)) {
    const link = tr.match(/href="\/en\/\?view=jobs&id=(\d+)"[^>]*>([^<]+)<\/a>/);
    if (!link) continue;
    const company = tr.match(/view=client&client=[^"]*"\s*>\s*([^<]+?)\s*<\/a>/);
    const dates = [...tr.matchAll(/<td[^>]*>\s*(\d{1,2} [A-Za-z]+)\s*<\/td>/g)].map((m) => m[1]);
    rows.push({
      id: link[1],
      title: decodeEntities(link[2].trim()),
      company: company ? decodeEntities(company[1]) : '',
      published: dates[0] ? dateFrom(dates[0]) : null,
    });
  }
  return rows;
}

export const jobsge: Source = {
  name: 'jobsge',
  label: 'jobs.ge',
  homepage: BASE,
  commercialUse: 'check-terms',
  group: 'Country job boards',
  async fetch(profile) {
    if (!allowedCountries(profile).some((c) => c.toLowerCase() === 'georgia')) return [];

    // 1. Search the list (English titles) for each search word, plus the newest ads.
    const seen = new Map<string, Row>();
    const lists = [
      ...profile.searchTerms.slice(0, 12).map((t) => `${BASE}/en/?page=1&q=${encodeURIComponent(t)}&cid=0&lid=0&jid=0&for_scroll=yes`),
      `${BASE}/en/?page=1&q=&cid=0&lid=0&jid=0&for_scroll=yes`,
      `${BASE}/en/?page=2&q=&cid=0&lid=0&jid=0&for_scroll=yes`,
    ];
    for (const url of lists) {
      try {
        for (const r of parseList((await getText(url)).text)) if (!seen.has(r.id)) seen.set(r.id, r);
      } catch (e) {
        console.warn(`  jobs.ge list: ${(e as Error).message}`);
      }
      await sleep(400);
    }

    // 2. Open only promising ads (title matches the profile), newest first.
    const words = [...profile.targetRoles, ...profile.searchTerms, ...profile.skills];
    const promising = [...seen.values()]
      .filter((r) => titleWanted(r.title, profile) && words.some((w) => hasWord(r.title, w)))
      .slice(0, MAX_DETAILS);

    const out: Job[] = [];
    for (const r of promising) {
      try {
        const html = (await getText(`${BASE}/ge/?view=jobs&id=${r.id}`)).text;
        const body = html.match(/<td style="padding-top:30px; padding-bottom:40px;">([\s\S]*?)<\/td>\s*<\/tr>\s*<\/table>/);
        const text = htmlToText(body ? body[1] : '');
        out.push(
          makeJob({
            source: 'jobsge',
            workMode: guessWorkMode(`${r.title} ${text.slice(0, 3000)}`) === 'remote' ? 'remote' : 'onsite',
            sourceId: r.id,
            url: `${BASE}/en/?view=jobs&id=${r.id}`,
            title: r.title,
            company: r.company,
            locationText: 'Georgia',
            countries: ['Georgia'],
            descriptionText: text,
            postedAt: r.published,
          }),
        );
      } catch (e) {
        console.warn(`  jobs.ge ${r.id}: ${(e as Error).message}`);
      }
      await sleep(400);
    }
    return out;
  },
};
