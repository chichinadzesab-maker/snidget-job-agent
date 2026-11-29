import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { signHs256 } from '../src/jwt.ts';
import { workerCycle, type WorkerDeps } from '../src/worker.ts';
import { fakeJobs, fakeSource, makePdf, memStorage, mockBatchBackend, newUser, startApi, startLocalPg, testConfig, TEST_JWT_SECRET, type LocalPg } from './helpers.ts';

let pg: LocalPg;
let api: Awaited<ReturnType<typeof startApi>>;
const cfg = testConfig();
before(async () => { pg = await startLocalPg(); api = await startApi(pg, cfg); });
after(async () => { await api.close(); await pg.close(); });

const token = (uid: string, email: string) => signHs256({ sub: uid, email, aud: 'authenticated', role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 600 }, TEST_JWT_SECRET);

const profile = (roles: string[], skills: string[]) => ({
  name: 'Test Person', email: 'p@example.com', location: { country: 'United States', utcOffset: -5 },
  summary: '', education: '', experience: [], skills, languages: ['English'], targetRoles: roles, searchTerms: roles,
  preferences: { workModes: ['remote'], countries: [], employmentTypes: [], notes: '', avoidInTitle: [] },
  application: { subjectTemplate: 'Application: {title}', bodyTemplate: 'Hello {company}' },
});

test('end to end: 2 users, 50 fake jobs, shared fetch -> per-user prefilter -> pooled batch -> matches -> summary', async () => {
  const a = await newUser(pg, 'alice@example.com');
  const b = await newUser(pg, 'bob@example.com');
  const ta = token(a, 'alice@example.com'), tb = token(b, 'bob@example.com');

  // users fill their profiles through the API (same JSON as the local app)
  assert.equal((await api.call('POST', '/api/profile', { token: ta, body: profile(['data analyst', 'python developer', 'backend engineer'], ['python', 'sql']) })).status, 200);
  assert.equal((await api.call('POST', '/api/profile', { token: tb, body: profile(['graphic designer', 'product designer', 'content writer'], ['figma']) })).status, 200);
  // bob pays for Basic: limits come from the plan
  await pg.pool.query(`update public.subscriptions set plan_id = 'basic', status = 'active' where user_id = $1`, [b]);
  // both ask for a run now
  assert.equal((await api.call('POST', '/api/run', { token: ta, body: {} })).status, 200);
  assert.equal((await api.call('POST', '/api/run', { token: tb, body: {} })).status, 200);
  assert.equal((await api.call('POST', '/api/run', { token: ta, body: {} })).status, 409, 'second run while one is queued');

  const m = mockBatchBackend();
  const fetchCalls: string[] = [];
  const src = fakeSource(fakeJobs(50, 'e2e'));
  const sources = [{ ...src, fetch: async (p: any, s: any) => { fetchCalls.push(p.id); return src.fetch(p, s); } }];
  const d: WorkerDeps = { pool: pg.pool, cfg, ai: m.backend, sources, storage: memStorage(), resolve: async (job) => ({ channel: 'public_form', target: job.applyUrl }) };

  const c1 = await workerCycle(d, { fetch: true });
  assert.equal(c1.fetched, true);
  assert.deepEqual(fetchCalls, ['union'], 'one shared fetch for all users');
  assert.equal((await pg.pool.query(`select count(*)::int n from public.jobs where source = 'e2e'`)).rows[0].n, 50);
  assert.equal((await pg.pool.query(`select count(*)::int n from public.fetch_runs where source = 'fake' and error is null`)).rows[0].n, 1);
  assert.equal(c1.claimed, 2);
  assert.ok(c1.submitted, 'batch submitted');
  assert.equal(m.calls.create, 1, 'both users pooled into one batch');

  // while the batch runs, the API says so
  const st = await api.call('GET', '/api/run', { token: ta });
  assert.equal(st.json.running, true);
  assert.equal(st.json.waitingForAi, true);

  m.endAll();
  const c2 = await workerCycle(d, { fetch: true });
  assert.equal(c2.fetched, false, 'no second fetch within the day');
  assert.equal(c2.finished, 2);

  const count = async (uid: string, verdict: string) => (await pg.pool.query(`select count(*)::int n from public.matches where user_id = $1 and verdict = $2`, [uid, verdict])).rows[0].n;
  const aApply = await count(a, 'apply'), bApply = await count(b, 'apply');
  assert.ok(aApply >= 10, `alice has fits (${aApply})`);
  assert.ok(bApply >= 10, `bob has fits (${bApply})`);
  // each user only got matches for their own kind of jobs
  const titles = async (uid: string) => (await pg.pool.query(`select j.title from public.matches m join public.jobs j on j.id = m.job_id where m.user_id = $1 and m.verdict = 'apply'`, [uid])).rows.map((r) => r.title);
  assert.ok((await titles(a)).every((t: string) => /analyst|python|backend/i.test(t)), 'alice: data/python jobs only');
  assert.ok((await titles(b)).every((t: string) => /designer|writer/i.test(t)), 'bob: design/writing jobs only');
  // every one of the 50 jobs was either dropped by the free rules (only counted, not stored per user since 0005),
  // judged by the AI, or waits in the user's queue - for each user
  for (const u of [a, b]) {
    const judged = (await pg.pool.query(`select count(*)::int n from public.matches where user_id = $1 and job_id like 'e2e:%'`, [u])).rows[0].n;
    const queued = (await pg.pool.query(`select count(*)::int n from public.prefilter_queue where user_id = $1 and job_id like 'e2e:%'`, [u])).rows[0].n;
    const filtered = (await pg.pool.query(`select (stats->>'filtered')::int n from public.runs where user_id = $1`, [u])).rows[0].n;
    assert.equal(judged + queued + filtered, 50);
    assert.equal((await pg.pool.query(`select count(*)::int n from public.matches where user_id = $1 and verdict = 'filtered'`, [u])).rows[0].n, 0, 'no per-user rows for dropped jobs');
  }

  // runs done, summary written, apply step listed the fits
  const runs = (await pg.pool.query(`select status, stats from public.runs where user_id = any($1)`, [[a, b]])).rows;
  assert.ok(runs.every((r) => r.status === 'done'));
  assert.ok((await pg.pool.query(`select count(*)::int n from public.daily_summaries where user_id = any($1)`, [[a, b]])).rows[0].n === 2);
  assert.ok((await pg.pool.query(`select count(*)::int n from public.applications where user_id = $1 and status = 'needs_user'`, [a])).rows[0].n > 0);
  const usage = (await pg.pool.query(`select ai_jobs from public.usage_counters where user_id = $1`, [a])).rows[0].ai_jobs;
  assert.ok(usage > 0 && usage <= 50);

  // the API returns the same job list shape as the local app
  const jobs = await api.call('GET', '/api/jobs', { token: ta });
  assert.equal(jobs.status, 200);
  // Free (0016): only the 20 best jobs of the search are returned; the rest are counted as locked
  const aAll = aApply + await count(a, 'maybe');
  assert.equal(jobs.json.length, Math.min(20, aAll));
  assert.deepEqual(Object.keys(jobs.json[0]).sort(), ['channel', 'company', 'eligibility', 'foundAt', 'id', 'location', 'mark', 'missing', 'reasons', 'salary', 'score', 'source', 'status', 'target', 'title', 'url', 'verdict', 'workMode',
    'badges', 'remoteRegion', 'vote', 'voteReason'].sort()); // the local app has the same, minus vote/voteReason (no thumbs there yet)
  const state = await api.call('GET', '/api/state', { token: ta });
  for (const k of ['profileId', 'profile', 'isExample', 'settings', 'cv', 'gmail', 'ai', 'sources', 'schedule', 'totals', 'lastRun', 'hasReport', 'me']) assert.ok(k in state.json, `state.${k}`);
  assert.equal(state.json.hasReport, true);
  assert.equal(state.json.totals.fits + state.json.totals.locked.fits, aApply);
  assert.equal(jobs.json.length + state.json.totals.locked.fits + state.json.totals.locked.maybes, aAll);
  // marks are per user; bob cannot see alice's jobs
  assert.equal((await api.call('POST', '/api/jobs/mark', { token: ta, body: { jobId: jobs.json[0].id, mark: 'applied' } })).status, 200);
  const bobJobs = (await api.call('GET', '/api/jobs', { token: tb })).json;
  assert.ok(!bobJobs.some((j: any) => j.id === jobs.json[0].id && j.mark === 'applied'));
});

test('API: auth required, CSRF for cookie sessions, CV upload fills the profile, settings clamped, export', async () => {
  const uid = await newUser(pg, 'carol@example.com');
  const t = token(uid, 'carol@example.com');
  assert.equal((await api.call('GET', '/api/state')).status, 401);
  assert.equal((await api.call('GET', '/api/state', { token: 'garbage' })).status, 401);
  assert.equal((await api.call('GET', '/api/state', { token: signHs256({ sub: uid, aud: 'authenticated', exp: 1 }, TEST_JWT_SECRET) })).status, 401, 'expired');

  // cookie session via /api/auth/session; then non-GET needs x-token
  const s = await api.call('POST', '/api/auth/session', { body: { accessToken: t } });
  assert.equal(s.status, 200);
  const cookie = s.headers.get('set-cookie')!.split(';')[0];
  assert.match(s.headers.get('set-cookie')!, /HttpOnly/);
  assert.equal((await api.call('GET', '/api/me', { headers: { cookie } })).status, 200);
  assert.equal((await api.call('POST', '/api/schedule', { headers: { cookie }, body: { time: '08:00' } })).status, 403, 'no CSRF token');
  const page = await api.call('GET', '/app', { headers: { cookie } });
  const csrf = page.text.match(/TOKEN = '([0-9a-f]+)'/)?.[1];
  assert.ok(csrf, 'app page carries the CSRF token');
  // Free: the daily automatic search is a Pro perk (0016); with the token the request passes CSRF and gets the plan answer
  const freeSched = await api.call('POST', '/api/schedule', { headers: { cookie, 'x-token': csrf! }, body: { time: '08:00', timezone: 'America/Chicago' } });
  assert.equal(freeSched.status, 403);
  assert.equal(freeSched.json.limit, 'schedule');
  await pg.pool.query(`update public.subscriptions set plan_id = 'basic', status = 'active' where user_id = $1`, [uid]);
  assert.equal((await api.call('POST', '/api/schedule', { headers: { cookie, 'x-token': csrf! }, body: { time: '08:00', timezone: 'America/Chicago' } })).status, 200);
  await pg.pool.query(`update public.subscriptions set plan_id = 'free' where user_id = $1`, [uid]);
  const sched = (await pg.pool.query('select run_hour, timezone, paused from public.user_settings where user_id = $1', [uid])).rows[0];
  assert.deepEqual(sched, { run_hour: 8, timezone: 'America/Chicago', paused: false });

  // CV upload (mock AI reads it)
  const pdf = makePdf(['Carol Example', 'carol@example.com', 'Data analyst with python and sql experience in retail analytics.', 'Built dashboards in excel and python for a store chain.', 'Volunteer tutor.']);
  assert.equal((await api.call('POST', '/api/cv', { token: t, raw: Buffer.from('not a pdf') })).status, 400);
  const up = await api.call('POST', '/api/cv', { token: t, raw: pdf });
  assert.equal(up.status, 200, up.text);
  assert.equal(up.json.filled, true, JSON.stringify(up.json));
  const prof = (await pg.pool.query('select name, skills from public.profiles where id = $1', [uid])).rows[0];
  assert.equal(prof.name, 'Carol Example');
  assert.ok(prof.skills.includes('python'));
  assert.equal((await pg.pool.query('select count(*)::int n from public.cv_files where user_id = $1 and is_active', [uid])).rows[0].n, 1);

  // settings: free plan cannot draft or send; limits lowered
  const set = await api.call('POST', '/api/settings', { token: t, body: { applyMode: 'send', bold: true, limits: { maxCandidatesPerRun: 1500 } } });
  assert.equal(set.status, 200);
  assert.ok(set.json.clamped.includes('applyMode'));
  const st = (await api.call('GET', '/api/state', { token: t })).json;
  assert.equal(st.settings.applyMode, 'show');
  assert.equal(st.settings.limits.maxCandidatesPerRun, 100);
  assert.equal(st.ai.anthropicKey, true);

  // billing endpoints
  const plans = await api.call('GET', '/api/billing/plans', { token: t });
  assert.deepEqual(plans.json.filter((p: any) => p.purchasable).map((p: any) => p.id), ['basic', 'pro']);
  const co = await api.call('POST', '/api/billing/checkout', { token: t, body: { planId: 'pro', consent: true } });
  assert.equal(co.json.kind, 'paddle-js');
  assert.equal(co.json.priceId, 'pri_pro_m');
  assert.deepEqual(co.json.customData, { user_id: uid });
  assert.equal((await api.call('POST', '/api/billing/portal', { token: t })).status, 400, 'no paid plan yet');
  assert.equal((await api.call('POST', '/api/anthropic-key', { token: t, body: {} })).status, 410);

  // export
  const ex = await api.call('GET', '/api/account/export', { token: t });
  assert.equal(ex.status, 200);
  assert.match(ex.headers.get('content-disposition')!, /attachment/);
  assert.equal(ex.json.profile.name, 'Carol Example');
  assert.ok(!JSON.stringify(ex.json).includes('refresh_token'));

  // run-now rate limit: free plan = 1 run per day
  assert.equal((await api.call('POST', '/api/run', { token: t, body: {} })).status, 200);
  await pg.pool.query(`update public.runs set status = 'done', stats = '{"candidates":5,"toAi":5}' where user_id = $1`, [uid]);
  const again = await api.call('POST', '/api/run', { token: t, body: {} });
  assert.equal(again.status, 429);

  // delete account through the API
  assert.equal((await api.call('DELETE', '/api/account', { token: t, body: {} })).status, 400);
  assert.equal((await api.call('DELETE', '/api/account', { token: t, body: { confirm: 'DELETE' } })).status, 200);
  assert.equal((await api.call('GET', '/api/state', { token: t })).status, 401);
});

test('static pages: landing, app redirect to login, UI files whitelisted, no path traversal', async () => {
  assert.equal((await api.call('GET', '/')).status, 200);
  assert.equal((await api.call('GET', '/style.css')).status, 200);
  assert.equal((await api.call('GET', '/app')).status, 302);
  assert.equal((await api.call('GET', '/login')).status, 200);
  assert.equal((await api.call('GET', '/app/ui/..%2Fserver.ts')).status, 404);
  assert.equal((await api.call('GET', '/app/ui/server.ts')).status, 404);
  assert.equal((await api.call('GET', '/..%2F..%2Fsettings.json')).status, 404);
  assert.equal((await api.call('GET', '/health')).json.ok, true);
});

test('settings: untouched plan-sized defaults are lowered silently; a value the user raised is reported', async () => {
  const uid = await newUser(pg, 'dave@example.com');
  const t = token(uid, 'dave@example.com');
  // first save, as onboarding does it: the stored defaults (above the Free plan) are sent back unchanged
  const st0 = (await api.call('GET', '/api/state', { token: t })).json;
  const first = await api.call('POST', '/api/settings', { token: t, body: st0.settings });
  assert.equal(first.status, 200);
  assert.deepEqual(first.json.clamped, [], 'nothing the user asked for was changed');
  const st1 = (await api.call('GET', '/api/state', { token: t })).json;
  assert.ok(st1.settings.limits.maxCandidatesPerRun <= (await api.call("GET", "/api/me", { token: t })).json.plan.maxCandidatesPerDay);
  // now the user types a number above the plan
  const second = await api.call('POST', '/api/settings', { token: t, body: { ...st1.settings, limits: { ...st1.settings.limits, maxCandidatesPerRun: 1900 } } });
  assert.deepEqual(second.json.clamped, ['limits.maxCandidatesPerRun']);
});

test('billing portal: a stale Paddle customer gives a friendly 502, not a 500', async () => {
  const uid = await newUser(pg, 'erin@example.com');
  const t = token(uid, 'erin@example.com');
  await pg.pool.query(`update public.subscriptions set provider = 'paddle', provider_customer_id = 'ctm_gone', provider_subscription_id = null where user_id = $1`, [uid]);
  const bad = await startApi(pg, testConfig(), { fetchImpl: (async () => new Response(JSON.stringify({ error: { detail: 'Customer not found' } }), { status: 404 })) as typeof fetch });
  try {
    const r = await bad.call('POST', '/api/billing/portal', { token: t });
    assert.equal(r.status, 502, r.text);
    assert.match(r.json.error, /billing page/);
    assert.match(r.json.error, /hello@snidget\.online/);
  } finally { await bad.close(); }
});

test('profile save: the browser time zone is kept for schedules; unknown zones are ignored', async () => {
  const uid = await newUser(pg, 'fay@example.com');
  const t = token(uid, 'fay@example.com');
  const p = profile(['data analyst'], ['sql']);
  assert.equal((await api.call('POST', '/api/profile', { token: t, body: { ...p, timezone: 'America/Chicago' } })).status, 200);
  const z = () => pg.pool.query('select timezone from public.user_settings where user_id = $1', [uid]).then((r) => r.rows[0].timezone);
  assert.equal(await z(), 'America/Chicago');
  assert.equal((await api.call('POST', '/api/profile', { token: t, body: { ...p, timezone: 'Mars/Base' } })).status, 200);
  assert.equal(await z(), 'America/Chicago');
});
