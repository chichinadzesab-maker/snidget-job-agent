import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { _resetSaltCache, BROWSER_EVENTS, dailySalt, track, trackOnce, visitorHash } from '../src/analytics.ts';
import { buildReport, insights, renderAdminHtml, renderText } from '../src/analytics-report.ts';
import { signHs256 } from '../src/jwt.ts';
import { MIGRATIONS_DIR } from '../src/db.ts';
import { newUser, startApi, startLocalPg, testConfig, TEST_JWT_SECRET, type LocalPg } from './helpers.ts';

let pg: LocalPg;
before(async () => { pg = await startLocalPg(); });
after(async () => { await pg.close(); delete process.env.ADMIN_EMAILS; });

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';
const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148';
const beacon = (api: any, body: unknown, headers: Record<string, string> = {}) =>
  api.call('POST', '/api/e', { raw: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'user-agent': UA, 'content-type': 'text/plain', ...headers } });
const count = async (where = 'true') => (await pg.pool.query(`select count(*)::int n from public.analytics_events where ${where}`)).rows[0].n as number;

test('beacon: a valid pageview is stored cleanly, without IP, query string or personal data', async () => {
  const api = await startApi(pg, testConfig({ databaseUrl: pg.url }));
  try {
    await pg.pool.query('delete from public.analytics_events');
    const r = await beacon(api, { n: 'pageview', p: '/pricing.html?token=secret#x', r: 'https://www.google.com/search?q=job+agent', u: { s: 'newsletter', m: 'email', c: 'launch' }, props: { where: 'hero' } },
      { 'cf-ipcountry': 'DE' });
    assert.equal(r.status, 204);
    const row = (await pg.pool.query('select * from public.analytics_events')).rows[0];
    assert.equal(row.name, 'pageview');
    assert.equal(row.path, '/pricing.html');
    assert.equal(row.ref_domain, 'google.com');
    assert.equal([row.utm_source, row.utm_medium, row.utm_campaign].join('/'), 'newsletter/email/launch');
    assert.equal(row.device, 'desktop');
    assert.equal(row.country, 'DE');
    assert.match(row.visitor_hash, /^[0-9a-f]{32}$/);
    assert.equal(row.user_id, null);
    assert.deepEqual(row.props, { where: 'hero' });
    assert.doesNotMatch(JSON.stringify(row), /127\.0\.0\.1|secret|Mozilla|search\?q/, 'no IP, user agent, query or search words stored');
    assert.equal((await beacon(api, { n: 'pageview', p: '/' }, { 'user-agent': MOBILE_UA })).status, 204);
    assert.equal((await pg.pool.query(`select device from public.analytics_events order by id desc limit 1`)).rows[0].device, 'mobile');
    // our own address as referrer, a weird path and an unknown country header are dropped, not stored
    await beacon(api, { n: 'pageview', p: '/a b<script>', r: 'http://localhost:1/x' }, { 'cf-ipcountry': 'XX' });
    const last = (await pg.pool.query(`select * from public.analytics_events order by id desc limit 1`)).rows[0];
    assert.equal(last.path, '/other'); assert.equal(last.ref_domain, null); assert.equal(last.country, null);
  } finally { await api.close(); }
});

test('beacon: strict validation (event allow-list, size, props, JSON, origin, method)', async () => {
  const api = await startApi(pg, testConfig({ databaseUrl: pg.url }));
  try {
    await pg.pool.query('delete from public.analytics_events');
    assert.equal((await beacon(api, { n: 'signed_up', p: '/' })).status, 400, 'product events cannot be forged from the browser');
    assert.equal((await beacon(api, { n: 'plan_upgraded' })).status, 400);
    assert.equal((await beacon(api, { n: 'drop table' })).status, 400);
    assert.equal((await beacon(api, {})).status, 400);
    assert.equal((await beacon(api, '[1,2]')).status, 400);
    assert.equal((await beacon(api, 'not json')).status, 400);
    assert.equal((await beacon(api, { n: 'pageview', p: '/', props: { a: 'x'.repeat(5000) } })).status, 413, 'over 2 KB');
    assert.equal((await beacon(api, { n: 'cta_clicked', props: [1, 2] })).status, 400);
    assert.equal((await beacon(api, { n: 'pageview', p: '/' }, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await api.call('GET', '/api/e', { headers: { 'user-agent': UA } })).status, 405);
    assert.equal(await count(), 0, 'nothing invalid was stored');
    for (const n of BROWSER_EVENTS) assert.equal((await beacon(api, { n, p: '/' })).status, 204, n);
    // big props objects are trimmed to 5 short keys
    await beacon(api, { n: 'cta_clicked', props: { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, 'bad key!': 1 } });
    const keys = Object.keys((await pg.pool.query(`select props from public.analytics_events where name='cta_clicked' order by id desc limit 1`)).rows[0].props);
    assert.ok(keys.length <= 5 && !keys.includes('f'));
  } finally { await api.close(); }
});

test('beacon: bots, Do Not Track and Global Privacy Control are not counted', async () => {
  const api = await startApi(pg, testConfig({ databaseUrl: pg.url }));
  try {
    await pg.pool.query('delete from public.analytics_events');
    for (const h of [{ 'user-agent': 'Googlebot/2.1 (+http://www.google.com/bot.html)' }, { 'user-agent': 'curl/8.0' }, { 'user-agent': 'HeadlessChrome/120' },
      { 'user-agent': '' }, { dnt: '1' }, { 'sec-gpc': '1' }] as Array<Record<string, string>>) {
      assert.equal((await beacon(api, { n: 'pageview', p: '/' }, h)).status, 204);
    }
    assert.equal(await count(), 0);
  } finally { await api.close(); }
});

test('beacon: rate limit per visitor (61st event in a minute is refused)', async () => {
  const api = await startApi(pg, testConfig({ databaseUrl: pg.url }));
  try {
    await pg.pool.query('delete from public.analytics_events');
    const codes: number[] = [];
    for (let i = 0; i < 62; i++) codes.push((await beacon(api, { n: 'pageview', p: '/' })).status);
    assert.equal(codes.filter((c) => c === 204).length, 60);
    assert.equal(codes[60], 429);
    assert.equal(await count(), 60);
  } finally { await api.close(); }
});

test('visitor hash: changes with the daily salt, yesterday\'s salt is deleted, the IP is not part of the stored data', async () => {
  _resetSaltCache();
  const s1 = await dailySalt(pg.pool, '2030-01-01');
  assert.equal(await dailySalt(pg.pool, '2030-01-01'), s1, 'same day, same salt');
  const h1 = visitorHash(s1, '1.2.3.4', UA);
  assert.equal(h1, visitorHash(s1, '1.2.3.4', UA));
  assert.notEqual(h1, visitorHash(s1, '1.2.3.5', UA));
  assert.notEqual(h1, visitorHash(s1, '1.2.3.4', MOBILE_UA));
  _resetSaltCache();
  const s2 = await dailySalt(pg.pool, '2030-01-02');
  assert.notEqual(s1, s2);
  assert.notEqual(h1, visitorHash(s2, '1.2.3.4', UA), 'the same person looks different the next day');
  const days = (await pg.pool.query(`select to_char(day, 'YYYY-MM-DD') d from public.analytics_salts where day >= '2030-01-01'`)).rows.map((r) => r.d);
  assert.deepEqual(days, ['2030-01-02'], 'the old salt is gone: yesterday cannot be re-identified');
  await pg.pool.query(`delete from public.analytics_salts where day >= '2030-01-01'`);
  _resetSaltCache();
});

test('tables are locked for the browser roles (RLS on, no grants)', async () => {
  const t = await pg.pool.query(`select relname, relrowsecurity from pg_class where relname in ('analytics_events','analytics_salts')`);
  assert.equal(t.rowCount, 2);
  assert.ok(t.rows.every((r) => r.relrowsecurity));
  for (const role of ['anon', 'authenticated']) {
    const g = await pg.pool.query(`select has_table_privilege($1, 'public.analytics_events', 'select') s, has_table_privilege($1, 'public.analytics_salts', 'select') t`, [role]);
    assert.deepEqual(g.rows[0], { s: false, t: false }, role);
  }
});

test('admin page: only the emails in ADMIN_EMAILS (with a cookie session) can open it', async () => {
  const api = await startApi(pg, testConfig({ databaseUrl: pg.url }));
  const login = async (email: string) => {
    const uid = await newUser(pg, email);
    const tok = signHs256({ sub: uid, email, aud: 'authenticated', role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 600 }, TEST_JWT_SECRET);
    const s = await api.call('POST', '/api/auth/session', { body: { accessToken: tok } });
    return { uid, cookie: s.headers.get('set-cookie')!.split(';')[0], tok };
  };
  try {
    process.env.ADMIN_EMAILS = 'boss@example.com, other@example.com';
    const boss = await login('boss@example.com'), nobody = await login('nobody@example.com');
    assert.equal((await api.call('GET', '/admin/stats')).status, 404, 'signed out');
    assert.equal((await api.call('GET', '/admin/stats', { headers: { cookie: nobody.cookie } })).status, 404, 'signed in, not an admin');
    assert.equal((await api.call('GET', '/admin/stats', { token: boss.tok })).status, 404, 'a bearer token is not enough: cookie session only');
    const ok = await api.call('GET', '/admin/stats?days=30', { headers: { cookie: boss.cookie } });
    assert.equal(ok.status, 200);
    assert.match(ok.text, /How Snidget is doing/);
    assert.match(ok.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    assert.match(ok.headers.get('x-robots-tag') ?? '', /noindex/);
    delete process.env.ADMIN_EMAILS;
    assert.equal((await api.call('GET', '/admin/stats', { headers: { cookie: boss.cookie } })).status, 404, 'no ADMIN_EMAILS set: nobody');
    // signing in created exactly one signed_up event for the new account, even after a second sign-in
    await api.call('POST', '/api/auth/session', { body: { accessToken: boss.tok } });
    assert.equal(await count(`name = 'signed_up' and user_id = '${boss.uid}'`), 1);
  } finally { await api.close(); }
});

test('product events: track() only takes server events, trackOnce() only the first time', async () => {
  const uid = await newUser(pg, 'ev@example.com');
  await track(pg.pool, 'cv_uploaded', uid);
  await track(pg.pool, 'not_an_event' as any, uid);
  await trackOnce(pg.pool, 'onboarding_done', uid); await trackOnce(pg.pool, 'onboarding_done', uid);
  assert.equal(await count(`user_id = '${uid}'`), 2);
  assert.equal(await count(`name = 'not_an_event'`), 0);
});

test('report on fixture data: funnel, drop-off, sources, plain-English text and the admin HTML', async () => {
  await pg.pool.query('delete from public.analytics_events');
  const visit = (hash: string, src: string | null, ref: string | null, device: string, path = '/') =>
    pg.pool.query(`insert into public.analytics_events (name, path, ref_domain, utm_source, device, visitor_hash) values ('pageview', $1, $2, $3, $4, $5)`, [path, ref, src, device, hash]);
  for (let i = 0; i < 20; i++) await visit('h' + i, i < 8 ? 'newsletter' : null, i >= 8 && i < 14 ? 'google.com' : null, i < 5 ? 'mobile' : 'desktop', i % 4 ? '/' : '/help.html');
  for (let i = 0; i < 10; i++) await pg.pool.query(`insert into public.analytics_events (name, visitor_hash) values ('try_it_used', $1)`, ['h' + i]);
  const users: string[] = [];
  for (let i = 0; i < 4; i++) users.push(await newUser(pg, `fx${i}@example.com`));
  for (const u of users) await track(pg.pool, 'signed_up', u);
  for (const u of users.slice(0, 2)) { await track(pg.pool, 'cv_uploaded', u); await track(pg.pool, 'search_started', u); await track(pg.pool, 'search_finished', u, { fits: 6 }); }
  await track(pg.pool, 'job_applied', users[0]);
  await track(pg.pool, 'plan_checkout_opened', users[0], { plan: 'pro' });
  await track(pg.pool, 'plan_upgraded', users[0], { plan: 'pro' });
  await track(pg.pool, 'cv_not_a_cv', users[2]); await track(pg.pool, 'cv_not_a_cv', users[3]);

  const r = await buildReport(pg.pool, 7);
  assert.equal(r.visitors, 20);
  assert.equal(r.pageviews, 20);
  assert.deepEqual(r.funnel.map((f) => f.count), [20, 10, 4, 2, 2, 1, 1]);
  assert.equal(r.funnel[1].ofPrev, 50); assert.equal(r.funnel[1].dropPct, 50);
  assert.equal(r.funnel[2].dropPct, 60);
  assert.deepEqual(r.sources[0], { name: 'newsletter', visitors: 8 });
  assert.equal(r.devices.find((d) => d.name === 'mobile')!.visitors, 5);
  assert.equal(r.extras.avgFits, 6);
  assert.equal(r.extras.cvNotCv, 2);
  const text = renderText(r);
  assert.match(text, /20 visitors looked at 20 pages/);
  assert.match(text, /Signed up/);
  assert.match(text, /Most visitors came from newsletter \(8 of 20\)/);
  assert.match(text, /Biggest drop/);
  assert.ok(insights(r).some((s) => /not CVs/.test(s)));
  const html = renderAdminHtml(r);
  assert.match(html, /How Snidget is doing/);
  assert.doesNotMatch(html, /<script/i);
  // old rows fall outside the period
  await pg.pool.query(`update public.analytics_events set ts = now() - interval '40 days'`);
  assert.equal((await buildReport(pg.pool, 7)).visitors, 0);
  assert.equal((await buildReport(pg.pool, 90)).visitors, 20);
  assert.match(renderText(await buildReport(pg.pool, 7)), /Nobody has visited yet/);
});

test('retention: events older than 13 months are purged', async () => {
  const { purgeAnalytics } = await import('../src/analytics.ts');
  await pg.pool.query('delete from public.analytics_events');
  await pg.pool.query(`insert into public.analytics_events (name, ts) values ('pageview', now() - interval '14 months'), ('pageview', now() - interval '12 months')`);
  assert.equal(await purgeAnalytics(pg.pool), 1);
  assert.equal(await count(), 1);
});

// ---------------------------------------------------------------- uptime watch (0014), with a stand-in for pg_net / vault / pg_cron
test('uptime: 2 failures -> restart once -> alert after 15 min (email + issue) -> recovery closes it; a quick heal sends nothing', async () => {
  const q = (s: string) => pg.pool.query(s);
  await q(`create schema net`);
  await q(`create table net._http_response (id bigint primary key, status_code int, content text, timed_out boolean, error_msg text)`);
  await q(`create table public.stub_calls (id bigserial primary key, kind text, url text, body jsonb)`);
  await q(`create function net.http_get(url text, params jsonb default '{}', headers jsonb default '{}', timeout_milliseconds int default 5000) returns bigint language plpgsql as
           $$ declare i bigint; begin insert into public.stub_calls (kind, url) values ('get', url) returning id into i; return i; end $$`);
  await q(`create function net.http_post(url text, body jsonb default '{}', params jsonb default '{}', headers jsonb default '{}', timeout_milliseconds int default 5000) returns bigint language plpgsql as
           $$ declare i bigint; begin insert into public.stub_calls (kind, url, body) values ('post', url, body) returning id into i; return i; end $$`);
  await q(`create schema vault`);
  await q(`create table vault.secrets (name text, decrypted_secret text)`);
  await q(`create view vault.decrypted_secrets as select * from vault.secrets`);
  await q(`create schema cron`);
  await q(`create function cron.schedule(a text, b text, c text) returns bigint language sql as $$ select 1::bigint $$`);
  // the real migration, minus the "is pg_cron available" guard and the CREATE EXTENSION lines
  let sql = fs.readFileSync(path.join(MIGRATIONS_DIR, '0014_uptime.sql'), 'utf8');
  sql = sql.replace(/if not exists \(select 1 from pg_available_extensions[\s\S]*?end if;/, '').replace(/create extension if not exists \w+;/g, '');
  await q(sql);
  await q(`insert into vault.secrets values ('render_deploy_hook', 'https://api.render.com/deploy/srv-x?key=k'), ('resend_alert_key', 're_x'), ('github_dispatch_token', 'ghp_x')`);

  const tick = () => q('select private.uptime_tick()');
  const answer = (status: number) => q(`insert into net._http_response (id, status_code) select request_id, ${status} from private.uptime_checks where ok is null on conflict do nothing`);
  const calls = async (like: string) => (await pg.pool.query(`select * from public.stub_calls where url like $1 order by id`, [like])).rows;
  const inc = async () => (await pg.pool.query('select * from private.incidents order by id')).rows;

  // --- incident 1: a quick heal (the restart helps)
  await tick(); await answer(500);     // check 1 fails
  await tick(); await answer(500);     // check 2 fails (resolved at the next tick)
  await tick();                         // 2 failures in a row -> incident + restart
  let rows = await inc();
  assert.equal(rows.length, 1);
  assert.ok(rows[0].restart_at, 'deploy hook called');
  assert.equal((await calls('%api.render.com/deploy%')).length, 1);
  assert.equal((await calls('%api.resend.com%')).length, 0, 'no alert yet');
  await answer(200); await tick();     // next check answers fine
  await answer(200); await tick();
  rows = await inc();
  assert.ok(rows[0].recovered_at, 'recovered');
  assert.equal(rows[0].alerted_at, null);
  assert.match(rows[0].notes, /without an alert/);
  assert.equal((await calls('%api.resend.com%')).length, 0, 'a quick heal sends no email');
  assert.equal((await calls('%api.github.com%')).length, 0);

  // --- incident 2: the restart does not help
  await answer(500); await tick();
  await answer(500); await tick();
  await answer(500); await tick();
  rows = await inc();
  assert.equal(rows.length, 2);
  assert.equal(rows[1].recovered_at, null);
  assert.equal((await calls('%api.render.com/deploy%')).length, 2, 'one restart per incident');
  assert.equal((await calls('%api.resend.com%')).length, 0, 'not before 15 minutes have passed');
  await q(`update private.incidents set restart_at = now() - interval '16 minutes' where id = ${rows[1].id}`);
  await answer(500); await tick();
  await answer(500); await tick(); await tick();   // more ticks: still only ONE alert
  assert.equal((await calls('%api.resend.com%')).length, 1, 'exactly one alert email per incident');
  const issueCalls = await calls('https://api.github.com/repos/%/issues');
  assert.equal(issueCalls.length, 1, 'exactly one GitHub issue');
  assert.match(issueCalls[0].body.title, /Snidget is down/);
  assert.match(issueCalls[0].body.body, /First failed check/);
  assert.match((await calls('%api.resend.com%'))[0].body.subject, /down/);
  // GitHub answers 201 -> issue number is remembered
  await q(`insert into net._http_response (id, status_code, content) values (${issueCalls[0].id}, 201, '{"number": 7, "node_id": "I_kw"}') on conflict do nothing`);
  await answer(200); await tick();
  await answer(200); await tick();
  rows = await inc();
  assert.equal(rows[1].issue_number, 7);
  assert.ok(rows[1].recovered_at);
  const mails = await calls('%api.resend.com%');
  assert.equal(mails.length, 2); assert.match(mails[1].body.subject, /back up/);
  assert.equal((await calls('%/issues/7/comments')).length, 1, 'comment on the issue');
  assert.equal((await calls('%/graphql')).length, 1, 'issue closed');

  // --- incident 3: GitHub token without the Issues permission: the email still goes out, the 403 is recorded
  await q(`update private.uptime_checks set ts = ts - interval '1 hour'`);
  await answer(500); await tick(); await answer(500); await tick(); await answer(500); await tick();
  const third = (await inc())[2];
  await q(`update private.incidents set restart_at = now() - interval '16 minutes' where id = ${third.id}`);
  await answer(500); await tick();
  const issue3 = (await calls('https://api.github.com/repos/%/issues')).at(-1)!;
  await q(`insert into net._http_response (id, status_code, content) values (${issue3.id}, 403, '{"message":"Resource not accessible"}') on conflict do nothing`);
  await answer(500); await tick();
  const t3 = (await inc())[2];
  assert.ok(t3.alerted_at);
  assert.match(t3.issue_note, /403.*Issues/);
  assert.equal((await calls('%api.resend.com%')).length, 3);
});
