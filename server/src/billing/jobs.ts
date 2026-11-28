import type http from 'node:http';
import { hoursSinceState, setState } from '../maintenance.ts';
import { ownerAlert } from './alerts.ts';
import { processEvent } from './core.ts';
import { sendBillingEmail } from './emails.ts';
import { paypalCall, paypalProvider, paypalSyncEvent } from './paypal.ts';
import type { ProviderCtx } from './types.ts';

// Scheduled billing work, run from the API process (it holds the PayPal keys) every hour and from the worker tick;
// each part runs at most once per ~day (public.worker_state):
//  - reconcile: for every PayPal subscription that gives (or may give) access, GET it from PayPal and apply it through
//    the same path as webhooks. Fixes drift from missed webhooks (cancelled, suspended, failed payment, renewed).
//    Unchanged subscriptions are stored duplicates (no-op), see paypalSyncEvent.
//  - reminders: one email a few days before a subscription's FIRST renewal (we took the auto-renewal consent).
//  - consent records older than 3 years are removed.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function reconcilePaypal(ctx: ProviderCtx, o: { limit?: number; pauseMs?: number } = {}) {
  const out = { checked: 0, changed: 0, missing: 0, errors: 0 };
  if (!paypalProvider.enabled(ctx.cfg)) return out;
  const rows = (await ctx.pool.query(
    `select user_id, provider_subscription_id from public.subscriptions
      where provider = 'paypal' and provider_subscription_id is not null
        and (status in ('active','trialing','past_due','paused') or (status = 'canceled' and current_period_end > now()))
      order by coalesce(last_event_at, 'epoch') limit $1`, [o.limit ?? 500])).rows;
  for (const r of rows) {
    out.checked++;
    try {
      const s = await paypalCall(ctx, 'GET', `/v1/billing/subscriptions/${encodeURIComponent(r.provider_subscription_id)}`);
      const res = await processEvent(ctx, paypalProvider, paypalSyncEvent(ctx.cfg, s, 'reconcile'), { source: 'reconcile', resource: s });
      if (res.outcome !== 'duplicate' && !res.outcome.startsWith('ignored_old')) out.changed++;
    } catch (e) {
      if ((e as { status?: number }).status === 404) out.missing++; else out.errors++;
      ctx.log?.(`reconcile ${r.provider_subscription_id}: ${(e as Error).message}`);
    }
    if (o.pauseMs ?? 150) await sleep(o.pauseMs ?? 150); // gentle on PayPal's rate limits
  }
  if (out.missing || out.errors) {
    await ownerAlert(ctx, 'reconcile_problems', `PayPal nightly check: ${out.missing} missing, ${out.errors} errors`, [
      `Checked ${out.checked} PayPal subscriptions: ${out.changed} fixed, ${out.missing} not found at PayPal, ${out.errors} could not be read.`,
      'Missing ones may belong to the other environment (sandbox vs live). Look at the server log lines "reconcile I-...".',
    ], { everyMin: 24 * 60 });
  }
  return out;
}

export async function sendRenewalReminders(ctx: ProviderCtx, o: { days?: number } = {}) {
  let sent = 0;
  if (!ctx.mailer) return sent;
  const rows = (await ctx.pool.query(
    `select s.user_id, s.plan_id, s.provider, s.provider_subscription_id, s.current_period_end from public.subscriptions s
      where s.status = 'active' and not s.cancel_at_period_end and s.disputed_at is null and s.provider_subscription_id is not null
        and s.plan_id <> 'free' and s.current_period_end between now() + interval '12 hours' and now() + make_interval(days => $1::int)
        and not exists (select 1 from public.billing_emails e where e.kind = 'reminder' and e.ref = s.provider || ':' || s.provider_subscription_id)
      limit 200`, [o.days ?? 3])).rows;
  for (const r of rows) {
    const res = await sendBillingEmail(ctx, 'reminder', `${r.provider}:${r.provider_subscription_id}`, r.user_id,
      { planId: r.plan_id, provider: r.provider, nextDate: new Date(r.current_period_end) });
    if (res === 'sent') sent++;
  }
  return sent;
}

/** Runs whatever is due. Safe to call often (cheap when nothing is due). Never throws. */
export async function maybeBillingJobs(ctx: ProviderCtx, force = false) {
  const out: Record<string, unknown> = {};
  try {
    if (paypalProvider.enabled(ctx.cfg) && (force || (await hoursSinceState(ctx.pool, 'billing_reconcile')) >= 20)) {
      await setState(ctx.pool, 'billing_reconcile', { startedAt: new Date().toISOString() }); // claim first: one run per day
      out.reconcile = await reconcilePaypal(ctx);
      await setState(ctx.pool, 'billing_reconcile', out.reconcile);
    }
    if (ctx.mailer && (force || (await hoursSinceState(ctx.pool, 'billing_reminders')) >= 20)) {
      await setState(ctx.pool, 'billing_reminders', { startedAt: new Date().toISOString() });
      out.reminders = await sendRenewalReminders(ctx);
      await ctx.pool.query(`delete from public.checkout_consents where created_at < now() - interval '3 years'`);
      await setState(ctx.pool, 'billing_reminders', { sent: out.reminders });
    }
  } catch (e) {
    ctx.log?.(`billing jobs error: ${(e as Error).message}`);
    await ownerAlert(ctx, 'billing_jobs_error', 'Billing nightly jobs failed', [`Error: ${(e as Error).message.slice(0, 400)}`], { everyMin: 12 * 60 });
  }
  return out;
}

/** Hourly timer in the API process (first run a few minutes after start). Stops with the server. */
export function startBillingJobs(ctx: ProviderCtx, server?: http.Server) {
  const run = () => void maybeBillingJobs(ctx);
  const first = setTimeout(run, 5 * 60_000); first.unref();
  const every = setInterval(run, 60 * 60_000); every.unref();
  server?.on('close', () => { clearTimeout(first); clearInterval(every); });
}
