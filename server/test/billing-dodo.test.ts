import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { signDodo, verifyDodoSignature } from '../src/billing/dodo.ts';
import { newUser, startApi, startLocalPg, testConfig, type LocalPg } from './helpers.ts';
import { DODO_SECRET, billingConfig, mockProviders, signJwtForTest } from './billing-helpers.ts';

// Dodo Payments (built from docs.dodopayments.com, no account yet): Standard Webhooks signatures, checkout session,
// every subscription status, idempotency by webhook-id, out-of-order delivery, refunds, disputes, portal.

let pg: LocalPg;
let api: Awaited<ReturnType<typeof startApi>>;
const mock = mockProviders();
before(async () => { pg = await startLocalPg(); api = await startApi(pg, billingConfig(testConfig()), { fetchImpl: mock.fetch }); });
after(async () => { await api.close(); await pg.close(); });

const plan = async (uid: string) => (await pg.pool.query('select id from public.user_entitlements($1)', [uid])).rows[0].id;
const sub = async (uid: string) => (await pg.pool.query('select * from public.subscriptions where user_id = $1', [uid])).rows[0];
const day = 86_400_000;
const now = () => Math.floor(Date.now() / 1000);

function subEvent(type: string, uid: string | null, d: Record<string, unknown>, at: Date) {
  return JSON.stringify({ business_id: 'bus_test', type, timestamp: at.toISOString(), data: {
    payload_type: 'Subscription', subscription_id: 'sub_D1', product_id: 'pdt_basic', status: 'active', currency: 'USD',
    next_billing_date: new Date(at.getTime() + 30 * day).toISOString(), previous_billing_date: at.toISOString(),
    cancel_at_next_billing_date: false, customer: { customer_id: 'cus_D1', email: 'dodo-buyer@example.com', name: 'B' },
    metadata: uid ? { user_id: uid } : {}, ...d } });
}
const ev = (type: string, data: Record<string, unknown>, at: Date) => JSON.stringify({ business_id: 'bus_test', type, timestamp: at.toISOString(), data });
let n = 0;
const post = (body: string, headers: Record<string, string> = signDodo(body, DODO_SECRET, `msg_${++n}`)) =>
  api.call('POST', '/webhooks/dodo', { raw: body, headers: { 'Content-Type': 'application/json', ...headers } });

test('Standard Webhooks signature: valid, wrong secret, tampered, stale (replay), several signatures, missing headers', () => {
  const body = '{"type":"x","data":{}}';
  const ok = signDodo(body, DODO_SECRET, 'msg_a');
  const h = (x: Record<string, string>) => ({ id: x['webhook-id'], timestamp: x['webhook-timestamp'], signature: x['webhook-signature'] });
  assert.deepEqual(verifyDodoSignature(body, h(ok), [DODO_SECRET], 300), { ok: true });
  const other = 'whsec_' + Buffer.from('another-key').toString('base64');
  assert.equal(verifyDodoSignature(body, h(signDodo(body, other, 'msg_a')), [DODO_SECRET], 300).ok, false);
  assert.equal(verifyDodoSignature(body + ' ', h(ok), [DODO_SECRET], 300).ok, false, 'body changed');
  assert.equal(verifyDodoSignature(body, { ...h(ok), id: 'msg_b' }, [DODO_SECRET], 300).ok, false, 'id is signed too');
  const stale = verifyDodoSignature(body, h(signDodo(body, DODO_SECRET, 'msg_a', now() - 600)), [DODO_SECRET], 300);
  assert.equal(stale.ok, false);
  assert.match((stale as any).reason, /tolerance/);
  const two = { ...h(ok), signature: `v1,${Buffer.alloc(32).toString('base64')} ${ok['webhook-signature']}` };
  assert.equal(verifyDodoSignature(body, two, [DODO_SECRET], 300).ok, true, 'any matching v1 signature is enough');
  assert.equal(verifyDodoSignature(body, h(ok), [other, DODO_SECRET], 300).ok, true, 'secret rotation');
  assert.equal(verifyDodoSignature(body, { ...h(ok), signature: undefined }, [DODO_SECRET], 300).ok, false);
  assert.equal(verifyDodoSignature(body, h(ok), [], 300).ok, false);
});

test('checkout session: product, our user id in metadata, card/Apple Pay/Google Pay, return URLs', async () => {
  const uid = await newUser(pg, 'dodo-shop@example.com');
  const r = await api.call('POST', '/api/billing/checkout', { token: signJwtForTest(uid, 'dodo-shop@example.com'), body: { planId: 'basic', provider: 'dodo', consent: true } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json, { kind: 'redirect', url: 'https://test.checkout.dodopayments.com/session/cks_1' });
  const c = mock.calls.find((x) => x.url === 'https://test.dodopayments.com/checkouts')!;
  assert.equal(c.method, 'POST');
  assert.equal(c.headers.Authorization, 'Bearer dodo-test-key');
  const b = JSON.parse(c.body);
  assert.deepEqual(b.product_cart, [{ product_id: 'pdt_basic', quantity: 1 }]);
  assert.deepEqual(b.metadata, { user_id: uid });
  assert.equal(b.customer.email, 'dodo-shop@example.com');
  assert.deepEqual(b.allowed_payment_method_types, ['credit', 'debit', 'apple_pay', 'google_pay']);
  assert.match(b.return_url, /\/app\?checkout=success&provider=dodo$/);
  assert.match(b.cancel_url, /\/app\?checkout=cancel$/);
});

test('webhook: bad signature rejected and not stored; replay with the same webhook-id applied once', async () => {
  const uid = await newUser(pg, 'dodo-sig@example.com');
  const body = subEvent('subscription.active', uid, { subscription_id: 'sub_SIG' }, new Date());
  const before = (await pg.pool.query('select count(*)::int n from public.webhook_events')).rows[0].n;
  const forged = signDodo(body, 'whsec_' + Buffer.from('nope').toString('base64'), 'msg_forged');
  assert.equal((await post(body, forged)).status, 401);
  assert.equal((await post(body, {})).status, 401, 'no headers');
  assert.equal((await post(body, signDodo(body, DODO_SECRET, 'msg_old', now() - 3600))).status, 401, 'old timestamp');
  assert.equal((await pg.pool.query('select count(*)::int n from public.webhook_events')).rows[0].n, before);
  assert.equal(await plan(uid), 'free');

  assert.equal((await post(body, signDodo(body, DODO_SECRET, 'msg_once'))).json.outcome, 'applied');
  assert.equal(await plan(uid), 'basic');
  await pg.pool.query(`update public.subscriptions set plan_id = 'pro' where user_id = $1`, [uid]);
  const again = await post(body, signDodo(body, DODO_SECRET, 'msg_once')); // Dodo retry: same id, fresh signature
  assert.equal(again.json.outcome, 'duplicate');
  assert.equal((await sub(uid)).plan_id, 'pro');
  assert.equal((await pg.pool.query(`select provider from public.webhook_events where event_id = 'dodo:msg_once'`)).rows[0].provider, 'dodo');
});

test('lifecycle: active, renewed, past_due and on_hold (grace), plan_changed, paused, cancelled keeps the paid month, expired; pending/failed ignored', async () => {
  const uid = await newUser(pg, 'dodo-life@example.com');
  const t0 = Date.now() - 100_000;
  const at = (s: number) => new Date(t0 + s * 1000);
  const S = { subscription_id: 'sub_LIFE' };
  assert.equal((await post(subEvent('subscription.failed', uid, { ...S, status: 'failed' }, at(1)))).json.outcome, 'ignored_status_failed');
  assert.equal((await post(subEvent('subscription.updated', uid, { ...S, status: 'pending' }, at(1)))).json.outcome, 'ignored_status_pending');
  assert.equal(await plan(uid), 'free');

  assert.equal((await post(subEvent('subscription.active', uid, S, at(2)))).json.outcome, 'applied');
  let s = await sub(uid);
  assert.deepEqual([s.provider, s.provider_subscription_id, s.provider_customer_id, s.provider_price_id, s.status], ['dodo', 'sub_LIFE', 'cus_D1', 'pdt_basic', 'active']);

  const next = new Date(Date.now() + 31 * day);
  await post(subEvent('subscription.renewed', uid, { ...S, next_billing_date: next.toISOString() }, at(3)));
  assert.equal(new Date((await sub(uid)).current_period_end).toISOString(), next.toISOString());

  await post(subEvent('subscription.past_due', uid, { ...S, status: 'past_due', next_billing_date: new Date(t0 - day).toISOString() }, at(4)));
  s = await sub(uid);
  assert.equal(s.status, 'past_due');
  assert.ok(new Date(s.current_period_end).getTime() > Date.now() + 6 * day, 'grace period');
  assert.equal(await plan(uid), 'basic');
  await post(subEvent('subscription.on_hold', uid, { ...S, status: 'on_hold' }, at(5)));
  assert.equal((await sub(uid)).status, 'past_due');
  assert.equal(await plan(uid), 'basic', 'on hold: still the grace period');

  await post(subEvent('subscription.plan_changed', uid, { ...S, product_id: 'pdt_pro' }, at(6)));
  assert.equal(await plan(uid), 'pro');
  assert.match((await post(subEvent('subscription.updated', uid, { ...S, product_id: 'pdt_unknown' }, at(7)))).json.outcome, /unknown_price pdt_unknown/);

  await post(subEvent('subscription.paused', uid, { ...S, product_id: 'pdt_pro', status: 'paused' }, at(8)));
  assert.equal(await plan(uid), 'free');
  await post(subEvent('subscription.unpaused', uid, { ...S, product_id: 'pdt_pro' }, at(9)));
  assert.equal(await plan(uid), 'pro');

  // the customer cancels at period end in the portal: still active, "ends on" shown
  await post(subEvent('subscription.updated', uid, { ...S, product_id: 'pdt_pro', cancel_at_next_billing_date: true }, at(10)));
  s = await sub(uid);
  assert.equal(s.cancel_at_period_end, true);
  const paidUntil = new Date(s.current_period_end).toISOString();
  // cancelled: the paid month stays, but never longer than we knew (a later next_billing_date is not trusted)
  await post(subEvent('subscription.cancelled', uid, { ...S, product_id: 'pdt_pro', status: 'cancelled', next_billing_date: new Date(Date.now() + 90 * day).toISOString() }, at(11)));
  s = await sub(uid);
  assert.equal(s.status, 'canceled');
  assert.equal(new Date(s.current_period_end).toISOString(), paidUntil);
  assert.equal(await plan(uid), 'pro');
  await post(subEvent('subscription.expired', uid, { ...S, product_id: 'pdt_pro', status: 'expired' }, at(12)));
  assert.equal(await plan(uid), 'free');
});

test('out-of-order: older events lose; user found by customer id or email when metadata is missing', async () => {
  const uid = await newUser(pg, 'dodo-order@example.com');
  const t = Date.now();
  const S = { subscription_id: 'sub_ORDER', customer: { customer_id: 'cus_ORDER', email: 'dodo-order@example.com' } };
  assert.equal((await post(subEvent('subscription.active', null, S, new Date(t - 60_000)))).json.outcome, 'applied', 'matched by email');
  assert.equal(await plan(uid), 'basic');
  const newer = subEvent('subscription.plan_changed', null, { ...S, product_id: 'pdt_pro' }, new Date(t - 10_000));
  const older = subEvent('subscription.updated', null, S, new Date(t - 30_000));
  assert.equal((await post(newer)).json.outcome, 'applied');
  assert.equal((await post(older)).json.outcome, 'ignored_old');
  assert.equal(await plan(uid), 'pro');
  // nobody to match: stored, acknowledged
  assert.equal((await post(subEvent('subscription.active', null, { subscription_id: 'sub_NOBODY', customer: { customer_id: 'cus_X', email: 'stranger@example.com' } }, new Date()))).json.outcome, 'no_user');
});

test('refunds and disputes: full refund removes access and cancels at Dodo; partial keeps it; inquiries ignored; chargeback removes access', async () => {
  const t = Date.now();
  const a = await newUser(pg, 'dodo-refund@example.com');
  await post(subEvent('subscription.active', a, { subscription_id: 'sub_REF', customer: { customer_id: 'cus_REF', email: 'dodo-refund@example.com' } }, new Date(t - 60_000)));
  assert.equal((await post(ev('payment.succeeded', { payload_type: 'Payment', payment_id: 'pay_REF', subscription_id: 'sub_REF', customer: { customer_id: 'cus_REF' }, total_amount: 1199 }, new Date(t - 55_000)))).json.outcome, 'linked');
  const r = await post(ev('refund.succeeded', { payload_type: 'Refund', refund_id: 'ref_1', payment_id: 'pay_REF', status: 'succeeded', is_partial: false, customer: { customer_id: 'cus_REF' } }, new Date(t - 50_000)));
  assert.equal(r.json.outcome, 'refunded');
  assert.equal(await plan(a), 'free');
  const patch = mock.calls.find((c) => c.method === 'PATCH' && c.url.endsWith('/subscriptions/sub_REF'))!;
  assert.deepEqual(JSON.parse(patch.body), { status: 'cancelled' });
  await post(subEvent('subscription.cancelled', a, { subscription_id: 'sub_REF', status: 'cancelled' }, new Date(t - 40_000)));
  assert.equal(await plan(a), 'free', "Dodo's cancelled event afterwards gives nothing back");

  const b = await newUser(pg, 'dodo-partial@example.com');
  await post(subEvent('subscription.active', b, { subscription_id: 'sub_PART', customer: { customer_id: 'cus_PART', email: 'dodo-partial@example.com' } }, new Date(t - 60_000)));
  mock.dodoPayments.set('pay_PART', { payment_id: 'pay_PART', subscription_id: 'sub_PART' }); // not stored: read from the API
  assert.equal((await post(ev('refund.succeeded', { refund_id: 'ref_2', payment_id: 'pay_PART', is_partial: true, customer: { customer_id: 'cus_PART' } }, new Date(t - 50_000)))).json.outcome, 'refund_partial');
  assert.equal(await plan(b), 'basic');
  assert.equal((await post(ev('dispute.opened', { dispute_id: 'dsp_1', payment_id: 'pay_PART', dispute_stage: 'pre_dispute', dispute_status: 'dispute_opened', customer: { customer_id: 'cus_PART' } }, new Date(t - 45_000)))).json.outcome, 'ignored_type');
  assert.equal(await plan(b), 'basic', 'an inquiry is not a chargeback');
  assert.equal((await post(ev('dispute.opened', { dispute_id: 'dsp_2', payment_id: 'pay_PART', dispute_stage: 'dispute', dispute_status: 'dispute_opened', customer: { customer_id: 'cus_PART' } }, new Date(t - 40_000)))).json.outcome, 'chargeback');
  assert.equal(await plan(b), 'free');
});

test('config: BILLING_PROVIDERS order, a provider is on only with all its keys, half-set keys stop production', async () => {
  const { loadConfig } = await import('../src/config.ts');
  const { enabledProviders, methodsForPlan } = await import('../src/billing/index.ts');
  const base = { PADDLE_CLIENT_TOKEN: 'test_x', PADDLE_PRICE_IDS_BASIC: 'pri_b', PAYPAL_CLIENT_ID: 'id', PAYPAL_CLIENT_SECRET: 's', PAYPAL_WEBHOOK_ID: 'w', PAYPAL_PLAN_IDS_BASIC: 'P-B',
    DODO_API_KEY: 'k', DODO_WEBHOOK_SECRET: DODO_SECRET, DODO_PRODUCT_IDS_BASIC: 'pdt_b', DODO_PRODUCT_IDS_PRO: 'pdt_p' };
  let cfg = loadConfig({ ...base }, 'test');
  assert.deepEqual(enabledProviders(cfg).map((p) => p.id), ['paypal', 'dodo', 'paddle']);
  assert.deepEqual(methodsForPlan(cfg, 'basic'), [{ provider: 'dodo', method: 'card' }, { provider: 'paypal', method: 'paypal' }]);
  assert.deepEqual(methodsForPlan(cfg, 'pro'), [{ provider: 'dodo', method: 'card' }], 'PayPal has no Max plan id here');
  cfg = loadConfig({ ...base, BILLING_PROVIDERS: 'paddle, paypal' }, 'test');
  assert.deepEqual(methodsForPlan(cfg, 'basic'), [{ provider: 'paddle', method: 'card' }, { provider: 'paypal', method: 'paypal' }], 'Dodo left out of the list');
  cfg = loadConfig({ ...base, PAYPAL_WEBHOOK_ID: '' }, 'test');
  assert.deepEqual(enabledProviders(cfg).map((p) => p.id), ['dodo', 'paddle'], 'PayPal needs its webhook id');
  const prod = { DATABASE_URL: 'x', SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'x', SUPABASE_ANON_KEY: 'x', SESSION_SECRET: 'x'.repeat(40), ANTHROPIC_API_KEY: 'x', APP_URL: 'https://snidget.online' };
  assert.throws(() => loadConfig({ ...prod, PAYPAL_CLIENT_ID: 'id' }, 'production'), /PAYPAL_CLIENT_ID/);
  assert.throws(() => loadConfig({ ...prod, DODO_API_KEY: 'k' }, 'production'), /DODO_API_KEY/);
  assert.doesNotThrow(() => loadConfig({ ...prod, PAYPAL_CLIENT_ID: 'id', PAYPAL_CLIENT_SECRET: 's', PAYPAL_WEBHOOK_ID: 'w', PAYPAL_PLAN_IDS_BASIC: 'P-B' }, 'production'));
});

test('portal: Dodo customer portal link; Dodo customers cancel there (no own cancel button)', async () => {
  const uid = await newUser(pg, 'dodo-portal@example.com');
  await post(subEvent('subscription.active', uid, { subscription_id: 'sub_PORTAL', customer: { customer_id: 'cus_PORTAL', email: 'dodo-portal@example.com' } }, new Date(Date.now() - 60_000)));
  const r = await api.call('POST', '/api/billing/portal', { token: signJwtForTest(uid, 'dodo-portal@example.com'), body: {} });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.url, 'https://test.customer.dodopayments.com/portal/abc');
  const c = mock.calls.find((x) => x.url.includes('/customers/cus_PORTAL/customer-portal/session'))!;
  assert.match(c.url, /return_url=/);
  const me = (await api.call('GET', '/api/me', { token: signJwtForTest(uid, 'dodo-portal@example.com') })).json;
  assert.equal(me.subscription.selfCancel, false, 'Dodo customers cancel in the portal');
});
