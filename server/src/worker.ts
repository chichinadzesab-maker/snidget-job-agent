import type { Gmail } from '../../src/gmail.ts';
import { matchChunk, matchSystemPrompt } from '../../src/pipeline/match.ts';
import { prefilter, type Candidate } from '../../src/pipeline/prefilter.ts';
import { buildReportHtml, countRows, headline, regroupByScore } from '../../src/report.ts';
import type { Source } from '../../src/sources/common.ts';
import type { ApplyChannel, Job } from '../../src/types.ts';
import { processDirect, pollBatches, recoverSubmitting, retryFailed, submitPending, type AiBackend } from './ai.ts';
import { applyForRun } from './apply.ts';
import type { Config } from './config.ts';
import { tx, type Pool } from './db.ts';
import { hoursSinceFetch, sharedFetch } from './fetch.ts';
import { clampToPlan, prefilterHash, profileFromRow, settingsFromRow } from './mappers.ts';
import { addUsage, pendingJobs, planFor, queueMax, reportRows, runLog, saveQueue, searchBlock, usageToday } from './repo.ts';
import { aiBudgetState } from './budget.ts';
import type { Storage } from './storage.ts';
import { maybeSendDigest } from './digest.ts';
import type { Mailer } from './email.ts';
import { maybeMaintenance, dailyMaintenance, purgeAgeDays } from './maintenance.ts';
import { maybeBackup } from './backup.ts';
import { loadTaste } from './feedback.ts';
import { track } from './analytics.ts';
import { maybeBillingJobs } from './billing/jobs.ts';

// The worker: shared fetch -> schedule -> claim runs -> per-user prefilter -> pooled AI -> apply -> daily summary.
// Every step is safe to repeat (upserts keyed by (user_id, job_id), status checks before each change).

export interface WorkerDeps {
  pool: Pool;
  cfg: Config;
  ai: AiBackend;
  sources: Source[];
  storage: Storage;
  resolve?: (job: Job) => Promise<{ channel: ApplyChannel; target: string | null }>;
  gmailFor?: (uid: string) => Promise<Gmail | null>;
  mailer?: Mailer; // daily digest email (none = no digest)
  backupStorage?: Storage; // private bucket 'backups' (weekly user-data backup; none = off)
  log?: (s: string) => void;
}

const RETRY_MIN = [1, 5, 30];
/** Shown to users when the monthly AI budget is used up (MONTHLY_AI_BUDGET_USD). */
export const AI_BREAK_NOTE = 'Our AI matcher is taking a short break. Your new jobs were checked with the free filters, and the best ones are saved: the AI will look at them as soon as it is back (usually at the start of next month).';
const PREPARE_PAGE = 5000; // pending jobs read per database query while preparing a run

/** Step B: queue today's scheduled run for every user whose local run hour has come (fallback for pg_cron). */
export async function enqueueScheduled(pool: Pool): Promise<number> {
  const r = await pool.query(`
    with tz as (select name from pg_timezone_names),
    u as (
      select s.user_id, s.run_hour, coalesce((select name from tz where tz.name = s.timezone), 'UTC') zone
      from public.user_settings s join public.profiles p on p.id = s.user_id
      where not s.paused and p.onboarding_done
        -- the daily automatic search is a paid perk (plans.allow_schedule; Free: off, a saved schedule simply waits)
        and (select e.allow_schedule from public.user_entitlements(s.user_id) e)
    )
    insert into public.runs (user_id, status, trigger)
    select u.user_id, 'queued', 'schedule' from u
    where extract(hour from now() at time zone u.zone) >= u.run_hour
      and not exists (select 1 from public.runs r where r.user_id = u.user_id and r.trigger = 'schedule'
                        and (r.created_at at time zone u.zone)::date = (now() at time zone u.zone)::date)
      and not exists (select 1 from public.runs r where r.user_id = u.user_id and r.status in ('queued','running'))
      -- a manual run earlier today may already have used the plan's runs for the day
      and (select count(*) from public.runs r where r.user_id = u.user_id
             and (r.status = 'running' or (r.status = 'done' and (coalesce((r.stats->>'toAi')::int, 0) > 0 or coalesce((r.stats->>'candidates')::int, 0) > 0)))
             and r.created_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc')
          < (select e.runs_per_day from public.user_entitlements(u.user_id) e)
    returning id`);
  return r.rowCount ?? 0;
}

/** Step C claim: several workers may run; SKIP LOCKED gives each run to exactly one of them. */
export async function claimRuns(pool: Pool, limit: number): Promise<any[]> {
  const r = await pool.query(`
    update public.runs set status = 'running', started_at = coalesce(started_at, now()), attempts = attempts + 1,
      phase = case when phase = 'queued' then 'prepare' else phase end
    where id in (
      select id from public.runs where status = 'queued' and (next_attempt_at is null or next_attempt_at <= now())
      order by created_at limit $1 for update skip locked)
    returning *`, [limit]);
  return r.rows;
}

async function failOrRetry(pool: Pool, run: any, e: Error, log: (s: string) => void) {
  const msg = e.message.slice(0, 500);
  log(`  ! run ${run.id} failed (attempt ${run.attempts}): ${msg}`);
  await runLog(pool, run.id, run.user_id, `Error: ${msg}`, 'error').catch(() => {});
  if (run.attempts < 3) {
    await pool.query(`update public.runs set status = 'queued', error = $2, next_attempt_at = now() + make_interval(mins => $3) where id = $1`,
      [run.id, msg, RETRY_MIN[run.attempts - 1] ?? 30]);
  } else {
    await pool.query(`update public.runs set status = 'failed', error = $2, finished_at = now() where id = $1`, [run.id, msg]);
  }
}

async function loadUser(d: WorkerDeps, uid: string) {
  const prof = (await d.pool.query('select * from public.profiles where id = $1', [uid])).rows[0];
  const sets = (await d.pool.query('select * from public.user_settings where user_id = $1', [uid])).rows[0];
  if (!prof || !sets) return null;
  const plan = await planFor(d.pool, uid);
  const gmailConn = (await d.pool.query('select 1 from public.gmail_connections where user_id = $1 and revoked_at is null', [uid])).rowCount;
  const gmailOn = d.cfg.gmail.enabled && d.cfg.gmail.sendEnabled && !!gmailConn;
  const base = settingsFromRow(sets, { provider: d.cfg.ai.provider === 'claude-cli' ? 'claude-cli' : 'anthropic', model: d.cfg.ai.model, chunkSize: d.cfg.ai.chunkSize });
  return { prof, sets, plan, gmailOn, profile: profileFromRow(prof), base };
}

async function finish(pool: Pool, runId: number, status: 'done' | 'failed' | 'canceled', error: string | null, stats: object) {
  await pool.query(`update public.runs set status = $2, phase = 'done', error = $3, finished_at = now(),
                    stats = coalesce(stats, '{}'::jsonb) || $4::jsonb where id = $1`, [runId, status, error, JSON.stringify(stats)]);
}

/** Prefilter + create AI requests for one run (one transaction, one user at a time). */
export async function prepareRun(d: WorkerDeps, run: any) {
  const uid = run.user_id;
  const u = await loadUser(d, uid);
  if (!u) return finish(d.pool, run.id, 'canceled', 'Account not found', {});
  if (run.trigger === 'schedule' && u.plan.allow_schedule === false) {
    return finish(d.pool, run.id, 'canceled', 'The daily automatic search comes with Pro.', {});
  }
  const block = await searchBlock(d.pool, uid, u.plan, run.id); // daily limit, and Free's 3 searches in total
  if (block) return finish(d.pool, run.id, 'canceled', block.message, {});
  const p = u.profile;
  if (!p.targetRoles.length && !p.searchTerms.length && !p.skills.length) {
    return finish(d.pool, run.id, 'failed', 'Your profile is empty. Upload your CV or add job titles first.', {});
  }
  // Spend guard (MONTHLY_AI_BUDGET_USD): when this month's estimated AI cost reached the budget, the run still
  // checks new jobs with the free rules, but sends none to the AI; good jobs wait in the queue for later.
  const budget = await aiBudgetState(d.pool, d.cfg);
  const stats = await tx(d.pool, async (c) => {
    await c.query('select pg_advisory_xact_lock(hashtextextended($1::text, 7))', [uid]); // one prepare per user at a time
    const usage = await usageToday(c, uid);
    const clamped = clampToPlan(u.base, u.plan, usage, u.gmailOn);
    const settings = clamped.settings;
    const aiAllowance = budget.paused ? 0 : clamped.aiAllowance;
    const hash = prefilterHash(p, settings);
    // Full check when the profile/settings changed or never checked; otherwise only jobs new since the last check.
    const full = hash !== u.sets.prefilter_hash || !u.sets.prefilter_seen_at;
    // Memory: pending jobs are read and prefiltered in pages; dropped jobs are only counted (not stored per user:
    // that did not fit a 500 MB database) and only the candidates are kept (with a shorter description: the AI reads only the first 1,500 characters).
    const all: Candidate[] = [];
    let pending = 0, filtered = 0, after = '';
    const why = { title: 0, place: 0, workMode: 0, age: 0 }; // why jobs were dropped (shown when nothing matched)
    const noCap = { ...settings, limits: { ...settings.limits, maxCandidatesPerRun: Number.MAX_SAFE_INTEGER, maxPerCompany: Number.MAX_SAFE_INTEGER } };
    const taste = await loadTaste(c, uid); // thumbs up/down: re-orders the free score, a few examples go to the AI
    for (;;) {
      const page = await pendingJobs(c, uid, settings.limits.maxJobAgeDays, full, { after, limit: PREPARE_PAGE }, u.sets.prefilter_seen_at);
      if (!page.length) break;
      after = page[page.length - 1].id;
      pending += page.length;
      const r = prefilter(page, p, noCap, taste);
      filtered += r.rejected.length;
      for (const x of r.rejected) {
        if (x.reason === 'too old') why.age++;
        else if (x.reason.endsWith('work not wanted')) why.workMode++;
        else if (x.reason === 'no keyword match' || x.reason === 'avoided title word') why.title++;
        else why.place++;
      }
      for (const x of r.top) all.push({ ...x, job: { ...x.job, description: x.job.description.slice(0, 1600) } });
      if (page.length < PREPARE_PAGE) break;
    }
    // Same choice as prefilter(): best score first, at most maxPerCompany * 2 per company, maxCandidatesPerRun in total.
    all.sort((a, b) => b.score - a.score);
    const perCompany = new Map<string, number>();
    const top: Candidate[] = [], deferred: Candidate[] = [];
    for (const x of all) {
      const key = x.job.company.toLowerCase(), n = perCompany.get(key) ?? 0;
      if (top.length < settings.limits.maxCandidatesPerRun && n < settings.limits.maxPerCompany * 2) { top.push(x); perCompany.set(key, n + 1); }
      else deferred.push(x);
    }
    const toAi = top.slice(0, aiAllowance);
    const system = matchSystemPrompt(p, settings, taste);
    let n = 0;
    for (let i = 0; i < toAi.length; i += d.cfg.ai.chunkSize) {
      const { batch, prompt } = matchChunk(toAi, i, d.cfg.ai.chunkSize);
      const pre = Object.fromEntries(batch.map((x) => [x.job.id, { score: x.score, ruleElig: x.ruleElig }]));
      await c.query(
        `insert into public.ai_requests (custom_id, run_id, user_id, job_ids, prefilter, system, prompt) values ($1,$2,$3,$4,$5,$6,$7)
         on conflict (custom_id) do nothing`,
        [`${run.id}-${n++}`, run.id, uid, batch.map((x) => x.job.id), JSON.stringify(pre), system, prompt]);
    }
    if (toAi.length) await addUsage(c, uid, { candidates: toAi.length, ai: toAi.length });
    const waiting = [...top.slice(toAi.length), ...deferred];
    await saveQueue(c, uid, waiting.map((x) => ({ jobId: x.job.id, score: x.score })), queueMax(u.plan.max_ai_jobs_per_day));
    // now() = start of this transaction, so jobs written by a fetch during this prepare are seen next time.
    await c.query('update public.user_settings set prefilter_hash = $2, prefilter_seen_at = now() where user_id = $1', [uid, hash]);
    const s = { pending, filtered, candidates: top.length, deferred: deferred.length, toAi: toAi.length,
      limitedByPlan: budget.paused ? 0 : top.length - toAi.length, aiRequests: n, plan: u.plan.id, fullCheck: full,
      queued: Math.min(waiting.length, queueMax(u.plan.max_ai_jobs_per_day)), aiPaused: budget.paused, why };
    await c.query(`update public.runs set phase = $2, stats = $3::jsonb where id = $1`, [run.id, toAi.length ? 'ai' : 'apply', JSON.stringify(s)]);
    return s;
  });
  await runLog(d.pool, run.id, uid, `${stats.pending} new jobs checked: ${stats.filtered} filtered out by free rules, ${stats.toAi} sent to the AI` +
    (stats.limitedByPlan ? ` (${stats.limitedByPlan} more wait: daily limit of your plan)` : '') + '.');
  if (stats.aiPaused) await runLog(d.pool, run.id, uid, AI_BREAK_NOTE, 'warn');
  if (stats.toAi) await runLog(d.pool, run.id, uid, d.ai.kind === 'batch' ? 'AI is checking your matches (batch mode, usually under an hour)…' : 'AI is checking your matches…');
  return stats;
}

/** Apply step + daily summary, then the run is done. */
export async function completeRun(d: WorkerDeps, run: any) {
  const uid = run.user_id;
  const u = await loadUser(d, uid);
  if (!u) return finish(d.pool, run.id, 'canceled', 'Account not found', {});
  const usage = await usageToday(d.pool, uid);
  const { settings } = clampToPlan(u.base, u.plan, usage, u.gmailOn);
  const ai = (await d.pool.query(`select count(*) filter (where status = 'succeeded')::int ok, count(*) filter (where status = 'dead')::int dead
                                  from public.ai_requests where run_id = $1`, [run.id])).rows[0];
  const applyStats = await applyForRun({ pool: d.pool, storage: d.storage, resolve: d.resolve, gmailFor: d.gmailFor, gmailSendEnabled: d.cfg.gmail.sendEnabled && d.cfg.gmail.enabled }, run.id, u.profile, settings, u.plan);
  const summary = await writeSummary(d, uid, u.profile, u.sets.timezone ?? 'UTC');
  await runLog(d.pool, run.id, uid, summary.headline);
  try {
    const digest = await maybeSendDigest(d, uid, summary.day, summary.rows);
    if (digest === 'sent') await runLog(d.pool, run.id, uid, 'Daily email sent.');
    if (digest === 'deferred') await runLog(d.pool, run.id, uid, "Daily email is waiting: today's email limit is almost used. It will be sent later.");
    if (digest === 'failed') await runLog(d.pool, run.id, uid, 'Daily email could not be sent; the next run tries again.', 'warn');
  } catch (e) { await runLog(d.pool, run.id, uid, `Daily email error: ${(e as Error).message}`, 'warn'); }
  await finish(d.pool, run.id, 'done', null, { aiChunksOk: ai.ok, aiChunksFailed: ai.dead, ...summary.counts, ...applyStats });
  await track(d.pool, 'search_finished', uid, { fits: Number((summary.counts as any)?.fits) || 0 });
  // AI requests are kept for 7 days for support; their prompt texts are already removed.
}

/** Step E end: one summary row per user per day (also served as the "report" page). */
export async function writeSummary(d: WorkerDeps, uid: string, profile: ReturnType<typeof profileFromRow>, timezone: string) {
  const day = (await d.pool.query(`select (now() at time zone coalesce((select name from pg_timezone_names where name = $1), 'UTC'))::date d`, [timezone])).rows[0].d;
  const runIds = (await d.pool.query(
    `select id from public.runs where user_id = $1 and (created_at at time zone coalesce((select name from pg_timezone_names where name = $2), 'UTC'))::date = $3::date`,
    [uid, timezone, day])).rows.map((r) => r.id);
  const minScore = (await d.pool.query('select min_score from public.user_settings where user_id = $1', [uid])).rows[0]?.min_score ?? 60;
  const rows = regroupByScore(await reportRows(d.pool, uid, runIds), minScore);
  const counts = countRows(rows);
  const title = `Job report — ${new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`;
  const html = buildReportHtml(profile, rows, counts, title);
  const head = headline(counts);
  await d.pool.query(
    `insert into public.daily_summaries (user_id, day, run_id, counts, headline, report_html) values ($1,$2,$3,$4,$5,$6)
     on conflict (user_id, day) do update set run_id = excluded.run_id, counts = excluded.counts, headline = excluded.headline,
       report_html = excluded.report_html, created_at = now()`,
    [uid, day, runIds[runIds.length - 1] ?? null, JSON.stringify(counts), head, html]);
  return { day, counts, headline: head, rows };
}

/** Runs whose AI requests are all finished move on to the apply step. */
export async function finishAiRuns(d: WorkerDeps): Promise<number> {
  const ready = (await d.pool.query(`
    update public.runs set phase = 'apply' where id in (
      select r.id from public.runs r where r.status = 'running' and r.phase = 'ai'
        and not exists (select 1 from public.ai_requests a where a.run_id = r.id and a.status in ('pending','submitting','submitted','failed'))
      for update skip locked)
    returning *`)).rows;
  for (const run of ready) {
    try { await completeRun(d, run); } catch (e) { await failOrRetry(d.pool, run, e as Error, d.log ?? (() => {})); }
  }
  return ready.length;
}

/** Stuck work goes back to the queue; old rows are cleaned up. */
export async function janitor(pool: Pool) {
  await pool.query(`update public.runs set status = case when attempts >= 3 then 'failed' else 'queued' end,
                      error = 'interrupted (worker restart?)', finished_at = case when attempts >= 3 then now() end
                    where status = 'running' and phase in ('prepare','apply') and started_at < now() - interval '2 hours'`);
  // Batches can take up to 24 h; after 26 h give up on what is left.
  await pool.query(`update public.ai_requests set status = 'dead', error = 'timed out' where status in ('pending','submitting','submitted','failed')
                    and run_id in (select id from public.runs where status = 'running' and phase = 'ai' and started_at < now() - interval '26 hours')`);
  // Direct mode (no batch id) interrupted mid-call.
  await pool.query(`update public.ai_requests set status = 'failed', error = 'interrupted' where status = 'submitted' and batch_id is null
                    and updated_at < now() - interval '30 minutes'`);
  await pool.query(`delete from public.oauth_states where expires_at < now()`);
  await pool.query(`delete from public.rate_events where at < now() - interval '2 days'`);
  await pool.query(`delete from public.run_logs where at < now() - interval '30 days'`);
  await pool.query(`delete from public.ai_requests where status in ('succeeded','dead') and updated_at < now() - interval '7 days'`);
}

/** Daily shared fetch, guarded by an advisory lock so only one worker fetches. */
export async function maybeFetch(d: WorkerDeps, force = false): Promise<boolean> {
  const h = await hoursSinceFetch(d.pool);
  const utcHour = new Date().getUTCHours();
  if (!force && !(h === Infinity || h >= 26 || (h >= d.cfg.worker.fetchEveryHours && utcHour >= d.cfg.worker.fetchHourUtc))) return false;
  const c = await d.pool.connect();
  try {
    const got = (await c.query('select pg_try_advisory_lock(70011) ok')).rows[0].ok;
    if (!got) return false;
    try {
      await sharedFetch(d.pool, d.sources, { concurrency: d.cfg.worker.fetchConcurrency, log: d.log, maxAgeDays: await purgeAgeDays(d.pool, d.cfg) });
      await dailyMaintenance(d.pool, d.cfg, d.log); // purge old jobs + logs, then the DB_BUDGET_MB check
    } finally {
      await c.query('select pg_advisory_unlock(70011)');
    }
    return true;
  } finally {
    c.release();
  }
}

/** One full pass of the worker. Returns counts for logs/tests. */
export async function workerCycle(d: WorkerDeps, opts: { fetch?: boolean; forceFetch?: boolean } = {}) {
  const log = d.log ?? (() => {});
  const out = { fetched: false, enqueued: 0, claimed: 0, submitted: null as string | null, polled: 0, retried: 0, direct: 0, finished: 0, digests: 0 };
  if (opts.fetch !== false) out.fetched = await maybeFetch(d, opts.forceFetch);
  out.enqueued = await enqueueScheduled(d.pool);
  await janitor(d.pool);
  await recoverSubmitting(d.pool, d.ai, 120, log);
  for (const run of await claimRuns(d.pool, d.cfg.worker.claimLimit)) {
    out.claimed++;
    try {
      if (run.phase === 'apply') await completeRun(d, run);
      else if (run.phase === 'ai') continue; // AI requests already exist; finishAiRuns moves it on
      else {
        const s = await prepareRun(d, run);
        if (s && !s.toAi) {
          const fresh = (await d.pool.query('select * from public.runs where id = $1', [run.id])).rows[0];
          if (fresh.status === 'running' && fresh.phase === 'apply') await completeRun(d, fresh);
        }
      }
    } catch (e) {
      await failOrRetry(d.pool, run, e as Error, log);
    }
  }
  if (d.ai.kind === 'batch') {
    out.submitted = await submitPending(d.pool, d.ai, d.cfg.ai.maxBatchRequests, log);
    out.polled = await pollBatches(d.pool, d.ai, log);
  } else {
    out.direct = await processDirect(d.pool, d.ai, 50, log);
  }
  out.retried = await retryFailed(d.pool, d.ai, 50, log);
  out.finished = await finishAiRuns(d);
  out.digests = await retryDeferredDigests(d);
  // Daily clean-up (when no fetch ran it today) and the weekly backup; both cheap no-ops when not due.
  try { await maybeMaintenance(d.pool, d.cfg, log); } catch (e) { log(`maintenance error: ${(e as Error).message}`); }
  try { await maybeBackup(d.pool, d.cfg, d.backupStorage, log); } catch (e) { log(`backup error: ${(e as Error).message}`); }
  // Billing: first-renewal reminders (and the PayPal reconcile where the PayPal keys are set); once a day, never throws.
  if (d.cfg.mode === 'production') await maybeBillingJobs({ cfg: d.cfg, pool: d.pool, fetchImpl: fetch, mailer: d.mailer, log });
  return out;
}

/** Digests that waited for the email cap (Resend free: 100/day) are sent when there is room again (same or next day). */
export async function retryDeferredDigests(d: WorkerDeps, limit = 20): Promise<number> {
  if (!d.mailer) return 0;
  const rows = (await d.pool.query(`select s.user_id, s.day::text as day, coalesce(st.timezone, 'UTC') tz, coalesce(st.min_score, 60) min_score
    from public.daily_summaries s join public.user_settings st on st.user_id = s.user_id
    where s.digest_status = 'deferred' and s.emailed_at is null and s.day >= (now() at time zone 'utc')::date - 1
    order by s.created_at limit $1`, [limit])).rows;
  let sent = 0;
  for (const r of rows) {
    const runIds = (await d.pool.query(
      `select id from public.runs where user_id = $1 and (created_at at time zone coalesce((select name from pg_timezone_names where name = $2), 'UTC'))::date = $3::date`,
      [r.user_id, r.tz, r.day])).rows.map((x) => x.id);
    const rowsR = regroupByScore(await reportRows(d.pool, r.user_id, runIds), r.min_score);
    const o = await maybeSendDigest(d, r.user_id, r.day, rowsR);
    if (o === 'sent') sent++;
    else if (o === 'deferred') break; // still no room: try again on a later tick
    else if (o !== 'failed') await d.pool.query(`update public.daily_summaries set digest_status = $3 where user_id = $1 and day = $2::date`, [r.user_id, r.day, o]);
  }
  return sent;
}

/** One-shot worker for cron hosts (GitHub Actions): kind 'fetch' = shared fetch (if due) + daily clean-up;
 *  kind 'tick' = schedule, claim, prepare, AI submit/poll, apply, digests, clean-up/backup when due, then return.
 *  Repeats worker cycles while there is work, but stops starting new work after budgetMs. */
export async function runOnce(d: WorkerDeps, kind: 'fetch' | 'tick', budgetMs: number, force = false) {
  const log = d.log ?? (() => {});
  const t0 = Date.now();
  if (kind === 'fetch') {
    const h = await hoursSinceFetch(d.pool);
    if (!force && h < d.cfg.worker.fetchEveryHours) { log(`Fetch skipped: last shared fetch ${h.toFixed(1)} h ago (FETCH_EVERY_HOURS=${d.cfg.worker.fetchEveryHours}).`); return { fetched: false, cycles: 0, ms: Date.now() - t0 }; }
    const fetched = await maybeFetch(d, true);
    return { fetched, cycles: 0, ms: Date.now() - t0 };
  }
  let cycles = 0;
  const totals = { enqueued: 0, claimed: 0, polled: 0, direct: 0, finished: 0, digests: 0 };
  for (;;) {
    const o = await workerCycle(d, { fetch: false });
    cycles++;
    for (const k of Object.keys(totals) as Array<keyof typeof totals>) totals[k] += (o as any)[k] ?? 0;
    const more = o.claimed > 0 || o.direct > 0 || o.finished > 0;
    if (!more || Date.now() - t0 > budgetMs) break;
  }
  return { fetched: false, cycles, ...totals, ms: Date.now() - t0 };
}

/** Runs workerCycle forever (tick every cfg.worker.tickMs; sooner while AI work is open). */
export function startWorker(d: WorkerDeps): { stop(): Promise<void>; kick(): void } {
  let stopped = false, timer: NodeJS.Timeout | null = null, running: Promise<unknown> | null = null;
  const loop = async () => {
    if (stopped) return;
    running = workerCycle(d).catch((e) => (d.log ?? console.error)(`worker cycle error: ${(e as Error).message}`));
    await running;
    running = null;
    if (!stopped) timer = setTimeout(loop, d.cfg.worker.tickMs);
  };
  timer = setTimeout(loop, 500);
  return {
    async stop() { stopped = true; if (timer) clearTimeout(timer); if (running) await running; },
    kick() { if (!running && !stopped) { if (timer) clearTimeout(timer); timer = setTimeout(loop, 50); } },
  };
}

export { addUsage };
