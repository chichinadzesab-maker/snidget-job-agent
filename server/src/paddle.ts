import crypto from 'node:crypto';
import type { Config } from './config.ts';
import { hmacHex, safeEqual } from './crypto.ts';
import type { Pool } from './db.ts';
import { processEvent, type WebhookResult } from './billing/core.ts';
import type { NormalizedEvent, SubStatus } from './billing/types.ts';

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

const STATUSES = new Set<SubStatus>(['active', 'trialing', 'past_due', 'paused', 'canceled']);

export type { WebhookResult };

/** Paddle event -> normalized event (billing/core.ts applies it, same rules for every provider). */
export function parsePaddleEvent(cfg: Config, ev: any): NormalizedEvent {
  const type: string = ev.event_type;
  const data = ev.data ?? {};
  const base = {
    provider: 'paddle' as const, eventId: String(ev.event_id), type,
    occurredAt: ev.occurred_at ? new Date(ev.occurred_at) : new Date(), userIdHint: data?.custom_data?.user_id ?? null,
  };
  if (type.startsWith('subscription.')) {
    const priceIds: string[] = (data.items ?? []).map((i: any) => i?.price?.id).filter(Boolean);
    return {
      ...base, kind: 'subscription', analytics: { type, data },
      sub: {
        id: data.id, customerId: data.customer_id ?? null,
        status: STATUSES.has(data.status) ? data.status : 'active', providerStatus: data.status ?? null,
        priceId: priceIds[0] ?? null, planId: priceIds.map((p) => cfg.paddle.prices[p]).find(Boolean) ?? null,
        periodEnd: data.current_billing_period?.ends_at ? new Date(data.current_billing_period.ends_at) : null,
        cancelAtPeriodEnd: data.scheduled_change?.action === 'cancel',
      },
    };
  }
  // Access changes come from subscription.* events (they carry the full state). Here we only link the customer.
  if (type === 'transaction.completed' || type === 'transaction.paid') {
    return { ...base, kind: 'link', subscriptionId: data.subscription_id ?? null, customerId: data.customer_id ?? null };
  }
  // Chargeback: remove paid access at once. Refunds: Paddle also sends subscription.canceled when the plan ends.
  if ((type === 'adjustment.created' || type === 'adjustment.updated') && /^chargeback/.test(String(data.action ?? ''))) {
    return { ...base, kind: 'chargeback', subscriptionId: data.subscription_id ?? null, customerId: data.customer_id ?? null };
  }
  return { ...base, kind: 'ignore', reason: 'type' };
}

/** Stores the event (idempotent by event_id) and applies it. Never throws for bad events: answers 200 so Paddle stops retrying. */
export async function handlePaddleEvent(pool: Pool, cfg: Config, rawBody: string): Promise<WebhookResult> {
  let ev: any;
  try { ev = JSON.parse(rawBody); } catch { return { status: 400, outcome: 'bad json' }; }
  if (!ev?.event_id || !ev?.event_type) return { status: 400, outcome: 'not a Paddle event' };
  return processEvent({ cfg, pool, fetchImpl: fetch }, null, parsePaddleEvent(cfg, ev), ev);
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
