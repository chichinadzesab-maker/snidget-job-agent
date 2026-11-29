import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, test } from 'node:test';
import { decryptToken, encryptToken } from '../src/crypto.ts';
import { loadRefreshToken, saveGmailConnection } from '../src/gmail-web.ts';
import { deleteAccount } from '../src/http.ts';
import { signHs256, verifyJwt } from '../src/jwt.ts';
import { localAuthAdmin } from '../src/storage.ts';
import { upsertJobs } from '../src/repo.ts';
import { fakeJobs, memStorage, newUser, startApi, startLocalPg, testConfig, TEST_JWT_SECRET, type LocalPg } from './helpers.ts';

let pg: LocalPg;
before(async () => { pg = await startLocalPg(); });
after(async () => { await pg.close(); });

const nowSec = () => Math.floor(Date.now() / 1000);
const claims = (sub: string, extra: object = {}) => ({ sub, email: 'x@example.com', aud: 'authenticated', role: 'authenticated', exp: nowSec() + 600, ...extra });
const UID = '0b9f3a2e-1111-4222-8333-444455556666';

test('JWT HS256: valid accepted; wrong secret, expired, wrong audience, service role, alg none rejected', async () => {
  const o = { mode: 'auto' as const, secret: TEST_JWT_SECRET, audience: 'authenticated' };
  assert.equal((await verifyJwt(signHs256(claims(UID), TEST_JWT_SECRET), o)).sub, UID);
  await assert.rejects(verifyJwt(signHs256(claims(UID), 'nope'), o), /bad signature/);
  await assert.rejects(verifyJwt(signHs256(claims(UID, { exp: nowSec() - 120 }), TEST_JWT_SECRET), o), /expired/);
  await assert.rejects(verifyJwt(signHs256(claims(UID, { aud: 'other' }), TEST_JWT_SECRET), o), /audience/);
  await assert.rejects(verifyJwt(signHs256(claims(UID, { role: 'service_role' }), TEST_JWT_SECRET), o), /not a user/);
  const none = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims(UID))).toString('base64url')}.`;
  await assert.rejects(verifyJwt(none, o), /unsupported alg/);
  await assert.rejects(verifyJwt(signHs256(claims(UID), TEST_JWT_SECRET), { ...o, mode: 'jwks', jwks: { keys: [] } }), /not allowed/);
});

function signAsym(alg: 'ES256' | 'RS256', key: crypto.KeyObject, kid: string, c: object) {
  const h = Buffer.from(JSON.stringify({ alg, kid, typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(c)).toString('base64url');
  const sig = crypto.sign('sha256', Buffer.from(`${h}.${p}`), alg === 'ES256' ? { key, dsaEncoding: 'ieee-p1363' } : key);
  return `${h}.${p}.${sig.toString('base64url')}`;
}

test('JWT via JWKS: ES256 and RS256 (Supabase asymmetric signing keys), unknown kid and issuer checks', async () => {
  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwks = { keys: [
    { ...ec.publicKey.export({ format: 'jwk' }), kid: 'ec1', alg: 'ES256', use: 'sig' },
    { ...rsa.publicKey.export({ format: 'jwk' }), kid: 'rsa1', alg: 'RS256', use: 'sig' },
  ] };
  const o = { mode: 'jwks' as const, jwks, audience: 'authenticated', issuer: 'https://abc.supabase.co/auth/v1' };
  const c = claims(UID, { iss: 'https://abc.supabase.co/auth/v1' });
  assert.equal((await verifyJwt(signAsym('ES256', ec.privateKey, 'ec1', c), o)).sub, UID);
  assert.equal((await verifyJwt(signAsym('RS256', rsa.privateKey, 'rsa1', c), o)).sub, UID);
  await assert.rejects(verifyJwt(signAsym('ES256', ec.privateKey, 'nokey', c), o), /unknown key/);
  await assert.rejects(verifyJwt(signAsym('ES256', ec.privateKey, 'ec1', { ...c, iss: 'https://evil/auth/v1' }), o), /issuer/);
  const other = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  await assert.rejects(verifyJwt(signAsym('ES256', other.privateKey, 'ec1', c), o), /bad signature/);
  // JWKS fetched over HTTP (with cache) when no fixed key set is given
  let fetches = 0;
  const fetchImpl = (async () => { fetches++; return new Response(JSON.stringify(jwks)); }) as unknown as typeof fetch;
  const o2 = { mode: 'auto' as const, jwksUrl: 'https://abc.supabase.co/auth/v1/.well-known/jwks.json', audience: 'authenticated', fetchImpl };
  await verifyJwt(signAsym('ES256', ec.privateKey, 'ec1', c), o2);
  await verifyJwt(signAsym('RS256', rsa.privateKey, 'rsa1', c), o2);
  assert.equal(fetches, 1, 'JWKS cached');
});

test('Gmail token encryption: AES-256-GCM round trip, tamper and wrong-user detection, never stored in clear', async () => {
  const key = crypto.randomBytes(32);
  const blob = encryptToken('1//refresh-token-abc', key, 'user-a');
  assert.equal(decryptToken(blob, key, 'user-a'), '1//refresh-token-abc');
  assert.throws(() => decryptToken(blob, key, 'user-b'), 'token copied to another user does not decrypt');
  const bad = Buffer.from(blob); bad[bad.length - 1] ^= 1;
  assert.throws(() => decryptToken(bad, key, 'user-a'));
  assert.throws(() => decryptToken(blob, crypto.randomBytes(32), 'user-a'));
  assert.notEqual(encryptToken('same', key).toString('hex'), encryptToken('same', key).toString('hex'), 'random IV');

  const cfg = testConfig();
  const uid = await newUser(pg, 'gmail@example.com');
  await saveGmailConnection(pg.pool, cfg, uid, 'me@gmail.com', '1//secret-refresh');
  const raw = (await pg.pool.query('select refresh_token_enc from public.gmail_connections where user_id = $1', [uid])).rows[0].refresh_token_enc as Buffer;
  assert.ok(!raw.toString('latin1').includes('secret-refresh'));
  assert.deepEqual(await loadRefreshToken(pg.pool, cfg, uid), { email: 'me@gmail.com', token: '1//secret-refresh' });
});

test('account delete removes every row of the user in every table (and their CV files), other users untouched', async () => {
  const cfg = testConfig();
  const keep = await newUser(pg, 'keep@example.com');
  const uid = await newUser(pg, 'leaving@example.com');
  await upsertJobs(pg.pool, fakeJobs(3, 'del'));
  for (const u of [uid, keep]) {
    const run = (await pg.pool.query(`insert into public.runs (user_id, status, trigger) values ($1,'done','manual') returning id`, [u])).rows[0].id;
    await pg.pool.query(`insert into public.run_logs (run_id, user_id, message) values ($1,$2,'x')`, [run, u]);
    await pg.pool.query(`insert into public.matches (user_id, job_id, verdict, run_id) values ($1,'del:0','apply',$2)`, [u, run]);
    await pg.pool.query(`insert into public.applications (user_id, job_id, channel, status, run_id) values ($1,'del:0','unknown','listed',$2)`, [u, run]);
    await pg.pool.query(`insert into public.marks (user_id, job_id, mark) values ($1,'del:1','applied')`, [u]);
    await pg.pool.query(`insert into public.match_feedback (user_id, job_id, vote, reason, title, company) values ($1,'del:0','down','level','Senior X','Y')`, [u]);
    await pg.pool.query(`insert into public.job_reports (job_id, user_id) values ('del:1', $1)`, [u]);
    await pg.pool.query(`insert into public.cv_files (user_id, storage_path, file_name, size_bytes) values ($1, $2, 'cv.pdf', 10)`, [u, `${u}/cv.pdf`]);
    await pg.pool.query(`select public.add_usage($1,1,1,0,0,10,1)`, [u]);
    await pg.pool.query(`insert into public.ai_requests (custom_id, run_id, user_id, job_ids) values ($1,$2,$3,'{del:2}')`, [`${run}-0`, run, u]);
    await pg.pool.query(`insert into public.daily_summaries (user_id, day, run_id) values ($1, current_date, $2)`, [u, run]);
    await pg.pool.query(`insert into public.oauth_states (state, user_id, verifier) values ($1,$2,'v')`, [`st-${u}`, u]);
    await pg.pool.query(`insert into public.rate_events (user_id, action) values ($1,'cv')`, [u]);
    await pg.pool.query(`insert into public.analytics_events (name, user_id) values ('signed_up', $1)`, [u]);
    await pg.pool.query(`insert into public.prefilter_queue (user_id, job_id, score) values ($1,'del:2',3)`, [u]);
    await pg.pool.query(`insert into public.email_log (user_id, kind, to_email, provider, status) values ($1,'digest','x@example.com','outbox','outbox')`, [u]);
    await saveGmailConnection(pg.pool, cfg, u, 'g@gmail.com', 'tok');
    await pg.pool.query(`insert into public.webhook_events (event_id, provider, event_type, payload, user_id) values ($1,'paddle','subscription.created','{}'::jsonb,$2)`, [`evt-${u}`, u]);
    await pg.pool.query(`insert into public.checkout_consents (user_id, plan_id, provider, price_cents, terms_version, consent_text) values ($1,'basic','paypal',1799,'t','x')`, [u]);
    await pg.pool.query(`insert into public.billing_emails (kind, ref, user_id) values ('welcome', $1, $1::text::uuid)`, [u]);
  }
  const storage = memStorage();
  await storage.put(`${uid}/cv.pdf`, Buffer.from('%PDF'), 'application/pdf');
  await storage.put(`${keep}/cv.pdf`, Buffer.from('%PDF'), 'application/pdf');
  const revoked: string[] = [];
  const fetchImpl = (async (url: string) => { revoked.push(String(url)); return new Response('{}'); }) as unknown as typeof fetch;

  await deleteAccount({ pool: pg.pool, cfg, storage, authAdmin: localAuthAdmin(pg.pool), fetchImpl }, uid);

  // every table in public with a user_id / id column referencing the user
  const tables = (await pg.pool.query(`select table_name, column_name from information_schema.columns
     where table_schema = 'public' and column_name in ('user_id')
       and table_name in (select table_name from information_schema.tables where table_schema='public' and table_type='BASE TABLE')`)).rows;
  assert.ok(tables.length >= 14, `checked ${tables.length} tables`);
  for (const t of tables) {
    const left = (await pg.pool.query(`select count(*)::int n from public.${t.table_name} where ${t.column_name} = $1`, [uid])).rows[0].n;
    assert.equal(left, 0, `${t.table_name} still has rows`);
    if (!['gmail_connections'].includes(t.table_name)) {
      const kept = (await pg.pool.query(`select count(*)::int n from public.${t.table_name} where ${t.column_name} = $1`, [keep])).rows[0].n;
      assert.ok(kept > 0, `${t.table_name}: other user's rows must stay`);
    }
  }
  assert.equal((await pg.pool.query('select count(*)::int n from public.profiles where id = $1', [uid])).rows[0].n, 0);
  assert.equal((await pg.pool.query('select count(*)::int n from auth.users where id = $1', [uid])).rows[0].n, 0);
  assert.equal(storage.files.has(`${uid}/cv.pdf`), false);
  assert.equal(storage.files.has(`${keep}/cv.pdf`), true);
  assert.deepEqual(revoked, ['https://oauth2.googleapis.com/revoke'], 'Gmail token revoked at Google');
});

test('security headers: CSP, Permissions-Policy, COOP on pages; report pages stay strict; anon cannot touch email_log', async () => {
  const api = await startApi(pg, testConfig({ databaseUrl: pg.url }));
  try {
    for (const p of ['/', '/login', '/health']) {
      const r = await api.call('GET', p);
      const csp = r.headers.get('content-security-policy') ?? '';
      for (const need of ["object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'", 'https://cdn.paddle.com', 'https://cdn.jsdelivr.net', 'wss://*.supabase.co']) assert.ok(csp.includes(need), `${p}: CSP lacks ${need}`);
      assert.ok(!csp.includes('*;') && !/script-src[^;]*\shttps:(\s|;|$)/.test(csp), 'no wildcard script source');
      assert.match(r.headers.get('permissions-policy') ?? '', /camera=\(\)/);
      assert.equal(r.headers.get('cross-origin-opener-policy'), 'same-origin-allow-popups');
      assert.equal(r.headers.get('x-frame-options'), 'DENY');
    }
  } finally { await api.close(); }
  // Paddle not configured (production today): no Paddle / ProfitWell host may load, no payment frame.
  const base = testConfig({ databaseUrl: pg.url });
  const off = await startApi(pg, { ...base, paddle: { ...base.paddle, clientToken: '' } });
  try {
    const r = await off.call('GET', '/');
    const csp = r.headers.get('content-security-policy') ?? '';
    assert.ok(!/paddle|profitwell/.test(csp), `CSP still lists Paddle: ${csp}`);
    assert.ok(csp.includes("frame-src 'none'") && csp.includes('https://cdn.jsdelivr.net'));
    assert.match(r.headers.get('permissions-policy') ?? '', /payment=\(\)/);
  } finally { await off.close(); }
  const g = await pg.pool.query(`select count(*)::int n from information_schema.role_table_grants where table_schema = 'public' and table_name in ('email_log','login_tokens_used') and grantee in ('anon','authenticated','PUBLIC')`).catch(() => ({ rows: [{ n: 0 }] }));
  assert.equal(g.rows[0].n, 0);
});

test('public site: security.txt, sitemap and robots are served; other dot-files are not', async () => {
  const api = await startApi(pg, testConfig({ databaseUrl: pg.url }));
  try {
    const sec = await api.call('GET', '/.well-known/security.txt');
    assert.equal(sec.status, 200);
    assert.match(sec.text, /^Contact: mailto:hello@snidget\.online/m);
    assert.match(sec.text, /^Expires: \d{4}-\d\d-\d\dT/m);
    assert.equal((await api.call('GET', '/sitemap.xml')).status, 200);
    assert.equal((await api.call('GET', '/robots.txt')).status, 200);
    for (const p of ['/.well-known/other.txt', '/.env', '/../package.json', '/help.html']) {
      const r = await api.call('GET', p);
      assert.equal(r.status, p === '/help.html' ? 200 : 404, p);
    }
    // Unknown page: branded HTML 404 (noindex), not plain text.
    const nf = await api.call('GET', '/no-such-page');
    assert.equal(nf.status, 404);
    assert.match(nf.headers.get('content-type') ?? '', /text\/html/);
    assert.match(nf.text, /noindex/);
    assert.equal(nf.headers.get('x-robots-tag'), 'noindex');
    assert.equal((await api.call('GET', '/404.html')).status, 404);
    // Guessable names: 301 to the real page.
    for (const [from, to] of [['/terms', '/terms.html'], ['/Privacy', '/privacy.html'], ['/help/', '/help.html'], ['/refund.html/', '/refund.html'], ['/pricing', '/#pricing'], ['/index.html', '/']]) {
      const r = await api.call('GET', from);
      assert.equal(r.status, 301, from);
      assert.equal(r.headers.get('location'), to, from);
    }
    // HEAD (curl -I, link checkers) gets the same answer as GET on /login and /app; both are noindex.
    const hl = await api.call('HEAD', '/login');
    assert.equal(hl.status, 200);
    assert.equal(hl.headers.get('x-robots-tag'), 'noindex');
    assert.equal((await api.call('HEAD', '/app')).status, 302);
    // robots.txt keeps private paths out of search.
    const robots = (await api.call('GET', '/robots.txt')).text;
    for (const d of ['/app', '/api/', '/unsubscribe', '/login']) assert.ok(robots.includes(`Disallow: ${d}`), d);
  } finally { await api.close(); }
});

test('login CSRF: /api/auth/session accepts JSON only (a cross-site text/plain form cannot sign anyone in)', async () => {
  const api = await startApi(pg, testConfig({ databaseUrl: pg.url }));
  try {
    const uid = await newUser(pg, 'csrf-login@example.com');
    const tok = signHs256({ sub: uid, email: 'csrf-login@example.com', aud: 'authenticated', role: 'authenticated', exp: nowSec() + 600 }, TEST_JWT_SECRET);
    // What a hostile page's <form enctype="text/plain"> would send: valid JSON in the body, but not the JSON type.
    const forged = await api.call('POST', '/api/auth/session', { raw: `{"accessToken":"${tok}","x":"="}`, headers: { 'Content-Type': 'text/plain' } });
    assert.equal(forged.status, 415);
    assert.equal(forged.headers.get('set-cookie'), null, 'no session cookie');
    const real = await api.call('POST', '/api/auth/session', { body: { accessToken: tok } });
    assert.equal(real.status, 200);
    assert.match(real.headers.get('set-cookie') ?? '', /^sid=/);
  } finally { await api.close(); }
});

test('static files: ETag + 304, ?v= links cached for a year (immutable), plain links short', async () => {
  const api = await startApi(pg, testConfig({ databaseUrl: pg.url }));
  try {
    const plain = await api.call('GET', '/style.css');
    assert.equal(plain.status, 200);
    const etag = plain.headers.get('etag');
    assert.match(etag ?? '', /^"[\w-]{20}"$/);
    assert.doesNotMatch(plain.headers.get('cache-control') ?? '', /immutable/);
    const again = await api.call('GET', '/style.css', { headers: { 'If-None-Match': etag! } });
    assert.equal(again.status, 304);
    assert.equal(again.text, '');
    assert.equal((await api.call('GET', '/style.css', { headers: { 'If-None-Match': '"other"' } })).status, 200);
    const v = await api.call('GET', '/app/ui/tokens.css?v=20990101');
    assert.equal(v.status, 200);
    assert.equal(v.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.match((await api.call('GET', '/?v=1')).headers.get('cache-control') ?? '', /max-age=60/, 'pages are never immutable');
  } finally { await api.close(); }
});
