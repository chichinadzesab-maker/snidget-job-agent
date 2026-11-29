import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { maybeSendDigest } from '../src/digest.ts';
import { checkUnsubscribe, outboxMailer, resendMailer, unsubscribeToken, type EmailMessage, type Mailer } from '../src/email.ts';
import { signHs256 } from '../src/jwt.ts';
import { upsertJobs } from '../src/repo.ts';
import { writeSummary, type WorkerDeps } from '../src/worker.ts';
import { profileFromRow } from '../src/mappers.ts';
import { localAuthAdmin } from '../src/storage.ts';
import { fakeJobs, newUser, setPlan, startApi, startLocalPg, testConfig, TEST_JWT_SECRET, type LocalPg } from './helpers.ts';

let pg: LocalPg;
before(async () => { pg = await startLocalPg(); });
after(async () => { await pg.close(); });

const token = (uid: string, email: string) => signHs256({ sub: uid, email, aud: 'authenticated', role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 600 }, TEST_JWT_SECRET);

/** Clicks a sign-in link like a browser: GET shows the button page, the button POSTs the token. */
function clickButton(api: { call: (m: string, p: string, o?: any) => Promise<any> }, page: string) {
  const tok = page.match(/name="token" value="([^"]+)"/)![1];
  return api.call('POST', '/api/auth/callback', { raw: 'token=' + encodeURIComponent(tok), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
}

/** A request with a chosen Host header (fetch cannot change it). */
function viaHost(base: string, method: string, p: string, host: string): Promise<{ status: number; location: string | undefined }> {
  return new Promise((resolve, reject) => {
    const r = http.request(base + p, { method, headers: { Host: host } }, (res) => { res.resume(); resolve({ status: res.statusCode!, location: res.headers.location }); });
    r.on('error', reject); r.end();
  });
}

/** A mailer that records what it was asked to send (pretends to be Resend). */
function recordingMailer(fail = false): Mailer & { sent: EmailMessage[] } {
  const sent: EmailMessage[] = [];
  return { name: 'resend', sent, async send(m) { if (fail) throw new Error('boom'); sent.push(m); return { id: 'em_' + sent.length }; } };
}

test('Resend adapter: correct REST call, errors surface', async () => {
  const calls: any[] = [];
  const ok = (async (url: string, init: any) => { calls.push({ url, init }); return new Response(JSON.stringify({ id: 're_123' }), { status: 200 }); }) as unknown as typeof fetch;
  const m = resendMailer('re_key', 'Snidget <hi@mail.example.com>', ok);
  assert.deepEqual(await m.send({ to: 'a@example.com', subject: 'S', html: '<b>h</b>', text: 't', headers: { 'List-Unsubscribe': '<https://x/u>' } }), { id: 're_123' });
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer re_key');
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body.to, ['a@example.com']);
  assert.equal(body.from, 'Snidget <hi@mail.example.com>');
  assert.equal(body.headers['List-Unsubscribe'], '<https://x/u>');
  const bad = (async () => new Response(JSON.stringify({ message: 'domain not verified' }), { status: 403 })) as unknown as typeof fetch;
  await assert.rejects(resendMailer('k', 'f@x.com', bad).send({ to: 'a@b.co', subject: 's', html: '', text: '' }), /403.*domain not verified/);
});

test('preview: sign-in link goes to the outbox, works once, /dev/outbox lists it', async () => {
  const cfg = testConfig({ mode: 'preview' });
  const api = await startApi(pg, cfg, { mailer: outboxMailer() });
  try {
    const r = await api.call('POST', '/api/auth/magic-link', { body: { email: 'Preview@Example.com' } });
    assert.equal(r.status, 200);
    assert.match(r.json.previewLink, /^\/api\/auth\/callback\?token=/);
    const log = (await pg.pool.query(`select * from public.email_log where kind = 'login' and to_email = 'preview@example.com'`)).rows;
    assert.equal(log.length, 1);
    assert.equal(log[0].status, 'outbox');
    assert.ok(log[0].html.includes(r.json.previewLink.replaceAll('&', '&amp;')), 'outbox keeps the email with the link');
    const open = await api.call('GET', r.json.previewLink);
    assert.equal(open.status, 200, 'opening the link only shows the sign-in button');
    assert.ok(open.text.includes('Sign in to Snidget'));
    assert.equal(open.headers.get('set-cookie'), null);
    assert.equal((await api.call('GET', r.json.previewLink)).status, 200, 'a scanner opening it again does not use it up');
    const first = await clickButton(api, open.text);
    assert.equal(first.status, 302);
    assert.equal(first.headers.get('location'), '/app');
    assert.match(first.headers.get('set-cookie') ?? '', /^sid=/);
    const second = await clickButton(api, open.text);
    assert.equal(second.headers.get('location'), '/login?used=1', 'a link works only once');
    const page = await api.call('GET', '/dev/outbox');
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('preview@example.com'));
    assert.equal((await api.call('GET', `/dev/outbox/${log[0].id}`)).status, 200);
  } finally { await api.close(); }
});

test('production: server sends the sign-in email through the provider; rate limited; no outbox page', async () => {
  const cfg = testConfig();
  cfg.email = { ...cfg.email, provider: 'resend', from: 'x@mail.example.com' };
  const mailer = recordingMailer();
  const api = await startApi(pg, cfg, { mailer });
  try {
    assert.equal((await api.call('GET', '/api/auth/config')).json.magicLink, 'server');
    const r = await api.call('POST', '/api/auth/magic-link', { body: { email: 'newperson@example.com' } });
    assert.equal(r.status, 200);
    assert.equal(r.json.previewLink, undefined, 'link only by email in production');
    assert.equal(mailer.sent.length, 1);
    const link = mailer.sent[0].text.match(/(http:\/\/\S+callback\S+)/)![1];
    const page = await api.call('GET', new URL(link).pathname + new URL(link).search);
    assert.equal(page.status, 200);
    const res = await clickButton(api, page.text);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/app');
    assert.equal((await pg.pool.query(`select count(*)::int n from auth.users where email = 'newperson@example.com'`)).rows[0].n, 1, 'login created');
    for (let i = 0; i < 4; i++) await api.call('POST', '/api/auth/magic-link', { body: { email: 'newperson@example.com' } });
    assert.equal((await api.call('POST', '/api/auth/magic-link', { body: { email: 'newperson@example.com' } })).status, 429);
    assert.equal((await api.call('GET', '/dev/outbox')).status, 404, 'outbox is preview only');
    // the json-token shortcut is preview only
    const t = await api.call('GET', new URL(link).pathname + new URL(link).search + '&format=json');
    assert.equal(t.json?.accessToken, undefined);
  } finally { await api.close(); }
  // without a provider, production keeps Supabase's own login emails
  const api2 = await startApi(pg, testConfig());
  try {
    assert.equal((await api2.call('GET', '/api/auth/config')).json.magicLink, 'supabase');
    assert.equal((await api2.call('POST', '/api/auth/magic-link', { body: { email: 'a@example.com' } })).status, 400);
  } finally { await api2.close(); }
});

async function userWithMatches(email: string, minScore = 60) {
  const uid = await newUser(pg, email, 'Dana Test');
  await pg.pool.query(`update public.profiles set name = 'Dana Test' where id = $1`, [uid]);
  await pg.pool.query(`update public.user_settings set min_score = $2 where user_id = $1`, [uid, minScore]);
  const jobs = fakeJobs(4, 'dg' + uid.slice(0, 6));
  await upsertJobs(pg.pool, jobs);
  const run = (await pg.pool.query(`insert into public.runs (user_id, status, trigger) values ($1,'done','manual') returning id`, [uid])).rows[0].id;
  const m = [[0, 'apply', 90], [1, 'apply', 42], [2, 'maybe', 50], [3, 'apply', 75]] as const;
  for (const [i, v, s] of m) {
    await pg.pool.query(`insert into public.matches (user_id, job_id, verdict, score, eligibility, scam_risk, reasons, run_id) values ($1,$2,$3,$4,'yes','low','because',$5)`,
      [uid, jobs[i].id, v, s, run]);
  }
  return { uid, jobs };
}

test('good fits = verdict apply AND score >= the user minimum (a 42 "apply" is a Maybe): jobs, totals, report', async () => {
  const cfg = testConfig();
  const api = await startApi(pg, cfg);
  try {
    const { uid, jobs } = await userWithMatches('fits@example.com', 60);
    const t = token(uid, 'fits@example.com');
    const list = (await api.call('GET', '/api/jobs', { token: t })).json;
    const byId = Object.fromEntries(list.map((j: any) => [j.id, j.verdict]));
    assert.equal(byId[jobs[0].id], 'apply');
    assert.equal(byId[jobs[1].id], 'maybe', 'score 42 < 60 -> Maybe');
    assert.equal(byId[jobs[3].id], 'apply');
    const st = (await api.call('GET', '/api/state', { token: t })).json;
    assert.equal(st.totals.fits, 2);
    assert.equal(st.totals.maybes, 2);
    // "Wide" (45): still a Maybe at 42; Strict (75): only 90 and 75
    await pg.pool.query('update public.user_settings set min_score = 75 where user_id = $1', [uid]);
    assert.equal((await api.call('GET', '/api/state', { token: t })).json.totals.fits, 2);
    await pg.pool.query('update public.user_settings set min_score = 80 where user_id = $1', [uid]);
    assert.equal((await api.call('GET', '/api/state', { token: t })).json.totals.fits, 1);
  } finally { await api.close(); }
});

test('daily digest: top fits only, once a day, unsubscribe link + CAN-SPAM footer, respects the setting', async () => {
  const cfg = testConfig();
  const { uid, jobs } = await userWithMatches('digest@example.com', 60);
  await setPlan(pg, uid, 'basic'); // the daily email is a paid perk (0016)
  const prof = profileFromRow((await pg.pool.query('select * from public.profiles where id = $1', [uid])).rows[0]);
  const d = { pool: pg.pool, cfg } as unknown as WorkerDeps;
  const s = await writeSummary(d, uid, prof, 'UTC');
  assert.equal(s.counts.fits, 2, 'report counts use the user minimum too');

  assert.equal(await maybeSendDigest({ pool: pg.pool, cfg }, uid, s.day, s.rows), 'no-mailer');
  const mailer = recordingMailer();
  assert.equal(await maybeSendDigest({ pool: pg.pool, cfg, mailer }, uid, s.day, s.rows), 'sent');
  const msg = mailer.sent[0];
  assert.equal(msg.to, 'digest@example.com');
  assert.equal(msg.subject, 'I found 2 good fits today');
  assert.ok(msg.html.includes(jobs[0].title) && msg.html.includes(jobs[3].title));
  assert.ok(!msg.html.includes(jobs[1].title + '<'), 'the 42 "apply" is not listed as a good fit');
  assert.ok(msg.html.includes('Hi Dana,'));
  assert.ok(msg.text.includes(cfg.email.postalAddress), 'physical address in the footer');
  assert.match(msg.headers!['List-Unsubscribe'], /^<http:\/\/localhost:\d+\/unsubscribe\?u=.+&t=[0-9a-f]{32}>, <mailto:hello@snidget\.online\?subject=unsubscribe>$/);
  assert.equal(msg.headers!['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
  assert.equal(await maybeSendDigest({ pool: pg.pool, cfg, mailer }, uid, s.day, s.rows), 'already', 'once a day');
  assert.equal(mailer.sent.length, 1);

  // provider failure: nothing marked, a later run retries
  await pg.pool.query('update public.daily_summaries set emailed_at = null where user_id = $1', [uid]);
  assert.equal(await maybeSendDigest({ pool: pg.pool, cfg, mailer: recordingMailer(true) }, uid, s.day, s.rows), 'failed');
  assert.equal((await pg.pool.query('select emailed_at from public.daily_summaries where user_id = $1', [uid])).rows[0].emailed_at, null);
  assert.equal((await pg.pool.query(`select count(*)::int n from public.email_log where user_id = $1 and status = 'failed'`, [uid])).rows[0].n, 1);

  // no fits -> no email
  assert.equal(await maybeSendDigest({ pool: pg.pool, cfg, mailer }, uid, s.day, s.rows.filter((r) => r.verdict !== 'apply')), 'no-fits');

  // unsubscribe: GET asks, POST does it, bad token refused
  const api = await startApi(pg, cfg);
  try {
    const url = new URL(msg.headers!['List-Unsubscribe'].split(',')[0].trim().slice(1, -1));
    const path = url.pathname + url.search;
    assert.ok(checkUnsubscribe(cfg.sessionSecret, uid, unsubscribeToken(cfg.sessionSecret, uid)));
    assert.equal((await api.call('GET', `/unsubscribe?u=${uid}&t=${'0'.repeat(32)}`)).status, 400);
    const ask = await api.call('GET', path);
    assert.equal(ask.status, 200);
    assert.ok(ask.text.includes('Yes, unsubscribe'));
    assert.equal((await pg.pool.query('select email_report_to_self v from public.user_settings where user_id = $1', [uid])).rows[0].v, true, 'GET alone changes nothing');
    const done = await api.call('POST', path, { raw: 'List-Unsubscribe=One-Click', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    assert.equal(done.status, 200);
    assert.equal((await pg.pool.query('select email_report_to_self v from public.user_settings where user_id = $1', [uid])).rows[0].v, false);
  } finally { await api.close(); }
  await pg.pool.query('update public.daily_summaries set emailed_at = null where user_id = $1', [uid]);
  assert.equal(await maybeSendDigest({ pool: pg.pool, cfg, mailer }, uid, s.day, s.rows), 'off', 'unsubscribed users get nothing');
});

test('sign-in link is not used up when creating the login fails (it can be clicked again)', async () => {
  const cfg = testConfig({ mode: 'preview' });
  let fail = true;
  const real = localAuthAdmin(pg.pool);
  const authAdmin = { ...real, async ensureUser(e: string) { if (fail) throw new Error('supabase down'); return real.ensureUser(e); } };
  const api = await startApi(pg, cfg, { mailer: outboxMailer(), authAdmin });
  try {
    const r = await api.call('POST', '/api/auth/magic-link', { body: { email: 'retry@example.com' } });
    const pg1 = await api.call('GET', r.json.previewLink);
    assert.equal((await clickButton(api, pg1.text)).status, 500);
    fail = false;
    const again = await clickButton(api, pg1.text);
    assert.equal(again.status, 302);
    assert.equal(again.headers.get('location'), '/app', 'second click works, link was not burned');
  } finally { await api.close(); }
});

test('sign-in link: bad/expired token refused on GET and POST; next destination only for /app paths', async () => {
  const cfg = testConfig({ mode: 'preview' });
  const api = await startApi(pg, cfg, { mailer: outboxMailer() });
  try {
    assert.equal((await api.call('GET', '/api/auth/callback?token=abc.def')).status, 400);
    const bad = await api.call('POST', '/api/auth/callback', { raw: 'token=abc.def', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    assert.equal(bad.status, 400);
    assert.equal(bad.headers.get('set-cookie'), null);
    for (const [next, want] of [['/app#settings', '/app#settings'], ['/app?gmail=1', '/app?gmail=1'], ['/app', '/app'], ['https://evil.example', '/app'], ['//evil.example', '/app'], ['/application', '/app'], ['/app/a%5Cb'.replace('%5C', '\\'), '/app'], [undefined, '/app']] as const) {
      const r = await api.call('POST', '/api/auth/magic-link', { body: { email: `next${Math.random().toString(36).slice(2)}@example.com`, next } });
      const page = await api.call('GET', r.json.previewLink);
      const res = await clickButton(api, page.text);
      assert.equal(res.headers.get('location'), want, String(next));
    }
  } finally { await api.close(); }
});

test('old host redirect: page GETs go to the domain; POST, /health, /api, webhooks, gmail, unsubscribe stay; off by default', async () => {
  const cfg = testConfig({ mode: 'preview' });
  cfg.appUrl = 'https://snidget.example';
  cfg.redirectOtherHosts = true;
  const api = await startApi(pg, cfg);
  try {
    const old = 'old.example.com';
    const r = await viaHost(api.base, 'GET', '/login?next=%2Fapp%23x', old);
    assert.equal(r.status, 308);
    assert.equal(r.location, 'https://snidget.example/login?next=%2Fapp%23x');
    assert.equal((await viaHost(api.base, 'GET', '/', old)).location, 'https://snidget.example/');
    assert.equal((await viaHost(api.base, 'HEAD', '/privacy.html', old)).status, 308);
    for (const p of ['/health', '/api/auth/config', '/webhooks/paddle', '/gmail/callback', '/unsubscribe?u=1&t=2']) {
      assert.notEqual((await viaHost(api.base, 'GET', p, old)).status, 308, p);
    }
    for (const p of ['/api/auth/magic-link', '/login', '/unsubscribe?u=1&t=2']) assert.notEqual((await viaHost(api.base, 'POST', p, old)).status, 308, 'never a POST');
    assert.equal((await viaHost(api.base, 'GET', '/login', 'snidget.example')).status, 200, 'the real host is not redirected');
  } finally { await api.close(); }
  cfg.redirectOtherHosts = false;
  const api2 = await startApi(pg, cfg);
  try { assert.equal((await viaHost(api2.base, 'GET', '/login', 'old.example.com')).status, 200, 'off unless REDIRECT_OTHER_HOSTS=true'); } finally { await api2.close(); }
});
