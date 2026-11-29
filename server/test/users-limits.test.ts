import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { clampToPlan, settingsFromRow, settingsToRow, type PlanRow } from '../src/mappers.ts';
import { claimRuns, enqueueScheduled, prepareRun } from '../src/worker.ts';
import { fakeJobs, fillProfile, mockBatchBackend, memStorage, newUser, setPlan, startLocalPg, testConfig, type LocalPg } from './helpers.ts';
import { upsertJobs } from '../src/repo.ts';

let pg: LocalPg;
before(async () => { pg = await startLocalPg(); });
after(async () => { await pg.close(); });

test('new user gets profile, settings and a free subscription', async () => {
  const uid = await newUser(pg, 'new@example.com', 'New Person');
  const p = (await pg.pool.query('select * from public.profiles where id = $1', [uid])).rows[0];
  assert.equal(p.email, 'new@example.com');
  assert.equal(p.name, 'New Person');
  assert.equal((await pg.pool.query('select count(*)::int n from public.user_settings where user_id = $1', [uid])).rows[0].n, 1);
  const plan = (await pg.pool.query('select * from public.user_entitlements($1)', [uid])).rows[0];
  assert.equal(plan.id, 'free');
});

test('entitlements: active paid plan, canceled with time left, canceled after period end, paused', async () => {
  const uid = await newUser(pg, 'ent@example.com');
  const ent = async () => (await pg.pool.query('select id from public.user_entitlements($1)', [uid])).rows[0].id;
  await pg.pool.query(`update public.subscriptions set plan_id = 'pro', status = 'active' where user_id = $1`, [uid]);
  assert.equal(await ent(), 'pro');
  await pg.pool.query(`update public.subscriptions set status = 'canceled', current_period_end = now() + interval '3 days' where user_id = $1`, [uid]);
  assert.equal(await ent(), 'pro');
  await pg.pool.query(`update public.subscriptions set current_period_end = now() - interval '1 minute' where user_id = $1`, [uid]);
  assert.equal(await ent(), 'free');
  await pg.pool.query(`update public.subscriptions set status = 'paused', current_period_end = now() + interval '3 days' where user_id = $1`, [uid]);
  assert.equal(await ent(), 'free');
});

const FREE: PlanRow = { id: 'free', name: 'Free', price_cents: 0, max_candidates_per_day: 100, max_ai_jobs_per_day: 50, max_drafts_per_day: 0, max_sends_per_day: 0, allow_gmail: false, allow_custom_sources: false, runs_per_day: 1 };

test('settings from the browser are clamped to the plan', () => {
  const { row, clamped } = settingsToRow({ applyMode: 'send', limits: { maxCandidatesPerRun: 2000, maxEmailsPerRun: 99, minScore: 500 } }, FREE, true);
  assert.equal(row.apply_mode, 'show');
  assert.equal(row.max_candidates_per_run, 100);
  assert.equal(row.max_emails_per_run, 0);
  assert.equal(row.min_score, 100);
  assert.deepEqual(clamped.sort(), ['applyMode', 'limits.maxCandidatesPerRun', 'limits.maxEmailsPerRun']);
});

test('run limits: what is left today decides the AI allowance', () => {
  const s = settingsFromRow({ max_candidates_per_run: 400, apply_mode: 'draft', companies: { greenhouse: ['mine'] } }, { provider: 'anthropic', model: 'm', chunkSize: 5 });
  const r = clampToPlan(s, FREE, { candidates: 30, ai_jobs: 45, drafts: 0, sends: 0 }, true);
  assert.equal(r.aiAllowance, 5);
  assert.equal(r.settings.limits.maxCandidatesPerRun, 70);
  assert.equal(r.settings.applyMode, 'show');
  assert.ok(!r.settings.companies.greenhouse?.includes('mine'), 'custom companies need a plan that allows them');
});

test('plan limits are enforced by the worker (free: 50 AI jobs/day, 1 run/day)', async () => {
  const uid = await newUser(pg, 'limit@example.com');
  await fillProfile(pg, uid, ['data analyst', 'python developer', 'marketing manager', 'graphic designer', 'customer support agent', 'backend engineer'], ['python']);
  await upsertJobs(pg.pool, fakeJobs(120, 'lim'));
  const cfg = testConfig();
  const m = mockBatchBackend();
  const d = { pool: pg.pool, cfg, ai: m.backend, sources: [], storage: memStorage() };
  await pg.pool.query(`insert into public.runs (user_id, status, trigger) values ($1, 'queued', 'manual')`, [uid]);
  const [run] = (await claimRuns(pg.pool, 10)).filter((r) => r.user_id === uid);
  const stats: any = await prepareRun(d, run);
  assert.ok(stats.candidates > 50, `prefilter should find more than 50 (found ${stats.candidates})`);
  assert.equal(stats.toAi, 50, 'free plan sends at most 50 jobs to the AI per day');
  const jobsInRequests = (await pg.pool.query('select sum(cardinality(job_ids))::int n from public.ai_requests where user_id = $1', [uid])).rows[0].n;
  assert.equal(jobsInRequests, 50);
  const usage = (await pg.pool.query('select ai_jobs, candidates from public.usage_counters where user_id = $1', [uid])).rows[0];
  assert.equal(usage.ai_jobs, 50);

  // second run the same day: canceled (runs_per_day = 1)
  await pg.pool.query(`update public.runs set status = 'done' where id = $1`, [run.id]);
  await pg.pool.query(`insert into public.runs (user_id, status, trigger) values ($1, 'queued', 'manual')`, [uid]);
  const [run2] = (await claimRuns(pg.pool, 10)).filter((r) => r.user_id === uid);
  await prepareRun(d, run2);
  const r2 = (await pg.pool.query('select status, error from public.runs where id = $1', [run2.id])).rows[0];
  assert.equal(r2.status, 'canceled');
  assert.match(r2.error, /today's search/);
  assert.match(r2.error, /ready in/);
  assert.match(r2.error, /upgrade/);
  // and the scheduler does not queue another one today either
  await pg.pool.query(`update public.user_settings set run_hour = 0 where user_id = $1`, [uid]);
  await enqueueScheduled(pg.pool);
  const queued = (await pg.pool.query(`select count(*)::int n from public.runs where user_id = $1 and status = 'queued'`, [uid])).rows[0].n;
  assert.equal(queued, 0);
});

test('a run that found nothing (or was canceled/failed) does not use up the day', async () => {
  const { runsToday, runLimitMessage } = await import('../src/repo.ts');
  const uid = await newUser(pg, 'emptyrun@example.com');
  const ins = (status: string, stats: object) => pg.pool.query(`insert into public.runs (user_id, status, trigger, stats) values ($1,$2,'manual',$3::jsonb)`, [uid, status, JSON.stringify(stats)]);
  await ins('done', { candidates: 0, toAi: 0 });
  await ins('canceled', {});
  await ins('failed', {});
  assert.equal(await runsToday(pg.pool, uid), 0);
  await ins('done', { candidates: 3, toAi: 0 });
  assert.equal(await runsToday(pg.pool, uid), 1);
  assert.equal(await runsToday(pg.pool, uid, (await pg.pool.query('select max(id) i from public.runs where user_id = $1', [uid])).rows[0].i), 0);
  await ins('running', {});
  assert.equal(await runsToday(pg.pool, uid), 2);
  const msg = runLimitMessage('free', 1, new Date('2026-01-01T20:30:00Z'));
  assert.match(msg, /about 3 hours/);
  assert.match(msg, /upgrade/i);
  assert.ok(!/upgrade/i.test(runLimitMessage('pro', 3, new Date('2026-01-01T23:50:00Z'))));
  assert.match(runLimitMessage('pro', 3, new Date('2026-01-01T23:50:00Z')), /10 minutes/);
});

test('scheduler queues one run per user when their local hour has come', async () => {
  const a = await newUser(pg, 'sched-a@example.com');
  const b = await newUser(pg, 'sched-b@example.com');
  await fillProfile(pg, a, ['x'], []);
  await fillProfile(pg, b, ['x'], []);
  await pg.pool.query(`update public.user_settings set run_hour = 0, timezone = 'America/New_York' where user_id = $1`, [a]);
  await pg.pool.query(`update public.user_settings set paused = true where user_id = $1`, [b]);
  await setPlan(pg, a, 'basic'); await setPlan(pg, b, 'basic'); // the daily automatic search is a paid perk (0016)
  await enqueueScheduled(pg.pool);
  await enqueueScheduled(pg.pool); // twice: still one
  const n = async (u: string) => (await pg.pool.query(`select count(*)::int n from public.runs where user_id = $1 and trigger = 'schedule'`, [u])).rows[0].n;
  assert.equal(await n(a), 1);
  assert.equal(await n(b), 0, 'paused users are not scheduled');
});
