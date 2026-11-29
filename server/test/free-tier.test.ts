import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { llmBackend } from '../src/ai.ts';
import { aiSpendThisMonth, canSendDigest, canSendLogin, emailCounts } from '../src/budget.ts';
import { maybeSendDigest } from '../src/digest.ts';
import type { EmailMessage, Mailer } from '../src/email.ts';
import { cleanupLogs, dbSizeMb, purgeJobs, trimToBudget } from '../src/maintenance.ts';
import { jobFromRow } from '../src/mappers.ts';
import { mockLlm } from '../src/mock-ai.ts';
import { JOB_DESCRIPTION_CHARS, pendingJobs, queueMax, upsertJobs } from '../src/repo.ts';
import { AI_BREAK_NOTE, prepareRun, retryDeferredDigests, runOnce, type WorkerDeps } from '../src/worker.ts';
import { fakeJobs, fakeSource, fillProfile, memStorage, newUser, setPlan, startLocalPg, testConfig, type LocalPg } from './helpers.ts';

let pg: LocalPg;
before(async () => { pg = await startLocalPg(); });
after(async () => { await pg.close(); });

const q = (s: string, p: unknown[] = []) => pg.pool.query(s, p);
const n = async (s: string, p: unknown[] = []) => (await q(s, p)).rows[0].n as number;
function deps(over: Partial<WorkerDeps> = {}): WorkerDeps {
  return { pool: pg.pool, cfg: testConfig(), ai: llmBackend(mockLlm()), sources: [], storage: memStorage(), log: () => {}, ...over };
}
function recordingMailer(): Mailer & { sent: EmailMessage[] } {
  const sent: EmailMessage[] = [];
  return { name: 'resend', sent, async send(m) { sent.push(m); return { id: 'em_' + sent.length }; } };
}
async function queuedRun(uid: string) {
  return (await q(`insert into public.runs (user_id, status, trigger, phase, attempts) values ($1,'running','manual','prepare',1) returning *`, [uid])).rows[0];
}

test('jobs: description stored compressed and cut to what the AI reads; emoji at the cut does not break the insert', async () => {
  const long = 'We hire a data analyst. '.repeat(400); // ~9,600 chars
  const emoji = 'x'.repeat(JOB_DESCRIPTION_CHARS - 1) + '😀 tail'; // the cut falls inside the emoji (UTF-16 pair)
  const [a, b] = fakeJobs(2, 'z');
  await upsertJobs(pg.pool, [{ ...a, description: long }, { ...b, description: emoji, locationText: 'Remote '.repeat(71) + '🇱🇺 Luxembourg' }]);
  const rows = (await q(`select *, octet_length(description_z) zb from public.jobs where id in ('z:0','z:1') order by id`)).rows;
  assert.equal(rows[0].description, '', 'plain column stays empty');
  assert.ok(rows[0].zb < 300, `compressed (${rows[0].zb} bytes for ${JOB_DESCRIPTION_CHARS} chars)`);
  assert.equal(jobFromRow(rows[0]).description, long.slice(0, JOB_DESCRIPTION_CHARS));
  assert.equal(JOB_DESCRIPTION_CHARS, 1500);
  assert.ok(jobFromRow(rows[1]).description.length <= JOB_DESCRIPTION_CHARS);
  // unused indexes are gone, the ones the queries need are there
  const idx = (await q(`select indexname from pg_indexes where tablename = 'jobs'`)).rows.map((r) => r.indexname).sort();
  assert.deepEqual(idx, ['jobs_dedupe_key_unique', 'jobs_first_seen_idx', 'jobs_pkey']);
});

test('prefilter: dropped jobs are not stored per user; later runs read only new jobs + the waiting queue; profile change = full check', async () => {
  const uid = await newUser(pg, 'inc@example.com');
  await fillProfile(pg, uid, ['data analyst'], ['python']);
  // 30 data-analyst jobs (candidates) + 20 jobs that do not match (dropped)
  const good = fakeJobs(300, 'inc').filter((j) => /Data Analyst/.test(j.title)).slice(0, 30);
  const bad = fakeJobs(300, 'incb').filter((j) => /Accountant/.test(j.title)).slice(0, 20).map((j) => ({ ...j, description: 'Bookkeeping and payroll.' }));
  await upsertJobs(pg.pool, [...good, ...bad]);
  const d = deps();
  // the plan allows 50 AI jobs a day; use 40 of them already so only 10 go to the AI and 20 wait
  await q(`select public.add_usage($1, 40, 40, 0, 0, 0, 0)`, [uid]);
  const s1: any = await prepareRun(d, await queuedRun(uid));
  assert.equal(s1.fullCheck, true);
  assert.ok(s1.filtered >= 20);
  assert.equal(s1.toAi, 10);
  assert.equal(await n(`select count(*)::int n from public.matches where user_id = $1 and verdict = 'filtered'`, [uid]), 0, 'no filtered rows');
  const queued = await n(`select count(*)::int n from public.prefilter_queue where user_id = $1 and job_id like 'inc:%'`, [uid]);
  assert.equal(queued, 20, 'the 20 good jobs that did not fit wait in the queue');
  assert.equal(queueMax(50), 250);
  assert.equal(queueMax(600), 2000);

  // next run: nothing new -> only the queue is read (not the 20 dropped jobs again)
  await q(`delete from public.ai_requests where user_id = $1`, [uid]);
  await q(`delete from public.usage_counters where user_id = $1`, [uid]);
  await q(`update public.jobs set first_seen = now() - interval '1 day' where id like 'inc%'`);
  const before = (await q(`select prefilter_seen_at from public.user_settings where user_id = $1`, [uid])).rows[0].prefilter_seen_at;
  await q(`update public.user_settings set prefilter_seen_at = now() - interval '3 hours' where user_id = $1`, [uid]);
  assert.ok(before);
  const since = (await q(`select prefilter_seen_at from public.user_settings where user_id = $1`, [uid])).rows[0].prefilter_seen_at;
  const pend = await pendingJobs(pg.pool, uid, 45, false, undefined, since);
  const mine = pend.filter((j) => j.id.startsWith('inc'));
  assert.equal(mine.length, 20, 'only the queued jobs (old dropped jobs are not read again)');
  assert.ok(mine.every((j) => j.id.startsWith('inc:')));
  // a brand-new job is read too
  await upsertJobs(pg.pool, fakeJobs(1, 'incnew'));
  assert.ok((await pendingJobs(pg.pool, uid, 45, false, undefined, since)).some((j) => j.id === 'incnew:0'));
  // profile changed -> full check (hash differs)
  await fillProfile(pg, uid, ['accountant'], ['excel']);
  await q(`delete from public.runs where user_id = $1`, [uid]); // the plan allows one run a day
  const s2: any = await prepareRun(d, await queuedRun(uid));
  assert.equal(s2.fullCheck, true);
  assert.ok(s2.pending >= 50, 'every job read again after a profile change');
});

test('daily purge: old / unseen jobs removed in batches unless someone applied, marked, has it as a good fit or in an open AI request', async () => {
  const cfg = testConfig();
  const uid = await newUser(pg, 'purge@example.com');
  await upsertJobs(pg.pool, fakeJobs(8, 'old'));
  await q(`update public.jobs set posted_at = now() - interval '100 days', first_seen = now() - interval '100 days' where id like 'old:%'`);
  await q(`update public.jobs set last_seen = now() - interval '30 days', posted_at = now() where id = 'old:7'`); // gone from the boards
  const run = (await queuedRun(uid)).id;
  await q(`insert into public.applications (user_id, job_id, channel, status) values ($1, 'old:0', 'unknown', 'listed')`, [uid]);
  await q(`insert into public.marks (user_id, job_id, mark) values ($1, 'old:1', 'hidden')`, [uid]);
  await q(`insert into public.matches (user_id, job_id, verdict, score) values ($1, 'old:2', 'apply', 80)`, [uid]);
  await q(`insert into public.matches (user_id, job_id, verdict, score) values ($1, 'old:3', 'skip', 10)`, [uid]);
  await q(`insert into public.ai_requests (custom_id, run_id, user_id, job_ids) values ($1, $2, $3, '{old:4}')`, [`${run}-p`, run, uid]);
  const removed = await purgeJobs(pg.pool, cfg);
  const left = (await q(`select id from public.jobs where id like 'old:%' order by id`)).rows.map((r) => r.id);
  assert.deepEqual(left, ['old:0', 'old:1', 'old:2', 'old:4']);
  assert.ok(removed >= 4);
  assert.equal(await n(`select count(*)::int n from public.matches where job_id = 'old:3'`), 0, 'skip answer went with its job');
  // a good fit nobody acted on is removed after KEEP_MATCHED_DAYS
  const purged2 = await purgeJobs(pg.pool, { ...cfg, db: { ...cfg.db, keepMatchedDays: 30 } });
  assert.equal(purged2, 1);
  await q(`delete from public.ai_requests where user_id = $1`, [uid]);
});

test('logs clean-up: old run logs, email bodies, older reports and skip texts', async () => {
  const uid = await newUser(pg, 'logs@example.com');
  const run = (await queuedRun(uid)).id;
  await q(`insert into public.run_logs (run_id, user_id, message, at) values ($1,$2,'old',now() - interval '20 days'), ($1,$2,'new',now())`, [run, uid]);
  await q(`insert into public.daily_summaries (user_id, day, report_html) values ($1, current_date - 1, '<p>old</p>'), ($1, current_date, '<p>new</p>')`, [uid]);
  await upsertJobs(pg.pool, fakeJobs(1, 'lg'));
  await q(`insert into public.matches (user_id, job_id, verdict, reasons, missing, created_at) values ($1,'lg:0','skip','r','m', now() - interval '5 days')`, [uid]);
  await q(`insert into public.email_log (user_id, kind, to_email, provider, status, html, created_at) values ($1,'digest','a@b.co','outbox','outbox','<p>x</p>', now() - interval '5 days')`, [uid]);
  await cleanupLogs(pg.pool);
  assert.deepEqual((await q(`select message from public.run_logs where run_id = $1`, [run])).rows.map((r) => r.message), ['new']);
  assert.deepEqual((await q(`select report_html from public.daily_summaries where user_id = $1 order by day`, [uid])).rows.map((r) => r.report_html), [null, '<p>new</p>']);
  assert.deepEqual((await q(`select reasons, missing from public.matches where user_id = $1`, [uid])).rows[0], { reasons: null, missing: null });
  assert.equal((await q(`select html from public.email_log where user_id = $1`, [uid])).rows[0].html, null);
});

test('DB_BUDGET_MB: over budget -> warning, oldest unused jobs removed first, used ones kept, file really shrinks', async () => {
  const cfg = testConfig();
  const uid = await newUser(pg, 'budget@example.com');
  const jobs = fakeJobs(6000, 'bud').map((j, i) => ({ ...j, description: `Job ${i} ` + Array.from({ length: 300 }, (_, k) => `word${(i * 31 + k * 7) % 997}`).join(' ') }));
  await upsertJobs(pg.pool, jobs);
  await q(`update public.jobs set first_seen = now() - make_interval(secs => 100000 - split_part(id, ':', 2)::int) where id like 'bud:%'`);
  await q(`insert into public.marks (user_id, job_id, mark) values ($1, 'bud:0', 'applied')`, [uid]); // the very oldest, but in use
  await q('vacuum full public.jobs');
  const size = await dbSizeMb(pg.pool);
  const budget = Math.floor(size - 3);
  const logs: string[] = [];
  const r = await trimToBudget(pg.pool, { ...cfg, db: { ...cfg.db, budgetMb: budget } }, (s) => logs.push(s));
  assert.ok(logs.some((l) => /WARNING: database is .* over the budget/.test(l)), 'warning logged');
  assert.ok(r.removed > 0);
  assert.ok(r.after < r.before, `size went down (${r.before.toFixed(1)} -> ${r.after.toFixed(1)} MB)`);
  assert.ok(r.after <= budget, `under the budget now (${r.after.toFixed(1)} <= ${budget})`);
  assert.equal(await n(`select count(*)::int n from public.jobs where id = 'bud:0'`), 1, 'job in use kept');
  // the oldest went first: the newest jobs are all still there
  assert.equal(await n(`select count(*)::int n from public.jobs where id in ('bud:5999','bud:5998','bud:5997')`), 3);
  assert.ok(await n(`select count(*)::int n from public.jobs where id in ('bud:1','bud:2','bud:3')`) < 3);
  // under budget: nothing happens
  const r2 = await trimToBudget(pg.pool, { ...cfg, db: { ...cfg.db, budgetMb: 10_000 } });
  assert.equal(r2.removed, 0);
  await q(`delete from public.jobs where id like 'bud:%' and id <> 'bud:0'`);
});

test('AI spend guard: at MONTHLY_AI_BUDGET_USD the run sends nothing to the AI, says "taking a short break", keeps good jobs waiting', async () => {
  const cfg = testConfig();
  cfg.ai = { ...cfg.ai, monthlyBudgetUsd: 1, priceInPerMTok: 0.1, priceOutPerMTok: 0.5, batch: true };
  await q('delete from public.usage_counters');
  const uid = await newUser(pg, 'spend@example.com');
  await fillProfile(pg, uid, ['python developer'], ['python']);
  await upsertJobs(pg.pool, fakeJobs(60, 'sp').filter((j) => /Python/.test(j.title)));
  // 15M input + 1M output tokens with batch pricing = (1.5 + 0.5) / 2 = $1.00
  await q(`select public.add_usage($1, 0, 0, 0, 0, 15000000, 1000000)`, [uid]);
  assert.equal(Number((await aiSpendThisMonth(pg.pool, cfg)).toFixed(4)), 1);
  const run = await queuedRun(uid);
  const s: any = await prepareRun(deps({ cfg }), run);
  assert.equal(s.toAi, 0);
  assert.equal(s.aiPaused, true);
  assert.ok(s.queued > 0, 'good jobs wait in the queue');
  const logs = (await q(`select message from public.run_logs where run_id = $1`, [run.id])).rows.map((r) => r.message);
  assert.ok(logs.includes(AI_BREAK_NOTE));
  assert.match(AI_BREAK_NOTE, /taking a short break/);
  // budget raised -> AI matching works again
  cfg.ai.monthlyBudgetUsd = 5;
  await q(`delete from public.runs where user_id = $1`, [uid]); // the plan allows one run a day
  await q(`update public.user_settings set prefilter_hash = null where user_id = $1`, [uid]);
  const s2: any = await prepareRun(deps({ cfg }), await queuedRun(uid));
  assert.ok(s2.toAi > 0);
  await q('delete from public.usage_counters');
});

test('free plan has the smallest daily AI allowance', async () => {
  const plans = (await q(`select id, max_ai_jobs_per_day from public.plans order by max_ai_jobs_per_day`)).rows;
  assert.equal(plans[0].id, 'free');
  assert.ok(plans.slice(1).every((p) => p.max_ai_jobs_per_day > plans[0].max_ai_jobs_per_day));
});

test('email cap (Resend free 100/day): digests wait near the cap, sign-in emails keep priority, waiting digests go out later', async () => {
  const cfg = testConfig();
  cfg.email = { ...cfg.email, dailyCap: 10, dailyHard: 12, loginReserve: 3, monthlyCap: 1000, monthlyHard: 1100 };
  await q('delete from public.email_log');
  const uid = await newUser(pg, 'cap@example.com');
  await setPlan(pg, uid, 'basic'); // the daily email is a paid perk (0016)
  await upsertJobs(pg.pool, fakeJobs(1, 'cap'));
  const runId = (await q(`insert into public.runs (user_id, status, trigger) values ($1, 'done', 'manual') returning id`, [uid])).rows[0].id;
  await q(`insert into public.matches (user_id, job_id, verdict, score, eligibility, scam_risk, reasons, missing, run_id) values ($1,'cap:0','apply',90,'yes','low','fits','',$2)`, [uid, runId]);
  await q(`insert into public.daily_summaries (user_id, day) values ($1, (now() at time zone 'utc')::date)`, [uid]);
  // 7 emails already today = dailyCap 10 - reserve 3: digests must wait, logins may go on
  await q(`insert into public.email_log (kind, to_email, provider, status) select 'login', 'x' || g || '@b.co', 'resend', 'sent' from generate_series(1, 7) g`);
  assert.deepEqual(await emailCounts(pg.pool), { today: 7, month: 7 });
  assert.equal(await canSendDigest(pg.pool, cfg), false);
  assert.equal(await canSendLogin(pg.pool, cfg), true);
  const mailer = recordingMailer();
  const d = { pool: pg.pool, cfg, mailer };
  const day = (await q(`select (now() at time zone 'utc')::date::text d`)).rows[0].d;
  const rows = [{ job: { title: 'Data Analyst', company: 'Acme', locationText: 'Remote', url: 'https://x', salary: null }, verdict: 'apply', score: 90, reasons: 'fits', mark: null }] as any;
  assert.equal(await maybeSendDigest(d, uid, day, rows), 'deferred');
  assert.equal(mailer.sent.length, 0);
  assert.equal((await q(`select digest_status from public.daily_summaries where user_id = $1`, [uid])).rows[0].digest_status, 'deferred');
  // the tick retries; still no room -> still waiting
  assert.equal(await retryDeferredDigests({ ...deps({ cfg }), mailer }), 0);
  // logins up to the hard limit, then refused
  await q(`insert into public.email_log (kind, to_email, provider, status) select 'login', 'y' || g || '@b.co', 'resend', 'sent' from generate_series(1, 5) g`);
  assert.equal(await canSendLogin(pg.pool, cfg), false, 'hard limit 12 reached');
  // a new day (old rows moved to yesterday) -> the waiting digest goes out
  await q(`update public.email_log set created_at = now() - interval '1 day' where kind = 'login'`);
  assert.equal(await retryDeferredDigests({ ...deps({ cfg }), mailer }), 1);
  assert.equal(mailer.sent.length, 1);
  assert.equal((await q(`select digest_status from public.daily_summaries where user_id = $1`, [uid])).rows[0].digest_status, 'sent');
  await q('delete from public.email_log');
});

test('one-shot tick and fetch: safe to run twice (second fetch is skipped, second tick finds nothing to do)', async () => {
  const cfg = testConfig();
  await q(`delete from public.fetch_runs`);
  const uid = await newUser(pg, 'once@example.com');
  await fillProfile(pg, uid, ['backend engineer'], ['python']);
  const d = deps({ cfg, sources: [fakeSource(fakeJobs(20, 'once'), 'oncesrc')], backupStorage: memStorage() });
  const f1 = await runOnce(d, 'fetch', 60_000);
  assert.equal(f1.fetched, true);
  assert.equal(await n(`select count(*)::int n from public.jobs where id like 'once:%'`), 20);
  assert.ok(await n(`select count(*)::int n from public.worker_state where key = 'maintenance'`) === 1, 'daily clean-up ran after the fetch');
  const f2 = await runOnce(d, 'fetch', 60_000);
  assert.equal(f2.fetched, false, 'second fetch the same day is skipped');
  await q(`insert into public.runs (user_id, status, trigger) values ($1, 'queued', 'manual')`, [uid]);
  const t1: any = await runOnce(d, 'tick', 60_000);
  assert.ok(t1.claimed >= 1 && t1.finished + t1.claimed >= 1);
  assert.equal((await q(`select status from public.runs where user_id = $1 order by id desc limit 1`, [uid])).rows[0].status, 'done');
  const t2: any = await runOnce(d, 'tick', 60_000);
  assert.equal(t2.claimed, 0);
  assert.equal(t2.cycles, 1);
  assert.equal(await n(`select count(*)::int n from public.runs where user_id = $1`, [uid]), 1, 'no extra runs');
  // the weekly backup ran once in these ticks, not twice
  assert.equal((d.backupStorage as any).files.size, 1);
});

