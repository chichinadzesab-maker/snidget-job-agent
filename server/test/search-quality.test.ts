import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { makeJob } from '../../src/sources/common.ts';
import { prefilter } from '../../src/pipeline/prefilter.ts';
import { titleKeywords } from '../../src/pipeline/keywords.ts';
import { upsertJobs } from '../src/repo.ts';
import { claimRuns, prepareRun } from '../src/worker.ts';
import { fillProfile, memStorage, mockBatchBackend, newUser, startLocalPg, testConfig, type LocalPg } from './helpers.ts';

let pg: LocalPg;
before(async () => { pg = await startLocalPg(); });
after(async () => { await pg.close(); });

const ROLES = ['mathematics related and ai engineering', 'mathematician'];
const profile: any = {
  location: { country: 'Georgia', utcOffset: 0 }, languages: [], skills: [], summary: '', targetRoles: ROLES, searchTerms: ROLES,
  preferences: { workModes: ['remote', 'hybrid', 'onsite'], countries: [], employmentTypes: [], notes: '', avoidInTitle: [] },
};
const settings: any = { bold: false, limits: { minScore: 60, maxJobAgeDays: 45, maxCandidatesPerRun: 1000, maxPerCompany: 1000 } };
const posted = new Date(Date.now() - 3 * 86_400_000).toISOString();
const job = (i: number, title: string, workMode: any, locationText: string, countries: string[] = []) =>
  makeJob({ source: 'sq', sourceId: String(i), workMode, url: `https://example.com/${i}`, title, company: `Co ${i}`, locationText, countries, descriptionText: 'A job.', postedAt: posted });

test('long free-text roles are split into keywords and close titles', () => {
  const kw = titleKeywords({ ...profile });
  for (const w of ['mathematics', 'ai engineering', 'machine learning', 'data scientist', 'mathematician', 'quantitative']) assert.ok(kw.phrases.includes(w), w);
  assert.ok(!kw.phrases.includes('related') && !kw.phrases.includes('and'), 'filler words are dropped');
  // generic words alone never become keywords
  const generic = titleKeywords({ ...profile, targetRoles: ['software engineer'], searchTerms: ['software engineer'] });
  assert.ok(!generic.phrases.includes('engineer') && !generic.phrases.includes('software'));
});

test('a Georgia user with free-text roles gets candidates; not everything matches', () => {
  const titles = ['Machine Learning Engineer', 'Senior AI Engineer', 'Data Scientist', 'Applied Mathematics Researcher', 'Quantitative Analyst', 'ML Engineer, Ranking'];
  const jobs = [
    ...titles.map((t, i) => job(i, t, 'remote', 'Worldwide')),
    ...titles.map((t, i) => job(100 + i, t, 'remote', 'Remote')), // no place: AI decides
    ...titles.map((t, i) => job(200 + i, t, 'remote', 'Remote - US', ['United States'])), // US only: not for Georgia
    ...titles.map((t, i) => job(300 + i, t, 'hybrid', 'Tbilisi, Georgia')),
    ...titles.map((t, i) => job(400 + i, t, 'onsite', 'Austin, TX, USA')),
    ...['Sales Manager', 'Customer Support Agent', 'Software Engineer', 'Accountant', 'Customer Engineer'].map((t, i) => job(500 + i, t, 'remote', 'Worldwide')),
  ];
  const r = prefilter(jobs, profile, settings);
  const got = [...r.top, ...r.deferred];
  assert.equal(got.length, 18, 'worldwide, no-place and Georgia jobs with matching titles');
  assert.ok(got.every((c) => !c.job.locationText.includes('US') && !c.job.locationText.includes('Austin')), 'US-only jobs stay out');
  assert.ok(got.every((c) => /Learning|AI|Scien|Math|Quant|ML/.test(c.job.title)), 'unrelated titles stay out');
});

test('worker: realistic job mix gives dozens of candidates, and an empty result explains itself', async () => {
  const uid = await newUser(pg, 'georgia@example.com');
  await fillProfile(pg, uid, ROLES, []);
  await pg.pool.query(`update public.profiles set country = 'Georgia' where id = $1`, [uid]);
  const titles = ['Machine Learning Engineer', 'AI Engineer', 'Data Scientist', 'Mathematician', 'Quantitative Researcher'];
  const jobs = Array.from({ length: 200 }, (_, i) => i % 2
    ? job(i, `${titles[i % 5]} ${i}`, 'remote', 'Anywhere in the World')
    : job(i, `Warehouse Associate ${i}`, 'onsite', 'Dallas, TX, USA'));
  await upsertJobs(pg.pool, jobs);
  const d = { pool: pg.pool, cfg: testConfig(), ai: mockBatchBackend().backend, sources: [], storage: memStorage() };
  await pg.pool.query(`insert into public.runs (user_id, status, trigger) values ($1, 'queued', 'manual')`, [uid]);
  const [run] = (await claimRuns(pg.pool, 10)).filter((r) => r.user_id === uid);
  const stats: any = await prepareRun(d, run);
  assert.ok(stats.candidates >= 50, `candidates: ${stats.candidates}`);

  // a user whose roles match nothing: stats say why (the UI shows it)
  const u2 = await newUser(pg, 'nomatch@example.com');
  await fillProfile(pg, u2, ['underwater welder'], []);
  await pg.pool.query(`update public.profiles set country = 'Georgia' where id = $1`, [u2]);
  await pg.pool.query(`insert into public.runs (user_id, status, trigger) values ($1, 'queued', 'manual')`, [u2]);
  const [run2] = (await claimRuns(pg.pool, 10)).filter((r) => r.user_id === u2);
  const s2: any = await prepareRun(d, run2);
  assert.equal(s2.candidates, 0);
  assert.ok(s2.why.title > 0 && s2.why.place > 0, JSON.stringify(s2.why));
  assert.equal(s2.why.title + s2.why.place + s2.why.workMode + s2.why.age, s2.filtered);
});
