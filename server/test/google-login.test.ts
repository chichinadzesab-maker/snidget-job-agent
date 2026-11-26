import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startApi, startLocalPg, testConfig, type LocalPg } from './helpers.ts';

// Our own Google sign-in: Google's screen then names snidget.online instead of the Supabase project address.
let pg: LocalPg;
before(async () => { pg = await startLocalPg(); });
after(async () => { await pg.close(); });

const CLIENT = { id: 'client-123.apps.googleusercontent.com', secret: 'shh' };
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const idToken = (claims: object) => `${b64({ alg: 'RS256' })}.${b64(claims)}.sig`;
const goodClaims = (email: string) => ({ iss: 'https://accounts.google.com', aud: CLIENT.id, exp: Math.floor(Date.now() / 1000) + 600, email, email_verified: true });

async function setup(claims: object, tokenOk = true) {
  const cfg = testConfig({ databaseUrl: pg.url, googleLogin: true, googleLoginClient: CLIENT, appUrl: 'https://snidget.online' } as any);
  const sent: any[] = [];
  const fetchImpl = (async (url: string, init: any) => {
    sent.push({ url, body: String(init?.body ?? '') });
    return { ok: tokenOk, status: tokenOk ? 200 : 400, json: async () => (tokenOk ? { id_token: idToken(claims), access_token: 'a' } : { error: 'invalid_grant' }) };
  }) as any;
  const api = await startApi(pg, cfg, { fetchImpl });
  return { api, sent };
}
async function start(api: any, next = '') {
  const r = await api.call('GET', '/api/auth/google/start' + (next ? '?next=' + encodeURIComponent(next) : ''));
  assert.equal(r.status, 302);
  const loc = new URL(r.headers.get('location'));
  const cookie = String(r.headers.get('set-cookie')).split(';')[0];
  return { loc, cookie, state: loc.searchParams.get('state')! };
}

test('Google sign-in: redirect uses our domain, PKCE and state; a good callback signs the person in and keeps ?next', async () => {
  const { api, sent } = await setup(goodClaims('Ann@Example.com'));
  try {
    const { loc, cookie, state } = await start(api, '/app#jobs');
    assert.equal(loc.origin, 'https://accounts.google.com');
    assert.equal(loc.searchParams.get('redirect_uri'), 'https://snidget.online/api/auth/google/callback');
    assert.equal(loc.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(cookie.startsWith('g_oauth='));
    const r = await api.call('GET', `/api/auth/google/callback?code=c1&state=${state}`, { headers: { cookie } });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), '/app#jobs');
    assert.match(String(r.headers.get('set-cookie')), /sid=/);
    assert.match(sent[0].body, /code_verifier=/);
    const u = (await pg.pool.query(`select count(*)::int n from auth.users where email = 'ann@example.com'`)).rows[0].n;
    assert.equal(u, 1, 'user created with a lower-case email');
  } finally { await api.close(); }
});

test('Google sign-in refuses: forged/missing state, wrong audience, unverified email, failed token exchange, open redirects', async () => {
  for (const [name, claims, tokenOk, tamper] of [
    ['no cookie', goodClaims('a@b.co'), true, 'nocookie'],
    ['state mismatch', goodClaims('a@b.co'), true, 'state'],
    ['wrong audience', { ...goodClaims('a@b.co'), aud: 'someone-else' }, true, ''],
    ['unverified email', { ...goodClaims('a@b.co'), email_verified: false }, true, ''],
    ['token exchange fails', goodClaims('a@b.co'), false, ''],
  ] as const) {
    const { api } = await setup(claims, tokenOk);
    try {
      const { cookie, state } = await start(api);
      const r = await api.call('GET', `/api/auth/google/callback?code=c&state=${tamper === 'state' ? 'x' + state : state}`, { headers: tamper === 'nocookie' ? {} : { cookie } });
      assert.equal(r.headers.get('location'), '/login?google=error', name);
      assert.doesNotMatch(String(r.headers.get('set-cookie') ?? ''), /sid=[^;]/, `${name}: no session`);
    } finally { await api.close(); }
  }
  const { api } = await setup(goodClaims('b@b.co'));
  try {
    const { cookie, state } = await start(api, 'https://evil.example/steal');
    const r = await api.call('GET', `/api/auth/google/callback?code=c&state=${state}`, { headers: { cookie } });
    assert.equal(r.headers.get('location'), '/app', 'unsafe next falls back to /app');
  } finally { await api.close(); }
});

test('Google sign-in routes are off unless configured', async () => {
  const api = await startApi(pg, testConfig({ databaseUrl: pg.url }));
  try { assert.equal((await api.call('GET', '/api/auth/google/start')).status, 404); } finally { await api.close(); }
});
