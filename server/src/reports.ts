import type { Config } from './config.ts';
import type { Pool } from './db.ts';
import type { Mailer } from './email.ts';
import { ownerAlert } from './billing/alerts.ts';
import { isLockedMatch, rateLimit } from './repo.ts';

// "Report this job" (small link on the job card, src/ui/app.js). Migration 0017.
// The job is hidden for the reporter at once (public.job_reports is read by repo.ts notReported); after
// HIDE_AFTER reports from different people it is hidden for everyone (public.hidden_jobs) and not stored again.
// The owner gets an email (owner-alert helper, throttled) for reports, and one when a job is hidden for everyone.

export const HIDE_AFTER = 3;
const REASONS = ['scam', 'broken', 'other'] as const;

export class ReportError extends Error {
  status: number;
  constructor(status: number, msg: string) { super(msg); this.status = status; }
}

export interface ReportDeps { pool: Pool; cfg: Config; mailer?: Mailer; log?: (s: string) => void }

const clean = (s: unknown, n: number) => String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, n);

export async function reportJob(d: ReportDeps, uid: string, body: any): Promise<{ ok: true; hiddenForAll: boolean }> {
  const { pool } = d;
  const jobId = body?.jobId;
  if (typeof jobId !== 'string' || !/^[^\u0000-\u001f\u007f]{1,300}$/.test(jobId)) throw new ReportError(400, 'Bad job');
  const reason = body?.reason ?? null;
  if (reason !== null && !(REASONS as readonly string[]).includes(reason)) throw new ReportError(400, 'Bad reason');
  if (!(await rateLimit(pool, uid, 'job-report', 30, 86400))) throw new ReportError(429, "That's a lot of reports for one day. Thank you! Please try again tomorrow.");
  // Only jobs this user was shown (a match row, not locked by the plan) can be reported.
  if (await isLockedMatch(pool, uid, jobId)) throw new ReportError(404, 'Job not found');
  const job = (await pool.query(
    `select j.id, j.title, j.company, j.url, j.apply_url, j.source, j.dedupe_key
     from public.jobs j join public.matches m on m.job_id = j.id and m.user_id = $1 where j.id = $2`, [uid, jobId])).rows[0];
  if (!job) throw new ReportError(404, 'Job not found');
  const ins = await pool.query(
    `insert into public.job_reports (job_id, user_id, reason) values ($1, $2, $3) on conflict (job_id, user_id) do nothing`,
    [jobId, uid, reason]);
  if (!ins.rowCount) return { ok: true, hiddenForAll: false }; // reported before: nothing new
  const n = (await pool.query('select count(*)::int n from public.job_reports where job_id = $1', [jobId])).rows[0].n as number;
  const ctx = { pool, cfg: d.cfg, mailer: d.mailer, log: d.log };
  const about = [`Job: ${clean(job.title, 200)} at ${clean(job.company, 120)}`, `Source: ${clean(job.source, 60)}`,
    `Listing: ${clean(job.url, 500)}`, job.apply_url && job.apply_url !== job.url ? `Apply link: ${clean(job.apply_url, 500)}` : '',
    `Job id: ${clean(jobId, 300)}`, `Reports so far: ${n} (hidden for everyone at ${HIDE_AFTER})`, reason ? `Reason: ${reason}` : ''].filter(Boolean);
  let hiddenForAll = false;
  if (n >= HIDE_AFTER) {
    const h = await pool.query(
      `insert into public.hidden_jobs (job_id, dedupe_key, reports) values ($1, $2, $3)
       on conflict (job_id) do update set reports = excluded.reports returning (xmax = 0) as fresh`, [jobId, job.dedupe_key, n]);
    hiddenForAll = true;
    if (h.rows[0]?.fresh) {
      await ownerAlert(ctx, `job-hidden:${jobId}`, `Job hidden for everyone after ${n} reports`,
        [...about, '', 'It no longer shows for any user and is not stored again. To undo:',
          `delete from public.hidden_jobs where job_id = '${clean(jobId, 300).replace(/'/g, "''")}';`], { area: 'jobs', everyMin: 24 * 60 });
    }
  } else {
    await ownerAlert(ctx, 'job-report', 'A user reported a job', [...about, '', 'Hidden for this user. Nothing else changes until more people report it.'],
      { area: 'jobs', everyMin: 60 });
  }
  return { ok: true, hiddenForAll };
}

/** The routes of this module. Returns the JSON answer, or undefined when the path is not ours. */
export async function reportRoute(d: ReportDeps, uid: string, route: string, json: () => Promise<any>): Promise<unknown | undefined> {
  if (route === 'POST /api/jobs/report') return reportJob(d, uid, await json());
  return undefined;
}
