import type { ReportRow } from '../../src/db.ts';
import type { Candidate, Rejected } from '../../src/pipeline/prefilter.ts';
import type { ApplyChannel, Job, MatchResult } from '../../src/types.ts';
import zlib from 'node:zlib';
import type { Q } from './db.ts';
import { track } from './analytics.ts';
import { jobFromRow, type PlanRow, type UsageRow } from './mappers.ts';

// Postgres versions of the functions in src/db.ts, always scoped to one user.

const JOB_COLS = `id, source, source_id, url, apply_url, apply_email, title, company, location_text, countries,
  work_mode, employment_type, salary, description, description_z, posted_at, dedupe_key`;

/** Characters of a job description that are stored = what the AI reads (first 1,500, src/pipeline/match.ts). The free
 *  keyword score could read up to 8,000, but body words add at most a few points there; titles decide most. The text is stored deflate-compressed in
 *  description_z (Postgres' own compression only saved ~24 % on these short texts, deflate saves ~50 %).
 *  Measured: ~4.9 KB per job row before, ~1.3 KB after (research_notes/free-tier.md). Env JOB_DESCRIPTION_CHARS changes it. */
export const JOB_DESCRIPTION_CHARS = Math.max(500, Number(process.env.JOB_DESCRIPTION_CHARS) || 1500);

/** Compressed description (base64 for the JSON hand-over). Empty text -> null. */
export const packText = (s: string) => (s ? zlib.deflateRawSync(Buffer.from(s, 'utf8'), { level: 6 }).toString('base64') : null);

/** Cuts text to n UTF-16 units without leaving half of an emoji (a lone surrogate makes Postgres reject the JSON). */
export const cut = (s: string | null | undefined, n: number) => (s ?? '').slice(0, n).toWellFormed();

/** Shared jobs table: new jobs are added (a job whose dedupe key already exists is skipped), known ones get last_seen = now.
 *  Jobs hidden for everyone after reports (public.hidden_jobs, by id or dedupe key) are not stored again. */
export async function upsertJobs(q: Q, jobs: Job[]): Promise<{ added: number; seen: number }> {
  let added = 0, seen = 0;
  for (let i = 0; i < jobs.length; i += 500) {
    const chunk = jobs.slice(i, i + 500);
    const touched = await q.query('update public.jobs set last_seen = now() where id = any($1::text[])', [chunk.map((j) => j.id)]);
    seen += touched.rowCount ?? 0;
    const rows = chunk.map((j) => ({
      id: j.id, source: j.source, source_id: j.sourceId, url: j.url, apply_url: j.applyUrl, apply_email: j.applyEmail,
      title: cut(j.title, 500), company: cut(j.company, 300), location_text: cut(j.locationText, 500),
      countries: j.countries ?? [], work_mode: ['remote', 'hybrid', 'onsite'].includes(j.workMode) ? j.workMode : 'unknown',
      employment_type: j.employmentType, salary: j.salary, description_z: packText(cut(j.description, JOB_DESCRIPTION_CHARS)),
      posted_at: j.postedAt && !isNaN(Date.parse(j.postedAt)) ? j.postedAt : null, dedupe_key: j.dedupeKey,
    }));
    const ins = await q.query(
      `insert into public.jobs (${JOB_COLS})
       select id, source, source_id, url, apply_url, apply_email, title, company, coalesce(location_text, ''),
              coalesce(countries, '{}'), work_mode, employment_type, salary, '', decode(description_z, 'base64'), posted_at, dedupe_key
       from jsonb_to_recordset($1::jsonb) as x(id text, source text, source_id text, url text, apply_url text, apply_email text,
            title text, company text, location_text text, countries text[], work_mode text, employment_type text, salary text,
            description_z text, posted_at timestamptz, dedupe_key text)
       where not exists (select 1 from public.hidden_jobs h where h.job_id = x.id or h.dedupe_key = x.dedupe_key)
       on conflict do nothing`,
      [JSON.stringify(rows)],
    );
    added += ins.rowCount ?? 0;
  }
  return { added, seen };
}

export async function planFor(q: Q, uid: string): Promise<PlanRow> {
  return (await q.query('select * from public.user_entitlements($1)', [uid])).rows[0];
}

export async function usageToday(q: Q, uid: string): Promise<UsageRow> {
  const r = await q.query(
    `select candidates, ai_jobs, drafts, sends from public.usage_counters where user_id = $1 and day = (now() at time zone 'utc')::date`, [uid]);
  return r.rows[0] ?? { candidates: 0, ai_jobs: 0, drafts: 0, sends: 0 };
}

export async function addUsage(q: Q, uid: string, d: Partial<{ candidates: number; ai: number; drafts: number; sends: number; inTok: number; outTok: number }>) {
  await q.query('select public.add_usage($1,$2,$3,$4,$5,$6,$7)',
    [uid, d.candidates ?? 0, d.ai ?? 0, d.drafts ?? 0, d.sends ?? 0, d.inTok ?? 0, d.outTok ?? 0]);
}

/** A search only uses up the plan when it found candidates or sent jobs to the AI (or is still running);
 *  empty, failed or canceled searches do not. Used for the daily limit and the free lifetime limit. */
const COUNTED_RUN = `(status = 'running' or (status = 'done' and (coalesce((stats->>'toAi')::int, 0) > 0 or coalesce((stats->>'candidates')::int, 0) > 0)))`;

/** Runs that count against plans.runs_per_day today (UTC day). */
export async function runsToday(q: Q, uid: string, exceptRunId?: number): Promise<number> {
  const r = await q.query(
    `select count(*)::int n from public.runs where user_id = $1 and ${COUNTED_RUN}
       and created_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc' and id <> coalesce($2, -1)`,
    [uid, exceptRunId ?? null]);
  return r.rows[0].n;
}

/** Searches that count against plans.total_runs (Free: 3 in total). Counted since user_settings.free_searches_since
 *  (0016: the release time for existing users, the sign-up time for new ones), whatever plan the user had then. */
export async function searchesUsed(q: Q, uid: string, exceptRunId?: number): Promise<number> {
  const r = await q.query(
    `select count(*)::int n from public.runs where user_id = $1 and ${COUNTED_RUN}
       and created_at >= coalesce((select free_searches_since from public.user_settings where user_id = $1), '-infinity'::timestamptz)
       and id <> coalesce($2, -1)`,
    [uid, exceptRunId ?? null]);
  return r.rows[0].n;
}

/** Shown instead of a search when the free searches are used up (the app shows it as the paywall). */
export function totalLimitMessage(total: number): string {
  return `You've used your ${total} free searches. Pro searches for you twice a day, and your jobs stay right where they are.`;
}

/** null = this user may start a search now; otherwise why not (HTTP 429 text / canceled run reason).
 *  code 'total' = free searches used up (lifetime), 'daily' = today's searches used up. */
export async function searchBlock(q: Q, uid: string, plan: PlanRow, exceptRunId?: number): Promise<{ code: 'total' | 'daily'; message: string } | null> {
  const used = plan.total_runs != null ? await searchesUsed(q, uid, exceptRunId) : 0;
  if (plan.total_runs != null && used >= plan.total_runs) return { code: 'total', message: totalLimitMessage(plan.total_runs) };
  if (await runsToday(q, uid, exceptRunId) >= plan.runs_per_day) {
    return { code: 'daily', message: runLimitMessage(plan.id, plan.runs_per_day, new Date(), plan.total_runs != null ? plan.total_runs - used : null) };
  }
  return null;
}

/** Friendly text for "daily run limit reached": says when the next run is possible (UTC midnight) and offers an upgrade.
 *  freeLeft: free searches still left in total (Free plan). */
export function runLimitMessage(planId: string, runsPerDay: number, now: Date = new Date(), freeLeft: number | null = null): string {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  const mins = Math.max(1, Math.ceil((next - now.getTime()) / 60000));
  const h = Math.floor(mins / 60), m = mins % 60;
  const when = h >= 1 ? `about ${h} hour${h === 1 ? '' : 's'}${h < 3 && m >= 15 ? ` ${m} min` : ''}` : `${m} minute${m === 1 ? '' : 's'}`;
  const used = runsPerDay === 1 ? "today's search" : `your ${runsPerDay} searches for today`;
  return `You've used ${used}. Your next one is ready in ${when} (at midnight UTC). Your jobs stay right where they are.` +
    (freeLeft != null ? ` You have ${freeLeft} free search${freeLeft === 1 ? '' : 'es'} left.` : '') +
    (planId === 'free' ? ' Want more? Pro searches twice a day. You can upgrade any time on the Account tab.' : '');
}

/** Jobs this user's AI has not judged and that are not waiting in an AI request.
 *  Jobs dropped by the free rules are NOT stored per user (that was ~4 GB at 100 users). Instead:
 *  full = true (profile/settings changed, or first run): every job is checked again;
 *  otherwise only jobs first seen after `since` (the last check, minus 2 hours of overlap for fetches that were
 *  still writing) plus the user's waiting queue (good jobs that did not fit into an earlier AI allowance). */
export async function pendingJobs(q: Q, uid: string, maxAgeDays: number, full: boolean,
  page: { after: string; limit: number } = { after: '', limit: 1_000_000 }, since: Date | string | null = null): Promise<Job[]> {
  const incremental = !full && since != null;
  // Read in pages ordered by id (memory: a new user can have 100k+ pending jobs). The prefilter reads only the
  // first 8,000 characters of a description, so longer ones are cut here.
  const cols = JOB_COLS.split(',').map((c) => c.trim()).map((c) => (c === 'description' ? 'left(j.description, 8000) description' : 'j.' + c)).join(', ');
  // (description_z holds at most JOB_DESCRIPTION_CHARS characters, so it needs no cut.)
  const r = await q.query(
    `select ${cols} from public.jobs j
     left join public.matches m on m.job_id = j.id and m.user_id = $1
     where j.id > $4 and (m.job_id is null or ($3 and m.verdict = 'filtered'))
       and ($6::timestamptz is null or j.first_seen > $6::timestamptz - interval '2 hours'
            or exists (select 1 from public.prefilter_queue pq where pq.user_id = $1 and pq.job_id = j.id))
       and coalesce(j.posted_at, j.first_seen) > now() - make_interval(days => $2)
       and j.last_seen > now() - interval '21 days'
       and ${notReported('$1', 'j.id')}
       and not exists (select 1 from public.ai_requests a where a.user_id = $1
                        and a.status in ('pending','submitting','submitted','failed') and j.id = any(a.job_ids))
     order by j.id limit $5`,
    [uid, maxAgeDays, full, page.after, page.limit, incremental ? since : null]);
  return r.rows.map(jobFromRow);
}

export async function saveFiltered(q: Q, uid: string, runId: number, rejected: Rejected[]) {
  for (let i = 0; i < rejected.length; i += 1000) {
    const rows = rejected.slice(i, i + 1000).map((r) => ({ job_id: r.job.id, rule: r.ruleElig, reason: r.reason.slice(0, 300) }));
    await q.query(
      `insert into public.matches (user_id, job_id, rule_eligibility, verdict, reasons, run_id)
       select $1, job_id, rule, 'filtered', reason, $2 from jsonb_to_recordset($3::jsonb) as x(job_id text, rule text, reason text)
       on conflict (user_id, job_id) do update set rule_eligibility = excluded.rule_eligibility, reasons = excluded.reasons,
         run_id = excluded.run_id, created_at = now()
       where public.matches.verdict = 'filtered'`,
      [uid, runId, JSON.stringify(rows)]);
  }
}

/** Waiting good jobs kept per user (best prefilter score first): five days of the plan's AI allowance, 100..2,000.
 *  (Free plan 50/day -> 250 rows; a bigger queue would only hold jobs that are too old by the time the AI gets to them.) */
export const queueMax = (aiPerDay: number) => Math.max(100, Math.min(2000, aiPerDay * 5));
export const QUEUE_MAX = 2000;

/** Replaces the user's waiting queue with these candidates (the ones not sent to the AI this run). */
export async function saveQueue(q: Q, uid: string, waiting: Array<{ jobId: string; score: number }>, max = QUEUE_MAX) {
  await q.query('delete from public.prefilter_queue where user_id = $1', [uid]);
  const rows = [...waiting].sort((a, b) => b.score - a.score).slice(0, max);
  if (!rows.length) return;
  await q.query(
    `insert into public.prefilter_queue (user_id, job_id, score)
     select $1, x.job_id, x.score from jsonb_to_recordset($2::jsonb) as x(job_id text, score real)
     where exists (select 1 from public.jobs j where j.id = x.job_id) on conflict do nothing`,
    [uid, JSON.stringify(rows.map((r) => ({ job_id: r.jobId, score: r.score })))]);
}

export async function saveMatches(q: Q, uid: string, runId: number, results: MatchResult[],
  prefilter: Record<string, { score: number; ruleElig: string }>, model: string) {
  for (const m of results) {
    const p = prefilter[m.jobId] ?? { score: null, ruleElig: null };
    await q.query(
      `insert into public.matches (user_id, job_id, rule_eligibility, prefilter_score, score, verdict, eligibility, scam_risk, reasons, missing, model, run_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       on conflict (user_id, job_id) do update set rule_eligibility = excluded.rule_eligibility, prefilter_score = excluded.prefilter_score,
         score = excluded.score, verdict = excluded.verdict, eligibility = excluded.eligibility, scam_risk = excluded.scam_risk,
         reasons = excluded.reasons, missing = excluded.missing, model = excluded.model, run_id = excluded.run_id, created_at = now()`,
      [uid, m.jobId, p.ruleElig, p.score, m.score, m.verdict, m.eligibility, m.scamRisk, m.reasons.slice(0, 1000), m.missing.slice(0, 1000), model, runId]);
  }
}

export async function matchesToApply(q: Q, uid: string, minScore: number, includeListed: boolean): Promise<Array<{ job: Job; score: number }>> {
  const r = await q.query(
    `select j.*, m.score as m_score from public.matches m join public.jobs j on j.id = m.job_id
     left join public.applications a on a.user_id = m.user_id and a.job_id = m.job_id
     left join public.marks k on k.user_id = m.user_id and k.job_id = m.job_id
     where m.user_id = $1 and m.verdict = 'apply' and m.score >= $2 and m.eligibility <> 'no' and m.scam_risk = 'low'
       and (a.job_id is null or ($3 and a.status = 'listed')) and k.job_id is null and ${notReported('m.user_id', 'm.job_id')}
     order by m.score desc limit 500`,
    [uid, minScore, includeListed]);
  return r.rows.map((row) => ({ job: jobFromRow(row), score: row.m_score }));
}

export async function saveApplication(q: Q, uid: string, runId: number, jobId: string, channel: ApplyChannel, status: string, target: string | null, gmailId: string | null = null) {
  await q.query(
    `insert into public.applications (user_id, job_id, channel, status, target, gmail_id, run_id) values ($1,$2,$3,$4,$5,$6,$7)
     on conflict (user_id, job_id) do update set channel = excluded.channel, status = excluded.status, target = excluded.target,
       gmail_id = excluded.gmail_id, run_id = excluded.run_id, created_at = now()`,
    [uid, jobId, channel, status, target, gmailId, runId]);
  if (status === 'sent' || status === 'drafted') await track(q, 'job_applied', uid, { how: status });
}

/** Jobs the user reported (hidden for them at once) or that enough people reported (hidden for everyone).
 *  uid / job: SQL expressions for the user id and the job id. Migration 0017. */
export const notReported = (uid: string, job: string) =>
  `not exists (select 1 from public.job_reports jr where jr.user_id = ${uid} and jr.job_id = ${job})
   and not exists (select 1 from public.hidden_jobs hj where hj.job_id = ${job})`;

/** The user's good fits and maybes (apply/maybe), each with visible = may the API show its details.
 *  Plans with results_per_run (Free: 20) show only the best N jobs of each search; the rest are counted but locked,
 *  and their details never leave the server. The rule is applied when reading, so upgrading lifts it at once.
 *  Jobs the user already acted on (a mark other than hidden, or an email drafted or sent) stay visible, so a tracker kept
 *  on a paid plan does not vanish after a downgrade. Uses $1 = user id. */
export const VISIBLE_MATCHES = `select r.*, (lim.n is null or r.rn <= lim.n
      or exists (select 1 from public.marks k where k.user_id = r.user_id and k.job_id = r.job_id and k.mark <> 'hidden')
      or exists (select 1 from public.applications a where a.user_id = r.user_id and a.job_id = r.job_id and a.status in ('drafted','sent'))) visible
    from (select m.*, row_number() over (partition by m.run_id order by m.score desc nulls last, m.job_id) rn
          from public.matches m where m.user_id = $1 and m.verdict in ('apply','maybe') and ${notReported('m.user_id', 'm.job_id')}) r
    cross join (select results_per_run n from public.user_entitlements($1)) lim`;

/** Same rows as src/db.ts reportRows. runIds = null means all runs. Only jobs the plan may show (VISIBLE_MATCHES). */
export async function reportRows(q: Q, uid: string, runIds: number[] | null): Promise<ReportRow[]> {
  const r = await q.query(
    `with v as (${VISIBLE_MATCHES})
     select j.*, m.score m_score, m.verdict m_verdict, m.eligibility m_elig, m.scam_risk m_scam, m.reasons m_reasons,
            m.missing m_missing, m.run_id m_run, m.created_at m_created, a.channel a_channel, a.status a_status,
            a.target a_target, k.mark k_mark
     from v m join public.jobs j on j.id = m.job_id
     left join public.applications a on a.user_id = m.user_id and a.job_id = m.job_id
     left join public.marks k on k.user_id = m.user_id and k.job_id = m.job_id
     where m.visible and ($2::bigint[] is null or m.run_id = any($2::bigint[]))
     order by m.score desc limit 3000`,
    [uid, runIds]);
  return r.rows.map((x) => ({
    job: jobFromRow(x), score: x.m_score, verdict: x.m_verdict, eligibility: x.m_elig, scamRisk: x.m_scam,
    reasons: x.m_reasons ?? '', missing: x.m_missing ?? '', channel: x.a_channel, status: x.a_status, target: x.a_target,
    runId: x.m_run, mark: x.k_mark, foundAt: x.m_created instanceof Date ? x.m_created.toISOString() : x.m_created,
  }));
}

/** true when this job is one of the user's matches that the plan keeps locked (Free: beyond the 20 best of its search). */
export async function isLockedMatch(q: Q, uid: string, jobId: string): Promise<boolean> {
  const r = await q.query(`with v as (${VISIBLE_MATCHES}) select 1 from v where job_id = $2 and not visible`, [uid, jobId]);
  return !!r.rowCount;
}

/** minScore: the user's minimum match score; "apply" below it counts as a maybe (isGoodFit in src/report.ts). */
// "Jobs seen" is the same number for everyone and counting ~75k rows took ~170 ms on every app load (measured on
// production): counted at most once per 10 minutes per database pool.
const jobsCount = new WeakMap<object, { at: number; n: number }>();
async function jobsInDb(q: Q): Promise<number> {
  const hit = jobsCount.get(q);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.n;
  const n = (await q.query('select count(*)::int n from public.jobs')).rows[0].n as number;
  jobsCount.set(q, { at: Date.now(), n });
  return n;
}

/** Counts for Home. fits/maybes count only jobs the plan shows; locked = good fits and maybes found but kept
 *  locked by the plan (Free: beyond the 20 best of each search), shown as "+N more" in the app. */
export async function totals(q: Q, uid: string, minScore = 0) {
  const [r, jobs] = await Promise.all([q.query(
    `with v as (${VISIBLE_MATCHES})
     select (select count(*)::int from public.matches where user_id = $1 and verdict <> 'filtered') evaluated,
       (select count(*)::int from v where visible and verdict = 'apply' and coalesce(score, 0) >= $2) fits,
       (select count(*)::int from v where visible and (verdict = 'maybe' or (verdict = 'apply' and coalesce(score, 0) < $2))) maybes,
       (select count(*)::int from v where not visible and verdict = 'apply' and coalesce(score, 0) >= $2) locked_fits,
       (select count(*)::int from v where not visible and (verdict = 'maybe' or (verdict = 'apply' and coalesce(score, 0) < $2))) locked_maybes,
       (select count(*)::int from public.applications where user_id = $1 and status in ('drafted','sent')) drafted`, [uid, minScore]), jobsInDb(q)]);
  const t = r.rows[0];
  return { jobsInDb: jobs, evaluated: t.evaluated, fits: t.fits, maybes: t.maybes, drafted: t.drafted,
    locked: { fits: t.locked_fits, maybes: t.locked_maybes } };
}

export async function runLog(q: Q, runId: number, uid: string, message: string, level: 'info' | 'warn' | 'error' = 'info') {
  await q.query('insert into public.run_logs (run_id, user_id, level, message) values ($1,$2,$3,$4)', [runId, uid, level, message.slice(0, 2000)]);
}

/** Simple sliding-window rate limit kept in the database (survives restarts, works with several machines). */
export async function rateLimit(q: Q, uid: string, action: string, max: number, windowSec: number): Promise<boolean> {
  const r = await q.query(
    `select count(*)::int n from public.rate_events where user_id = $1 and action = $2 and at > now() - make_interval(secs => $3)`,
    [uid, action, windowSec]);
  if (r.rows[0].n >= max) return false;
  await q.query('insert into public.rate_events (user_id, action) values ($1,$2)', [uid, action]);
  return true;
}

export type { Candidate };
