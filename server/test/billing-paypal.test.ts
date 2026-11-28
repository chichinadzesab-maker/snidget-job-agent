import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { clearPaypalTokens } from '../src/billing/paypal.ts';
import { signDodo } from '../src/billing/dodo.ts';
import { newUser, startApi, startLocalPg, testConfig, type LocalPg } from './helpers.ts';
import { DODO_SECRET, billingConfig, mockProviders, signJwtForTest } from './billing-helpers.ts';

// PayPal Subscriptions: checkout (approval link), webhook verification through PayPal's verify endpoint (mocked),
// every event type, idempotency, out-of-order delivery, refunds, reversals and cancel from Account.

let pg: LocalPg;
let api: Awaited<ReturnType<typeof startApi>>;
const mock = mockProviders();
before(async () => {
  clearPaypalTokens();
  pg = await startLocalPg();
  api = await startApi(pg, billingConfig(testConfig()), { fetchImpl: mock.fetch });
});
after(async () => { await api.close(); await pg.close(); });

const plan = async (uid: string) => (await pg.pool.query('select id from public.user_entitlements($1)', [uid])).rows[0].id;
const sub = async (uid: string) => (await pg.pool.query('select * from public.subscriptions where user_id = $1', [uid])).rows[0];
const token = (uid: string, email: string) => signJwtForTest(uid, email);
const day = 86_400_000;

let n = 0;
function subEvent(type: string, uid: string | null, r: Record<string, unknown>, at: Date) {
  return JSON.stringify({
    id: `WH-${++n}`, event_version: '1.0', create_time: at.toISOString(), resource_type: 'subscription', event_type: type,
    resource: { id: 'I-SUB1', plan_id: 'P-BASIC', status: 'ACTIVE', custom_id: uid, subscriber: { email_address: 'buyer@paypal.example', payer_id: 'PAYER1' },
      billing_info: { next_billing_time: new Date(at.getTime() + 30 * day).toISOString(), failed_payments_count: 0 }, ...r },
  });
}
function saleEvent(type: string, r: Record<string, unknown>, at: Date) {
  return JSON.stringify({ id: `WH-${++n}`, create_time: at.toISOString(), resource_type: type === 'PAYMENT.SALE.COMPLETED' ? 'sale' : 'refund', event_type: type, resource: r });
}
const post = (body: string, sig = 'good', headers: Record<string, string> = {}) => api.call('POST', '/webhooks/paypal', {
  raw: body,
  headers: { 'Content-Type': 'application/json', 'PAYPAL-AUTH-ALGO': 'SHA256withRSA', 'PAYPAL-CERT-URL': 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-1',
    'PAYPAL-TRANSMISSION-ID': `t-${n}`, 'PAYPAL-TRANSMISSION-SIG': sig, 'PAYPAL-TRANSMISSION-TIME': new Date().toISOString(), ...headers },
});

test('plans list card (Dodo) first, then PayPal; PayPal checkout = approval link with our user id and return URLs', async () => {
  const uid = await newUser(pg, 'shopper@example.com');
  const t = token(uid, 'shopper@example.com');
  const plans = (await api.call('GET', '/api/billing/plans', { token: t })).json;
  const pro = plans.find((p: any) => p.id === 'pro');
  assert.equal(pro.purchasable, true);
  assert.deepEqual(pro.methods, [{ provider: 'dodo', method: 'card' }, { provider: 'paypal', method: 'paypal' }], 'Dodo comes before Paddle for cards; PayPal second');
  assert.deepEqual(plans.find((p: any) => p.id === 'free').methods, []);

  const co = await api.call('POST', '/api/billing/checkout', { token: t, body: { planId: 'pro', provider: 'paypal', consent: true } });
  assert.equal(co.status, 200, co.text);
  assert.deepEqual(co.json, { kind: 'redirect', url: 'https://www.sandbox.paypal.com/webapps/billing/subscriptions?ba_token=BA-TEST' });
  const created = mock.calls.find((c) => c.method === 'POST' && c.url.endsWith('/v1/billing/subscriptions'))!;
  assert.ok(created.url.startsWith('https://api-m.sandbox.paypal.com/'));
  assert.equal(created.headers.Authorization, 'Bearer PP-TOKEN');
  const body = JSON.parse(created.body);
  assert.equal(body.plan_id, 'P-PRO');
  assert.equal(body.custom_id, uid);
  assert.equal(body.subscriber.email_address, 'shopper@example.com');
  assert.equal(body.application_context.user_action, 'SUBSCRIBE_NOW');
  assert.equal(body.application_context.shipping_preference, 'NO_SHIPPING');
  assert.match(body.application_context.return_url, /\/app\?checkout=success&provider=paypal$/);
  assert.match(body.application_context.cancel_url, /\/app\?checkout=cancel$/);

  // no provider given: the first offered method (card)
  const card = await api.call('POST', '/api/billing/checkout', { token: t, body: { planId: 'basic', consent: true } });
  assert.equal(card.json.url, 'https://test.checkout.dodopayments.com/session/cks_1');
  // unknown provider
  assert.equal((await api.call('POST', '/api/billing/checkout', { token: t, body: { planId: 'basic', provider: 'stripe', consent: true } })).status, 400);
  assert.equal(await plan(uid), 'free', 'opening a checkout never grants anything');
});

test('PayPal checkout failure gives a friendly 502', async () => {
  const uid = await newUser(pg, 'ppdown@example.com');
  mock.failNext('/v1/billing/subscriptions', 500);
  const r = await api.call('POST', '/api/billing/checkout', { token: token(uid, 'ppdown@example.com'), body: { planId: 'basic', provider: 'paypal', consent: true } });
  assert.equal(r.status, 502);
  assert.equal(r.json.error, 'PayPal is having a moment. Try card, or try again later.');
});

test('webhook verification: good, bad, missing headers, PayPal down; event is posted back byte for byte', async () => {
  const uid = await newUser(pg, 'verify@example.com');
  const before = (await pg.pool.query('select count(*)::int n from public.webhook_events')).rows[0].n;
  const ev = subEvent('BILLING.SUBSCRIPTION.ACTIVATED', uid, { id: 'I-VERIFY' }, new Date());
  assert.equal((await post(ev, 'forged')).status, 401);
  assert.equal((await post(ev, 'good', { 'PAYPAL-TRANSMISSION-SIG': '' })).status, 401);
  mock.failNext('/v1/notifications/verify-webhook-signature', 500);
  assert.equal((await post(ev)).status, 503, 'PayPal could not verify: ask for a retry');
  assert.equal((await pg.pool.query('select count(*)::int n from public.webhook_events')).rows[0].n, before, 'unverified events are not stored');
  assert.equal(await plan(uid), 'free');

  const pretty = ev.replace('{', '{ '); // odd spacing must survive (PayPal compares the exact bytes)
  const ok = await post(pretty);
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.outcome, 'applied');
  const v = mock.calls.filter((c) => c.url.endsWith('/v1/notifications/verify-webhook-signature')).at(-1)!;
  assert.ok(v.body.endsWith(`"webhook_event":${pretty}}`), 'raw event spliced in unchanged');
  const vb = JSON.parse(v.body);
  assert.equal(vb.webhook_id, 'WH-CONFIGURED');
  assert.equal(vb.auth_algo, 'SHA256withRSA');
  assert.equal(await plan(uid), 'basic');
  const row = (await pg.pool.query(`select provider, event_type from public.webhook_events where event_id = $1`, [`paypal:${JSON.parse(ev).id}`])).rows[0];
  assert.deepEqual(row, { provider: 'paypal', event_type: 'BILLING.SUBSCRIPTION.ACTIVATED' });
});

test('replayed event (same id) is applied once', async () => {
  const uid = await newUser(pg, 'ppreplay@example.com');
  const ev = subEvent('BILLING.SUBSCRIPTION.ACTIVATED', uid, { id: 'I-REPLAY' }, new Date());
  assert.equal((await post(ev)).json.outcome, 'applied');
  await pg.pool.query(`update public.subscriptions set plan_id = 'pro' where user_id = $1`, [uid]);
  const again = await post(ev);
  assert.equal(again.status, 200);
  assert.equal(again.json.outcome, 'duplicate');
  assert.equal((await sub(uid)).plan_id, 'pro', 'duplicate changed nothing');
});

test('lifecycle: created (pending) ignored, activated, payment failed (grace), renewal sale, plan change, suspended, re-activated, cancelled keeps the paid month, expired', async () => {
  const uid = await newUser(pg, 'pplife@example.com');
  const t0 = Date.now() - 100_000;
  const at = (s: number) => new Date(t0 + s * 1000);
  const S = { id: 'I-LIFE' };
  assert.equal((await post(subEvent('BILLING.SUBSCRIPTION.CREATED', uid, { ...S, status: 'APPROVAL_PENDING' }, at(1)))).json.outcome, 'ignored_status_approval_pending');
  assert.equal(await plan(uid), 'free');

  assert.equal((await post(subEvent('BILLING.SUBSCRIPTION.ACTIVATED', uid, S, at(2)))).json.outcome, 'applied');
  let s = await sub(uid);
  assert.equal(s.provider, 'paypal');
  assert.equal(s.provider_subscription_id, 'I-LIFE');
  assert.equal(s.provider_customer_id, 'PAYER1');
  assert.equal(s.provider_price_id, 'P-BASIC');
  assert.equal(s.status, 'active');
  assert.ok(Math.abs(new Date(s.current_period_end).getTime() - (at(2).getTime() + 30 * day)) < 1000, 'period end = next_billing_time');

  // renewal failed: past_due, access kept for the grace period
  const pastNext = new Date(t0 - 2 * day).toISOString();
  assert.equal((await post(subEvent('BILLING.SUBSCRIPTION.PAYMENT.FAILED', uid, { ...S, billing_info: { next_billing_time: pastNext, failed_payments_count: 1 } }, at(3)))).json.outcome, 'applied');
  s = await sub(uid);
  assert.equal(s.status, 'past_due');
  assert.ok(new Date(s.current_period_end).getTime() > Date.now() + 6 * day, 'grace period');
  assert.equal(await plan(uid), 'basic');

  // the retry went through: PAYMENT.SALE.COMPLETED -> the subscription is read again from PayPal
  const renewedNext = new Date(Date.now() + 29 * day).toISOString();
  mock.paypalSubs.set('I-LIFE', { id: 'I-LIFE', plan_id: 'P-BASIC', status: 'ACTIVE', custom_id: uid, subscriber: { payer_id: 'PAYER1' }, billing_info: { next_billing_time: renewedNext } });
  const sale = await post(saleEvent('PAYMENT.SALE.COMPLETED', { id: 'SALE-LIFE-1', state: 'completed', amount: { total: '11.99', currency: 'USD' }, billing_agreement_id: 'I-LIFE' }, at(4)));
  assert.equal(sale.json.outcome, 'applied');
  s = await sub(uid);
  assert.equal(s.status, 'active');
  assert.equal(new Date(s.current_period_end).toISOString(), renewedNext);
  assert.ok(mock.calls.some((c) => c.method === 'GET' && c.url.endsWith('/v1/billing/subscriptions/I-LIFE')));

  // plan changed in PayPal (revise): UPDATED carries the new plan id
  assert.equal((await post(subEvent('BILLING.SUBSCRIPTION.UPDATED', uid, { ...S, plan_id: 'P-PRO' }, at(5)))).json.outcome, 'applied');
  assert.equal(await plan(uid), 'pro');

  // unknown plan id: nothing changes
  assert.match((await post(subEvent('BILLING.SUBSCRIPTION.UPDATED', uid, { ...S, plan_id: 'P-SOMEONE-ELSE' }, at(6)))).json.outcome, /unknown_price P-SOMEONE-ELSE/);
  assert.equal(await plan(uid), 'pro');

  // suspended after too many failed payments: no access
  assert.equal((await post(subEvent('BILLING.SUBSCRIPTION.SUSPENDED', uid, { ...S, plan_id: 'P-PRO', status: 'SUSPENDED' }, at(7)))).json.outcome, 'applied');
  assert.equal((await sub(uid)).status, 'paused');
  assert.equal(await plan(uid), 'free');
  // active again
  await post(subEvent('BILLING.SUBSCRIPTION.ACTIVATED', uid, { ...S, plan_id: 'P-PRO' }, at(8)));
  assert.equal(await plan(uid), 'pro');
  const paidUntil = (await sub(uid)).current_period_end;

  // cancelled: no more charges, but the paid month is kept
  assert.equal((await post(subEvent('BILLING.SUBSCRIPTION.CANCELLED', uid, { ...S, plan_id: 'P-PRO', status: 'CANCELLED', billing_info: { failed_payments_count: 0 } }, at(9)))).json.outcome, 'applied');
  s = await sub(uid);
  assert.equal(s.status, 'canceled');
  assert.equal(s.cancel_at_period_end, true);
  assert.equal(new Date(s.current_period_end).toISOString(), new Date(paidUntil).toISOString());
  assert.equal(await plan(uid), 'pro', 'still paid until the end of the month');

  // expired: over
  assert.equal((await post(subEvent('BILLING.SUBSCRIPTION.EXPIRED', uid, { ...S, plan_id: 'P-PRO', status: 'EXPIRED' }, at(10)))).json.outcome, 'applied');
  assert.equal(await plan(uid), 'free');

  // unknown event types are stored and acknowledged
  assert.equal((await post(JSON.stringify({ id: `WH-${++n}`, create_time: at(11).toISOString(), event_type: 'CHECKOUT.ORDER.APPROVED', resource: {} }))).json.outcome, 'ignored_type');
});

test('out-of-order: an older ACTIVATED never undoes a newer CANCELLED', async () => {
  const uid = await newUser(pg, 'pporder@example.com');
  const t = Date.now();
  await post(subEvent('BILLING.SUBSCRIPTION.ACTIVATED', uid, { id: 'I-ORDER' }, new Date(t - 60_000)));
  const cancelled = subEvent('BILLING.SUBSCRIPTION.CANCELLED', uid, { id: 'I-ORDER', status: 'CANCELLED' }, new Date(t - 10_000));
  const lateActive = subEvent('BILLING.SUBSCRIPTION.UPDATED', uid, { id: 'I-ORDER' }, new Date(t - 30_000));
  assert.equal((await post(cancelled)).json.outcome, 'applied');
  assert.equal((await post(lateActive)).json.outcome, 'ignored_old');
  assert.equal((await sub(uid)).status, 'canceled');
});

test('refunds and reversals: full refund removes access and cancels at PayPal; partial refund keeps it; reversal = chargeback', async () => {
  const t = Date.now();
  // full refund, sale found among stored events
  const a = await newUser(pg, 'pprefund@example.com');
  await post(subEvent('BILLING.SUBSCRIPTION.ACTIVATED', a, { id: 'I-REF' }, new Date(t - 60_000)));
  mock.paypalSubs.set('I-REF', { id: 'I-REF', plan_id: 'P-BASIC', status: 'ACTIVE', custom_id: a, billing_info: { next_billing_time: new Date(t + 30 * day).toISOString() } });
  await post(saleEvent('PAYMENT.SALE.COMPLETED', { id: 'SALE-REF', amount: { total: '11.99', currency: 'USD' }, billing_agreement_id: 'I-REF' }, new Date(t - 50_000)));
  assert.equal(await plan(a), 'basic');
  const r = await post(saleEvent('PAYMENT.SALE.REFUNDED', { id: 'REFUND-1', state: 'completed', sale_id: 'SALE-REF', amount: { total: '-11.99', currency: 'USD' } }, new Date(t - 40_000)));
  assert.equal(r.json.outcome, 'refunded');
  assert.equal(await plan(a), 'free');
  const cancel = mock.calls.find((c) => c.url.endsWith('/v1/billing/subscriptions/I-REF/cancel'))!;
  assert.ok(cancel, 'subscription cancelled at PayPal so it never charges again');
  assert.equal(JSON.parse(cancel.body).reason, 'Payment refunded');
  // PayPal's own CANCELLED event afterwards must not give the month back
  await post(subEvent('BILLING.SUBSCRIPTION.CANCELLED', a, { id: 'I-REF', status: 'CANCELLED' }, new Date(t - 30_000)));
  assert.equal(await plan(a), 'free');

  // partial refund: plan stays
  const b = await newUser(pg, 'pppartial@example.com');
  await post(subEvent('BILLING.SUBSCRIPTION.ACTIVATED', b, { id: 'I-PART' }, new Date(t - 60_000)));
  mock.paypalSubs.set('I-PART', { id: 'I-PART', plan_id: 'P-BASIC', status: 'ACTIVE', custom_id: b, billing_info: { next_billing_time: new Date(t + 30 * day).toISOString() } });
  await post(saleEvent('PAYMENT.SALE.COMPLETED', { id: 'SALE-PART', amount: { total: '11.99', currency: 'USD' }, billing_agreement_id: 'I-PART' }, new Date(t - 50_000)));
  assert.equal((await post(saleEvent('PAYMENT.SALE.REFUNDED', { id: 'REFUND-2', sale_id: 'SALE-PART', amount: { total: '2.00' } }, new Date(t - 40_000)))).json.outcome, 'refund_partial');
  assert.equal(await plan(b), 'basic');

  // refund of a sale we never stored: the sale is read from the PayPal API
  const c = await newUser(pg, 'ppapi@example.com');
  await post(subEvent('BILLING.SUBSCRIPTION.ACTIVATED', c, { id: 'I-API' }, new Date(t - 60_000)));
  mock.paypalSales.set('SALE-API', { id: 'SALE-API', amount: { total: '11.99' }, billing_agreement_id: 'I-API' });
  assert.equal((await post(saleEvent('PAYMENT.SALE.REFUNDED', { id: 'REFUND-3', sale_id: 'SALE-API', amount: { total: '11.99' } }, new Date(t - 40_000)))).json.outcome, 'refunded');
  assert.equal(await plan(c), 'free');

  // reversal (chargeback)
  const d = await newUser(pg, 'ppreverse@example.com');
  await post(subEvent('BILLING.SUBSCRIPTION.ACTIVATED', d, { id: 'I-REV' }, new Date(t - 60_000)));
  assert.equal((await post(saleEvent('PAYMENT.SALE.REVERSED', { id: 'REV-1', billing_agreement_id: 'I-REV', amount: { total: '-11.99' } }, new Date(t - 40_000)))).json.outcome, 'chargeback');
  assert.equal(await plan(d), 'free');
  assert.equal(JSON.parse(mock.calls.find((x) => x.url.endsWith('/I-REV/cancel'))!.body).reason, 'Payment disputed');
});

test('Account: cancel at PayPal (paid month kept), manage link, no second subscription while one is active', async () => {
  const uid = await newUser(pg, 'ppcancel@example.com');
  const t = token(uid, 'ppcancel@example.com');
  await post(subEvent('BILLING.SUBSCRIPTION.ACTIVATED', uid, { id: 'I-ACC' }, new Date(Date.now() - 60_000)));
  let me = (await api.call('GET', '/api/me', { token: t })).json;
  assert.equal(me.subscription.provider, 'paypal');
  assert.equal(me.subscription.selfCancel, true);

  const second = await api.call('POST', '/api/billing/checkout', { token: t, body: { planId: 'pro', provider: 'dodo', consent: true } });
  assert.equal(second.status, 409, 'a second subscription would charge twice');
  assert.match(second.json.error, /cancel it in Account first/);

  const portal = await api.call('POST', '/api/billing/portal', { token: t, body: {} });
  assert.equal(portal.json.url, 'https://www.sandbox.paypal.com/myaccount/autopay/');

  const c = await api.call('POST', '/api/billing/cancel', { token: t, body: {} });
  assert.equal(c.status, 200, c.text);
  const call = mock.calls.find((x) => x.url.endsWith('/v1/billing/subscriptions/I-ACC/cancel'))!;
  assert.equal(JSON.parse(call.body).reason, 'Cancelled by the customer in Snidget');
  me = (await api.call('GET', '/api/me', { token: t })).json;
  assert.equal(me.subscription.cancelAtPeriodEnd, true);
  assert.equal(me.subscription.selfCancel, false);
  assert.equal(me.plan.id, 'basic', 'access kept until the end of the paid month');
  assert.equal((await api.call('POST', '/api/billing/cancel', { token: t, body: {} })).json.already, true);

  // after cancelling, a new plan can be bought
  assert.equal((await api.call('POST', '/api/billing/checkout', { token: t, body: { planId: 'pro', provider: 'paypal', consent: true } })).status, 200);

  // PayPal is down: friendly error, nothing changed locally
  const u2 = await newUser(pg, 'ppcancel2@example.com');
  await post(subEvent('BILLING.SUBSCRIPTION.ACTIVATED', u2, { id: 'I-ACC2' }, new Date(Date.now() - 60_000)));
  mock.failNext('/I-ACC2/cancel', 500);
  const bad = await api.call('POST', '/api/billing/cancel', { token: token(u2, 'ppcancel2@example.com'), body: {} });
  assert.equal(bad.status, 502);
  assert.equal((await sub(u2)).cancel_at_period_end, false);

  // free user: nothing to cancel
  const u3 = await newUser(pg, 'ppfree@example.com');
  assert.equal((await api.call('POST', '/api/billing/cancel', { token: token(u3, 'ppfree@example.com'), body: {} })).status, 400);
});

test('an old PayPal subscription ending never removes a newer Dodo plan', async () => {
  const uid = await newUser(pg, 'switcher@example.com');
  const t = Date.now();
  await post(subEvent('BILLING.SUBSCRIPTION.ACTIVATED', uid, { id: 'I-OLD' }, new Date(t - 90_000)));
  // the customer cancelled PayPal in Account (paid month kept) and moved to Dodo (card)
  await pg.pool.query('update public.subscriptions set cancel_at_period_end = true where user_id = $1', [uid]);
  const dodo = JSON.stringify({ business_id: 'bus_1', type: 'subscription.active', timestamp: new Date(t - 60_000).toISOString(),
    data: { payload_type: 'Subscription', subscription_id: 'sub_NEW', product_id: 'pdt_pro', status: 'active', next_billing_date: new Date(t + 30 * day).toISOString(),
      customer: { customer_id: 'cus_1', email: 'switcher@example.com' }, metadata: { user_id: uid } } });
  const r = await api.call('POST', '/webhooks/dodo', { raw: dodo, headers: { 'Content-Type': 'application/json', ...signDodo(dodo, DODO_SECRET) } });
  assert.equal(r.json.outcome, 'applied');
  assert.equal(await plan(uid), 'pro');
  // later the old PayPal subscription is cancelled / expires
  assert.equal((await post(subEvent('BILLING.SUBSCRIPTION.EXPIRED', uid, { id: 'I-OLD', status: 'EXPIRED' }, new Date(t - 30_000)))).json.outcome, 'ignored_other_sub');
  assert.equal(await plan(uid), 'pro');
  assert.equal((await sub(uid)).provider, 'dodo');
});

test('QA: a subscription created with an overridden price (plan_overridden) never grants a plan', async () => {
  const uid = await newUser(pg, 'ppoverride@example.com');
  const r = await post(subEvent('BILLING.SUBSCRIPTION.ACTIVATED', uid, { id: 'I-OVR', plan_id: 'P-PRO', plan_overridden: true }, new Date()));
  assert.match(r.json.outcome, /^unknown_price P-PRO$/);
  assert.equal(await plan(uid), 'free');
});

test('QA: failed renewal gives only the grace period, retries never extend it, the paid retry restores it', async () => {
  const uid = await newUser(pg, 'ppgrace@example.com');
  const t = Date.now();
  const S = { id: 'I-GRACE' };
  await post(subEvent('BILLING.SUBSCRIPTION.ACTIVATED', uid, S, new Date(t - 60_000)));
  // PayPal already points next_billing_time at the next cycle: must not become a free month
  const farNext = new Date(t + 30 * day).toISOString();
  assert.equal((await post(subEvent('BILLING.SUBSCRIPTION.PAYMENT.FAILED', uid, { ...S, billing_info: { next_billing_time: farNext, failed_payments_count: 1 } }, new Date(t - 50_000)))).json.outcome, 'applied');
  let s = await sub(uid);
  assert.equal(s.status, 'past_due');
  const graceEnd = new Date(s.current_period_end).getTime();
  assert.ok(graceEnd < t + 8 * day && graceEnd > t + 6 * day, 'grace only');
  // an UPDATED event while PayPal retries (status still ACTIVE, failed_payments_count 1): stays past due, same grace
  assert.equal((await post(subEvent('BILLING.SUBSCRIPTION.UPDATED', uid, { ...S, billing_info: { next_billing_time: farNext, failed_payments_count: 1 } }, new Date(t - 10_000)))).json.outcome, 'applied');
  s = await sub(uid);
  assert.equal(s.status, 'past_due');
  assert.equal(new Date(s.current_period_end).getTime(), graceEnd, 'grace not pushed out');
  // the retry is paid
  mock.paypalSubs.set('I-GRACE', { id: 'I-GRACE', plan_id: 'P-BASIC', status: 'ACTIVE', custom_id: uid, billing_info: { next_billing_time: farNext, failed_payments_count: 0 } });
  assert.equal((await post(saleEvent('PAYMENT.SALE.COMPLETED', { id: 'SALE-GRACE', amount: { total: '11.99', currency: 'USD' }, billing_agreement_id: 'I-GRACE' }, new Date(t - 5_000)))).json.outcome, 'applied');
  s = await sub(uid);
  assert.equal(s.status, 'active');
  assert.equal(new Date(s.current_period_end).toISOString(), farNext);
});

test('QA: a sale that does not match the plan price or currency grants nothing', async () => {
  const uid = await newUser(pg, 'ppamount@example.com');
  const t = Date.now();
  mock.paypalSubs.set('I-AMT', { id: 'I-AMT', plan_id: 'P-PRO', status: 'ACTIVE', custom_id: uid, billing_info: { next_billing_time: new Date(t + 30 * day).toISOString() } });
  const cheap = await post(saleEvent('PAYMENT.SALE.COMPLETED', { id: 'SALE-CHEAP', amount: { total: '0.01', currency: 'USD' }, billing_agreement_id: 'I-AMT' }, new Date(t - 30_000)));
  assert.match(cheap.json.outcome, /^ignored_amount_mismatch 0\.01 USD for pro$/);
  const eur = await post(saleEvent('PAYMENT.SALE.COMPLETED', { id: 'SALE-EUR', amount: { total: '23.99', currency: 'EUR' }, billing_agreement_id: 'I-AMT' }, new Date(t - 20_000)));
  assert.match(eur.json.outcome, /^ignored_amount_mismatch/);
  assert.equal(await plan(uid), 'free');
  // the right money (or more: outstanding balance + new cycle) is fine
  assert.equal((await post(saleEvent('PAYMENT.SALE.COMPLETED', { id: 'SALE-OK', amount: { total: '47.98', currency: 'USD' }, billing_agreement_id: 'I-AMT' }, new Date(t - 10_000)))).json.outcome, 'applied');
  assert.equal(await plan(uid), 'pro');
});

test('QA: a partial refund that names the subscription directly is still partial', async () => {
  const uid = await newUser(pg, 'pppartial2@example.com');
  const t = Date.now();
  mock.paypalSubs.set('I-PART2', { id: 'I-PART2', plan_id: 'P-BASIC', status: 'ACTIVE', custom_id: uid, billing_info: { next_billing_time: new Date(t + 30 * day).toISOString() } });
  await post(saleEvent('PAYMENT.SALE.COMPLETED', { id: 'SALE-PART2', amount: { total: '11.99', currency: 'USD' }, billing_agreement_id: 'I-PART2' }, new Date(t - 50_000)));
  assert.equal(await plan(uid), 'basic');
  const r = await post(saleEvent('PAYMENT.SALE.REFUNDED', { id: 'REFUND-P2', sale_id: 'SALE-PART2', billing_agreement_id: 'I-PART2', amount: { total: '3.00', currency: 'USD' } }, new Date(t - 40_000)));
  assert.equal(r.json.outcome, 'refund_partial');
  assert.equal(await plan(uid), 'basic');
});

test('QA: a second subscription approved while one is active is cancelled at PayPal, the first one is kept', async () => {
  const uid = await newUser(pg, 'ppdouble@example.com');
  const t = Date.now();
  await post(subEvent('BILLING.SUBSCRIPTION.ACTIVATED', uid, { id: 'I-DUP1' }, new Date(t - 60_000)));
  const r = await post(subEvent('BILLING.SUBSCRIPTION.ACTIVATED', uid, { id: 'I-DUP2', plan_id: 'P-PRO' }, new Date(t - 50_000)));
  assert.equal(r.json.outcome, 'duplicate_sub_cancelled');
  const call = mock.calls.find((c) => c.url.endsWith('/v1/billing/subscriptions/I-DUP2/cancel'))!;
  assert.ok(call, 'the duplicate is stopped so it never charges again');
  assert.match(JSON.parse(call.body).reason, /Duplicate subscription/);
  assert.equal((await sub(uid)).provider_subscription_id, 'I-DUP1');
  assert.equal(await plan(uid), 'basic');
  // PayPal's CANCELLED for the duplicate changes nothing
  assert.equal((await post(subEvent('BILLING.SUBSCRIPTION.CANCELLED', uid, { id: 'I-DUP2', plan_id: 'P-PRO', status: 'CANCELLED' }, new Date(t - 40_000)))).json.outcome, 'ignored_other_sub');
  assert.equal(await plan(uid), 'basic');
});

test('QA: RE-ACTIVATED after a suspension gives access back', async () => {
  const uid = await newUser(pg, 'ppreact@example.com');
  const t = Date.now();
  await post(subEvent('BILLING.SUBSCRIPTION.ACTIVATED', uid, { id: 'I-REACT' }, new Date(t - 60_000)));
  await post(subEvent('BILLING.SUBSCRIPTION.SUSPENDED', uid, { id: 'I-REACT', status: 'SUSPENDED' }, new Date(t - 50_000)));
  assert.equal(await plan(uid), 'free');
  assert.equal((await post(subEvent('BILLING.SUBSCRIPTION.RE-ACTIVATED', uid, { id: 'I-REACT' }, new Date(t - 40_000)))).json.outcome, 'applied');
  assert.equal(await plan(uid), 'basic');
});
