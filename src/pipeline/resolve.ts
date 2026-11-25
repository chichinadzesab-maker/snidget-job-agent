import { getText } from '../http.ts';
import type { ApplyChannel, Job } from '../types.ts';
import { decodeEntities } from '../text.ts';

// Works out HOW a job can be applied to. Only runs for matched jobs, so it stays cheap.

const PUBLIC_FORM_HOSTS = [
  'greenhouse.io', 'lever.co', 'ashbyhq.com', 'workable.com', 'recruitee.com', 'teamtailor.com',
  'breezy.hr', 'smartrecruiters.com', 'personio.de', 'personio.com', 'bamboohr.com', 'pinpointhq.com',
  'homerun.co', 'jobvite.com', 'jazzhr.com', 'applytojob.com', 'gem.com', 'dover.com', 'rippling.com',
];
const ACCOUNT_HOSTS = [
  'linkedin.com', 'myworkdayjobs.com', 'workday.com', 'indeed.com', 'opentrain.ai', 'outlier.ai',
  'mercor.com', 'upwork.com', 'preply.com', 'wellfound.com', 'joinhandshake.com', 'taleo.net',
  'icims.com', 'successfactors.com', 'dataannotation.tech', 'alignerr.com', 'turing.com', 'toptal.com',
  'glassdoor.com', 'oraclecloud.com',
];
const AGGREGATOR_HOSTS = ['himalayas.app', 'remotive.com', 'remoteok.com', 'jobicy.com', 'arbeitnow.com'];

export function classifyUrl(url: string | null): ApplyChannel {
  if (!url) return 'unknown';
  let host: string;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return 'unknown'; }
  const is = (list: string[]) => list.some((h) => host === h || host.endsWith('.' + h));
  if (is(PUBLIC_FORM_HOSTS)) return 'public_form';
  if (is(ACCOUNT_HOSTS)) return 'account';
  return 'unknown';
}

export async function resolveApply(job: Job): Promise<{ channel: ApplyChannel; target: string | null }> {
  if (job.applyEmail) return { channel: 'email', target: job.applyEmail };
  const direct = classifyUrl(job.applyUrl);
  if (direct !== 'unknown') return { channel: direct, target: job.applyUrl };

  // Open the listing page and look for the employer's real apply link.
  const page = job.applyUrl ?? job.url;
  try {
    const { text, finalUrl } = await getText(page);
    const finalChannel = classifyUrl(finalUrl);
    if (finalChannel !== 'unknown') return { channel: finalChannel, target: finalUrl };

    const mailto = text.match(/mailto:([^"'?\s>]+@[^"'?\s>]+)/i);
    const hrefs = [...text.matchAll(/href=["']([^"']+)["']/gi)].map((m) => decodeEntities(m[1]));
    for (const h of hrefs) {
      const c = classifyUrl(h);
      if (c !== 'unknown') return { channel: c, target: h };
    }
    if (mailto && /apply|cv|resume/i.test(text.slice(Math.max(0, mailto.index! - 300), mailto.index!))) {
      return { channel: 'email', target: decodeURIComponent(mailto[1]).toLowerCase() };
    }
    const external = hrefs.find((h) => {
      try {
        const u = new URL(h, finalUrl);
        return /^https?:$/.test(u.protocol) && !AGGREGATOR_HOSTS.some((a) => u.hostname.endsWith(a)) && /apply|job|career/i.test(u.href);
      } catch { return false; }
    });
    return { channel: 'unknown', target: external ? new URL(external, finalUrl).href : page };
  } catch {
    return { channel: 'unknown', target: page };
  }
}
