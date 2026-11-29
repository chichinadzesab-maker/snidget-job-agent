import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { applyCv } from '../../src/cv.ts';
import { signHs256 } from '../src/jwt.ts';
import { fillProfile, makePdf, newUser, startApi, startLocalPg, testConfig, TEST_JWT_SECRET, type LocalPg } from './helpers.ts';

// Findings from the chaos test (docs/CHAOS-TEST-PLAN.md). Tests marked `todo` currently FAIL on purpose: they describe the
// behaviour we want. Fix the product code, then remove the `todo` marker.

let pg: LocalPg;
before(async () => { pg = await startLocalPg(); });
after(async () => { await pg.close(); });
const token = (uid: string, email: string) => signHs256({ sub: uid, email, aud: 'authenticated', role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 600 }, TEST_JWT_SECRET);

test('ugly profile bodies never crash the server (wrong types, null, arrays, huge strings, 10,000 roles)', async () => {
  const api = await startApi(pg, testConfig());
  try {
    const uid = await newUser(pg, 'chaos-a@example.com'); const t = token(uid, 'chaos-a@example.com');
    const bodies: unknown[] = [{}, null, [], { name: { a: 1 }, targetRoles: 'x', skills: { x: 1 }, location: 'x', preferences: 5, experience: [1, null, { a: 1 }] },
      { name: 'A'.repeat(900_000) }, { targetRoles: Array.from({ length: 10_000 }, (_, i) => 'role' + i) }, { name: '\ud800 lone surrogate' },
      { name: '<img src=x onerror=alert(1)>', summary: "'; drop table profiles;--" }];
    for (const body of bodies) assert.equal((await api.call('POST', '/api/profile', { token: t, body })).status, 200, JSON.stringify(body)?.slice(0, 60));
    const p = (await api.call('GET', '/api/state', { token: t })).json.profile;
    assert.equal(p.name, '<img src=x onerror=alert(1)>', 'stored as plain text, escaped only when shown');
    assert.ok(p.targetRoles.length <= 100);
  } finally { await api.close(); }
});

test('ugly settings never crash and stay inside the allowed ranges', async () => {
  const api = await startApi(pg, testConfig());
  try {
    const uid = await newUser(pg, 'chaos-b@example.com'); const t = token(uid, 'chaos-b@example.com');
    const r = await api.call('POST', '/api/settings', { token: t, body: { dailyGoal: -5, limits: { maxCandidatesPerRun: -1, maxEmailsPerRun: 'NaN', minScore: 1e99, maxJobAgeDays: null, maxPerCompany: 'abc' }, applyMode: 'rm -rf', sources: { '__proto__': true, 'a b': true } } });
    assert.equal(r.status, 200);
    const s = (await api.call('GET', '/api/state', { token: t })).json.settings;
    assert.ok(s.dailyGoal >= 1 && s.limits.minScore <= 100 && s.limits.maxPerCompany >= 1 && s.limits.maxJobAgeDays >= 1);
    assert.equal(s.applyMode, 'show');
  } finally { await api.close(); }
});

test('Run now pressed four times at once queues exactly one run', async () => {
  const api = await startApi(pg, testConfig({ runNowCooldownMin: 0 }));
  try {
    const uid = await newUser(pg, 'chaos-c@example.com'); const t = token(uid, 'chaos-c@example.com');
    await fillProfile(pg, uid, ['Designer'], []);
    const rs = await Promise.all([1, 2, 3, 4].map(() => api.call('POST', '/api/run', { token: t })));
    assert.equal(rs.filter((r) => r.status === 200).length, 1);
    assert.ok(rs.every((r) => r.status === 200 || r.status === 409 || r.status === 429));
  } finally { await api.close(); }
});

test('not-a-PDF uploads are refused before storing anything (empty, exe, zip, png renamed .pdf)', async () => {
  const api = await startApi(pg, testConfig());
  try {
    const uid = await newUser(pg, 'chaos-d@example.com'); const t = token(uid, 'chaos-d@example.com');
    for (const raw of [Buffer.alloc(0), Buffer.from('MZ' + 'x'.repeat(300)), Buffer.from('PK\x03\x04' + 'x'.repeat(300)), Buffer.from('\x89PNG\r\n\x1a\n' + 'x'.repeat(300), 'latin1')]) {
      const r = await api.call('POST', '/api/cv', { token: t, raw });
      assert.equal(r.status, 400);
      assert.match(r.json.error, /PDF/);
    }
    assert.equal((await pg.pool.query('select count(*)::int n from public.cv_files where user_id = $1', [uid])).rows[0].n, 0);
  } finally { await api.close(); }
});

// ---------------------------------------------------------------- known problems (fixed 2026-11-26; kept as regression tests)

test('a NUL character in a profile field is handled (no 500)', async () => {
  const api = await startApi(pg, testConfig());
  try {
    const uid = await newUser(pg, 'chaos-e@example.com'); const t = token(uid, 'chaos-e@example.com');
    assert.equal((await api.call('POST', '/api/profile', { token: t, body: { name: 'a\u0000b' } })).status, 200);
    assert.equal((await api.call('POST', '/api/profile', { token: t, body: { skills: ['a\u0000b'] } })).status, 200);
    assert.notEqual((await api.call('POST', '/api/jobs/mark', { token: t, body: { jobId: 'a\u0000b', mark: 'applied' } })).status, 500);
  } finally { await api.close(); }
});

test('uploading a PDF the AI finds nothing in does not wipe the existing profile', () => {
  const profile = { name: 'Real', summary: 'my summary', education: 'MSc', experience: ['a'], skills: ['x'], languages: ['English', 'Georgian'], targetRoles: ['Dev'], searchTerms: ['dev'], location: { country: 'GE' } };
  const emptyCv = { name: '', email: '', phone: '', linkedin: '', website: '', country: '', city: '', summary: '', education: '', experience: [], skills: [], languages: [], targetRoles: [], searchTerms: [] };
  const out = applyCv(profile, emptyCv, false);
  assert.equal(out.summary, 'my summary');
  assert.deepEqual(out.skills, ['x']);
  assert.deepEqual(out.languages, ['English', 'Georgian']);
});

test('a corrupt PDF gets an honest message (not "the AI is busy") and does not replace the saved good CV', async () => {
  const api = await startApi(pg, testConfig());
  try {
    const uid = await newUser(pg, 'chaos-f@example.com'); const t = token(uid, 'chaos-f@example.com');
    await api.call('POST', '/api/cv', { token: t, raw: makePdf(['Good CV text that is long enough to be read by the parser, with experience and skills listed.']) });
    const saved = await api.deps.storage.get(`${uid}/cv.pdf`);
    const r = await api.call('POST', '/api/cv', { token: t, raw: Buffer.from('%PDF-1.4\n' + 'garbage '.repeat(100)) });
    assert.doesNotMatch(r.json.warning ?? '', /AI is busy/);
    assert.equal(r.json.retry, false);
    assert.deepEqual(await api.deps.storage.get(`${uid}/cv.pdf`), saved);
  } finally { await api.close(); }
});

test('a time with minutes out of range ("10:99") is refused', async () => {
  const api = await startApi(pg, testConfig());
  try {
    const uid = await newUser(pg, 'chaos-g@example.com'); const t = token(uid, 'chaos-g@example.com');
    assert.equal((await api.call('POST', '/api/schedule', { token: t, body: { time: '10:99' } })).status, 400);
  } finally { await api.close(); }
});
