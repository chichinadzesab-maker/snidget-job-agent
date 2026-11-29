import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { signHs256 } from '../src/jwt.ts';
import { claimRuns, enqueueScheduled, prepareRun } from '../src/worker.ts';
import { maybeSendDigest } from '../src/digest.ts';
import { planFor, searchBlock, searchesUsed, upsertJobs } from '../src/repo.ts';
import { fakeJobs, fillProfile, memStorage, newUser, setPlan, startApi, startLocalPg, testConfig, TEST_JWT_SECRET, type LocalPg } from './helpers.ts';

// Plan limits chosen by the owner on 2026-11-29 (migration 0016):
// Free = 3 searches in total (1 a day), 20 best jobs shown per search, no daily automatic search or daily email.
// Pro (id 'basic') = 2 full searches a day, Max (id 'pro') = 3 a day.

let pg: LocalPg;
let api: Awaited<ReturnType<typeof startApi>>;
const cfg = testConfig();
before(async () => { pg = await startLocalPg(); api = await startApi(pg, cfg); });
after(async () => { await api.close(); await pg.close(); });

const q = (sql: string, args: unknown[] = []) => pg.pool.query(sql, args);
const token = (uid: string, email: string) => signHs256({ sub: uid, email, aud: 'authenticated', role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 600 }, TEST_JWT_SECRET);
/** A finished search that found something (counts against the plan), `daysAgo` days back. */
const doneRun = async (uid: string, daysAgo = 0, trigger = 'manual') => (await q(
  `insert into public.runs (user_id, status, trigger, stats, created_at) values ($1, 'done', $2, '{"candidates":5,"toAi":5}', now() - make_interval(days => $3)) returning id`,
  [uid, trigger, daysAgo])).rows[0].id as number;

test('plans table: Free 3 in total + top 20 + no schedule, Pro 2 a day, Max 3 a day', async () => {
  const rows = Object.fromEntries((await q('select * from public.plans')).rows.map((r) => [r.id, r]));
  assert.deepEqual([rows.free.runs_per_day, rows.free.total_runs, rows.free.results_per_run, rows.free.allow_schedule], [1, 3, 20, false]);
  assert.deepEqual([rows.basic.runs_per_day, rows.basic.total_runs, rows.basic.results_per_run, rows.basic.allow_schedule], [2, null, null, true]);
  assert.deepEqual([rows.pro.runs_per_day, rows.pro.total_runs, rows.pro.results_per_run, rows.pro.allow_schedule], [3, null, null, true]);
  assert.equal(rows.basic.price_cents, 1799);
  assert.equal(rows.pro.price_cents, 3499);
  const plans = (await api.call('GET', '/api/billing/plans', { token: token(await newUser(pg, 'plans@example.com'), 'plans@example.com') })).json;
  const free = plans.find((p: any) => p.id === 'free');
  assert.deepEqual([free.totalRuns, free.resultsPerRun, free.allowSchedule], [3, 20, false]);
});

test('free: 3 searches in total (not per day), counted from the release; then a friendly paywall; upgrading lifts it', async () => {
  const uid = await newUser(pg, 'free3@example.com');
  const t = token(uid, 'free3@example.com');
  await fillProfile(pg, uid, ['data analyst'], ['python']);
  // searches before free_searches_since (the 0016 release for existing users) do not count: everyone gets a full 3
  await q(`update public.user_settings set free_searches_since = now() - interval '10 days' where user_id = $1`, [uid]);
  await doneRun(uid, 20); await doneRun(uid, 15);
  // empty or failed searches don't count either
  await q(`insert into public.runs (user_id, status, trigger, stats, created_at) values ($1, 'done', 'manual', '{"candidates":0,"toAi":0}', now() - interval '3 days'), ($1, 'failed', 'manual', '{}', now() - interval '3 days')`, [uid]);
  assert.equal(await searchesUsed(pg.pool, uid), 0);
  let me = (await api.call('GET', '/api/me', { token: t })).json;
  assert.equal(me.usage.searchesUsed, 0);
  assert.equal(me.plan.totalRuns, 3);

  await doneRun(uid, 5);
  await doneRun(uid, 4);
  assert.equal(await searchesUsed(pg.pool, uid), 2);
  // one left: allowed (the daily limit is not hit either: nothing today yet)
  assert.equal(await searchBlock(pg.pool, uid, await planFor(pg.pool, uid)), null);
  // the third search (today): all 3 used, so the total limit answers first
  await doneRun(uid, 0);
  const third = await searchBlock(pg.pool, uid, await planFor(pg.pool, uid));
  assert.equal(third?.code, 'total');
  // a 4th search on another day is refused too: 3 in total, not per day
  await q(`update public.runs set created_at = now() - interval '2 days' where user_id = $1 and created_at > now() - interval '1 hour'`, [uid]);
  const r = await api.call('POST', '/api/run', { token: t, body: {} });
  assert.equal(r.status, 429);
  assert.equal(r.json.limit, 'total');
  assert.match(r.json.error, /used your 3 free searches/);
  assert.match(r.json.error, /Pro searches for you twice a day/);
  me = (await api.call('GET', '/api/me', { token: t })).json;
  assert.equal(me.usage.searchesUsed, 3);
  // a run that slipped into the queue anyway is canceled by the worker with the same message
  await q(`insert into public.runs (user_id, status, trigger) values ($1, 'queued', 'manual')`, [uid]);
  const [run] = (await claimRuns(pg.pool, 10)).filter((x) => x.user_id === uid);
  await prepareRun({ pool: pg.pool, cfg, ai: null as any, sources: [], storage: memStorage() }, run);
  const row = (await q('select status, error from public.runs where id = $1', [run.id])).rows[0];
  assert.equal(row.status, 'canceled');
  assert.match(row.error, /3 free searches/);

  // upgrading lifts the limit at once
  await setPlan(pg, uid, 'basic');
  assert.equal((await api.call('GET', '/api/me', { token: t })).json.usage.searchesUsed, null, 'no total limit on Pro');
  assert.equal((await api.call('POST', '/api/run', { token: t, body: {} })).status, 200);
  // and downgrading again: the 3 are used, so no more free searches
  await q(`update public.runs set status = 'canceled' where user_id = $1 and status = 'queued'`, [uid]);
  await setPlan(pg, uid, 'free');
  assert.equal((await api.call('POST', '/api/run', { token: t, body: {} })).status, 429);
});

test('free: one search a day; the message says how many free searches are left', async () => {
  const uid = await newUser(pg, 'freeday@example.com');
  await doneRun(uid, 0);
  const b = await searchBlock(pg.pool, uid, await planFor(pg.pool, uid));
  assert.equal(b?.code, 'daily');
  assert.match(b!.message, /today's search/);
  assert.match(b!.message, /2 free searches left/);
  assert.match(b!.message, /Pro searches twice a day/);
});

test('free: only the 20 best jobs of each search are returned; the rest are withheld by the server, not just hidden', async () => {
  const uid = await newUser(pg, 'top20@example.com');
  const t = token(uid, 'top20@example.com');
  const jobs = fakeJobs(30, 'tw');
  await upsertJobs(pg.pool, jobs);
  const runId = await doneRun(uid, 1);
  // 30 good fits, scores 90..61 (the 10 lowest are beyond the top 20)
  for (let i = 0; i < 30; i++) {
    await q(`insert into public.matches (user_id, job_id, verdict, score, eligibility, scam_risk, reasons, missing, run_id) values ($1,$2,'apply',$3,'yes','low','fits','',$4)`,
      [uid, jobs[i].id, 90 - i, runId]);
  }
  const lockedIds = jobs.slice(20).map((j) => j.id), lockedTitles = jobs.slice(20).map((j) => j.title);
  const list = await api.call('GET', '/api/jobs', { token: t });
  assert.equal(list.status, 200);
  assert.equal(list.json.length, 20);
  assert.ok(list.json.every((j: any) => j.score >= 71), 'the best 20 are shown');
  for (const id of lockedIds) assert.ok(!list.text.includes(id), `locked job ${id} is not in the response`);
  for (const title of lockedTitles) assert.ok(!list.text.includes(title), `locked title "${title}" is not in the response`);
  const st = (await api.call('GET', '/api/state', { token: t })).json;
  assert.equal(st.totals.fits, 20);
  assert.deepEqual(st.totals.locked, { fits: 10, maybes: 0 }, 'the rest are counted');
  // locked jobs can't be marked or voted on (that would unlock them), nor read through the export
  assert.equal((await api.call('POST', '/api/jobs/mark', { token: t, body: { jobId: lockedIds[0], mark: 'applied' } })).status, 404);
  assert.equal((await api.call('POST', '/api/jobs/feedback', { token: t, body: { jobId: lockedIds[0], vote: 'up' } })).status, 404);
  assert.equal((await api.call('POST', '/api/jobs/mark', { token: t, body: { jobId: list.json[0].id, mark: 'applied' } })).status, 200);
  const ex = await api.call('GET', '/api/account/export', { token: t });
  assert.equal(ex.json.matches.length, 20);
  for (const title of lockedTitles) assert.ok(!ex.text.includes(title), 'export leaves locked jobs out');

  // a second search shows its own 20 best
  const jobs2 = fakeJobs(25, 'tw2');
  await upsertJobs(pg.pool, jobs2);
  const run2 = await doneRun(uid, 0);
  for (let i = 0; i < 25; i++) {
    await q(`insert into public.matches (user_id, job_id, verdict, score, eligibility, scam_risk, reasons, missing, run_id) values ($1,$2,'maybe',$3,'maybe','low','could fit','',$4)`,
      [uid, jobs2[i].id, 50 - i, run2]);
  }
  const st2 = (await api.call('GET', '/api/state', { token: t })).json;
  assert.equal((await api.call('GET', '/api/jobs', { token: t })).json.length, 40);
  assert.deepEqual(st2.totals.locked, { fits: 10, maybes: 5 });

  // upgrading shows everything at once; downgrading goes back to the best 20 per search
  await setPlan(pg, uid, 'basic');
  assert.equal((await api.call('GET', '/api/jobs', { token: t })).json.length, 55);
  assert.deepEqual((await api.call('GET', '/api/state', { token: t })).json.totals.locked, { fits: 0, maybes: 0 });
  // a job the user tracked while on Pro stays in their list after a downgrade
  assert.equal((await api.call('POST', '/api/jobs/mark', { token: t, body: { jobId: lockedIds[5], mark: 'interviewing' } })).status, 200);
  await setPlan(pg, uid, 'free');
  const back = (await api.call('GET', '/api/jobs', { token: t })).json;
  assert.equal(back.length, 41);
  assert.ok(back.some((j: any) => j.id === lockedIds[5] && j.mark === 'interviewing'));
});

test('free: no daily automatic search and no daily email; paid plans keep both', async () => {
  const free = await newUser(pg, 'nosched@example.com');
  const paid = await newUser(pg, 'sched-paid@example.com');
  for (const u of [free, paid]) {
    await fillProfile(pg, u, ['x'], []);
    await q(`update public.user_settings set run_hour = 0, paused = false, email_report_to_self = true where user_id = $1`, [u]);
  }
  await setPlan(pg, paid, 'basic');
  await enqueueScheduled(pg.pool);
  const scheduled = async (u: string) => (await q(`select count(*)::int n from public.runs where user_id = $1 and trigger = 'schedule'`, [u])).rows[0].n;
  assert.equal(await scheduled(free), 0, 'a free schedule simply does not run');
  assert.equal(await scheduled(paid), 1);
  // a scheduled run that exists anyway (queued before a downgrade) is canceled for Free
  await q(`insert into public.runs (user_id, status, trigger) values ($1, 'queued', 'schedule')`, [free]);
  const [run] = (await claimRuns(pg.pool, 10)).filter((x) => x.user_id === free);
  await prepareRun({ pool: pg.pool, cfg, ai: null as any, sources: [], storage: memStorage() }, run);
  assert.equal((await q('select status from public.runs where id = $1', [run.id])).rows[0].status, 'canceled');
  // the app shows the schedule and the daily email as Pro features
  const st = (await api.call('GET', '/api/state', { token: token(free, 'nosched@example.com') })).json;
  assert.equal(st.schedule.allowed, false);
  assert.equal(st.schedule.on, false);
  assert.equal(st.digest.allowed, false);
  assert.equal((await api.call('POST', '/api/schedule', { token: token(free, 'nosched@example.com'), body: { time: '09:00' } })).status, 403);
  // no daily email for Free, even with the setting on
  const sent: any[] = [];
  const mailer = { name: 'resend', async send(m: any) { sent.push(m); return { id: 'em_' + sent.length }; } } as any;
  const rows = [{ job: { title: 'Data Analyst', company: 'Acme', locationText: 'Remote', url: 'https://x', salary: null }, verdict: 'apply', score: 90, reasons: 'fits', mark: null }] as any;
  const day = (await q(`select (now() at time zone 'utc')::date::text d`)).rows[0].d;
  for (const u of [free, paid]) await q(`insert into public.daily_summaries (user_id, day) values ($1, $2::date) on conflict do nothing`, [u, day]);
  assert.equal(await maybeSendDigest({ pool: pg.pool, cfg, mailer }, free, day, rows), 'off');
  assert.equal(sent.length, 0);
  assert.notEqual(await maybeSendDigest({ pool: pg.pool, cfg, mailer }, paid, day, rows), 'off', 'Pro still gets the daily email');
});

test('Pro: 2 full searches a day; Max: 3 a day', async () => {
  for (const [planId, perDay] of [['basic', 2], ['pro', 3]] as const) {
    const uid = await newUser(pg, `perday-${planId}@example.com`);
    const t = token(uid, `perday-${planId}@example.com`);
    await setPlan(pg, uid, planId);
    // many searches on earlier days don't matter: paid plans have no total limit
    for (let i = 1; i <= 5; i++) await doneRun(uid, i);
    for (let i = 0; i < perDay; i++) {
      assert.equal(await searchBlock(pg.pool, uid, await planFor(pg.pool, uid)), null, `${planId}: search ${i + 1} today is allowed`);
      await doneRun(uid, 0);
    }
    const b = await searchBlock(pg.pool, uid, await planFor(pg.pool, uid));
    assert.equal(b?.code, 'daily', `${planId}: search ${perDay + 1} today is not`);
    assert.match(b!.message, new RegExp(`used your ${perDay} searches for today`));
    await fillProfile(pg, uid, ['x'], []);
    const r = await api.call('POST', '/api/run', { token: t, body: {} });
    assert.equal(r.status, 429);
    assert.equal(r.json.limit, 'daily');
    // the scheduler respects the same daily number
    await q(`update public.user_settings set run_hour = 0 where user_id = $1`, [uid]);
    await fillProfile(pg, uid, ['x'], []);
    await enqueueScheduled(pg.pool);
    assert.equal((await q(`select count(*)::int n from public.runs where user_id = $1 and status = 'queued'`, [uid])).rows[0].n, 0);
  }
});

test('Find jobs without a CV or job titles is refused up front (nothing queued)', async () => {
  const uid = await newUser(pg, 'nocv@example.com');
  const r = await api.call('POST', '/api/run', { token: token(uid, 'nocv@example.com'), body: {} });
  assert.equal(r.status, 400);
  assert.equal(r.json.need, 'cv');
  assert.equal((await q('select count(*)::int n from public.runs where user_id = $1', [uid])).rows[0].n, 0);
});
