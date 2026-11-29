import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { clearPaypalTokens } from '../src/billing/paypal.ts';
import { createWebhookGuard } from '../src/billing/guard.ts';
import { maybeBillingJobs, reconcilePaypal } from '../src/billing/jobs.ts';
import { TERMS_VERSION } from '../src/billing/checkout.ts';
import { outboxMailer } from '../src/email.ts';
import { newUser, startApi, startLocalPg, testConfig, type LocalPg } from './helpers.ts';
import { billingConfig, mockProviders, signJwtForTest } from './billing-helpers.ts';

// Payments hardening: owner alerts, return-page confirm, disputes, webhook flood guard, auto-renewal consent,
// billing emails, friendly checkout failure, nightly reconcile.

let pg: LocalPg;
let api: Awaited<ReturnType<typeof startApi>>;
const mock = mockProviders();
const cfg = billingConfig(testConfig());
const mailer = outboxMailer();
const ctx = () => ({ cfg, pool: pg.pool, fetchImpl: mock.fetch, mailer });
before(async () => {
  clearPaypalTokens();
  pg = await startLocalPg();
  api = await startApi(pg, cfg, { fetchImpl: mock.fetch, mailer, webhookGuard: createWebhookGuard({ perIpPerMin: 10_000, spikeThreshold: 5 }) });
});
after(async () => { await api.close(); await pg.close(); });

const day = 86_400_000;
const plan = async (uid: string) => (await pg.pool.query('select id from public.user_entitlements($1)', [uid])).rows[0].id;
const sub = async (uid: string) => (await pg.pool.query('select * from public.subscriptions where user_id = $1', [uid])).rows[0];
const alerts = async (like: string) => (await pg.pool.query(`select to_email, subject, text_body from public.email_log where kind = 'alert' and subject like $1 order by id`, [like])).rows;
const mails = async (uid: string) => (await pg.pool.query(`select subject, text_body from public.email_log where kind = 'billing' and user_id = $1 order by id`, [uid])).rows;

let n = 0;
const ppSub = (id: string, uid: string | null, extra: Record<string, unknown> = {}, at = new Date()) => ({
  id, plan_id: 'P-BASIC', status: 'ACTIVE', custom_id: uid, plan_overridden: false, status_update_time: at.toISOString(),
  subscriber: { email_address: 'buyer@paypal.example', payer_id: 'PAYER1' },
  billing_info: { next_billing_time: new Date(at.getTime() + 30 * day).toISOString(), failed_payments_count: 0, last_payment: { time: at.toISOString() } }, ...extra,
});
const event = (type: string, resource: unknown, at = new Date()) => JSON.stringify({ id: `WH-H${++n}`, create_time: at.toISOString(), event_type: type, resource });
const post = (body: string, headers: Record<string, string> = {}) => api.call('POST', '/webhooks/paypal', {
  raw: body,
  headers: { 'Content-Type': 'application/json', 'PAYPAL-AUTH-ALGO': 'SHA256withRSA', 'PAYPAL-CERT-URL': 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-1',
    'PAYPAL-TRANSMISSION-ID': `t-${n}`, 'PAYPAL-TRANSMISSION-SIG': 'good', 'PAYPAL-TRANSMISSION-TIME': new Date().toISOString(), ...headers },
});
const verifyCalls = () => mock.calls.filter((c) => c.url.endsWith('/v1/notifications/verify-webhook-signature')).length;
async function activate(uid: string, id: string, at = new Date(Date.now() - 60_000)) {
  mock.paypalSubs.set(id, ppSub(id, uid, {}, at));
  const r = await post(event('BILLING.SUBSCRIPTION.ACTIVATED', ppSub(id, uid, {}, at), at));
  assert.equal(r.json.outcome, 'applied', r.text);
}

// ---------------------------------------------------------------- 5. consent
test('checkout needs the auto-renewal box; consent is recorded with price, terms version and an IP hash', async () => {
  const uid = await newUser(pg, 'consent@example.com');
  const t = signJwtForTest(uid, 'consent@example.com');
  const no = await api.call('POST', '/api/billing/checkout', { token: t, body: { planId: 'basic', provider: 'paypal' } });
  assert.equal(no.status, 400);
  assert.match(no.json.error, /tick the box/);
  assert.equal(mock.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/v1/billing/subscriptions')).length, 0, 'no PayPal call without consent');
  const ok = await api.call('POST', '/api/billing/checkout', { token: t, body: { planId: 'basic', provider: 'paypal', consent: true } });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(Object.keys(ok.json).sort(), ['kind', 'url'], 'the PayPal subscription id is not sent to the browser');
  const c = (await pg.pool.query('select * from public.checkout_consents where user_id = $1', [uid])).rows;
  assert.equal(c.length, 1);
  assert.equal(c[0].plan_id, 'basic');
  assert.equal(c[0].provider, 'paypal');
  assert.equal(c[0].price_cents, (await pg.pool.query(`select price_cents from public.plans where id = 'basic'`)).rows[0].price_cents);
  assert.equal(c[0].terms_version, TERMS_VERSION);
  assert.match(c[0].consent_text, /every month until you cancel.*I agree to the Terms, that my plan renews monthly until I cancel, and that access starts right away/);
  assert.match(c[0].ip_hash, /^[0-9a-f]{32}$/);
  assert.ok(!c[0].ip_hash.includes('127.0.0.1'));
  assert.equal(c[0].provider_subscription_id, 'I-NEW');
});

// ---------------------------------------------------------------- 7. checkout failure
test('PayPal checkout failure: friendly message, owner alerted once per hour', async () => {
  const uid = await newUser(pg, 'ppfail@example.com');
  const t = signJwtForTest(uid, 'ppfail@example.com');
  for (let i = 0; i < 2; i++) {
    mock.failNext('/v1/billing/subscriptions', 422);
    const r = await api.call('POST', '/api/billing/checkout', { token: t, body: { planId: 'basic', provider: 'paypal', consent: true } });
    assert.equal(r.status, 502);
    assert.equal(r.json.error, 'PayPal is having a moment. Try card, or try again later.');
    assert.ok(!/422|boom|PayPal POST/.test(r.text), 'no raw error for the buyer');
  }
  const a = await alerts('%paypal checkout is failing%');
  assert.equal(a.length, 1, 'throttled');
  assert.equal(a[0].to_email, 'hello@snidget.online');
  assert.match(a[0].text_body, /422/);
});

// ---------------------------------------------------------------- 2. return page
test('return from PayPal: server GETs the subscription and switches the plan on at once; the later webhook is a no-op', async () => {
  const uid = await newUser(pg, 'returner@example.com');
  const t = signJwtForTest(uid, 'returner@example.com');
  const at = new Date(Date.now() - 30_000);
  mock.paypalSubs.set('I-RETURN1', ppSub('I-RETURN1', uid, {}, at));
  const r = await api.call('POST', '/api/billing/confirm', { token: t, body: { provider: 'paypal', subscriptionId: 'I-RETURN1' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, 'active');
  assert.equal(await plan(uid), 'basic');
  // same confirm again: stored duplicate
  assert.equal((await api.call('POST', '/api/billing/confirm', { token: t, body: { provider: 'paypal', subscriptionId: 'I-RETURN1' } })).json.status, 'active');
  // the ACTIVATED webhook (same state, same time) changes nothing and sends no second welcome
  const w = await post(event('BILLING.SUBSCRIPTION.ACTIVATED', ppSub('I-RETURN1', uid, {}, at), at));
  assert.equal(w.json.outcome, 'ignored_old');
  const m = await mails(uid);
  assert.equal(m.length, 1);
  assert.match(m[0].subject, /You're on .* Basic|You're on/);
  assert.match(m[0].text_body, /a month/);
  assert.match(m[0].text_body, /refund\.html/);
  assert.match(m[0].text_body, /Cancel any time in Account/);
});

test('return from PayPal: someone else\'s / overridden / pending / malformed subscription grants nothing', async () => {
  const uid = await newUser(pg, 'sneaky@example.com');
  const other = await newUser(pg, 'victim@example.com');
  const t = signJwtForTest(uid, 'sneaky@example.com');
  const call = (id: string) => api.call('POST', '/api/billing/confirm', { token: t, body: { provider: 'paypal', subscriptionId: id } });
  mock.paypalSubs.set('I-OTHERUSER', ppSub('I-OTHERUSER', other));
  mock.paypalSubs.set('I-OVERRIDE1', ppSub('I-OVERRIDE1', uid, { plan_overridden: true }));
  mock.paypalSubs.set('I-NOTOURPLAN', ppSub('I-NOTOURPLAN', uid, { plan_id: 'P-SOMEONE-ELSES' }));
  mock.paypalSubs.set('I-PENDING01', ppSub('I-PENDING01', uid, { status: 'APPROVAL_PENDING' }));
  assert.equal((await call('I-OTHERUSER')).json.status, 'invalid');
  assert.equal((await call('I-OVERRIDE1')).json.status, 'invalid');
  assert.equal((await call('I-NOTOURPLAN')).json.status, 'invalid');
  assert.equal((await call('I-PENDING01')).json.status, 'pending');
  assert.equal((await call('I-DOESNOTEXIST')).json.status, 'invalid');
  assert.equal((await call('../../v1/x')).json.status, 'invalid');
  assert.equal(await plan(uid), 'free');
  assert.equal(await plan(other), 'free', 'the other user is not touched either');
  assert.equal((await api.call('POST', '/api/billing/confirm', { body: { provider: 'paypal', subscriptionId: 'I-OTHERUSER' } })).status, 401, 'login needed');
});

// ---------------------------------------------------------------- 1. duplicate alert
test('duplicate subscription: cancelled at PayPal and the owner is told what to refund', async () => {
  const uid = await newUser(pg, 'twotabs@example.com');
  await activate(uid, 'I-FIRSTTAB');
  const at = new Date(Date.now() - 10_000);
  const dup = await post(event('BILLING.SUBSCRIPTION.ACTIVATED', ppSub('I-SECONDTAB', uid, {}, at), at));
  assert.equal(dup.json.outcome, 'duplicate_sub_cancelled');
  assert.ok(mock.calls.some((c) => c.url.endsWith('/v1/billing/subscriptions/I-SECONDTAB/cancel')));
  const a = await alerts('%Refund needed%');
  assert.equal(a.length, 1);
  assert.match(a[0].subject, /twotabs@example\.com/);
  assert.match(a[0].text_body, /refund the first payment of I-SECONDTAB/);
  // replayed: no second alert
  await post(event('BILLING.SUBSCRIPTION.UPDATED', ppSub('I-SECONDTAB', uid, {}, new Date(at.getTime() + 1000)), new Date(at.getTime() + 1000)));
  assert.equal((await alerts('%Refund needed%')).length, 1);
});

// ---------------------------------------------------------------- 3. disputes
test('dispute opened pauses paid features; resolved in our favour restores them (owner alerted both times)', async () => {
  const uid = await newUser(pg, 'disputer@example.com');
  await activate(uid, 'I-DISPUTE1');
  mock.paypalSales.set('SALE-D1', { id: 'SALE-D1', billing_agreement_id: 'I-DISPUTE1', amount: { total: '17.99', currency: 'USD' } });
  const dispute = (extra: Record<string, unknown>) => ({ dispute_id: 'PP-D-1', reason: 'MERCHANDISE_OR_SERVICE_NOT_RECEIVED', status: 'OPEN', dispute_life_cycle_stage: 'INQUIRY',
    dispute_amount: { currency_code: 'USD', value: '17.99' }, disputed_transactions: [{ seller_transaction_id: 'SALE-D1' }], ...extra });
  const o = await post(event('CUSTOMER.DISPUTE.CREATED', dispute({})));
  assert.equal(o.json.outcome, 'dispute_opened', o.text);
  assert.equal(await plan(uid), 'free', 'paused');
  assert.ok((await sub(uid)).disputed_at);
  const me = (await api.call('GET', '/api/me', { token: signJwtForTest(uid, 'disputer@example.com') })).json;
  assert.equal(me.subscription.disputed, true);
  assert.match((await alerts('%Dispute opened%'))[0].text_body, /PP-D-1.*INQUIRY|INQUIRY/s);
  // a renewal while disputed does not lift the pause
  mock.paypalSubs.set('I-DISPUTE1', ppSub('I-DISPUTE1', uid, {}, new Date()));
  await post(event('PAYMENT.SALE.COMPLETED', { id: 'SALE-D2', amount: { total: '17.99', currency: 'USD' }, billing_agreement_id: 'I-DISPUTE1' }));
  assert.equal(await plan(uid), 'free');
  const w = await post(event('CUSTOMER.DISPUTE.RESOLVED', dispute({ status: 'RESOLVED', dispute_outcome: { outcome_code: 'RESOLVED_SELLER_FAVOUR' } })));
  assert.equal(w.json.outcome, 'dispute_won');
  assert.equal(await plan(uid), 'basic', 'restored');
  assert.equal((await alerts('%resolved in our favour%')).length, 1);
});

test('dispute lost = like a chargeback: access ends, subscription cancelled at PayPal; late CREATED after RESOLVED is ignored', async () => {
  const uid = await newUser(pg, 'loser@example.com');
  await activate(uid, 'I-DISPUTE2');
  mock.paypalSales.set('SALE-D3', { id: 'SALE-D3', billing_agreement_id: 'I-DISPUTE2', amount: { total: '17.99', currency: 'USD' } });
  const d = { dispute_id: 'PP-D-2', disputed_transactions: [{ seller_transaction_id: 'SALE-D3' }], dispute_outcome: { outcome_code: 'RESOLVED_BUYER_FAVOUR' } };
  const r = await post(event('CUSTOMER.DISPUTE.RESOLVED', d));
  assert.equal(r.json.outcome, 'dispute_lost');
  assert.equal(await plan(uid), 'free');
  assert.equal((await sub(uid)).status, 'canceled');
  assert.ok(mock.calls.some((c) => c.url.endsWith('/v1/billing/subscriptions/I-DISPUTE2/cancel')));
  assert.equal((await alerts('%Chargeback%loser@%')).length, 1);
  const late = await post(event('CUSTOMER.DISPUTE.CREATED', { ...d, dispute_outcome: undefined }, new Date(Date.now() - day)));
  assert.equal(late.json.outcome, 'ignored_dispute_already_resolved');
  assert.equal((await sub(uid)).disputed_at, null);
});

// ---------------------------------------------------------------- 4. webhook guard
test('webhook pre-checks: missing headers, foreign cert URL, oversized body never reach PayPal verify', async () => {
  const before = verifyCalls();
  const ev = event('BILLING.SUBSCRIPTION.ACTIVATED', ppSub('I-FORGED', null));
  assert.equal((await post(ev, { 'PAYPAL-TRANSMISSION-SIG': '' })).status, 401);
  assert.equal((await post(ev, { 'PAYPAL-CERT-URL': 'https://evil.example/cert' })).status, 401);
  assert.equal((await post(ev, { 'PAYPAL-AUTH-ALGO': 'x y' })).status, 401);
  assert.equal((await post(JSON.stringify({ id: 'WH-BIG', event_type: 'X', pad: 'x'.repeat(300 * 1024) }))).status, 413);
  assert.equal((await api.call('POST', '/webhooks/dodo', { raw: '{}', headers: { 'Content-Type': 'application/json' } })).status, 401);
  assert.equal(verifyCalls(), before, 'no outside call was made');
});

test('webhook limits: per-IP 429 and the PayPal verify budget (503, PayPal retries)', async () => {
  const api2 = await startApi(pg, cfg, { fetchImpl: mock.fetch, mailer, webhookGuard: createWebhookGuard({ perIpPerMin: 3, verifyPer10Min: 2, spikeThreshold: 1000 }) });
  try {
    const p2 = (sig = 'forged') => api2.call('POST', '/webhooks/paypal', { raw: event('X.Y', {}), headers: { 'Content-Type': 'application/json', 'PAYPAL-AUTH-ALGO': 'SHA256withRSA',
      'PAYPAL-CERT-URL': 'https://api.paypal.com/v1/notifications/certs/C', 'PAYPAL-TRANSMISSION-ID': 't', 'PAYPAL-TRANSMISSION-SIG': sig, 'PAYPAL-TRANSMISSION-TIME': new Date().toISOString() } });
    assert.equal((await p2()).status, 401);
    assert.equal((await p2()).status, 401);
    const before = verifyCalls();
    assert.equal((await p2()).status, 503, 'verify budget used up');
    assert.equal(verifyCalls(), before);
    assert.equal((await p2()).status, 429, 'per-IP limit');
  } finally { await api2.close(); }
});

test('verification failures piling up send ONE owner alert', async () => {
  const before = (await alerts('%rejected paypal webhooks%')).length;
  for (let i = 0; i < 8; i++) await post(event('X.Y', {}), { 'PAYPAL-TRANSMISSION-SIG': 'forged' });
  const a = await alerts('%rejected paypal webhooks%');
  assert.equal(a.length, before + 1);
  assert.match(a.at(-1)!.text_body, /PAYPAL_WEBHOOK_ID/);
});

test('a billing handler error alerts the owner (throttled) and asks PayPal to retry', async () => {
  const uid = await newUser(pg, 'boom@example.com');
  await pg.pool.query(`create or replace function public.t_boom() returns trigger language plpgsql as $$ begin raise exception 'disk on fire'; end $$`);
  await pg.pool.query('create trigger t_boom before insert on public.subscriptions for each row execute function public.t_boom()');
  try {
    const r1 = await post(event('BILLING.SUBSCRIPTION.ACTIVATED', ppSub('I-BOOM1', uid)));
    const r2 = await post(event('BILLING.SUBSCRIPTION.ACTIVATED', ppSub('I-BOOM2', uid)));
    assert.equal(r1.status, 500);
    assert.equal(r2.status, 500);
  } finally { await pg.pool.query('drop trigger t_boom on public.subscriptions'); }
  const a = await alerts('%billing event failed%');
  assert.equal(a.length, 1);
  assert.match(a[0].text_body, /disk on fire/);
});

// ---------------------------------------------------------------- 6. emails
test('emails: welcome once, renewal receipt on later payments, payment-failed with PayPal link', async () => {
  const uid = await newUser(pg, 'mailme@example.com');
  await activate(uid, 'I-MAILS');
  // first payment right after activation: covered by the welcome email
  mock.paypalSubs.set('I-MAILS', ppSub('I-MAILS', uid, {}, new Date(Date.now() - 50_000)));
  await post(event('PAYMENT.SALE.COMPLETED', { id: 'SALE-M1', amount: { total: '17.99', currency: 'USD' }, billing_agreement_id: 'I-MAILS' }, new Date(Date.now() - 50_000)));
  assert.deepEqual((await mails(uid)).map((m) => m.subject.split(':')[0].split(' ')[0]), ["You're"]);
  // a month later (welcome is old)
  await pg.pool.query(`update public.billing_emails set sent_at = now() - interval '30 days' where ref = 'paypal:I-MAILS'`);
  mock.paypalSubs.set('I-MAILS', ppSub('I-MAILS', uid, {}, new Date(Date.now() - 40_000)));
  const renew = event('PAYMENT.SALE.COMPLETED', { id: 'SALE-M2', amount: { total: '17.99', currency: 'USD' }, billing_agreement_id: 'I-MAILS' }, new Date(Date.now() - 40_000));
  await post(renew);
  await post(renew); // replay
  let m = await mails(uid);
  assert.equal(m.length, 2);
  assert.match(m[1].subject, /^Payment received/);
  assert.match(m[1].text_body, /\$\d+\.\d\d/);
  // failed renewal
  const failedAt = new Date(Date.now() - 30_000);
  await post(event('BILLING.SUBSCRIPTION.PAYMENT.FAILED', ppSub('I-MAILS', uid, { billing_info: { failed_payments_count: 1 } }, failedAt), failedAt));
  await post(event('BILLING.SUBSCRIPTION.PAYMENT.FAILED', ppSub('I-MAILS', uid, { billing_info: { failed_payments_count: 2 } }, new Date(failedAt.getTime() + 1000)), new Date(failedAt.getTime() + 1000)));
  m = await mails(uid);
  assert.equal(m.length, 3, 'one failed-payment email per month');
  assert.match(m[2].subject, /didn't go through/);
  assert.match(m[2].text_body, /sandbox\.paypal\.com\/myaccount\/autopay/);
  assert.equal((await sub(uid)).status, 'past_due');
});

test('first-renewal reminder: once, ~3 days before, not for cancelled plans', async () => {
  const a = await newUser(pg, 'remind@example.com');
  const b = await newUser(pg, 'remind-cancelled@example.com');
  await activate(a, 'I-REMIND-A');
  await activate(b, 'I-REMIND-B');
  await pg.pool.query(`update public.subscriptions set current_period_end = now() + interval '2 days' where user_id in ($1, $2)`, [a, b]);
  await pg.pool.query(`update public.subscriptions set cancel_at_period_end = true where user_id = $1`, [b]);
  await maybeBillingJobs({ ...ctx(), cfg: { ...cfg, paypal: { ...cfg.paypal, clientId: '' } } }, true); // reminders only
  await maybeBillingJobs({ ...ctx(), cfg: { ...cfg, paypal: { ...cfg.paypal, clientId: '' } } }, true);
  const ra = (await mails(a)).filter((m) => /renews/.test(m.subject));
  assert.equal(ra.length, 1);
  assert.match(ra[0].text_body, /renews on/);
  assert.equal((await mails(b)).filter((m) => /renews/.test(m.subject)).length, 0);
});

// ---------------------------------------------------------------- 9. reconcile
test('nightly reconcile fixes missed webhooks, skips unchanged ones, alerts on missing subscriptions', async () => {
  const gone = await newUser(pg, 'cancelled-in-paypal@example.com');
  const susp = await newUser(pg, 'suspended@example.com');
  const fine = await newUser(pg, 'unchanged@example.com');
  const lost = await newUser(pg, 'lostsub@example.com');
  const t0 = new Date(Date.now() - 5 * day);
  for (const [u, id] of [[gone, 'I-REC-GONE'], [susp, 'I-REC-SUSP'], [fine, 'I-REC-FINE'], [lost, 'I-REC-LOST']] as const) await activate(u, id, t0);
  // drift at PayPal that we never heard about
  mock.paypalSubs.set('I-REC-GONE', ppSub('I-REC-GONE', gone, { status: 'CANCELLED', status_update_time: new Date(Date.now() - day).toISOString() }, t0));
  mock.paypalSubs.set('I-REC-SUSP', ppSub('I-REC-SUSP', susp, { status: 'SUSPENDED', status_update_time: new Date(Date.now() - day).toISOString() }, t0));
  mock.paypalSubs.delete('I-REC-LOST');
  // only these four (others from earlier tests are not ours to count)
  await pg.pool.query(`update public.subscriptions set last_event_at = '2000-01-01' where provider_subscription_id like 'I-REC-%'`);
  const out = await reconcilePaypal(ctx(), { pauseMs: 0, limit: 4 });
  assert.equal(out.checked, 4);
  assert.equal(out.missing, 1);
  assert.equal((await sub(gone)).status, 'canceled');
  assert.equal(await plan(gone), 'basic', 'cancelled in PayPal: the paid month is kept');
  assert.equal((await sub(gone)).cancel_at_period_end, true);
  assert.equal(await plan(susp), 'free');
  assert.equal(await plan(fine), 'basic');
  assert.equal((await alerts('%nightly check%')).length, 1);
  // second run: nothing changed at PayPal -> stored duplicates
  const again = await reconcilePaypal(ctx(), { pauseMs: 0, limit: 4 });
  assert.equal(again.changed, 0);
});

test('account delete removes the consent records', async () => {
  const uid = await newUser(pg, 'forgetme@example.com');
  const t = signJwtForTest(uid, 'forgetme@example.com');
  await api.call('POST', '/api/billing/checkout', { token: t, body: { planId: 'basic', provider: 'paypal', consent: true } });
  assert.equal((await pg.pool.query('select count(*)::int n from public.checkout_consents where user_id = $1', [uid])).rows[0].n, 1);
  const r = await api.call('DELETE', '/api/account', { token: t, body: { confirm: 'DELETE' } });
  assert.equal(r.status, 200, r.text);
  assert.equal((await pg.pool.query('select count(*)::int n from public.checkout_consents where user_id = $1', [uid])).rows[0].n, 0);
});
