import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { guessWorkMode, makeJob } from '../../src/sources/common.ts';
import { PLATFORMS } from '../../src/sources/companies.ts';
import { setMatches, stem, titleExpandedScore, titleKeywords, words } from '../../src/pipeline/keywords.ts';
import { hasWord } from '../../src/text.ts';
import { createPublic, titleCondition } from '../src/public.ts';
import { upsertJobs } from '../src/repo.ts';
import { startLocalPg, type LocalPg } from './helpers.ts';

// Regression list from docs/LANDING-AUDIT.md (25 "Send the scout" queries): titles a person would call a match, and the
// wrong titles the live site really returned before the fix. Checked twice: the SQL used by the landing page and the
// pipeline's own keyword score (prefilter.ts), which share src/pipeline/keywords.ts.
const CASES: Array<{ q: string; good: string[]; bad: string[] }> = [
  { q: 'nurse', good: ['Registered Nurse', 'Nurse Practitioner', 'Licensed Practical Nurse'], bad: ['Nursery Manager'] },
  { q: 'registered nurse', good: ['Registered Nurse - Float Pool', 'Registered Nurse (Surgical Post-Op Triage)'], bad: ['Nurse Registered Agent Manager'] },
  { q: 'software engineer', good: ['Software Engineer', 'Senior Software Engineer, Payments'], bad: ['Software Sales Engineer Manager'] },
  { q: 'data analyst', good: ['Data Analyst', 'Senior Data Analyst', 'Business Intelligence Analyst'], bad: ['Financial Manager for Analytics and Control'] },
  { q: 'product manager', good: ['Product Manager', 'Senior Product Manager, Growth', 'Product Marketing Manager'], bad: ['Manager, Moderation Product Support'] },
  { q: 'accountant', good: ['Senior Accountant', 'Staff Accountant', 'Accounting Manager'], bad: ['Workday Finance Specialist', 'Client Finance Manager', 'Strategic Finance'] },
  { q: 'teacher', good: ['3rd Grade Teacher', 'Lead Teacher'], bad: ['Teaching Hospital Billing Clerk'] },
  { q: 'electrician', good: ['Journeyman Electrician'], bad: ['Electrical Sales Rep'] },
  { q: 'truck driver', good: ['CDL Class A Truck Driver', 'Truck Drivers Needed'], bad: ['Driver Truck Wash Attendant Lead'] },
  { q: 'customer support', good: ['Customer Support Specialist', 'Customer Support Operations Lead'], bad: ['Support Customer Billing'] },
  { q: 'marketing manager', good: ['Marketing Manager', 'Senior Growth Marketing Manager', 'Head of Marketing'],
    bad: ['Area Manager – Neurovascular | Distributor Markets', 'Influencer Marketing Internship', 'Head of Growth', 'SEO Specialist'] },
  { q: 'UX designer', good: ['UX Designer', 'Senior Product Designer', 'UI/UX Designer'], bad: ['Hardware Engineer, PCB designer', 'Junior Designer', 'Graphic Designer'] },
  { q: 'sales representative', good: ['Sales Representative', 'Technical Sales Representative'], bad: ['Representative, Customer Care Sales Support Team Lead'] },
  { q: 'cashier', good: ['Seasonal Cashier'], bad: [] },
  { q: 'warehouse associate', good: ['Warehouse Associate', 'Outbound Warehouse Associate'], bad: ['Associate Director, Warehouse Systems Analytics'] },
  { q: 'mechanical engineer', good: ['Mechanical Engineer I', 'Senior Mechanical Engineer'], bad: ['Lead Design Engineer - Automotive ECU Mechanical Development'] },
  { q: 'pharmacist', good: ['Clinical Pharmacist'], bad: ['Pharmacy Technician'] },
  { q: 'HR generalist', good: ['HR Generalist', 'Senior HR Generalist'], bad: [] },
  { q: 'project manager', good: ['Project Manager', 'Assistant Project Manager'], bad: ['Manager, Special Projects Finance'] },
  { q: 'graphic designer', good: ['Graphic Designer', 'Senior Visual Designer', 'Brand Designer'], bad: ['Product Designer - India', 'Junior Designer', 'Hardware Engineer, PCB designer'] },
  { q: 'devops', good: ['DevOps Engineer', 'Site Reliability Engineer'], bad: [] },
  { q: 'barista', good: ['Barista'], bad: [] },
  { q: 'lawyer', good: ['Senior Lawyer - Venture Financings'], bad: [] },
  { q: 'receptionist', good: ['Front Desk Receptionist'], bad: [] },
  { q: 'nurse practitioner', good: ['Psychiatric Nurse Practitioner', 'Nurse Practitioner'], bad: ['Practitioner Support Nurse Liaison Office'] },
];

let pg: LocalPg;
const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
let seq = 0;
const job = (title: string, o: { company?: string; loc?: string; mode?: 'remote' | 'onsite' | 'hybrid'; days?: number; countries?: string[]; sourceId?: string } = {}) => {
  const n = ++seq;
  return makeJob({ source: 'greenhouse', sourceId: o.sourceId ?? `t-${n}`, workMode: o.mode ?? 'onsite', url: `https://example.com/${n}`, title,
    company: o.company ?? `Company ${n} Inc`, locationText: o.loc ?? 'Austin, TX', countries: o.countries ?? [], descriptionText: 'A job.', postedAt: day(o.days ?? 1) });
};
const allTitles = [...new Set(CASES.flatMap((c) => [...c.good, ...c.bad]))];

before(async () => {
  pg = await startLocalPg();
  await upsertJobs(pg.pool, allTitles.map((t) => job(t)));
});
after(async () => { await pg.close(); });

async function sqlTitles(q: string): Promise<string[]> {
  const params: unknown[] = [];
  const cond = titleCondition(q, params);
  if (!cond) return [];
  return (await pg.pool.query(`select title from public.jobs j where ${cond}`, params)).rows.map((r: any) => r.title);
}

test('audit regression: the 25 queries match the right titles and none of the wrong ones (landing SQL)', async () => {
  let good = 0, total = 0;
  for (const c of CASES) {
    const got = new Set(await sqlTitles(c.q));
    for (const t of c.good) { total++; if (got.has(t)) good++; else assert.fail(`"${c.q}" should match "${t}"`); }
    for (const t of c.bad) assert.ok(!got.has(t), `"${c.q}" must not match "${t}"`);
  }
  assert.equal(good, total);
});

test('audit regression: the pipeline keyword score agrees (prefilter)', () => {
  for (const c of CASES) {
    const kw = titleKeywords({ targetRoles: [c.q], searchTerms: [] } as any);
    for (const t of c.good) assert.ok(titleExpandedScore(t.toLowerCase(), kw, hasWord) > 0 || hasWord(t.toLowerCase(), c.q.toLowerCase()), `pipeline: "${c.q}" should keep "${t}"`);
    for (const t of c.bad) assert.equal(titleExpandedScore(t.toLowerCase(), kw, hasWord), 0, `pipeline: "${c.q}" must not keep "${t}"`);
  }
});

test('stem keeps job words whole; two-word roles keep their order; groups are specific', () => {
  assert.equal(stem('marketing'), 'marketing');
  assert.equal(stem('accounting'), 'accounting');
  assert.equal(stem('engineering'), 'engineer');
  assert.equal(stem('analysts'), 'analyst');
  const st = (s: string) => words(s).map(stem);
  assert.ok(setMatches(st('Senior Product Marketing Manager'), ['product', 'manager']));
  assert.ok(!setMatches(st('Manager, Moderation Product Support'), ['product', 'manager']));
  assert.ok(!setMatches(st('Product Support Team Lead Escalations Manager'), ['product', 'manager'])); // too far apart
  assert.ok(setMatches(st('Engineer for Applied AI Research'), ['ai', 'research', 'engineer'])); // 3+ words: any order
  const k = (q: string) => titleKeywords({ targetRoles: [q], searchTerms: [] } as any).phrases;
  assert.ok(!k('graphic designer').includes('designer') && !k('graphic designer').includes('ux'));
  assert.ok(!k('ux designer').includes('graphic designer'));
  assert.ok(k('designer').includes('designer'), 'a bare "designer" still finds designers');
  assert.ok(!k('accountant').includes('finance'));
  assert.ok(k('finance').includes('finance'), 'typed field words stay');
  assert.ok(!k('data analyst').includes('analytics'));
  assert.ok(k('analytics').includes('analytics'));
  for (const w of ['marketing', 'growth', 'seo']) assert.ok(!k('marketing manager').includes(w), w);
  assert.ok(k('marketing').includes('marketing'));
});

test('examples: best match first (the typed role is the main noun), then clean company names, then newest', async () => {
  const local = await startLocalPg();
  try {
    await upsertJobs(local.pool, [
      job('Nurse Practitioner', { company: 'Newest Clinic', days: 0.1 }),
      job('Nurse Educator Program Lead', { company: 'Mid Clinic', days: 0.2 }),
      job('Registered Nurse - Nights', { company: 'Older Hospital', days: 3 }),
      job('Licensed Practical Nurse', { company: 'Brightstarcaresb', days: 0.05, sourceId: 'bamboo-brightstarcaresb-7' }),
      job('Clinical Nurse', { company: 'Oldest Care Group', days: 5 }),
    ]);
    const h = createPublic(local.pool, { ratePerMin: 1000 });
    const r: any = await h('GET', '/api/public/try', new URL('http://x/api/public/try?q=nurse'), '1.1.1.1');
    const titles = r.body.examples.map((e: any) => e.title);
    // main-noun matches (RN, LPN, Clinical Nurse) beat "Nurse Practitioner"; the slug-named board goes after clean names
    assert.deepEqual(titles, ['Registered Nurse - Nights', 'Clinical Nurse', 'Licensed Practical Nurse']);
  } finally { await local.close(); }
});

test('place: "Anywhere" is the US + remote open to the US; Worldwide is everything; stale jobs are hidden', async () => {
  const local = await startLocalPg();
  const P: Array<[string, { loc: string; mode?: 'remote' | 'onsite'; countries?: string[]; days?: number; title?: string }, boolean]> = [
    ['us-city', { loc: 'Austin, TX' }, true],
    ['us-statename', { loc: 'Atlanta, Georgia' }, true],
    ['us-dublin-oh', { loc: 'Dublin, OH' }, true],
    ['us-country', { loc: 'Seattle', countries: ['US'] }, true],
    ['us-remote', { loc: 'Remote - US', mode: 'remote' }, true],
    ['world-remote', { loc: 'Anywhere in the World', mode: 'remote' }, true],
    ['big-city', { loc: 'San Francisco' }, true],
    ['in-chennai', { loc: 'Chennai, TN, India', countries: ['India'] }, false],
    ['in-code', { loc: 'Bangalore, KA, IN' }, false],
    ['ca-code', { loc: 'Toronto, ON, CA' }, false],
    ['ge', { loc: 'Tbilisi, Georgia' }, false],
    ['uk', { loc: 'London, United Kingdom', countries: ['United Kingdom'] }, false],
    ['ua', { loc: 'віддалено', mode: 'remote' }, false],
    ['latam', { loc: 'Remote - Americas', mode: 'remote', title: 'Project Manager (LATAM)' }, false],
    ['eu-remote', { loc: 'Anywhere in Europe', mode: 'remote' }, false],
    ['unknown-remote', { loc: 'Remote', mode: 'remote' }, false],
  ];
  try {
    await upsertJobs(local.pool, P.map(([name, o]) => job(o.title ?? 'Project Manager', { company: `Co ${name}`, ...o })));
    await upsertJobs(local.pool, [job('Project Manager', { company: 'Co stale', loc: 'Denver, CO' })]);
    await local.pool.query(`update public.jobs set last_seen = now() - interval '5 days' where company = 'Co stale'`);
    const h = createPublic(local.pool, { ratePerMin: 1000 });
    const ask = async (where: string) => ((await h('GET', '/api/public/try', new URL(`http://x/api/public/try?q=project%20manager&where=${encodeURIComponent(where)}`), '1.1.1.1')) as any).body;
    const us = await ask('');
    const want = P.filter((x) => x[2]).length;
    assert.equal(us.count, want, 'US default');
    assert.equal(us.where, 'United States');
    assert.equal((await ask('Anywhere')).count, want);
    assert.equal((await ask('Worldwide')).count, P.length, 'everything fresh, the stale one excluded');
    assert.equal((await ask('Remote')).count, 2, 'US remote + worldwide remote');
    assert.equal((await ask('TN')).count, 0, 'Chennai, TN, India is not Tennessee');
    assert.equal((await ask('Georgia')).count, 1, 'Atlanta, not Tbilisi');
    assert.equal((await ask('India')).count, 1); // "Bangalore, KA, IN" does not say India: not counted, but not counted as US either
  } finally { await local.close(); }
});

test('work mode: "4 days in clinic, 1 day remote" is hybrid', () => {
  assert.equal(guessWorkMode('Family Nurse Practitioner - 4 days in clinic, 1 day remote Seattle, WA'), 'hybrid');
  assert.equal(guessWorkMode('Remote Triage Nurse'), 'remote');
  assert.equal(guessWorkMode('Two days in the office, rest remote'), 'hybrid');
});

test('sources: BambooHR gets the real company name; Recruitee keeps "Remote in the USA"', async () => {
  const real = globalThis.fetch;
  const asked: string[] = [];
  const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = (async (u: any) => {
    const url = String(u); asked.push(url);
    if (url.endsWith('/careers/list')) return reply({ result: [{ id: '22', jobOpeningName: 'Weekend Caregiver', location: { city: 'Santa Barbara', state: 'California' }, atsLocation: {}, locationType: '0' }] });
    if (url.endsWith('/careers/company-info')) return url.includes('noname') ? new Response('nope', { status: 404 }) : reply({ result: { name: 'BrightStar Care of Santa Barbara' } });
    if (url.includes('recruitee.com')) return reply({ offers: [{ id: 1, title: 'Registered Nurse', remote: true, careers_url: 'https://x.recruitee.com/o/1',
      locations: [{ name: 'Remote in the USA', city: 'Austin', country: 'United States' }] }] });
    return new Response('?', { status: 404 });
  }) as any;
  try {
    const [b] = await PLATFORMS.bamboohr.fetch('brightstarcaresb');
    assert.equal(b.company, 'BrightStar Care of Santa Barbara');
    await PLATFORMS.bamboohr.fetch('brightstarcaresb');
    assert.equal(asked.filter((u) => u.includes('company-info')).length, 1, 'asked once per board');
    const [n] = await PLATFORMS.bamboohr.fetch('nonamecorp');
    assert.equal(n.company, 'Nonamecorp', 'falls back to the slug');
    const [r] = await PLATFORMS.recruitee.fetch('x');
    assert.equal(r.locationText, 'Remote in the USA, Austin, United States');
    assert.equal(r.workMode, 'remote');
  } finally { globalThis.fetch = real; }
});
