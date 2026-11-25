import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { signPaddle, verifyPaddleSignature } from '../src/paddle.ts';
import { newUser, startApi, startLocalPg, testConfig, TEST_WEBHOOK_SECRET, type LocalPg } from './helpers.ts';

let pg: LocalPg;
let api: Awaited<ReturnType<typeof startApi>>;
before(async () => { pg = await startLocalPg(); api = await startApi(pg, testConfig()); });
after(async () => { await api.close(); await pg.close(); });

const now = () => Math.floor(Date.now() / 1000);

test('signature: valid, wrong secret, tampered body, stale timestamp, rotation with two h1', () => {
  const body = '{"event_id":"evt_1"}';
  assert.deepEqual(verifyPaddleSignature(body, signPaddle(body, 's1'), ['s1'], 5), { ok: true });
  assert.equal(verifyPaddleSignature(body, signPaddle(body, 'other'), ['s1'], 5).ok, false);
  assert.equal(verifyPaddleSignature(body + ' ', signPaddle(body, 's1'), ['s1'], 5).ok, false);
  const old = signPaddle(body, 's1', now() - 60);
  const r = verifyPaddleSignature(body, old, ['s1'], 5);
  assert.equal(r.ok, false);
  assert.match((r as any).reason, /tolerance/);
  // during secret rotation Paddle may send several h1 values: any match is enough
  const ts = now();
  const two = `ts=${ts};h1=${'0'.repeat(64)};h1=${signPaddle(body, 's1', ts).split('h1=')[1]}`;
  assert.equal(verifyPaddleSignature(body, two, ['s1'], 5).ok, true);
  assert.equal(verifyPaddleSignature(body, undefined, ['s1'], 5).ok, false);
  assert.equal(verifyPaddleSignature(body, 'garbage', ['s1'], 5).ok, false);
});

let n = 0;
function event(uid: string, type: string, data: Record<string, unknown>, occurredAt: Date) {
  return JSON.stringify({
    event_id: `evt_test_${++n}`, event_type: type, occurred_at: occurredAt.toISOString(), notification_id: `ntf_${n}`,
    data: { id: 'sub_01test', customer_id: 'ctm_01test', status: 'active', items: [{ price: { id: 'pri_pro_m' } }],
      current_billing_period: { starts_at: occurredAt.toISOString(), ends_at: new Date(occurredAt.getTime() + 30 * 86_400_000).toISOString() },
      scheduled_change: null, custom_data: { user_id: uid }, ...data },
  });
}
const post = (body: string, sig = signPaddle(body, TEST_WEBHOOK_SECRET)) =>
  api.call('POST', '/webhooks/paddle', { raw: body, headers: { 'Content-Type': 'application/json', 'Paddle-Signature': sig } });
const plan = async (uid: string) => (await pg.pool.query('select id from public.user_entitlements($1)', [uid])).rows[0].id;
const sub = async (uid: string) => (await pg.pool.query('select * from public.subscriptions where user_id = $1', [uid])).rows[0];

test('webhook: valid event grants the plan; invalid signature is rejected and changes nothing', async () => {
  const uid = await newUser(pg, 'payer@example.com');
  const bad = event(uid, 'subscription.created', {}, new Date());
  const r0 = await post(bad, signPaddle(bad, 'wrong-secret'));
  assert.equal(r0.status, 401);
  assert.equal(await plan(uid), 'free');
  assert.equal((await pg.pool.query('select count(*)::int n from public.webhook_events')).rows[0].n, 0, 'unverified events are not even stored');

  const r = await post(event(uid, 'subscription.created', {}, new Date()));
  assert.equal(r.status, 200);
  assert.equal(r.json.outcome, 'applied');
  assert.equal(await plan(uid), 'pro');
  const s = await sub(uid);
  assert.equal(s.provider, 'paddle');
  assert.equal(s.provider_subscription_id, 'sub_01test');
  assert.equal(s.provider_customer_id, 'ctm_01test');
});

test('webhook: replayed event (same event_id) is applied only once', async () => {
  const uid = await newUser(pg, 'replay@example.com');
  const body = event(uid, 'subscription.created', { id: 'sub_replay' }, new Date());
  assert.equal((await post(body)).json.outcome, 'applied');
  await pg.pool.query(`update public.subscriptions set plan_id = 'basic' where user_id = $1`, [uid]); // later change
  const again = await post(body); // Paddle retry with a fresh signature
  assert.equal(again.status, 200);
  assert.equal(again.json.outcome, 'duplicate');
  assert.equal((await sub(uid)).plan_id, 'basic', 'duplicate did not overwrite');
  // a stale replay of the same signed request is refused by the timestamp check
  const stale = await post(body, signPaddle(body, TEST_WEBHOOK_SECRET, now() - 3600));
  assert.equal(stale.status, 401);
});

test('webhook: out-of-order delivery never lets an older event win', async () => {
  const uid = await newUser(pg, 'order@example.com');
  const t = Date.now();
  const created = event(uid, 'subscription.created', { id: 'sub_order' }, new Date(t - 60_000));
  const canceledLater = event(uid, 'subscription.updated', { id: 'sub_order', scheduled_change: { action: 'cancel', effective_at: new Date(t + 86_400_000).toISOString(), resume_at: null } }, new Date(t));
  assert.equal((await post(canceledLater)).json.outcome, 'applied'); // newer arrives first
  assert.equal((await post(created)).json.outcome, 'ignored_old');
  const s = await sub(uid);
  assert.equal(s.cancel_at_period_end, true, 'state of the newer event is kept');
  assert.equal(await plan(uid), 'pro', 'still paid until period end');
});

test('webhook: lifecycle -> past_due grace, canceled, chargeback, unknown price, basic price ids', async () => {
  const uid = await newUser(pg, 'life@example.com');
  const t = Date.now();
  await post(event(uid, 'subscription.created', { id: 'sub_life', items: [{ price: { id: 'pri_basic_y' } }] }, new Date(t - 50_000)));
  assert.equal(await plan(uid), 'basic');
  await post(event(uid, 'subscription.past_due', { id: 'sub_life', status: 'past_due', items: [{ price: { id: 'pri_basic_y' } }], current_billing_period: { starts_at: new Date(t - 40 * 86_400_000).toISOString(), ends_at: new Date(t - 10 * 86_400_000).toISOString() } }, new Date(t - 40_000)));
  assert.equal(await plan(uid), 'basic', 'past_due keeps access during the grace period');
  assert.equal((await sub(uid)).status, 'past_due');
  await post(event(uid, 'subscription.canceled', { id: 'sub_life', status: 'canceled', current_billing_period: null, items: [{ price: { id: 'pri_basic_y' } }] }, new Date(t - 30_000)));
  assert.equal(await plan(uid), 'free', 'canceled with no period left = free');

  const uid2 = await newUser(pg, 'cb@example.com');
  await post(event(uid2, 'subscription.created', { id: 'sub_cb' }, new Date(t - 20_000)));
  assert.equal(await plan(uid2), 'pro');
  const cb = JSON.stringify({ event_id: 'evt_cb', event_type: 'adjustment.created', occurred_at: new Date(t - 10_000).toISOString(),
    data: { id: 'adj_1', action: 'chargeback', subscription_id: 'sub_cb', customer_id: 'ctm_01test', status: 'approved' } });
  assert.equal((await post(cb)).json.outcome, 'chargeback');
  assert.equal(await plan(uid2), 'free');

  const uid3 = await newUser(pg, 'price@example.com');
  const r = await post(event(uid3, 'subscription.created', { id: 'sub_unknown', items: [{ price: { id: 'pri_somebody_elses' } }] }, new Date()));
  assert.equal(r.status, 200);
  assert.match(r.json.outcome, /unknown_price/);
  assert.equal(await plan(uid3), 'free');
});
