import crypto from 'node:crypto';
import type { Config } from './config.ts';
import { hmacHex, safeEqual } from './crypto.ts';
import { tx, type Pool } from './db.ts';
import { trackBilling } from './analytics.ts';

// Paddle Billing webhooks. Checked against developer.paddle.com on 2026-11-25:
//  - header `Paddle-Signature: ts=<unix seconds>;h1=<hex>` (more than one h1 during secret rotation)
//  - signed payload = `${ts}:${rawBody}` with HMAC-SHA256 and the destination's secret key; raw body, unmodified
//  - default tolerance 5 seconds between ts and now (replay protection)
//  - payload: { event_id, event_type, occurred_at, notification_id, data }
//  - delivery order is NOT guaranteed ("store and check occurred_at"), duplicates happen (use event_id)
//  - answer 200 within 5 seconds
// Subscription statuses: active, canceled, past_due, paused, trialing.
// data.scheduled_change = { action: cancel|pause|resume, effective_at, resume_at } or null.

export type Verify = { ok: true } | { ok: false; reason: string };

export function verifyPaddleSignature(rawBody: Buffer | string, header: string | undefined, secrets: string[], toleranceSec: number, nowSec = Math.floor(Date.now() / 1000)): Verify {
  if (!header) return { ok: false, reason: 'missing Paddle-Signature header' };
  if (!secrets.length) return { ok: false, reason: 'no webhook secret configured' };
  let ts = '';
  const h1: string[] = [];
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (k === 'ts') ts = v;
    else if (k === 'h1') h1.push(v);
  }
  if (!/^\d+$/.test(ts) || !h1.length) return { ok: false, reason: 'malformed signature header' };
  if (Math.abs(nowSec - Number(ts)) > toleranceSec) return { ok: false, reason: 'timestamp outside tolerance (replay?)' };
  const payload = `${ts}:${Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody}`;
  for (const secret of secrets) {
    const expect = hmacHex(secret, payload);
    if (h1.some((sig) => safeEqual(sig, expect))) return { ok: true };
  }
  return { ok: false, reason: 'signature mismatch' };
}

/** Builds a valid header (preview checkout + tests). */
export function signPaddle(rawBody: string, secret: string, ts = Math.floor(Date.now() / 1000)): string {
  return `ts=${ts};h1=${hmacHex(secret, `${ts}:${rawBody}`)}`;
}

const STATUSES = new Set(['active', 'trialing', 'past_due', 'paused', 'canceled']);

export interface WebhookResult { status: number; outcome: string }

/** Stores the event (idempotent by event_id) and applies it. Never throws for bad events: answers 200 so Paddle stops retrying. */
export async function handlePaddleEvent(pool: Pool, cfg: Config, rawBody: string): Promise<WebhookResult> {
  let ev: any;
  try { ev = JSON.parse(rawBody); } catch { return { status: 400, outcome: 'bad json' }; }
  if (!ev?.event_id || !ev?.event_type) return { status: 400, outcome: 'not a Paddle event' };

  const inserted = await pool.query(
    `insert into public.webhook_events (event_id, provider, event_type, occurred_at, payload) values ($1,'paddle',$2,$3,$4)
     on conflict (event_id) do nothing returning event_id`,
    [ev.event_id, ev.event_type, ev.occurred_at ?? null, ev]);
  if (!inserted.rowCount) {
    const prev = (await pool.query('select processed_at from public.webhook_events where event_id = $1', [ev.event_id])).rows[0];
    if (prev?.processed_at) return { status: 200, outcome: 'duplicate' };
    // received before but processing failed: try again below
  }
  try {
    const { outcome, userId } = await applyEvent(pool, cfg, ev);
    if (outcome === 'applied' && userId && String(ev.event_type).startsWith('subscription.')) {
      await trackBilling(pool, ev.event_type, ev.data, userId, (ev.data?.items ?? []).map((i: any) => cfg.paddle.prices[i?.price?.id]).find(Boolean));
    }
    await pool.query('update public.webhook_events set processed_at = now(), outcome = $2, user_id = $3 where event_id = $1', [ev.event_id, outcome, userId]);
    return { status: 200, outcome };
  } catch (e) {
    await pool.query('update public.webhook_events set outcome = $2 where event_id = $1', [ev.event_id, `error: ${(e as Error).message.slice(0, 300)}`]);
    return { status: 500, outcome: 'error' }; // Paddle retries
  }
}

async function findUser(c: { query: Pool['query'] }, data: any, subscriptionId: string | null): Promise<string | null> {
  const fromCustom = data?.custom_data?.user_id;
  if (typeof fromCustom === 'string' && /^[0-9a-f-]{36}$/i.test(fromCustom)) {
    const ok = await c.query('select 1 from auth.users where id = $1', [fromCustom]);
    if (ok.rowCount) return fromCustom;
  }
  if (subscriptionId) {
    const r = await c.query(`select user_id from public.subscriptions where provider = 'paddle' and provider_subscription_id = $1`, [subscriptionId]);
    if (r.rowCount) return r.rows[0].user_id;
  }
  if (data?.customer_id) {
    const r = await c.query(`select user_id from public.subscriptions where provider = 'paddle' and provider_customer_id = $1`, [data.customer_id]);
    if (r.rowCount) return r.rows[0].user_id;
  }
  return null;
}

async function applyEvent(pool: Pool, cfg: Config, ev: any): Promise<{ outcome: string; userId: string | null }> {
  const type: string = ev.event_type;
  const data = ev.data ?? {};
  const occurred = ev.occurred_at ? new Date(ev.occurred_at) : new Date();

  if (type.startsWith('subscription.')) {
    return tx(pool, async (c) => {
      const uid = await findUser(c, data, data.id);
      if (!uid) return { outcome: 'no_user', userId: null };
      const cur = (await c.query('select * from public.subscriptions where user_id = $1 for update', [uid])).rows[0];
      // Out-of-order protection: an older event never overwrites newer state.
      if (cur?.last_event_at && new Date(cur.last_event_at) >= occurred && cur.provider_subscription_id === data.id) {
        return { outcome: 'ignored_old', userId: uid };
      }
      // A different (older) subscription must not overwrite the user's current one.
      if (cur?.provider_subscription_id && cur.provider_subscription_id !== data.id && cur.last_event_at && new Date(cur.last_event_at) > occurred) {
        return { outcome: 'ignored_old', userId: uid };
      }
      const priceIds: string[] = (data.items ?? []).map((i: any) => i?.price?.id).filter(Boolean);
      const planId = priceIds.map((p) => cfg.paddle.prices[p]).find(Boolean);
      if (!planId) return { outcome: `unknown_price ${priceIds.join(',')}`, userId: uid };
      const status = STATUSES.has(data.status) ? data.status : 'active';
      let periodEnd: Date | null = data.current_billing_period?.ends_at ? new Date(data.current_billing_period.ends_at) : null;
      if (status === 'past_due') {
        // Grace period while Paddle retries the card: keep access for N days after the failed renewal.
        const grace = new Date(occurred.getTime() + cfg.paddle.pastDueGraceDays * 86_400_000);
        if (!periodEnd || periodEnd < grace) periodEnd = grace;
      }
      if (status === 'canceled' && periodEnd && periodEnd < occurred) periodEnd = null;
      await c.query(
        `insert into public.subscriptions as s (user_id, plan_id, status, provider, provider_customer_id, provider_subscription_id,
            provider_price_id, provider_status, current_period_end, cancel_at_period_end, last_event_at)
         values ($1,$2,$3,'paddle',$4,$5,$6,$7,$8,$9,$10)
         on conflict (user_id) do update set plan_id = excluded.plan_id, status = excluded.status, provider = 'paddle',
           provider_customer_id = coalesce(excluded.provider_customer_id, s.provider_customer_id),
           provider_subscription_id = excluded.provider_subscription_id, provider_price_id = excluded.provider_price_id,
           provider_status = excluded.provider_status, current_period_end = excluded.current_period_end,
           cancel_at_period_end = excluded.cancel_at_period_end, last_event_at = excluded.last_event_at`,
        [uid, planId, status, data.customer_id ?? null, data.id, priceIds[0] ?? null, data.status ?? null, periodEnd,
          data.scheduled_change?.action === 'cancel', occurred]);
      return { outcome: 'applied', userId: uid };
    });
  }

  if (type === 'transaction.completed' || type === 'transaction.paid') {
    // Access changes come from subscription.* events (they carry the full state). Here we only link the customer.
    return tx(pool, async (c) => {
      const uid = await findUser(c, data, data.subscription_id ?? null);
      if (!uid) return { outcome: 'no_user', userId: null };
      if (data.customer_id) {
        await c.query(`update public.subscriptions set provider = 'paddle', provider_customer_id = coalesce(provider_customer_id, $2) where user_id = $1`, [uid, data.customer_id]);
      }
      return { outcome: 'linked', userId: uid };
    });
  }

  if (type === 'adjustment.created' || type === 'adjustment.updated') {
    // Chargeback: remove paid access at once. Refunds: Paddle also sends subscription.canceled when the plan ends.
    if (!/^chargeback/.test(String(data.action ?? ''))) return { outcome: 'ignored_type', userId: null };
    return tx(pool, async (c) => {
      const uid = await findUser(c, data, data.subscription_id ?? null);
      if (!uid) return { outcome: 'no_user', userId: null };
      await c.query(`update public.subscriptions set status = 'canceled', current_period_end = null, cancel_at_period_end = false,
                     last_event_at = greatest(coalesce(last_event_at, $2), $2) where user_id = $1`, [uid, occurred]);
      return { outcome: 'chargeback', userId: uid };
    });
  }

  return { outcome: 'ignored_type', userId: null };
}

/** Paddle customer portal link (temporary; do not cache). */
export async function portalUrl(cfg: Config, customerId: string, subscriptionId: string | null, fetchImpl: typeof fetch = fetch): Promise<string> {
  const base = cfg.paddle.environment === 'production' ? 'https://api.paddle.com' : 'https://sandbox-api.paddle.com';
  const res = await fetchImpl(`${base}/customers/${encodeURIComponent(customerId)}/portal-sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.paddle.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(subscriptionId ? { subscription_ids: [subscriptionId] } : {}),
    signal: AbortSignal.timeout(10_000),
  });
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Paddle portal error: ${j?.error?.detail ?? res.status}`);
  return j.data.urls.general.overview;
}

/** Plan id -> first Paddle price id configured for it. */
export function priceForPlan(cfg: Config, planId: string): string | null {
  return Object.entries(cfg.paddle.prices).find(([, p]) => p === planId)?.[0] ?? null;
}

export const fakeId = (prefix: string) => `${prefix}_01${crypto.randomBytes(16).toString('hex').slice(0, 24)}`;
