import { trackBilling } from '../analytics.ts';
import type { Config } from '../config.ts';
import { tx, type Pool } from '../db.ts';
import { ownerAlert } from './alerts.ts';
import { sendBillingEmail } from './emails.ts';
import type { BillingProvider, NormalizedEvent, ProviderCtx, ProviderId, SubRow, SubState } from './types.ts';

// Provider-neutral webhook handling. Every provider's events land here after the signature check.
//  - Idempotency: public.webhook_events.event_id is the primary key. Paddle ids are stored as they are (old rows stay
//    valid); other providers get a "provider:" prefix so ids can never collide (no table change needed).
//  - Order: delivery order is never guaranteed. subscriptions.last_event_at holds the time of the newest applied
//    event; an older event for the same subscription is ignored.
//  - A user has ONE subscriptions row. Events of a different (older or ended) subscription never overwrite a
//    subscription that currently gives access.

export interface WebhookResult { status: number; outcome: string }

export const storedEventId = (provider: ProviderId, id: string) => (provider === 'paddle' ? id : `${provider}:${id}`);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Q = { query: Pool['query'] };

/** Stores the event once and applies it. Answers 200 for events we cannot use (so the provider stops retrying), 500 only on our own failure. */
export async function processEvent(ctx: ProviderCtx, provider: BillingProvider | null, ev: NormalizedEvent, payload: unknown): Promise<WebhookResult> {
  const { pool } = ctx;
  const id = storedEventId(ev.provider, ev.eventId);
  const inserted = await pool.query(
    `insert into public.webhook_events (event_id, provider, event_type, occurred_at, payload) values ($1,$2,$3,$4,$5)
     on conflict (event_id) do nothing returning event_id`,
    [id, ev.provider, ev.type, ev.occurredAt, payload ?? {}]);
  if (!inserted.rowCount) {
    const prev = (await pool.query('select processed_at from public.webhook_events where event_id = $1', [id])).rows[0];
    if (prev?.processed_at) return { status: 200, outcome: 'duplicate' };
    // received before but processing failed: try again below
  }
  let applied: Applied;
  try {
    applied = await applyEvent(pool, ctx.cfg, ev, !!provider?.cancel);
    let { outcome } = applied;
    const { userId, cancelSub, cancelReason } = applied;
    if (outcome === 'applied' && userId && ev.kind === 'subscription') {
      const a = ev.analytics ?? { type: ev.sub.status === 'canceled' ? 'subscription.canceled' : 'subscription.updated', data: { status: ev.sub.status, scheduled_change: ev.sub.cancelAtPeriodEnd ? { action: 'cancel' } : null } };
      await trackBilling(pool, a.type, a.data, userId, ev.sub.planId ?? undefined);
    }
    // Money went back (refund / chargeback / lost dispute), or a second subscription was bought by mistake: the provider must not charge again.
    if (cancelSub && provider?.cancel) {
      try { await provider.cancel(ctx, cancelSub, cancelReason ?? (outcome === 'chargeback' || outcome === 'dispute_lost' ? 'Payment disputed' : 'Payment refunded')); }
      catch (e) { outcome += ` (provider cancel failed: ${(e as Error).message.slice(0, 120)})`; applied.cancelFailed = true; }
    }
    applied.outcome = outcome;
    await pool.query('update public.webhook_events set processed_at = now(), outcome = $2, user_id = $3 where event_id = $1', [id, outcome, userId]);
  } catch (e) {
    const msg = (e as Error).message.slice(0, 300);
    await pool.query('update public.webhook_events set outcome = $2 where event_id = $1', [id, `error: ${msg}`]).catch(() => {});
    await ownerAlert(ctx, `handler_error:${ev.provider}`, `${ev.provider} billing event failed (${ev.type})`, [
      `A ${ev.provider} event could not be applied. The provider retries it; if this keeps happening, paid users may not get (or lose) access.`,
      `Event: ${id} (${ev.type})`, `Error: ${msg}`,
      'Look at public.webhook_events rows with outcome like \'error:%\'.',
    ], { everyMin: 30 });
    return { status: 500, outcome: 'error' }; // the provider retries
  }
  // Emails and alerts never fail the webhook (it is already applied and recorded).
  await afterApplied(ctx, ev, applied).catch((e) => console.error(`billing follow-up failed: ${(e as Error).message}`));
  return { status: 200, outcome: applied.outcome };
}

/** Customer emails + owner alerts for an applied event. */
async function afterApplied(ctx: ProviderCtx, ev: NormalizedEvent, a: Applied) {
  const { pool } = ctx;
  const uid = a.userId;
  const who = uid ? (await pool.query('select email from public.profiles where id = $1', [uid])).rows[0]?.email ?? uid : 'unknown user';
  const subOf = (e: NormalizedEvent) => (e.kind === 'subscription' ? e.sub.id : e.kind === 'ignore' ? null : e.subscriptionId);
  const sid = subOf(ev) ?? '?';
  const where = ev.provider === 'paypal' ? 'PayPal > Activity' : ev.provider === 'dodo' ? 'the Dodo dashboard' : 'the Paddle dashboard';

  if (a.outcome.startsWith('duplicate_sub_cancelled')) {
    await ownerAlert(ctx, `duplicate:${sid}`, `Refund needed: duplicate ${ev.provider} subscription for ${who}`, [
      `${who} already had a paid plan, and a second subscription (${sid}) went active too (for example two checkout tabs).`,
      `Snidget kept the current plan and cancelled ${sid} at ${ev.provider}${a.cancelFailed ? ' -- BUT THE CANCEL FAILED: cancel it by hand now' : ''}.`,
      `To do: refund the first payment of ${sid} in ${where}.`,
    ], { everyMin: 24 * 60 });
    if (a.cancelFailed) return;
  } else if (a.cancelFailed) {
    await ownerAlert(ctx, `cancel_failed:${sid}`, `Cancel at ${ev.provider} failed for ${who}`, [
      `After "${a.outcome}" Snidget tried to cancel subscription ${sid} at ${ev.provider} so it never charges again, and that failed.`,
      `To do: cancel ${sid} by hand in ${where}.`,
    ], { everyMin: 24 * 60 });
  }
  if (ev.kind === 'chargeback' || (ev.kind === 'dispute' && ev.phase === 'lost')) {
    await ownerAlert(ctx, `chargeback:${ev.eventId}`, `Chargeback / reversal (${ev.provider}) for ${who}`, [
      `Money for subscription ${sid} was taken back (${ev.type}). Paid access ended and the subscription was cancelled at the provider.`,
      `Outcome: ${a.outcome}`, `Check ${where}.`,
    ], { everyMin: 24 * 60 });
  }
  if (ev.kind === 'dispute' && ev.phase !== 'lost') {
    const opened = ev.phase === 'opened';
    await ownerAlert(ctx, `dispute:${ev.disputeId}:${ev.phase}`, opened ? `Dispute opened (${ev.provider}) by ${who}: answer within 10 days` : `Dispute ${ev.disputeId} resolved in our favour`, opened ? [
      `${who} opened a payment dispute ${ev.disputeId} (${ev.stage || 'stage unknown'}, reason ${ev.reason || 'unknown'}, ${ev.amount || 'amount unknown'}) for subscription ${sid}.`,
      `Paid features are paused for this user until the dispute ends (${a.outcome}).`,
      'To do: answer in PayPal > Resolution Center. Refunding is often cheaper than arguing. Evidence: public.checkout_consents (terms version, time, price), email_log (receipts), runs / usage for this user.',
    ] : [`Dispute ${ev.disputeId} for ${who} (subscription ${sid}) ended without money going back. Paid features are back (${a.outcome}).`], { everyMin: 24 * 60 });
  }
  if (ev.kind === 'ignore' && ev.reason.startsWith('dispute_outcome_')) {
    await ownerAlert(ctx, `dispute_unknown:${ev.eventId}`, `Dispute ended with an unknown outcome (${ev.reason})`, [
      `A ${ev.provider} dispute ended with ${ev.reason}. Snidget kept that user's paid features paused.`,
      'Check the dispute in PayPal > Resolution Center. If we won: set subscriptions.disputed_at = null for that user.',
    ], { everyMin: 24 * 60 });
  }
  if (a.outcome === 'no_user' && (ev.kind === 'subscription' || ev.kind === 'dispute')) {
    await ownerAlert(ctx, `no_user:${sid}`, `${ev.provider} payment for an unknown Snidget user`, [
      `Event ${ev.type} for subscription ${sid} matched no Snidget account (custom id / email${ev.email ? ` ${ev.email}` : ''}).`,
      'Someone may have paid without getting access. Find the buyer in the provider dashboard and help or refund them.',
    ], { everyMin: 24 * 60 });
  }
  if (a.outcome.startsWith('unknown_price') || a.outcome.startsWith('ignored_amount_mismatch')) {
    await ownerAlert(ctx, `money_check:${sid === '?' ? ev.eventId : sid}`, `${ev.provider} payment did not match a plan (${who})`, [
      `Event ${ev.type} for subscription ${sid}: ${a.outcome}.`,
      'No access was given. Either a plan/price id is missing in the env, or the payment was not for our price. Check the provider dashboard.',
    ], { everyMin: 24 * 60 });
  }

  // ---- customer emails
  if (!uid || ev.kind !== 'subscription') return;
  const s = ev.sub;
  if (!s.planId) return;
  const base = { planId: s.planId, provider: ev.provider, nextDate: s.periodEnd };
  if (a.activated) await sendBillingEmail(ctx, 'welcome', `${ev.provider}:${s.id}`, uid, base);
  if (ev.provider !== 'paypal') return;
  // 'ignored_old' too: the return-page / nightly sync may have stored this state first (same payment, no email yet).
  const current = (a.outcome === 'applied' || a.outcome === 'ignored_old')
    && (await pool.query('select 1 from public.subscriptions where user_id = $1 and provider = $2 and provider_subscription_id = $3', [uid, ev.provider, s.id])).rowCount;
  if (ev.notify === 'renewal' && current && !a.activated && s.status === 'active') {
    // The first payment comes right after activation: the welcome email already covers it.
    const welcome = (await pool.query(`select sent_at from public.billing_emails where kind = 'welcome' and ref = $1`, [`${ev.provider}:${s.id}`])).rows[0];
    const fresh = welcome && Date.now() - new Date(welcome.sent_at).getTime() < 2 * 86_400_000;
    if (!fresh) await sendBillingEmail(ctx, 'renewal', `${ev.provider}:${ev.notifyRef ?? ev.eventId}`, uid, base);
  }
  if ((ev.notify === 'payment_failed' || a.becamePastDue) && a.outcome === 'applied' && s.status === 'past_due') {
    // One "payment failed" email per subscription and billing month (PayPal retries every few days).
    await sendBillingEmail(ctx, 'failed', `${ev.provider}:${s.id}:${ev.occurredAt.toISOString().slice(0, 7)}`, uid, { ...base, nextDate: null });
  }
}

/** Our user for an event: id we passed at checkout, then the stored subscription / customer, then the email. */
export async function findUser(c: Q, provider: ProviderId, hint: { userId?: string | null; subscriptionId?: string | null; customerId?: string | null; email?: string | null }): Promise<string | null> {
  if (typeof hint.userId === 'string' && UUID.test(hint.userId)) {
    if ((await c.query('select 1 from auth.users where id = $1', [hint.userId])).rowCount) return hint.userId;
  }
  if (hint.subscriptionId) {
    const r = await c.query('select user_id from public.subscriptions where provider = $1 and provider_subscription_id = $2', [provider, hint.subscriptionId]);
    if (r.rowCount) return r.rows[0].user_id;
  }
  if (hint.customerId) {
    const r = await c.query('select user_id from public.subscriptions where provider = $1 and provider_customer_id = $2 limit 1', [provider, hint.customerId]);
    if (r.rowCount) return r.rows[0].user_id;
  }
  if (hint.email) {
    const r = await c.query('select id from auth.users where lower(email) = lower($1) limit 2', [hint.email]);
    if (r.rowCount === 1) return r.rows[0].id;
  }
  return null;
}

/** Does this row give paid access right now? (Same rule as public.user_entitlements.) */
export function entitledNow(s: Pick<SubRow, 'plan_id' | 'status' | 'current_period_end'> | undefined, now = new Date()): boolean {
  if (!s || s.plan_id === 'free') return false;
  if (s.status === 'active' || s.status === 'trialing') return true;
  return (s.status === 'past_due' || s.status === 'canceled') && !!s.current_period_end && new Date(s.current_period_end) > now;
}
const entitling = (st: SubState['status']) => st === 'active' || st === 'trialing' || st === 'past_due';

type Applied = {
  outcome: string; userId: string | null; cancelSub?: string | null; cancelReason?: string;
  /** This subscription just started giving paid access (welcome email). */
  activated?: boolean;
  /** This subscription just went from paid to past due (payment failed email). */
  becamePastDue?: boolean;
  cancelFailed?: boolean;
};

async function applyEvent(pool: Pool, cfg: Config, ev: NormalizedEvent, canCancel = false): Promise<Applied> {
  if (ev.kind === 'ignore') return { outcome: `ignored_${ev.reason}`, userId: null };
  const occurred = ev.occurredAt;
  const subId = ev.kind === 'subscription' ? ev.sub.id : ev.subscriptionId;
  const customerId = ev.kind === 'subscription' ? ev.sub.customerId : ev.customerId;

  return tx(pool, async (c) => {
    const uid = await findUser(c, ev.provider, { userId: ev.userIdHint, subscriptionId: subId, customerId, email: ev.email });
    if (!uid) return { outcome: 'no_user', userId: null };
    const cur = (await c.query('select * from public.subscriptions where user_id = $1 for update', [uid])).rows[0] as SubRow | undefined;
    const same = !!cur?.provider_subscription_id && cur.provider === ev.provider && cur.provider_subscription_id === subId;
    const other = !!cur?.provider_subscription_id && !same;

    if (ev.kind === 'link') {
      if (other) return { outcome: 'linked_other', userId: uid };
      await c.query(`update public.subscriptions set provider = $2, provider_customer_id = coalesce(provider_customer_id, $3)
                     where user_id = $1 and (provider is null or provider = $2)`, [uid, ev.provider, customerId]);
      return { outcome: 'linked', userId: uid };
    }

    if (ev.kind === 'refund' || ev.kind === 'chargeback') {
      // Only the subscription that was paid for loses access (a refund of an old, replaced plan changes nothing).
      if (other && subId) return { outcome: 'ignored_other_sub', userId: uid };
      if (ev.kind === 'refund' && ev.partial) return { outcome: 'refund_partial', userId: uid };
      await c.query(`update public.subscriptions set status = 'canceled', current_period_end = null, cancel_at_period_end = false,
                     disputed_at = null, dispute_id = null,
                     last_event_at = greatest(coalesce(last_event_at, $2), $2) where user_id = $1`, [uid, occurred]);
      return { outcome: ev.kind === 'refund' ? 'refunded' : 'chargeback', userId: uid, cancelSub: subId };
    }

    if (ev.kind === 'dispute') {
      // Only the subscription that was paid for is affected (a dispute about an old, replaced plan pauses nothing).
      if (other && subId) return { outcome: 'ignored_other_sub', userId: uid };
      if (!cur) return { outcome: 'dispute_no_subscription', userId: uid };
      if (ev.phase === 'opened') {
        // Paid features pause while the dispute is open (user_entitlements ignores a disputed row). The plan, the
        // period and the provider state stay as they are, so winning simply clears the flag.
        await c.query('update public.subscriptions set disputed_at = coalesce(disputed_at, $2), dispute_id = $3 where user_id = $1', [uid, occurred, ev.disputeId]);
        return { outcome: 'dispute_opened', userId: uid };
      }
      if (ev.phase === 'won') {
        // Another dispute still open on this row: keep paused until that one ends too.
        const r = await c.query('update public.subscriptions set disputed_at = null, dispute_id = null where user_id = $1 and (dispute_id is null or dispute_id = $2)', [uid, ev.disputeId]);
        return { outcome: r.rowCount ? 'dispute_won' : 'dispute_won_other_open', userId: uid };
      }
      // Lost (money went back to the buyer): like a chargeback.
      await c.query(`update public.subscriptions set status = 'canceled', current_period_end = null, cancel_at_period_end = false,
                     disputed_at = null, dispute_id = null, last_event_at = greatest(coalesce(last_event_at, $2), $2) where user_id = $1`, [uid, occurred]);
      return { outcome: 'dispute_lost', userId: uid, cancelSub: subId ?? (same ? cur.provider_subscription_id : null) };
    }

    // ---- full subscription state
    const s = ev.sub;
    if (same && cur!.last_event_at && new Date(cur!.last_event_at) >= occurred) return { outcome: 'ignored_old', userId: uid };
    if (other && cur!.last_event_at && new Date(cur!.last_event_at) > occurred) return { outcome: 'ignored_old', userId: uid };
    // An old subscription ending (or failing) must not take away access that a newer subscription gives.
    if (other && entitledNow(cur) && !entitling(s.status)) return { outcome: 'ignored_other_sub', userId: uid };
    if (!s.planId) return { outcome: `unknown_price ${s.priceId ?? ''}`.trim(), userId: uid };
    // A SECOND subscription went active while the current one still renews (e.g. two checkout tabs, both approved).
    // Checkout refuses this, but the provider can still deliver it. Keep the current plan and stop the duplicate at the
    // provider so the customer is not charged twice a month (the owner refunds its first payment: look for
    // webhook_events.outcome 'duplicate_sub_cancelled'). Applying it instead would orphan the old subscription, which
    // would keep charging and flip this row back on each of its renewals.
    if (other && canCancel && entitling(s.status) && (cur!.status === 'active' || cur!.status === 'trialing') && !cur!.cancel_at_period_end && entitledNow(cur)) {
      return { outcome: 'duplicate_sub_cancelled', userId: uid, cancelSub: s.id, cancelReason: 'Duplicate subscription: the customer already has an active plan' };
    }

    let periodEnd = s.periodEnd;
    if (s.status === 'past_due') {
      // Grace period while the provider retries the payment: keep access for N days after the failure.
      let grace = new Date(occurred.getTime() + cfg.paddle.pastDueGraceDays * 86_400_000);
      // Already past due: later events (retries, updates) never push the grace further out.
      if (same && cur!.status === 'past_due' && cur!.current_period_end && new Date(cur!.current_period_end) < grace) grace = new Date(cur!.current_period_end);
      if (!periodEnd || periodEnd < grace) periodEnd = grace;
    }
    if (s.status === 'canceled') {
      if (s.keepPaidPeriod) {
        // Keep only the paid period we already stored for this subscription, never more. After a refund or
        // chargeback that period is gone (null), so the later "cancelled" event cannot give access back.
        const known = same && cur!.current_period_end ? new Date(cur!.current_period_end) : null;
        periodEnd = known ? (periodEnd && periodEnd < known ? periodEnd : known) : null;
      }
      if (periodEnd && periodEnd < occurred) periodEnd = null;
    }
    const cancelAtEnd = s.cancelAtPeriodEnd || (s.status === 'canceled' && !!periodEnd && periodEnd > new Date());
    await c.query(
      `insert into public.subscriptions as s (user_id, plan_id, status, provider, provider_customer_id, provider_subscription_id,
          provider_price_id, provider_status, current_period_end, cancel_at_period_end, last_event_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       on conflict (user_id) do update set plan_id = excluded.plan_id, status = excluded.status, provider = excluded.provider,
         provider_customer_id = coalesce(excluded.provider_customer_id, case when s.provider = excluded.provider then s.provider_customer_id end),
         provider_subscription_id = excluded.provider_subscription_id, provider_price_id = excluded.provider_price_id,
         provider_status = excluded.provider_status, current_period_end = excluded.current_period_end,
         cancel_at_period_end = excluded.cancel_at_period_end, last_event_at = excluded.last_event_at`,
      [uid, s.planId, s.status, ev.provider, s.customerId, s.id, s.priceId, s.providerStatus, periodEnd, cancelAtEnd, occurred]);
    // A different subscription took over this row: an open dispute belonged to the old one.
    if (other) await c.query('update public.subscriptions set disputed_at = null, dispute_id = null where user_id = $1', [uid]);
    const wasPaying = same && (cur!.status === 'active' || cur!.status === 'trialing');
    return {
      outcome: 'applied', userId: uid,
      activated: (s.status === 'active' || s.status === 'trialing') && !wasPaying,
      becamePastDue: s.status === 'past_due' && !(same && cur!.status === 'past_due'),
    };
  });
}

/** Finds an earlier stored event of this provider whose payload matches (e.g. the sale that a PayPal refund points to). */
export async function findStoredPayload(pool: Pool, provider: ProviderId, eventType: string, jsonPath: string[], value: string): Promise<any | null> {
  const r = await pool.query(
    `select payload from public.webhook_events where provider = $1 and event_type = $2 and payload #>> $3::text[] = $4 order by received_at desc limit 1`,
    [provider, eventType, jsonPath, value]);
  return r.rows[0]?.payload ?? null;
}
