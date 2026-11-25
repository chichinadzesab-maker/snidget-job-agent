import type { Source } from './common.ts';
import { remotive } from './remotive.ts';
import { remoteok } from './remoteok.ts';
import { himalayas } from './himalayas.ts';
import { jobicy } from './jobicy.ts';
import { arbeitnow } from './arbeitnow.ts';
import { workable } from './workable.ts';
import { jobsge } from './jobsge.ts';
import { companies } from './companies.ts';
// Job boards (feeds + public APIs)
import { FEED_SOURCES } from './rss.ts';
import { workingnomads, remotefirstjobs, fourdayweek } from './remoteboards.ts';
import { hnwhoishiring, hnjobs } from './hackernews.ts';
import { freelancer } from './freelancer.ts';
import { getonbrd } from './getonbrd.ts';
import { arbeitsagentur, jobtechse } from './govboards.ts';
import { devitjobsus, swissdevjobs, germantechjobs, devitjobsnl } from './devjobs.ts';
import { KEYED_SOURCES } from './keyed.ts';
import { hrge } from './hrge.ts';

// To add a job site: write one file exporting a Source, then list it here.
export const ALL_SOURCES: Source[] = [himalayas, workable, jobsge, companies, remotive, remoteok, jobicy, arbeitnow];

// Job boards: append-only.
ALL_SOURCES.push(
  ...FEED_SOURCES,
  workingnomads, remotefirstjobs, fourdayweek,
  hnwhoishiring, hnjobs,
  freelancer, getonbrd,
  arbeitsagentur, jobtechse,
  devitjobsus, swissdevjobs, germantechjobs, devitjobsnl,
  ...KEYED_SOURCES, // off until a key is added
  hrge,
);

export function sourceLabel(name: string): string {
  return ALL_SOURCES.find((s) => s.name === name)?.label ?? name;
}
