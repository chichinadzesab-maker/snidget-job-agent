import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { makeJob } from '../../src/sources/common.ts';
import { createPublic, parseWhere, validateText } from '../src/public.ts';
import { createApp } from '../src/http.ts';
import { upsertJobs } from '../src/repo.ts';
import { startApi, startLocalPg, testConfig, type LocalPg } from './helpers.ts';

let pg: LocalPg;
const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
let seq = 0;
const job = (title: string, company: string, o: { loc?: string; mode?: 'remote' | 'onsite' | 'hybrid'; days?: number; countries?: string[]; desc?: string; source?: string } = {}) =>
  makeJob({ source: o.source ?? 'greenhouse', sourceId: String(++seq), workMode: o.mode ?? 'onsite', url: `https://boards.greenhouse.io/${company.replace(/\W/g, '')}/jobs/${seq}`,
    title, company, locationText: o.loc ?? 'New York, NY', countries: o.countries ?? ['United States'], descriptionText: o.desc ?? 'Analyze things.',
    postedAt: day(o.days ?? 1) });

before(async () => {
  pg = await startLocalPg();
  await upsertJobs(pg.pool, [
    job('Data Analyst', 'Acme', { mode: 'remote', loc: 'Remote - US' }),
    job('Senior Data Analyst', 'Beta', { loc: 'Austin, TX' }),
    job('Data Analyst II', 'Beta', { loc: 'Austin, TX' }), // same company: counted, shown once
    job('Business Intelligence Analyst', 'Gamma', { loc: 'London', countries: ['United Kingdom'] }),
    job('Analytics Engineer', 'Delta', { loc: 'Denver, CO' }),
    job('Data Analyst', 'OldCo', { days: 30 }), // outside the 7-day window
    job('Marketing Manager', 'Epsilon'),
    job('Nurse Practitioner', 'Zeta', { desc: '<p>Care for patients. ' + 'x'.repeat(2000) + '</p>', loc: 'Portland, OR' }),
    job('Air Conditioning Technician', 'Eta'), // "ai" must not match "Air"
    job('AI Engineer', 'Theta', { loc: 'Remote', mode: 'remote' }),
  ]);
});
after(async () => { await pg.close(); });

async function api(over = {}) {
  const cfg = testConfig();
  const a = await startApi(pg, cfg, over);
  return a;
}

test('counts only fresh matching jobs, expands titles, and labels the window', async () => {
  const a = await api();
  try {
    const r = await a.call('GET', '/api/public/try?q=data%20analyst');
    assert.equal(r.status, 200);
    // US by default: Data Analyst (Acme), Senior Data Analyst + Data Analyst II (Beta), Analytics Engineer (Delta); OldCo too old,
    // BI Analyst (Gamma) is in London
    assert.equal(r.json.count, 4);
    assert.equal(r.json.companies, 3);
    assert.equal(r.json.where, 'United States');
    assert.equal(r.json.windowDays, 7);
    assert.equal(r.json.windowLabel, 'last 7 days');
    assert.match(r.json.message, /last 7 days/);
    assert.equal(r.json.examples.length, 3);
    assert.equal(new Set(r.json.examples.map((e: any) => e.company)).size, 3); // one per company
    for (const e of r.json.examples) {
      assert.ok(e.url.startsWith('https://'));
      assert.ok(e.snippet.length <= 141);
      assert.deepEqual(Object.keys(e).sort(), ['company', 'location', 'postedAt', 'snippet', 'source', 'title', 'url', 'workMode']);
    }
  } finally { await a.close(); }
});

test('where: remote, a state (code or name), a country', async () => {
  const a = await api();
  try {
    assert.equal((await a.call('GET', '/api/public/try?q=data%20analyst&where=Remote')).json.count, 1);
    const world = await a.call('GET', '/api/public/try?q=data%20analyst&where=Worldwide');
    assert.equal(world.json.count, 5); // + London
    assert.equal(world.json.where, 'Worldwide');
    assert.equal((await a.call('GET', '/api/public/try?q=data%20analyst&where=United%20States')).json.count, 4);
    assert.equal((await a.call('GET', '/api/public/try?q=data%20analyst&where=TX')).json.count, 2);
    assert.equal((await a.call('GET', '/api/public/try?q=data%20analyst&where=Texas')).json.count, 2);
    const uk = await a.call('GET', '/api/public/try?q=data%20analyst&where=United%20Kingdom');
    assert.equal(uk.json.count, 1);
    assert.equal(uk.json.where, 'United Kingdom');
    // "OR" typed in capitals is Oregon; the word "or" in lowercase is not a state
    assert.equal((await a.call('GET', '/api/public/try?q=nurse&where=OR')).json.count, 1);
    assert.equal(parseWhere('or').kind, 'country');
  } finally { await a.close(); }
});

test('short keywords match whole words only ("ai" is not "Air")', async () => {
  const a = await api();
  try {
    const r = await a.call('GET', '/api/public/try?q=ai');
    assert.ok(r.json.examples.every((e: any) => !/air/i.test(e.title)));
    assert.ok(r.json.examples.some((e: any) => e.title === 'AI Engineer'));
  } finally { await a.close(); }
});

test('small and zero results are kind; empty query is fine', async () => {
  const a = await api();
  try {
    const small = await a.call('GET', '/api/public/try?q=nurse');
    assert.equal(small.json.count, 1);
    assert.match(small.json.message, /Only 1 so far in the last 7 days/);
    const none = await a.call('GET', '/api/public/try?q=astronaut');
    assert.equal(none.json.count, 0);
    assert.deepEqual(none.json.examples, []);
    assert.match(none.json.message, /last 7 days/);
    const empty = await a.call('GET', '/api/public/try');
    assert.equal(empty.status, 200);
    assert.equal(empty.json.count, 0);
    assert.match(empty.json.message, /Type a job title/);
    assert.equal((await a.call('GET', '/api/public/try?q=%20%20')).json.count, 0);
  } finally { await a.close(); }
});

test('no description in full, no private data, no auth needed', async () => {
  const a = await api();
  try {
    const r = await a.call('GET', '/api/public/try?q=nurse');
    const e = r.json.examples[0];
    assert.ok(e.snippet.length <= 141 && e.snippet.startsWith('Care for patients.'));
    assert.ok(!e.snippet.includes('<'));
    const text = r.text;
    for (const k of ['apply_email', 'user_id', 'email', 'dedupe', 'description', 'id"']) assert.ok(!text.includes(k), k);
    assert.equal(r.headers.get('cache-control'), 'public, max-age=60');
  } finally { await a.close(); }
});

test('validation: too long, control characters, odd types, wrong method, unknown path', async () => {
  const a = await api();
  try {
    assert.equal((await a.call('GET', '/api/public/try?q=' + 'a'.repeat(81))).status, 400);
    assert.equal((await a.call('GET', '/api/public/try?q=' + 'a'.repeat(80))).status, 200);
    assert.equal((await a.call('GET', '/api/public/try?q=data%00analyst')).status, 400);
    assert.equal((await a.call('GET', '/api/public/try?q=data%0Aanalyst')).status, 400);
    assert.equal((await a.call('GET', '/api/public/try?q=x&where=' + 'b'.repeat(81))).status, 400);
    assert.equal((await a.call('POST', '/api/public/try?q=x')).status, 405);
    assert.equal((await a.call('GET', '/api/public/nope')).status, 404);
    // regex / SQL metacharacters are harmless
    for (const q of ['(', '.*', "'; drop table jobs;--", '\\', '%', 'c++', '[a-', 'a|b)']) {
      const r = await a.call('GET', '/api/public/try?q=' + encodeURIComponent(q) + '&where=' + encodeURIComponent(q));
      assert.equal(r.status, 200, q);
    }
    assert.equal(validateText(5, 'x').ok, false);
  } finally { await a.close(); }
});

test('rate limit per IP (30/min), others unaffected; cache serves repeats without the database', async () => {
  let queries = 0;
  const pool = { query: (...args: any[]) => { queries++; return (pg.pool.query as any)(...args); } } as any;
  let t = 1_000_000;
  const h = createPublic(pool, { ratePerMin: 3, now: () => t });
  const u = (q: string) => new URL('http://x/api/public/try?q=' + q);
  assert.equal((await h('GET', '/api/public/try', u('nurse'), '1.1.1.1'))!.status, 200);
  const afterFirst = queries;
  assert.equal(afterFirst, 2); // count + examples
  assert.equal((await h('GET', '/api/public/try', u('nurse'), '1.1.1.1'))!.status, 200);
  assert.equal(queries, afterFirst); // cached
  assert.equal((await h('GET', '/api/public/try', u('nurse'), '1.1.1.1'))!.status, 200);
  const limited = (await h('GET', '/api/public/try', u('nurse'), '1.1.1.1'))!;
  assert.equal(limited.status, 429);
  assert.equal(limited.headers!['Retry-After'], '60');
  assert.equal((await h('GET', '/api/public/try', u('nurse'), '2.2.2.2'))!.status, 200);
  t += 61_000;
  assert.equal((await h('GET', '/api/public/try', u('nurse'), '1.1.1.1'))!.status, 200);
  assert.equal(queries, afterFirst); // still cached (5 min)
  t += 6 * 60_000;
  assert.equal((await h('GET', '/api/public/try', u('nurse'), '3.3.3.3'))!.status, 200);
  assert.equal(queries, afterFirst + 2); // expired, asked again
  assert.equal(await h('GET', '/health', u(''), '1.1.1.1'), null);
});

test('stats: real counts, cached', async () => {
  const a = await api();
  try {
    const r = await a.call('GET', '/api/public/stats');
    assert.equal(r.status, 200);
    assert.equal(r.json.jobsCheckedThisWeek, 10);
    assert.equal(r.json.jobsCheckedToday, 10);
    assert.equal(r.json.newThisWeek, 9); // OldCo was first seen this week but posted 30 days ago: not new
    assert.equal(r.json.jobSources, 1);
    assert.equal(r.json.companiesHiring, 9); // Acme Beta Gamma Delta OldCo Epsilon Zeta Eta Theta
    assert.ok(r.json.asOf);
    await pg.pool.query(`update public.jobs set last_seen = now() - interval '10 days' where title = 'Marketing Manager'`);
    const again = await a.call('GET', '/api/public/stats');
    assert.equal(again.json.jobsCheckedThisWeek, 10); // cached for 5 minutes
  } finally { await a.close(); }
  const fresh = await api();
  try { assert.equal((await fresh.call('GET', '/api/public/stats')).json.jobsCheckedThisWeek, 9); } finally { await fresh.close(); }
});

test('widget files and the noindex demo page are served without login', async () => {
  const a = await api();
  try {
    const js = await a.call('GET', '/app/ui/try-widget.js');
    assert.equal(js.status, 200);
    assert.ok(!/\son(click|submit|load)=/.test(js.text) && !js.text.includes('innerHTML'));
    assert.equal((await a.call('GET', '/app/ui/try-widget.css')).status, 200);
    const demo = await a.call('GET', '/try-demo.html');
    assert.equal(demo.status, 200);
    assert.match(demo.text, /noindex/);
  } finally { await a.close(); }
});

test('landing files: sensible caching (not no-store), HEAD works, repeat visits get 304', async () => {
  const a = await api();
  try {
    const html = await a.call('GET', '/');
    assert.equal(html.status, 200);
    assert.equal(html.headers.get('cache-control'), 'public, max-age=60');
    const js = await a.call('GET', '/landing.js');
    assert.equal(js.headers.get('cache-control'), 'public, max-age=300, stale-while-revalidate=86400');
    const lm = js.headers.get('last-modified')!;
    assert.ok(lm);
    assert.equal((await a.call('GET', '/landing.js', { headers: { 'If-Modified-Since': lm } })).status, 304);
    assert.match((await a.call('GET', '/favicon.svg')).headers.get('cache-control')!, /max-age=86400/);
    const head = await a.call('HEAD', '/landing.css');
    assert.equal(head.status, 200);
    assert.equal(head.text, '');
    assert.equal((await a.call('HEAD', '/')).status, 200);
  } finally { await a.close(); }
});
