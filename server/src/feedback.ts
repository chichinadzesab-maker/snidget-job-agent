import { jobBadges, remoteRegion, type Badge } from '../../src/pipeline/badges.ts';
import { TASTE_REASONS, type TasteItem, type TasteReason, type Vote } from '../../src/pipeline/taste.ts';
import type { Job } from '../../src/types.ts';
import type { Pool, Q } from './db.ts';
import { isLockedMatch, rateLimit } from './repo.ts';

// Thumbs up/down on matches, job badges and the gentle weekly progress on Home.
// Kept out of http.ts on purpose: http.ts only calls feedbackRoute() and jobExtras(). Notes: docs/FEATURES-FEEDBACK-BADGES.md.

export class FeedbackError extends Error {
  status: number;
  constructor(status: number, msg: string) { super(msg); this.status = status; }
}

/** Votes the matching uses (newest first). 60 is plenty for the prefilter nudge; the prompt takes 10 of them. */
export async function loadTaste(q: Q, uid: string, limit = 60): Promise<TasteItem[]> {
  const r = await q.query(
    `select vote, reason, title, company, location from public.match_feedback where user_id = $1 order by created_at desc limit $2`, [uid, limit]);
  return r.rows.map((x) => ({ vote: x.vote, reason: x.reason, title: x.title, company: x.company, location: x.location }));
}

export async function votesByJob(q: Q, uid: string): Promise<Map<string, { vote: Vote; reason: TasteReason | null }>> {
  const r = await q.query('select job_id, vote, reason from public.match_feedback where user_id = $1', [uid]);
  return new Map(r.rows.map((x) => [x.job_id, { vote: x.vote, reason: x.reason }]));
}

/** vote null = take the vote back. reason only goes with a thumbs down (optional). */
export async function saveFeedback(pool: Pool, uid: string, body: any): Promise<{ ok: true; vote: Vote | null; reason: TasteReason | null }> {
  const jobId = body?.jobId;
  if (typeof jobId !== 'string' || !/^[^\u0000-\u001f\u007f]{1,300}$/.test(jobId)) throw new FeedbackError(400, 'Bad job');
  const vote = body?.vote ?? null;
  if (![null, 'up', 'down'].includes(vote)) throw new FeedbackError(400, 'Bad vote');
  const reason = body?.reason ?? null;
  if (reason !== null && !(TASTE_REASONS as string[]).includes(reason)) throw new FeedbackError(400, 'Bad reason');
  if (!(await rateLimit(pool, uid, 'feedback', 600, 3600))) throw new FeedbackError(429, "That's a lot of votes in one hour. Please take a short break and try again.");
  if (vote === null) {
    await pool.query('delete from public.match_feedback where user_id = $1 and job_id = $2', [uid, jobId]);
    return { ok: true, vote: null, reason: null };
  }
  // Locked jobs (Free: beyond the 20 best of a search) were never shown, so they can't be voted on.
  if (await isLockedMatch(pool, uid, jobId)) throw new FeedbackError(404, 'Job not found');
  // Only jobs this user was shown (a match row) can be voted on; title/company/location are copied from the job.
  const r = await pool.query(
    `insert into public.match_feedback (user_id, job_id, vote, reason, title, company, location)
     select $1, j.id, $3, $4, left(j.title, 300), left(j.company, 200), left(coalesce(j.location_text, ''), 300)
     from public.jobs j join public.matches m on m.job_id = j.id and m.user_id = $1 where j.id = $2
     on conflict (user_id, job_id) do update set vote = excluded.vote, reason = excluded.reason, created_at = now()`,
    [uid, jobId, vote, vote === 'down' ? reason : null]);
  if (!r.rowCount) throw new FeedbackError(404, 'Job not found');
  return { ok: true, vote, reason: vote === 'down' ? reason : null };
}

export interface WeeklyProgress {
  /** Applications (first "I applied" mark or a sent email) this week, Monday to Sunday in the user's time zone. */
  thisWeek: number;
  lastWeek: number;
  /** Weeks in a row with at least one application, counting this week if it has one, else up to last week. */
  streak: number;
  /** All-time count (0 = the card stays hidden: nothing to nag about). */
  total: number;
  /** The last 8 weeks, oldest first, this week last. */
  weeks: number[];
}

export async function weeklyProgress(q: Q, uid: string): Promise<WeeklyProgress> {
  const tzRow = (await q.query('select timezone from public.user_settings where user_id = $1', [uid])).rows[0];
  let tz = typeof tzRow?.timezone === 'string' && tzRow.timezone ? tzRow.timezone : 'UTC';
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { tz = 'UTC'; }
  const r = await q.query(
    `with ev as (
       select job_id, applied_at at time zone $2 t from public.marks where user_id = $1 and applied_at is not null and mark <> 'hidden'
       union all
       select job_id, created_at at time zone $2 from public.applications where user_id = $1 and status = 'sent'),
     firsts as (select job_id, min(t) t from ev group by job_id)
     select (date_trunc('week', now() at time zone $2))::date::text this_week,
            coalesce(json_agg(json_build_object('w', wk, 'n', n)) filter (where wk is not null), '[]') weeks,
            (select count(*)::int from firsts) total
     from (select date_trunc('week', t)::date::text wk, count(*)::int n from firsts
           where t > (now() at time zone $2) - interval '400 days' group by 1) x`,
    [uid, tz]);
  const row = r.rows[0];
  const byWeek = new Map<string, number>((typeof row.weeks === 'string' ? JSON.parse(row.weeks) : row.weeks).map((x: any) => [x.w, x.n]));
  const weekKey = (i: number) => { const d = new Date(row.this_week + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - 7 * i); return d.toISOString().slice(0, 10); };
  const count = (i: number) => byWeek.get(weekKey(i)) ?? 0;
  let streak = 0;
  for (let i = count(0) ? 0 : 1; i < 60 && count(i) > 0; i++) streak++;
  return { thisWeek: count(0), lastWeek: count(1), streak, total: row.total, weeks: Array.from({ length: 8 }, (_, k) => count(7 - k)) };
}

/** Extra fields for each job in GET /api/jobs: badges (free text rules), remote limit and the user's vote. */
export function jobExtras(job: Job, score: number | null, votes?: Map<string, { vote: Vote; reason: TasteReason | null }>):
  { badges: Badge[]; remoteRegion: string | null; vote?: Vote | null; voteReason?: TasteReason | null } {
  const v = votes?.get(job.id);
  return {
    badges: jobBadges(job, { score }), remoteRegion: remoteRegion(job),
    ...(votes ? { vote: v?.vote ?? null, voteReason: v?.reason ?? null } : {}),
  };
}

/** The routes of this module. Returns the JSON answer, or undefined when the path is not ours. */
export async function feedbackRoute(pool: Pool, uid: string, route: string, json: () => Promise<any>): Promise<unknown | undefined> {
  switch (route) {
    case 'POST /api/jobs/feedback': return saveFeedback(pool, uid, await json());
    case 'GET /api/progress': return weeklyProgress(pool, uid);
  }
  return undefined;
}
