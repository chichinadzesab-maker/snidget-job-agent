import { sendEmail } from '../email.ts';
import type { ProviderCtx } from './types.ts';

// Owner alerts for money events that need a human: duplicate subscription (refund it), dispute, chargeback,
// webhook verification failures piling up, a billing handler error, PayPal checkout down, reconcile drift we
// could not fix. Same inbox as the uptime alerts (supabase/migrations/0014_uptime.sql): hello@snidget.online,
// overridable with OWNER_ALERT_EMAIL.
// Throttled per key (public.billing_alerts) and capped per day, so a flood can never spam the inbox. Only events
// that passed signature checks (or our own failures) can raise one, except the verification-failure spike, which
// has one fixed key.

export const alertAddress = () => process.env.OWNER_ALERT_EMAIL?.trim() || 'hello@snidget.online';
const DAILY_CAP = 40;

/** area: the word in the subject tag and footer (default 'billing'; job reports use 'jobs'). */
export interface AlertOpts { everyMin?: number; area?: string }

/** Sends at most one alert per key every `everyMin` minutes (default 60). Never throws. Returns true when sent. */
export async function ownerAlert(ctx: Pick<ProviderCtx, 'pool' | 'mailer' | 'log' | 'cfg'>, key: string, subject: string, lines: string[], o: AlertOpts = {}): Promise<boolean> {
  const everyMin = o.everyMin ?? 60;
  try {
    const r = await ctx.pool.query(
      `with old as (select suppressed from public.billing_alerts where key = $1)
       insert into public.billing_alerts as a (key, last_sent_at, suppressed) values ($1, now(), 0)
       on conflict (key) do update set last_sent_at = now(), suppressed = 0
         where a.last_sent_at < now() - make_interval(mins => $2::int)
       returning (select suppressed from old) as before`, [key.slice(0, 200), everyMin]);
    if (!r.rowCount) {
      await ctx.pool.query('update public.billing_alerts set suppressed = suppressed + 1 where key = $1', [key.slice(0, 200)]);
      return false;
    }
    const today = (await ctx.pool.query(`select count(*)::int n from public.email_log where kind = 'alert' and created_at > now() - interval '1 day'`)).rows[0].n;
    const before = Number(r.rows[0].before ?? 0);
    const text = [...lines, '', before ? `(${before} more like this were not emailed during the quiet period.)` : '',
      `Alert key: ${key}. Sent at most once every ${everyMin} minutes.`, `Snidget ${o.area ?? 'billing'}, ${new Date().toISOString()}`].filter((l, i, a) => l || a[i - 1]).join('\n');
    ctx.log?.(`OWNER ALERT: ${subject}`);
    if (!ctx.mailer || today >= DAILY_CAP) { console.error(`owner alert (not emailed${ctx.mailer ? ': daily cap' : ': no mailer'}): ${subject}`); return false; }
    const esc = (s: string) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);
    const res = await sendEmail(ctx.pool, ctx.mailer, 'alert', null, {
      to: alertAddress(), subject: `[Snidget ${o.area ?? 'billing'}] ${subject}`.slice(0, 200), text,
      html: `<pre style="font:14px/1.5 ui-monospace,Consolas,monospace;white-space:pre-wrap">${esc(text)}</pre>`,
    });
    return res.ok;
  } catch (e) {
    console.error(`owner alert failed (${subject}): ${(e as Error).message}`);
    return false;
  }
}
