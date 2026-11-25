import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { pollBatches, recoverSubmitting, retryFailed, submitPending } from '../src/ai.ts';
import { upsertJobs } from '../src/repo.ts';
import { claimRuns, prepareRun, workerCycle, type WorkerDeps } from '../src/worker.ts';
import { fakeJobs, fillProfile, memStorage, mockBatchBackend, newUser, startLocalPg, testConfig, type LocalPg } from './helpers.ts';

let pg: LocalPg;
before(async () => {
  pg = await startLocalPg();
  await upsertJobs(pg.pool, fakeJobs(40, 'w'));
});
after(async () => { await pg.close(); });
beforeEach(async () => {
  await pg.pool.query('delete from public.ai_requests; delete from public.ai_batches; delete from public.runs; delete from public.matches; delete from public.usage_counters');
});

const resolve = async (job: any) => ({ channel: 'public_form' as const, target: job.applyUrl });

async function twoUsersWithQueuedRuns(tag: string) {
  const a = await newUser(pg, `a-${tag}@example.com`);
  const b = await newUser(pg, `b-${tag}@example.com`);
  await fillProfile(pg, a, ['data analyst', 'python developer'], ['python', 'sql']);
  await fillProfile(pg, b, ['graphic designer', 'marketing manager'], ['figma']);
  for (const u of [a, b]) await pg.pool.query(`insert into public.runs (user_id, status, trigger) values ($1,'queued','manual')`, [u]);
  return { a, b };
}

test('run claiming: concurrent workers never get the same run', async () => {
  const users = await Promise.all(Array.from({ length: 4 }, (_, i) => newUser(pg, `claim${i}@example.com`)));
  for (let i = 0; i < 24; i++) await pg.pool.query(`insert into public.runs (user_id, status, trigger) values ($1,'queued','manual')`, [users[i % 4]]);
  const results = await Promise.all(Array.from({ length: 6 }, () => claimRuns(pg.pool, 5)));
  const ids = results.flat().map((r) => r.id);
  assert.equal(ids.length, 24, 'all runs claimed');
  assert.equal(new Set(ids).size, 24, 'no run claimed twice');
  assert.equal((await claimRuns(pg.pool, 5)).length, 0);
  const st = (await pg.pool.query(`select count(*)::int n from public.runs where status = 'running' and attempts = 1`)).rows[0].n;
  assert.equal(st, 24);
});

test('AI requests of several users are pooled into ONE batch; batch id saved on runs', async () => {
  const { a, b } = await twoUsersWithQueuedRuns('pool');
  const m = mockBatchBackend();
  const d: WorkerDeps = { pool: pg.pool, cfg: testConfig(), ai: m.backend, sources: [], storage: memStorage(), resolve };
  for (const run of await claimRuns(pg.pool, 10)) await prepareRun(d, run);
  const pending = (await pg.pool.query(`select user_id, custom_id from public.ai_requests where status = 'pending'`)).rows;
  assert.ok(pending.some((r) => r.user_id === a) && pending.some((r) => r.user_id === b), 'both users have AI requests');
  assert.ok(pending.every((r) => /^\d+-\d+$/.test(r.custom_id)), 'custom_id = <run_id>-<chunk>');
  const batchId = await submitPending(pg.pool, m.backend, 1000);
  assert.equal(m.calls.create, 1, 'one batch for everyone');
  assert.equal(m.batches.get(batchId!)!.requests.length, pending.length);
  const runs = (await pg.pool.query(`select ai_batch_id from public.runs where user_id = any($1)`, [[a, b]])).rows;
  assert.ok(runs.every((r) => r.ai_batch_id === batchId));
  // system prompt of each request is that user's own profile (no data mixing)
  const reqA = m.batches.get(batchId!)!.requests.find((r) => pending.find((p) => p.custom_id === r.custom_id)!.user_id === a)!;
  assert.match(reqA.params.system[0].text, /data analyst/);
  assert.doesNotMatch(reqA.params.system[0].text, /graphic designer/);
});

test('restart while a batch runs: polling resumes, nothing is sent twice', async () => {
  await twoUsersWithQueuedRuns('resume');
  const m = mockBatchBackend();
  const cfg = testConfig();
  const d: WorkerDeps = { pool: pg.pool, cfg, ai: m.backend, sources: [], storage: memStorage(), resolve };
  await workerCycle(d, { fetch: false });
  assert.equal(m.calls.create, 1);
  const sent = m.calls.submittedIds.length;
  // "restart": a new worker (new deps object) runs several cycles while the batch is still in progress
  const d2: WorkerDeps = { ...d };
  for (let i = 0; i < 3; i++) await workerCycle(d2, { fetch: false });
  assert.equal(m.calls.create, 1, 'no new batch while the old one is in progress');
  assert.equal(m.calls.submittedIds.length, sent);
  assert.equal(m.calls.single, 0);
  m.endAll();
  await workerCycle(d2, { fetch: false });
  const st = (await pg.pool.query(`select status, count(*)::int n from public.ai_requests group by status`)).rows;
  assert.deepEqual(st, [{ status: 'succeeded', n: sent }]);
  const runs = (await pg.pool.query(`select status from public.runs`)).rows;
  assert.ok(runs.every((r) => r.status === 'done'), JSON.stringify(runs));
  // more cycles after success: still nothing re-sent
  await workerCycle(d2, { fetch: false });
  assert.equal(m.calls.create, 1);
  assert.equal(m.calls.single, 0);
  const tokens = (await pg.pool.query(`select sum(ai_input_tokens)::int i from public.usage_counters`)).rows[0].i;
  assert.equal(tokens, sent * 1000, 'token usage recorded once per request');
});

test('failed batch entries are retried exactly once with a normal call', async () => {
  await twoUsersWithQueuedRuns('fail');
  const cfg = testConfig();
  const probe = mockBatchBackend();
  const d0: WorkerDeps = { pool: pg.pool, cfg, ai: probe.backend, sources: [], storage: memStorage(), resolve };
  for (const run of await claimRuns(pg.pool, 10)) await prepareRun(d0, run);
  const ids = (await pg.pool.query(`select custom_id from public.ai_requests order by custom_id`)).rows.map((r) => r.custom_id);
  const m = mockBatchBackend({ failIds: new Set([ids[0], ids[1]]) });
  await submitPending(pg.pool, m.backend, 1000);
  m.endAll();
  await pollBatches(pg.pool, m.backend);
  assert.equal((await pg.pool.query(`select count(*)::int n from public.ai_requests where status = 'failed'`)).rows[0].n, 2);
  await retryFailed(pg.pool, m.backend);
  await retryFailed(pg.pool, m.backend); // second call must not retry again
  assert.equal(m.calls.single, 2);
  assert.equal((await pg.pool.query(`select count(*)::int n from public.ai_requests where status = 'succeeded'`)).rows[0].n, ids.length);
});

test('crash after the batch was created but before its id was saved: the batch is adopted, not resent', async () => {
  await twoUsersWithQueuedRuns('crash');
  const cfg = testConfig();
  const m = mockBatchBackend();
  const d: WorkerDeps = { pool: pg.pool, cfg, ai: m.backend, sources: [], storage: memStorage(), resolve };
  for (const run of await claimRuns(pg.pool, 10)) await prepareRun(d, run);
  m.throwOnNextCreate(Object.assign(new Error('socket hang up'), { status: undefined }));
  assert.equal(await submitPending(pg.pool, m.backend, 1000), null);
  assert.equal(m.calls.create, 1);
  const n = (await pg.pool.query(`select count(*)::int n from public.ai_requests where status = 'submitting'`)).rows[0].n;
  assert.ok(n > 0);
  await recoverSubmitting(pg.pool, m.backend, 0);
  assert.equal((await pg.pool.query(`select count(*)::int n from public.ai_requests where status = 'submitted' and batch_id is not null`)).rows[0].n, n);
  await submitPending(pg.pool, m.backend, 1000);
  assert.equal(m.calls.create, 1, 'not resent');
});

test('crash before the batch existed: requests go back to pending and are sent once', async () => {
  await twoUsersWithQueuedRuns('lost');
  const cfg = testConfig();
  const m = mockBatchBackend();
  const d: WorkerDeps = { pool: pg.pool, cfg, ai: m.backend, sources: [], storage: memStorage(), resolve };
  for (const run of await claimRuns(pg.pool, 10)) await prepareRun(d, run);
  // simulate: rows marked submitting, then the process died before calling Anthropic
  await pg.pool.query(`update public.ai_requests set status = 'submitting', submit_token = gen_random_uuid(), updated_at = now() - interval '10 minutes'`);
  await recoverSubmitting(pg.pool, m.backend, 120);
  assert.equal((await pg.pool.query(`select count(*)::int n from public.ai_requests where status = 'pending'`)).rows[0].n > 0, true);
  await submitPending(pg.pool, m.backend, 1000);
  assert.equal(m.calls.create, 1);
});
