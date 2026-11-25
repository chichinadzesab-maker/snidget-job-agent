import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Job } from '../../src/types.ts';
import { sharedFetch } from '../src/fetch.ts';
import { logUrl, memoryLimiter } from '../src/http.ts';
import { signHs256 } from '../src/jwt.ts';
import { pendingJobs, upsertJobs } from '../src/repo.ts';
import { fakeJobs, newUser, startApi, startLocalPg, testConfig, TEST_JWT_SECRET, type LocalPg } from './helpers.ts';

// Findings of the QA / security review (research_notes/night/qa.md): one test per fix.

let pg: LocalPg;
let api: Awaited<ReturnType<typeof startApi>>;
const cfg = testConfig();
before(async () => { pg = await startLocalPg(); api = await startApi(pg, cfg); });
after(async () => { await api.close(); await pg.close(); });

const token = (uid: string, email: string) => signHs256({ sub: uid, email, aud: 'authenticated', role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 600 }, TEST_JWT_SECRET);
async function login(uid: string, email: string) {
  const s = await api.call('POST', '/api/auth/session', { body: { accessToken: token(uid, email) } });
  assert.equal(s.status, 200);
  return s.headers.get('set-cookie')!.split(';')[0];
}

test('Gmail OAuth callback: a state started by user A cannot be finished in user B\'s browser (OAuth CSRF)', async () => {
  const a = await newUser(pg, 'gm-a@example.com'), b = await newUser(pg, 'gm-b@example.com');
  await pg.pool.query(`insert into public.oauth_states (state, user_id, verifier) values ('st-attacker', $1, 'v')`, [a]);
  const cookieB = await login(b, 'gm-b@example.com');
  const r = await api.call('GET', '/gmail/callback?code=c&state=st-attacker', { headers: { cookie: cookieB } });
  assert.equal(r.status, 302);
  assert.match(r.headers.get('location')!, /gmail=error/);
  // not logged in at all: also refused
  const r2 = await api.call('GET', '/gmail/callback?code=c&state=st-attacker');
  assert.match(r2.headers.get('location')!, /gmail=error&reason=Please%20log%20in/);
  assert.equal((await pg.pool.query('select 1 from public.gmail_connections where user_id in ($1,$2)', [a, b])).rowCount, 0);
  assert.equal((await pg.pool.query(`select 1 from public.oauth_states where state = 'st-attacker'`)).rowCount, 1, 'state of A untouched');
});

test('sign out kills the session on the server: a kept copy of the cookie no longer works', async () => {
  const u = await newUser(pg, 'logout@example.com');
  const cookie = await login(u, 'logout@example.com');
  const other = await login(u, 'logout@example.com'); // second browser
  assert.equal((await api.call('GET', '/api/me', { headers: { cookie } })).status, 200);
  assert.equal((await api.call('POST', '/api/auth/logout', { headers: { cookie }, body: {} })).status, 200);
  assert.equal((await api.call('GET', '/api/me', { headers: { cookie } })).status, 401);
  assert.equal((await api.call('GET', '/app', { headers: { cookie } })).status, 302);
  assert.equal((await api.call('GET', '/api/me', { headers: { cookie: other } })).status, 200, 'other browser stays signed in');
});

test('browser roles can only READ their tables (no direct REST writes that skip size and plan checks)', async () => {
  const has = async (sql: string) => (await pg.pool.query(`select ${sql} ok`)).rows[0].ok;
  for (const t of ['profiles', 'user_settings', 'marks', 'cv_files', 'runs']) {
    for (const priv of ['INSERT', 'UPDATE', 'DELETE']) {
      assert.equal(await has(`has_table_privilege('authenticated', 'public.${t}', '${priv}')`), false, `${t} ${priv}`);
    }
    assert.equal(await has(`has_table_privilege('authenticated', 'public.${t}', 'SELECT')`), true, `${t} SELECT`);
  }
  assert.equal(await has(`has_column_privilege('authenticated', 'public.runs', 'status', 'INSERT')`), false, 'column grant on runs removed too');
  assert.equal(await has(`has_column_privilege('authenticated', 'public.gmail_connections', 'refresh_token_enc', 'SELECT')`), false);
});

test('two users in parallel: each sees only their own jobs, marks, runs and export', async () => {
  const a = await newUser(pg, 'iso-a@example.com'), b = await newUser(pg, 'iso-b@example.com');
  const [job] = fakeJobs(1, 'iso');
  await upsertJobs(pg.pool, [job]);
  await pg.pool.query(`insert into public.matches (user_id, job_id, score, verdict, eligibility, scam_risk, reasons, missing) values ($1,$2,90,'apply','yes','low','A only','')`, [a, job.id]);
  await pg.pool.query(`insert into public.runs (user_id, status, trigger) values ($1, 'done', 'manual')`, [a]);
  const ta = token(a, 'iso-a@example.com'), tb = token(b, 'iso-b@example.com');
  assert.equal((await api.call('GET', '/api/jobs', { token: ta })).json.length, 1);
  assert.equal((await api.call('GET', '/api/jobs', { token: tb })).json.length, 0);
  assert.equal((await api.call('POST', '/api/jobs/mark', { token: tb, body: { jobId: job.id, mark: 'hidden' } })).status, 200);
  assert.equal((await api.call('GET', '/api/jobs', { token: ta })).json[0].mark, null, "B's mark does not show for A");
  assert.equal((await api.call('GET', '/api/run', { token: tb })).json.status, null, "B does not see A's run");
  const exp = (await api.call('GET', '/api/account/export', { token: tb })).json;
  assert.equal(exp.matches.length, 0);
  assert.equal(exp.runs.length, 0);
  assert.ok(!JSON.stringify(exp).includes('iso-a@example.com'));
});

test('broken cookie gives 401 (not 500); report page has a no-script CSP; logs never get query strings', async () => {
  assert.equal((await api.call('GET', '/api/state', { headers: { cookie: 'sid=%E0%A4%A' } })).status, 401);
  const u = await newUser(pg, 'rep@example.com');
  await pg.pool.query(`insert into public.daily_summaries (user_id, day, counts, headline, report_html) values ($1, current_date, '{}', 'h', '<p>r</p>')`, [u]);
  const r = await api.call('GET', '/report', { token: token(u, 'rep@example.com') });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  assert.equal(logUrl('/api/auth/callback?token=secret.sig'), '/api/auth/callback');
  assert.equal(logUrl('/unsubscribe?u=1&t=2'), '/unsubscribe');
});

test('sign-in link limiter: 20 per IP per hour, then blocked, free again after the window', () => {
  const lim = memoryLimiter(20, 3_600_000);
  for (let i = 0; i < 20; i++) assert.equal(lim('1.2.3.4', 1000), true);
  assert.equal(lim('1.2.3.4', 1000), false);
  assert.equal(lim('5.6.7.8', 1000), true, 'other IPs not affected');
  assert.equal(lim('1.2.3.4', 1000 + 3_600_001), true);
});

test('shared fetch stores a big source in parts while it reads (memory), and keeps parts of a source that times out', async () => {
  const before = (await pg.pool.query('select count(*)::int n from public.jobs')).rows[0].n;
  let maxBuffered = 0, emitted = 0;
  const parts = Array.from({ length: 6 }, (_, i) => fakeJobs(1000, `stream${i}`));
  const big = {
    name: 'bigsrc', label: 'Big', homepage: 'https://example.com', commercialUse: 'allowed-with-credit' as const,
    async fetch(_p: any, _s: any, emit?: (jobs: Job[]) => Promise<void>) {
      assert.ok(emit, 'server passes emit');
      for (const part of parts) {
        await emit!(part);
        emitted += part.length;
        const stored = (await pg.pool.query(`select count(*)::int n from public.jobs where source like 'stream%'`)).rows[0].n;
        maxBuffered = Math.max(maxBuffered, emitted - stored);
      }
      return fakeJobs(10, 'streamrest');
    },
  };
  const r = await sharedFetch(pg.pool, [big], { profile: {} as any, settings: { sources: {} } as any });
  assert.equal(r.total, 6010);
  assert.equal(r.added, 6010);
  assert.ok(maxBuffered < 2000, `at most one part waits in memory (was ${maxBuffered})`);
  const fr = (await pg.pool.query(`select jobs_seen, jobs_added, error from public.fetch_runs where source = 'bigsrc'`)).rows[0];
  assert.deepEqual([fr.jobs_seen, fr.jobs_added, fr.error], [6010, 6010, null]);
  assert.equal((await pg.pool.query('select count(*)::int n from public.jobs')).rows[0].n, before + 6010);

  const slow = { ...big, name: 'slowsrc', async fetch(_p: any, _s: any, emit?: (jobs: Job[]) => Promise<void>) {
    await emit!(fakeJobs(2500, 'slowpart'));
    await new Promise((res) => setTimeout(res, 400));
    await emit!(fakeJobs(5, 'toolate'));
    return [];
  } };
  const r2 = await sharedFetch(pg.pool, [slow], { profile: {} as any, settings: { sources: {} } as any, timeoutMs: 150 });
  assert.equal(r2.failed, 1);
  assert.ok(r2.total >= 2000, 'parts stored before the timeout are kept');
  await new Promise((res) => setTimeout(res, 400));
  assert.equal((await pg.pool.query(`select count(*)::int n from public.jobs where source = 'toolate'`)).rows[0].n, 0, 'late jobs ignored');
});

test('pendingJobs pages by id: every pending job exactly once, long descriptions cut to 8,000 characters', async () => {
  const u = await newUser(pg, 'page@example.com');
  const jobs = fakeJobs(23, 'paging').map((j, i) => (i === 0 ? { ...j, description: 'x'.repeat(20_000) } : j));
  await upsertJobs(pg.pool, jobs);
  const seen: string[] = [];
  let after = '';
  for (;;) {
    const page = await pendingJobs(pg.pool, u, 45, false, { after, limit: 7 });
    if (!page.length) break;
    seen.push(...page.map((j) => j.id));
    for (const j of page) assert.ok(j.description.length <= 8000);
    after = page[page.length - 1].id;
  }
  const mine = seen.filter((id) => id.startsWith('paging:'));
  assert.equal(mine.length, 23);
  assert.equal(new Set(seen).size, seen.length, 'no job twice');
});
