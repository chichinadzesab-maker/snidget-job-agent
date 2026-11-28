import crypto from 'node:crypto';
import type { Config } from '../config.ts';
import { safeEqual } from '../crypto.ts';
import { findStoredPayload } from './core.ts';
import type { BillingProvider, NormalizedEvent, ProviderCtx, SubState, WebhookParse } from './types.ts';

// Dodo Payments (merchant of record: cards, Apple Pay, Google Pay, tax). Built from the docs, no account yet.
// Checked on docs.dodopayments.com, 2026-11-28:
//  - Base URLs: test https://test.dodopayments.com, live https://live.dodopayments.com; "Authorization: Bearer <api_key>".
//  - POST /checkouts (api-reference/checkout-sessions/create): product_cart [{ product_id, quantity }], customer { email },
//      metadata {..}, return_url, cancel_url, allowed_payment_method_types [credit, debit, apple_pay, google_pay, ...]
//      ("Always provide 'credit' and 'debit' as a fallback") -> { session_id, checkout_url }.
//  - GET /subscriptions/{id}: subscription_id, product_id, status (pending, active, on_hold, paused, cancelled, failed,
//      expired, past_due), next_billing_date, previous_billing_date, cancel_at_next_billing_date, cancelled_at,
//      expires_at, customer { customer_id, email }, metadata.
//  - PATCH /subscriptions/{id} { status: 'cancelled' } cancels; { cancel_at_next_billing_date: true } ends at period end.
//  - POST /customers/{customer_id}/customer-portal/session?return_url=... -> { link }.
//  - Refund object: refund_id, payment_id, status, is_partial (no subscription_id). Dispute: dispute_id, payment_id,
//      dispute_status, dispute_stage (pre_dispute, dispute, pre_arbitration) (no subscription_id).
//  - Webhooks (developer-resources/webhooks): Standard Webhooks. Headers webhook-id, webhook-timestamp (unix seconds),
//      webhook-signature ("v1,<base64>" values separated by spaces, any match is valid). Signed content
//      "{id}.{timestamp}.{body}" (raw body), HMAC-SHA256, key = base64-decode(secret without "whsec_"). Tolerance 5 min.
//      Envelope { business_id, type, timestamp, data: { payload_type, ... } }. Retries up to 8 times; duplicates and
//      out-of-order delivery happen ("store processed webhook-id values", "use the timestamp field").
//  - Events (webhook-events-guide): subscription.active / updated / past_due / on_hold / paused / unpaused / renewed /
//      plan_changed / cancelled / failed / expired, payment.succeeded / failed, refund.succeeded, dispute.opened / lost / ...
// NOT VERIFIED (no account): whether checkout metadata is copied onto the subscription (we also match by customer id
// and by email), and the exact payload shape of each event (assumed = the API object, as the docs describe).

export const dodoApi = (cfg: Config) => (cfg.dodo.environment === 'live' ? 'https://live.dodopayments.com' : 'https://test.dodopayments.com');

export async function dodoCall(ctx: Pick<ProviderCtx, 'cfg' | 'fetchImpl'>, method: string, path: string, body?: unknown): Promise<any> {
  const res = await ctx.fetchImpl(`${dodoApi(ctx.cfg)}${path}`, {
    method,
    headers: { Authorization: `Bearer ${ctx.cfg.dodo.apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Dodo ${method} ${path.split('?')[0]} failed: ${res.status} ${j.message ?? j.code ?? ''}`.trim());
  return j;
}

/** Standard Webhooks signature check (https://www.standardwebhooks.com). */
export function verifyDodoSignature(raw: Buffer | string, h: { id?: string; timestamp?: string; signature?: string }, secrets: string[], toleranceSec: number, nowSec = Math.floor(Date.now() / 1000)): { ok: true } | { ok: false; reason: string } {
  if (!h.id || !h.timestamp || !h.signature) return { ok: false, reason: 'missing webhook-id / webhook-timestamp / webhook-signature' };
  if (!secrets.length) return { ok: false, reason: 'no webhook secret configured' };
  if (!/^\d+$/.test(h.timestamp)) return { ok: false, reason: 'malformed timestamp' };
  if (Math.abs(nowSec - Number(h.timestamp)) > toleranceSec) return { ok: false, reason: 'timestamp outside tolerance (replay?)' };
  const content = `${h.id}.${h.timestamp}.${Buffer.isBuffer(raw) ? raw.toString('utf8') : raw}`;
  const given = h.signature.split(' ').map((s) => s.trim()).filter((s) => s.startsWith('v1,')).map((s) => s.slice(3));
  for (const secret of secrets) {
    const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
    const expect = crypto.createHmac('sha256', key).update(content).digest('base64');
    if (given.some((g) => safeEqual(g, expect))) return { ok: true };
  }
  return { ok: false, reason: 'signature mismatch' };
}

/** Builds valid headers (tests). */
export function signDodo(raw: string, secret: string, id = `msg_${crypto.randomBytes(8).toString('hex')}`, ts = Math.floor(Date.now() / 1000)) {
  const sig = crypto.createHmac('sha256', Buffer.from(secret.replace(/^whsec_/, ''), 'base64')).update(`${id}.${ts}.${raw}`).digest('base64');
  return { 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': `v1,${sig}` };
}

const date = (v: unknown) => (typeof v === 'string' && v ? new Date(v) : null);

export function dodoSubState(cfg: Config, d: any): SubState | null {
  const st = String(d?.status ?? '');
  const next = date(d?.next_billing_date);
  const base = {
    id: String(d.subscription_id), customerId: d?.customer?.customer_id ?? null, providerStatus: st || null,
    priceId: d?.product_id ?? null, planId: (d?.product_id && cfg.dodo.products[d.product_id]) || null,
    cancelAtPeriodEnd: !!d?.cancel_at_next_billing_date,
  };
  switch (st) {
    case 'active': return { ...base, status: 'active', periodEnd: next };
    // A renewal failed and Dodo retries: grace period (core adds PAST_DUE_GRACE_DAYS).
    case 'past_due': return { ...base, status: 'past_due', periodEnd: date(d?.past_due_ends_at) ?? next };
    case 'on_hold': return { ...base, status: 'past_due', periodEnd: null };
    case 'paused': return { ...base, status: 'paused', periodEnd: null };
    // Cancelled: the month already paid is kept (until the next billing date we know).
    case 'cancelled': return { ...base, status: 'canceled', periodEnd: next, keepPaidPeriod: true };
    case 'expired': return { ...base, status: 'canceled', periodEnd: null };
    default: return null; // pending, failed (mandate never created): nothing was paid
  }
}

/** payment_id -> subscription id: stored payment.succeeded event first, then the API. */
async function subscriptionForPayment(ctx: ProviderCtx, paymentId: string | null): Promise<string | null> {
  if (!paymentId) return null;
  const stored = await findStoredPayload(ctx.pool, 'dodo', 'payment.succeeded', ['data', 'payment_id'], paymentId);
  if (stored?.data?.subscription_id) return stored.data.subscription_id;
  const p = await dodoCall(ctx, 'GET', `/payments/${encodeURIComponent(paymentId)}`).catch(() => null);
  return p?.subscription_id ?? null;
}

export async function parseDodoEvent(ctx: ProviderCtx, webhookId: string, ev: any): Promise<NormalizedEvent> {
  const type = String(ev.type ?? '');
  const d = ev.data ?? {};
  const base = {
    provider: 'dodo' as const, eventId: webhookId, type, occurredAt: date(ev.timestamp) ?? new Date(),
    userIdHint: d?.metadata?.user_id ?? null, email: d?.customer?.email ?? null,
  };
  if (type.startsWith('subscription.')) {
    const sub = dodoSubState(ctx.cfg, d);
    if (!sub) return { ...base, kind: 'ignore', reason: `status_${String(d.status ?? 'none').toLowerCase()}` };
    return { ...base, kind: 'subscription', sub };
  }
  if (type === 'payment.succeeded') return { ...base, kind: 'link', subscriptionId: d.subscription_id ?? null, customerId: d?.customer?.customer_id ?? null };
  if (type === 'refund.succeeded') {
    return { ...base, kind: 'refund', subscriptionId: await subscriptionForPayment(ctx, d.payment_id ?? null), customerId: d?.customer?.customer_id ?? null, partial: !!d.is_partial };
  }
  // A real chargeback (not an early inquiry): paid access ends at once, like with Paddle.
  if ((type === 'dispute.opened' && d.dispute_stage !== 'pre_dispute') || type === 'dispute.lost') {
    return { ...base, kind: 'chargeback', subscriptionId: await subscriptionForPayment(ctx, d.payment_id ?? null), customerId: d?.customer?.customer_id ?? null };
  }
  return { ...base, kind: 'ignore', reason: 'type' };
}

export const dodoProvider: BillingProvider = {
  id: 'dodo',
  method: 'card',
  enabled: (cfg) => !!(cfg.dodo.apiKey && cfg.dodo.webhookSecrets.length && Object.keys(cfg.dodo.products).length),
  priceFor: (cfg, planId) => Object.entries(cfg.dodo.products).find(([, p]) => p === planId)?.[0] ?? null,

  async createCheckout(ctx, user, planId) {
    const productId = dodoProvider.priceFor(ctx.cfg, planId);
    if (!productId) throw new Error(`no Dodo product for ${planId}`);
    const j = await dodoCall(ctx, 'POST', '/checkouts', {
      product_cart: [{ product_id: productId, quantity: 1 }],
      customer: { email: user.email },
      metadata: { user_id: user.id },
      allowed_payment_method_types: ['credit', 'debit', 'apple_pay', 'google_pay'],
      return_url: `${ctx.cfg.appUrl}/app?checkout=success&provider=dodo`,
      cancel_url: `${ctx.cfg.appUrl}/app?checkout=cancel`,
    });
    if (!j.checkout_url || !/^https:\/\//.test(j.checkout_url)) throw new Error('Dodo gave no checkout link');
    return { kind: 'redirect', url: j.checkout_url };
  },

  precheck(req) {
    const g = (n: string) => { const v = req.headers[n]; return String((Array.isArray(v) ? v[0] : v) ?? ''); };
    if (!g('webhook-id') || !g('webhook-timestamp') || !g('webhook-signature')) return 'missing webhook-id / webhook-timestamp / webhook-signature';
    if (g('webhook-signature').length > 4096 || g('webhook-id').length > 200) return 'oversized signature header';
    return null;
  },

  async verifyAndParseWebhook(ctx, req, raw): Promise<WebhookParse> {
    const g = (n: string) => { const v = req.headers[n]; return Array.isArray(v) ? v[0] : v; };
    const id = g('webhook-id');
    const v = verifyDodoSignature(raw, { id, timestamp: g('webhook-timestamp'), signature: g('webhook-signature') }, ctx.cfg.dodo.webhookSecrets, ctx.cfg.dodo.toleranceSec);
    if (!v.ok) return { ok: false, status: 401, reason: v.reason };
    let ev: any;
    try { ev = JSON.parse(raw.toString('utf8')); } catch { return { ok: false, status: 400, reason: 'bad json' }; }
    if (!ev?.type || !ev?.data) return { ok: false, status: 400, reason: 'not a Dodo event' };
    try { return { ok: true, event: await parseDodoEvent(ctx, id!, ev), payload: ev }; }
    catch (e) { return { ok: false, status: 503, reason: `could not read the event: ${(e as Error).message}` }; }
  },

  async manage(ctx, sub) {
    if (!sub.provider_customer_id) throw new Error('no Dodo customer id');
    const j = await dodoCall(ctx, 'POST', `/customers/${encodeURIComponent(sub.provider_customer_id)}/customer-portal/session?return_url=${encodeURIComponent(`${ctx.cfg.appUrl}/app#account`)}`);
    if (!j.link) throw new Error('Dodo gave no portal link');
    return { kind: 'url', url: j.link };
  },

  async cancel(ctx, subscriptionId) {
    await dodoCall(ctx, 'PATCH', `/subscriptions/${encodeURIComponent(subscriptionId)}`, { status: 'cancelled' });
  },
};
