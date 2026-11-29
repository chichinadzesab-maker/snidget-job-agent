import type { ReportRow } from '../../src/db.ts';
import type { Config } from './config.ts';
import type { Pool } from './db.ts';
import { canSendDigest } from './budget.ts';
import { digestEmail, sendEmail, unsubscribeUrl, type Mailer } from './email.ts';

// Daily digest: one email per user per day ("I found N good fits today" + top 5), sent after a run finishes,
// only when the user's daily email is on (user_settings.email_report_to_self) and there is at least one good fit.
// daily_summaries.emailed_at makes it once a day, even with several runs or several workers.

export type DigestOutcome = 'sent' | 'no-mailer' | 'off' | 'no-fits' | 'already' | 'failed' | 'deferred';

/** rows: today's report rows, already regrouped with the user's minimum score (regroupByScore). */
export async function maybeSendDigest(d: { pool: Pool; cfg: Config; mailer?: Mailer }, uid: string, day: string, rows: ReportRow[]): Promise<DigestOutcome> {
  if (!d.mailer) return 'no-mailer';
  const u = (await d.pool.query(
    `select s.email_report_to_self on_, p.name, coalesce(a.email, p.email) email from public.user_settings s
     join public.profiles p on p.id = s.user_id join auth.users a on a.id = s.user_id where s.user_id = $1`, [uid])).rows[0];
  if (!u || !u.on_ || !u.email) return 'off';
  // The daily email is a paid perk (plans.allow_schedule; Free: no daily email).
  const plan = (await d.pool.query('select allow_schedule from public.user_entitlements($1)', [uid])).rows[0];
  if (plan && plan.allow_schedule === false) return 'off';
  const fits = rows.filter((r) => r.verdict === 'apply' && r.mark !== 'hidden').sort((a, b) => b.score - a.score);
  if (!fits.length) return 'no-fits';
  const maybes = rows.filter((r) => r.verdict === 'maybe' && r.mark !== 'hidden').length;
  // Free email plan (Resend: 100/day): near the daily cap the digest waits; the worker sends it later today
  // (retryDeferredDigests) so sign-in emails always find room.
  if (!(await canSendDigest(d.pool, d.cfg))) {
    await d.pool.query(`update public.daily_summaries set digest_status = 'deferred' where user_id = $1 and day = $2::date and emailed_at is null`, [uid, day]);
    return 'deferred';
  }
  // Claim today's digest first, so two workers never both send it.
  const claimed = await d.pool.query(
    `update public.daily_summaries set emailed_at = now() where user_id = $1 and day = $2::date and emailed_at is null returning 1`, [uid, day]);
  if (!claimed.rowCount) return 'already';
  const msg = digestEmail(
    { brand: d.cfg.email.brand, postalAddress: d.cfg.email.postalAddress, appUrl: d.cfg.appUrl }, u.email,
    String(u.name ?? '').trim().split(/\s+/)[0] ?? '', fits.length, maybes,
    fits.slice(0, 5).map((r) => ({ title: r.job.title, company: r.job.company, location: r.job.locationText ?? '', score: r.score, reasons: r.reasons, url: r.job.url, salary: r.job.salary })),
    unsubscribeUrl(d.cfg.appUrl, d.cfg.sessionSecret, uid));
  const r = await sendEmail(d.pool, d.mailer, 'digest', uid, msg);
  if (!r.ok) {
    // Let a later run today try again.
    await d.pool.query(`update public.daily_summaries set emailed_at = null, digest_status = 'failed' where user_id = $1 and day = $2::date`, [uid, day]);
    return 'failed';
  }
  await d.pool.query(`update public.daily_summaries set digest_status = 'sent' where user_id = $1 and day = $2::date`, [uid, day]);
  return 'sent';
}
