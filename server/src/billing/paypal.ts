import type { Config } from '../config.ts';
import { findStoredPayload } from './core.ts';
import type { BillingProvider, NormalizedEvent, ProviderCtx, SubState, WebhookParse } from './types.ts';

// PayPal Subscriptions (REST v1). With PayPal, Snidget (the seller) is the merchant; PayPal only processes the payment.
// Checked on developer.paypal.com, 2026-11-28:
//  - Subscriptions API v1 (https://developer.paypal.com/docs/api/subscriptions/v1/, spec /api/subscriptions/v1/schema.json):
//      POST /v1/billing/plans, POST /v1/billing/subscriptions, GET /v1/billing/subscriptions/{id},
//      POST /v1/billing/subscriptions/{id}/cancel  body { reason } (required) -> 204 No Content.
//      Create subscription: plan_id (required), custom_id (1-127 chars), subscriber.email_address,
//      application_context { brand_name, shipping_preference: NO_SHIPPING, user_action: SUBSCRIBE_NOW, return_url, cancel_url }
//      (application_context is marked "deprecated" in the spec but is still the documented redirect integration).
//      The response has links[]; rel "approve" is the PayPal page the buyer is sent to.
//      Subscription status: APPROVAL_PENDING, APPROVED, ACTIVE, SUSPENDED, CANCELLED, EXPIRED;
//      billing_info.next_billing_time, billing_info.last_payment, custom_id, plan_id.
//  - Webhooks (https://developer.paypal.com/api/rest/webhooks/rest/): verify each event with
//      POST /v1/notifications/verify-webhook-signature { auth_algo, cert_url, transmission_id, transmission_sig,
//      transmission_time, webhook_id, webhook_event }. "webhook_event data [must] be posted back exactly as it was
//      received" (re-serialized JSON can fail), so the raw body is spliced into the request unchanged.
//      Headers: paypal-auth-algo, paypal-cert-url, paypal-transmission-id, paypal-transmission-sig, paypal-transmission-time.
//      Mock events from the dashboard simulator cannot be verified this way (PayPal says so); use sandbox purchases.
//  - Event names (https://developer.paypal.com/api/rest/webhooks/event-names/): BILLING.SUBSCRIPTION.CREATED / ACTIVATED /
//      UPDATED / EXPIRED / CANCELLED / SUSPENDED / PAYMENT.FAILED, PAYMENT.SALE.COMPLETED / REFUNDED / REVERSED.
//  - OAuth: POST /v1/oauth2/token, grant_type=client_credentials, HTTP Basic client_id:secret.
// Replays: every event id is stored (public.webhook_events), so a replayed event is a no-op; older events never
// overwrite newer state. PayPal retries failed deliveries for days, so no timestamp window is enforced here.

export const paypalApi = (cfg: Config) => (cfg.paypal.environment === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com');
/** Where a PayPal buyer manages automatic payments (there is no merchant-hosted portal). */
export const paypalAutopayUrl = (cfg: Config) => (cfg.paypal.environment === 'live' ? 'https://www.paypal.com/myaccount/autopay/' : 'https://www.sandbox.paypal.com/myaccount/autopay/');

const tokens = new Map<string, { token: string; until: number }>();

export async function paypalToken(cfg: Config, fetchImpl: typeof fetch): Promise<string> {
  const key = `${cfg.paypal.environment}:${cfg.paypal.clientId}`;
  const hit = tokens.get(key);
  if (hit && hit.until > Date.now()) return hit.token;
  const res = await fetchImpl(`${paypalApi(cfg)}/v1/oauth2/token`, {
    method: 'POST',
    headers: { Authorization: `Basic ${Buffer.from(`${cfg.paypal.clientId}:${cfg.paypal.clientSecret}`).toString('base64')}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
    signal: AbortSignal.timeout(10_000),
  });
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) throw new Error(`PayPal sign-in failed (${res.status} ${j.error ?? ''})`);
  tokens.set(key, { token: j.access_token, until: Date.now() + Math.max(60, Number(j.expires_in ?? 300) - 120) * 1000 });
  return j.access_token;
}
export const clearPaypalTokens = () => tokens.clear();

export async function paypalCall(ctx: Pick<ProviderCtx, 'cfg' | 'fetchImpl'>, method: string, path: string, body?: unknown | { raw: string }): Promise<any> {
  const token = await paypalToken(ctx.cfg, ctx.fetchImpl);
  const res = await ctx.fetchImpl(`${paypalApi(ctx.cfg)}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body === undefined ? undefined : typeof (body as any)?.raw === 'string' ? (body as any).raw : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 204) return {};
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`PayPal ${method} ${path.split('?')[0]} failed: ${res.status} ${j.name ?? ''} ${j.message ?? ''}`.trim()) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return j;
}

/** PayPal subscription resource -> our state. */
export function paypalSubState(cfg: Config, r: any, eventType: string): SubState | null {
  const st = String(r?.status ?? '');
  const next = r?.billing_info?.next_billing_time ? new Date(r.billing_info.next_billing_time) : null;
  const base = {
    id: String(r.id), customerId: r?.subscriber?.payer_id ?? null, providerStatus: st || null,
    // plan_overridden: the subscription was created with its own price/cycles instead of our plan's (possible with
    // a client-side PayPal button that knows our public client id). Never grant a plan for it (core: unknown_price).
    priceId: r?.plan_id ?? null, planId: (r?.plan_id && r?.plan_overridden !== true && cfg.paypal.plans[r.plan_id]) || null, cancelAtPeriodEnd: false,
  };
  // Failed renewal: the paid period is over, so access runs on the grace period only (core), never until
  // next_billing_time (after a failure PayPal may already point that at the NEXT cycle = a free month).
  if (eventType === 'BILLING.SUBSCRIPTION.PAYMENT.FAILED') return { ...base, status: 'past_due', periodEnd: null };
  switch (st) {
    case 'ACTIVE':
      // PayPal keeps the status ACTIVE while it retries a failed payment; failed_payments_count is reset to 0 by
      // the next successful payment. A sale that just completed is itself proof of payment.
      if (Number(r?.billing_info?.failed_payments_count ?? 0) > 0 && eventType !== 'PAYMENT.SALE.COMPLETED') return { ...base, status: 'past_due', periodEnd: null };
      return { ...base, status: 'active', periodEnd: next };
    // Suspended after too many failed payments (or by us): no access until it is active again.
    case 'SUSPENDED': return { ...base, status: 'paused', periodEnd: null };
    // Cancel in PayPal is immediate, but the month already paid is kept (core keeps the known period end).
    case 'CANCELLED': return { ...base, status: 'canceled', periodEnd: null, keepPaidPeriod: true };
    case 'EXPIRED': return { ...base, status: 'canceled', periodEnd: null };
    default: return null; // APPROVAL_PENDING / APPROVED: not paid yet
  }
}

function header(req: { headers: Record<string, string | string[] | undefined> }, name: string): string {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] ?? '' : v ?? '';
}

/** Sale -> subscription id: from the event, from the stored PAYMENT.SALE.COMPLETED, or from the API. */
async function subscriptionForSale(ctx: ProviderCtx, resource: any): Promise<{ subscriptionId: string | null; saleTotal: number | null }> {
  // The sale total is always looked up (also when the refund names the subscription itself), or a partial refund
  // would be treated as a full one and remove access.
  const saleId: string | null = resource?.sale_id ?? null;
  const direct: string | null = resource?.billing_agreement_id ?? null;
  if (!saleId) return { subscriptionId: direct, saleTotal: null };
  const stored = await findStoredPayload(ctx.pool, 'paypal', 'PAYMENT.SALE.COMPLETED', ['resource', 'id'], saleId);
  if (stored?.resource) return { subscriptionId: direct ?? stored.resource.billing_agreement_id ?? null, saleTotal: Number(stored.resource?.amount?.total ?? NaN) || null };
  const sale = await paypalCall(ctx, 'GET', `/v1/payments/sale/${encodeURIComponent(saleId)}`).catch(() => null);
  return { subscriptionId: direct ?? sale?.billing_agreement_id ?? null, saleTotal: Number(sale?.amount?.total ?? NaN) || null };
}

// Dispute outcome codes (Disputes API v1, dispute_outcome.outcome_code).
const SELLER_WINS = new Set(['RESOLVED_SELLER_FAVOUR', 'CANCELED_BY_BUYER', 'DENIED']);
const BUYER_WINS = new Set(['RESOLVED_BUYER_FAVOUR', 'RESOLVED_WITH_PAYOUT', 'ACCEPTED', 'REFUNDED']);

/** When this subscription last changed at PayPal (status, payment or failed payment), for ordering a GET-based sync
 *  against webhooks: a sync of an unchanged subscription is never newer than the events we already applied. */
export function paypalLastChange(s: any): Date {
  const ts = [s?.status_update_time, s?.billing_info?.last_payment?.time, s?.billing_info?.last_failed_payment?.time, s?.start_time, s?.create_time]
    .map((v) => (typeof v === 'string' ? Date.parse(v) : NaN)).filter(Number.isFinite);
  return ts.length ? new Date(Math.max(...ts)) : new Date();
}

/** A subscription read with GET (return page, nightly reconcile) as one normalized event. The id depends only on
 *  the PayPal state, so syncing an unchanged subscription again is a stored duplicate (no-op). */
export function paypalSyncEvent(cfg: Config, s: any, source: 'return' | 'reconcile'): NormalizedEvent {
  const occurredAt = paypalLastChange(s);
  const type = `SYNC.${source.toUpperCase()}`;
  const sub = paypalSubState(cfg, s, type);
  const base = { provider: 'paypal' as const, type, occurredAt, userIdHint: s?.custom_id ?? null, email: s?.subscriber?.email_address ?? null };
  const key = `${s?.id}:${s?.status}:${occurredAt.toISOString()}:${s?.billing_info?.failed_payments_count ?? 0}:${s?.billing_info?.next_billing_time ?? ''}`;
  if (!sub) return { ...base, eventId: `sync:${key}`, kind: 'ignore', reason: `status_${String(s?.status ?? 'none').toLowerCase()}` };
  return { ...base, eventId: `sync:${key}`, kind: 'subscription', sub };
}

export async function parsePaypalEvent(ctx: ProviderCtx, ev: any): Promise<NormalizedEvent> {
  const type = String(ev.event_type ?? '');
  const r = ev.resource ?? {};
  const base = { provider: 'paypal' as const, eventId: String(ev.id), type, occurredAt: ev.create_time ? new Date(ev.create_time) : new Date() };

  if (type.startsWith('BILLING.SUBSCRIPTION.')) {
    const sub = paypalSubState(ctx.cfg, r, type);
    if (!sub) return { ...base, kind: 'ignore', reason: `status_${String(r.status ?? 'none').toLowerCase()}` };
    return { ...base, kind: 'subscription', sub, userIdHint: r.custom_id ?? null, email: r?.subscriber?.email_address ?? null, ...(type === 'BILLING.SUBSCRIPTION.PAYMENT.FAILED' ? { notify: 'payment_failed' as const, notifyRef: base.eventId } : {}) };
  }
  if (type === 'PAYMENT.SALE.COMPLETED') {
    // A (renewal) payment went through: read the subscription again so the new period end is stored.
    const subId = r.billing_agreement_id;
    if (!subId) return { ...base, kind: 'ignore', reason: 'not_a_subscription_sale' };
    const s = await paypalCall(ctx, 'GET', `/v1/billing/subscriptions/${encodeURIComponent(subId)}`);
    const sub = paypalSubState(ctx.cfg, s, type);
    // The money must match the plan: USD and at least the plan price (more is fine: an outstanding balance is
    // billed together with the next cycle). Anything else grants nothing and is left for the owner to look at.
    if (sub?.planId) {
      const price = (await ctx.pool.query('select price_cents from public.plans where id = $1', [sub.planId])).rows[0]?.price_cents;
      const cents = Math.round(Number(r?.amount?.total ?? NaN) * 100);
      const currency = String(r?.amount?.currency ?? r?.amount?.currency_code ?? '');
      if (price == null || !Number.isFinite(cents) || currency.toUpperCase() !== 'USD' || cents < Number(price)) {
        return { ...base, kind: 'ignore', reason: `amount_mismatch ${r?.amount?.total ?? '?'} ${currency || '?'} for ${sub.planId}` };
      }
    }
    if (!sub) return { ...base, kind: 'link', subscriptionId: subId, customerId: null, userIdHint: s?.custom_id ?? r.custom ?? null };
    return { ...base, kind: 'subscription', sub, userIdHint: s?.custom_id ?? null, email: s?.subscriber?.email_address ?? null, notify: 'renewal', notifyRef: String(r.id ?? base.eventId) };
  }
  if (type === 'CUSTOMER.DISPUTE.CREATED' || type === 'CUSTOMER.DISPUTE.RESOLVED') {
    // Dispute resource (Disputes API v1): dispute_id, disputed_transactions[].seller_transaction_id (= our sale id),
    // reason, status, dispute_amount { currency_code, value }, dispute_life_cycle_stage (INQUIRY, CHARGEBACK, ...),
    // dispute_outcome.outcome_code on RESOLVED.
    const disputeId = String(r.dispute_id ?? '');
    if (!disputeId) return { ...base, kind: 'ignore', reason: 'dispute_without_id' };
    const tr = Array.isArray(r.disputed_transactions) ? r.disputed_transactions[0] ?? {} : {};
    const { subscriptionId } = await subscriptionForSale(ctx, { sale_id: tr.seller_transaction_id ?? null });
    const amount = r.dispute_amount ? `${r.dispute_amount.value ?? '?'} ${r.dispute_amount.currency_code ?? ''}`.trim() : '';
    const common = { disputeId, subscriptionId, customerId: null, reason: String(r.reason ?? ''), amount, stage: String(r.dispute_life_cycle_stage ?? '') };
    const email = tr?.buyer?.email ?? null;
    if (type === 'CUSTOMER.DISPUTE.CREATED') {
      // Delivered out of order after its RESOLVED event: nothing to pause.
      if (await findStoredPayload(ctx.pool, 'paypal', 'CUSTOMER.DISPUTE.RESOLVED', ['resource', 'dispute_id'], disputeId)) return { ...base, kind: 'ignore', reason: 'dispute_already_resolved' };
      return { ...base, kind: 'dispute', phase: 'opened', ...common, email };
    }
    const code = String(r?.dispute_outcome?.outcome_code ?? '');
    if (SELLER_WINS.has(code)) return { ...base, kind: 'dispute', phase: 'won', ...common, email };
    if (BUYER_WINS.has(code)) return { ...base, kind: 'dispute', phase: 'lost', ...common, email };
    return { ...base, kind: 'ignore', reason: `dispute_outcome_${code.toLowerCase() || 'missing'}` }; // stays paused; the owner is alerted
  }
  if (type === 'PAYMENT.SALE.REFUNDED' || type === 'PAYMENT.SALE.REVERSED') {
    const { subscriptionId, saleTotal } = await subscriptionForSale(ctx, r);
    if (type === 'PAYMENT.SALE.REVERSED') return { ...base, kind: 'chargeback', subscriptionId, customerId: null };
    const refunded = Math.abs(Number(r?.amount?.total ?? NaN));
    const partial = saleTotal != null && Number.isFinite(refunded) && refunded + 0.001 < saleTotal;
    return { ...base, kind: 'refund', subscriptionId, customerId: null, partial };
  }
  return { ...base, kind: 'ignore', reason: 'type' };
}

export const paypalProvider: BillingProvider = {
  id: 'paypal',
  method: 'paypal',
  enabled: (cfg) => !!(cfg.paypal.clientId && cfg.paypal.clientSecret && cfg.paypal.webhookId && Object.keys(cfg.paypal.plans).length),
  priceFor: (cfg, planId) => Object.entries(cfg.paypal.plans).find(([, p]) => p === planId)?.[0] ?? null,

  async createCheckout(ctx, user, planId) {
    const planIdPaypal = paypalProvider.priceFor(ctx.cfg, planId);
    if (!planIdPaypal) throw new Error(`no PayPal plan for ${planId}`);
    const app = ctx.cfg.appUrl;
    const j = await paypalCall(ctx, 'POST', '/v1/billing/subscriptions', {
      plan_id: planIdPaypal,
      custom_id: user.id, // comes back on every subscription event: this is how we find the user
      subscriber: user.email ? { email_address: user.email } : undefined,
      application_context: {
        brand_name: ctx.cfg.email.brand || 'Snidget',
        shipping_preference: 'NO_SHIPPING',
        user_action: 'SUBSCRIBE_NOW',
        return_url: `${app}/app?checkout=success&provider=paypal`,
        cancel_url: `${app}/app?checkout=cancel`,
      },
    });
    const url = (j.links ?? []).find((l: any) => l?.rel === 'approve')?.href;
    if (!url || !/^https:\/\/(www\.)?(sandbox\.)?paypal\.com\//.test(url)) throw new Error('PayPal gave no approval link');
    return { kind: 'redirect', url, ref: typeof j.id === 'string' ? j.id : undefined };
  },

  // Free checks before the paid-for verify call: all five headers, sane values, a PayPal certificate URL.
  precheck(req) {
    const h = (n: string) => header(req as any, n);
    const need = ['paypal-auth-algo', 'paypal-cert-url', 'paypal-transmission-id', 'paypal-transmission-sig', 'paypal-transmission-time'];
    if (need.some((n) => !h(n))) return 'missing PayPal signature headers';
    if (need.some((n) => h(n).length > 2048)) return 'oversized PayPal header';
    if (!/^https:\/\/api(-m)?(\.sandbox)?\.paypal\.com\//.test(h('paypal-cert-url'))) return 'cert url is not paypal.com';
    if (!/^[A-Za-z0-9]{3,40}$/.test(h('paypal-auth-algo'))) return 'bad auth algo';
    if (!Number.isFinite(Date.parse(h('paypal-transmission-time')))) return 'bad transmission time';
    return null;
  },

  async verifyAndParseWebhook(ctx, req, raw): Promise<WebhookParse> {
    const h = (n: string) => header(req as any, n);
    const fields = { auth_algo: h('paypal-auth-algo'), cert_url: h('paypal-cert-url'), transmission_id: h('paypal-transmission-id'), transmission_sig: h('paypal-transmission-sig'), transmission_time: h('paypal-transmission-time') };
    if (Object.values(fields).some((v) => !v)) return { ok: false, status: 401, reason: 'missing PayPal signature headers' };
    if (!ctx.cfg.paypal.webhookId) return { ok: false, status: 401, reason: 'no PAYPAL_WEBHOOK_ID configured' };
    const text = raw.toString('utf8');
    let ev: any;
    try { ev = JSON.parse(text); } catch { return { ok: false, status: 400, reason: 'bad json' }; }
    if (!ev?.id || !ev?.event_type) return { ok: false, status: 400, reason: 'not a PayPal event' };
    // The event is posted back byte for byte (PayPal: re-serialized JSON can fail verification).
    const body = JSON.stringify({ ...fields, webhook_id: ctx.cfg.paypal.webhookId }).slice(0, -1) + `,"webhook_event":${text.trim()}}`;
    let v: any;
    try { v = await paypalCall(ctx, 'POST', '/v1/notifications/verify-webhook-signature', { raw: body }); }
    catch (e) { return { ok: false, status: 503, reason: `verification unavailable: ${(e as Error).message}` }; }
    if (v?.verification_status !== 'SUCCESS') return { ok: false, status: 401, reason: `verification_status ${v?.verification_status ?? 'missing'}` };
    try { return { ok: true, event: await parsePaypalEvent(ctx, ev), payload: ev }; }
    catch (e) { return { ok: false, status: 503, reason: `could not read the event: ${(e as Error).message}` }; }
  },

  // No merchant portal: PayPal users manage automatic payments in their PayPal account, and Account has a Cancel button.
  async manage({ cfg }) { return { kind: 'url', url: paypalAutopayUrl(cfg) }; },

  async cancel(ctx, subscriptionId, reason) {
    try { await paypalCall(ctx, 'POST', `/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`, { reason: reason.slice(0, 127) }); }
    catch (e) {
      // 422 = already cancelled / not cancellable: the goal (no more charges) is reached.
      if ((e as { status?: number }).status === 422) return;
      throw e;
    }
  },
};
