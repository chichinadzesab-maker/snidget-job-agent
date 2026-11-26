import type { Config } from './config.ts';
import type { Pool, Q } from './db.ts';
import { purgeAnalytics } from './analytics.ts';

// Keeps the database small enough for the Supabase Free plan (500 MB). Runs once a day (after the shared fetch,
// or from the hourly tick when it is due). Everything is deleted in batches, so no statement runs for long.
// Numbers behind the defaults: research_notes/free-tier.md.

const BATCH = 5000;

export async function getState(q: Q, key: string): Promise<{ value: any; updatedAt: Date } | null> {
  const r = await q.query('select value, updated_at from public.worker_state where key = $1', [key]);
  return r.rows[0] ? { value: r.rows[0].value, updatedAt: r.rows[0].updated_at } : null;
}
export async function setState(q: Q, key: string, value: unknown) {
  await q.query(`insert into public.worker_state (key, value, updated_at) values ($1, $2, now())
                 on conflict (key) do update set value = excluded.value, updated_at = now()`, [key, JSON.stringify(value)]);
}
export async function hoursSinceState(q: Q, key: string): Promise<number> {
  const s = await getState(q, key);
  return s ? (Date.now() - new Date(s.updatedAt).getTime()) / 3_600_000 : Infinity;
}

/** A job is "in use" when a user applied, marked it, it is waiting in an AI request, or (until keepMatchedDays) it is
 *  one of a user's good fits / maybes. Jobs in use are never removed by the age rules. */
const IN_USE = (keepMatchedParam: string) => `(
     exists (select 1 from public.applications a where a.job_id = j.id)
  or exists (select 1 from public.marks k where k.job_id = j.id)
  or exists (select 1 from public.ai_requests r where r.status in ('pending','submitting','submitted','failed') and j.id = any(r.job_ids))
  or (j.first_seen > now() - make_interval(days => ${keepMatchedParam})
      and exists (select 1 from public.matches m where m.job_id = j.id and m.verdict in ('apply','maybe'))))`;

/** The oldest job age any active user asks for (settings "max job age"), capped at cfg.db.jobMaxAgeDays. */
export async function purgeAgeDays(q: Q, cfg: Config): Promise<number> {
  const r = await q.query(`select max(max_job_age_days)::int d from public.user_settings where not paused`);
  return Math.min(cfg.db.jobMaxAgeDays, r.rows[0].d ?? 45);
}

/** Removes jobs that are too old for every user or gone from the job boards, unless a user still uses them. */
export async function purgeJobs(pool: Pool, cfg: Config, log: (s: string) => void = () => {}): Promise<number> {
  const age = await purgeAgeDays(pool, cfg);
  let total = 0;
  for (;;) {
    const r = await pool.query(
      `delete from public.jobs where id in (
         select j.id from public.jobs j
         where (coalesce(j.posted_at, j.first_seen) < now() - make_interval(days => $1)
                or j.last_seen < now() - make_interval(days => $2))
           and not ${IN_USE('$3')}
         limit $4)`, [age, cfg.db.jobUnseenDays, cfg.db.keepMatchedDays, BATCH]);
    total += r.rowCount ?? 0;
    if ((r.rowCount ?? 0) < BATCH) break;
  }
  if (total) log(`  Purge: ${total} old jobs removed (older than ${age} days or not seen for ${cfg.db.jobUnseenDays} days, not used by anyone)`);
  return total;
}

/** Old logs and big text columns nobody reads any more. */
export async function cleanupLogs(pool: Pool): Promise<Record<string, number>> {
  const n = async (sql: string) => (await pool.query(sql)).rowCount ?? 0;
  return {
    runLogs: await n(`delete from public.run_logs where at < now() - interval '14 days'`),
    emailBodies: await n(`update public.email_log set html = null, text_body = null where (html is not null or text_body is not null) and created_at < now() - interval '3 days'`),
    emailLog: await n(`delete from public.email_log where created_at < now() - interval '40 days'`), // the monthly cap needs this month
    webhooks: await n(`delete from public.webhook_events where received_at < now() - interval '90 days'`),
    // only the newest report is shown (/report); older days keep their counts and headline
    reportHtml: await n(`update public.daily_summaries s set report_html = null where s.report_html is not null
                           and exists (select 1 from public.daily_summaries n where n.user_id = s.user_id and n.day > s.day)`),
    fetchRuns: await n(`delete from public.fetch_runs where started_at < now() - interval '30 days'`),
    loginTokens: await n(`delete from public.login_tokens_used where expires_at < now()`),
    // "skip" answers are kept only so the AI does not judge the job again; their texts are not shown anywhere.
    skipTexts: await n(`update public.matches set reasons = null, missing = null where verdict = 'skip' and (reasons is not null or missing is not null) and created_at < now() - interval '3 days'`),
    analytics: await purgeAnalytics(pool),
    usage: await n(`delete from public.usage_counters where day < (now() at time zone 'utc')::date - 400`),
    aiBatches: await n(`delete from public.ai_batches where status in ('processed','canceled') and created_at < now() - interval '30 days'
                          and not exists (select 1 from public.ai_requests r where r.batch_id = ai_batches.id)`),
  };
}

export async function dbSizeMb(q: Q): Promise<number> {
  return Number((await q.query('select pg_database_size(current_database()) b')).rows[0].b) / 1048576;
}

/** Over DB_BUDGET_MB: logs a warning and removes the OLDEST jobs nobody uses (no application, mark, open AI request or
 *  good fit) until the database is under 90 % of the budget, then compacts the jobs and matches tables
 *  (VACUUM FULL: deleted rows do not make the file smaller by themselves; it locks those tables for a few seconds). */
export async function trimToBudget(pool: Pool, cfg: Config, log: (s: string) => void = () => {}): Promise<{ before: number; after: number; removed: number }> {
  const budget = cfg.db.budgetMb;
  const before = await dbSizeMb(pool);
  let size = before, removed = 0;
  if (budget <= 0 || size <= budget) return { before, after: size, removed };
  log(`  ! WARNING: database is ${size.toFixed(0)} MB, over the budget of ${budget} MB (DB_BUDGET_MB). Removing the oldest unused jobs.`);
  for (let round = 0; round < 5 && size > budget; round++) {
    const t = (await pool.query(`select pg_total_relation_size('public.jobs') + pg_total_relation_size('public.matches') b,
                                        (select count(*) from public.jobs)::int n`)).rows[0];
    if (!t.n) break;
    const perJob = Math.max(500, Number(t.b) / t.n);
    let want = Math.max(500, Math.ceil(((size - budget * 0.9) * 1048576) / perJob));
    let got = 0;
    while (want > 0) {
      const r = await pool.query(
        `delete from public.jobs where id in (
           select j.id from public.jobs j where not ${IN_USE('$1')} order by j.first_seen, j.id limit $2)`,
        [cfg.db.keepMatchedDays, Math.min(BATCH, want)]);
      const k = r.rowCount ?? 0;
      got += k; want -= k;
      if (k === 0) break;
    }
    removed += got;
    await pool.query('vacuum full public.jobs');
    await pool.query('vacuum full public.matches');
    await pool.query('vacuum full public.prefilter_queue');
    size = await dbSizeMb(pool);
    if (got === 0) break;
  }
  log(`  Budget trim: removed ${removed} jobs, database ${before.toFixed(0)} MB -> ${size.toFixed(0)} MB (budget ${budget} MB)${size > budget ? ' - STILL OVER: user data is big, consider Supabase Pro' : ''}`);
  return { before, after: size, removed };
}

/** The whole daily clean-up. Returns what it did (also stored in worker_state 'maintenance'). */
export async function dailyMaintenance(pool: Pool, cfg: Config, log: (s: string) => void = () => {}) {
  const t0 = Date.now();
  const purged = await purgeJobs(pool, cfg, log);
  const logs = await cleanupLogs(pool);
  await pool.query('vacuum analyze public.jobs').catch(() => {}); // lets new rows reuse the freed space
  const trim = await trimToBudget(pool, cfg, log);
  const out = { purged, logs, sizeMb: Math.round(trim.after), trimmed: trim.removed, ms: Date.now() - t0 };
  await setState(pool, 'maintenance', out);
  log(`  Maintenance done: database ${out.sizeMb} MB (budget ${cfg.db.budgetMb} MB), ${purged + trim.removed} jobs removed, ${out.ms} ms`);
  return out;
}

export async function maybeMaintenance(pool: Pool, cfg: Config, log?: (s: string) => void) {
  if (await hoursSinceState(pool, 'maintenance') < 20) return null;
  return dailyMaintenance(pool, cfg, log);
}
