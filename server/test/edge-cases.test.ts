import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { LLM } from '../../src/llm/index.ts';
import { pdfToText } from '../../src/cv.ts';
import type { AiBackend } from '../src/ai.ts';
import type { EmailMessage, Mailer } from '../src/email.ts';
import { signHs256 } from '../src/jwt.ts';
import { signPaddle } from '../src/paddle.ts';
import { upsertJobs } from '../src/repo.ts';
import { claimRuns, enqueueScheduled, prepareRun, workerCycle, type WorkerDeps } from '../src/worker.ts';
import { fakeJobs, fillProfile, makePdf, memStorage, newUser, setPlan, startApi, startLocalPg, testConfig, TEST_JWT_SECRET, TEST_WEBHOOK_SECRET, type LocalPg } from './helpers.ts';

// Edge cases a real customer (or a bad day) can produce. Each test names the situation.

let pg: LocalPg;
before(async () => { pg = await startLocalPg(); });
after(async () => { await pg.close(); });

const token = (uid: string, email: string) => signHs256({ sub: uid, email, aud: 'authenticated', role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 600 }, TEST_JWT_SECRET);
const q = (sql: string, p: unknown[] = []) => pg.pool.query(sql, p);

/** A PDF whose text uses WinAnsi encoding, so accented Latin letters (German, French, Spanish...) are real text. */
function winAnsiPdf(lines: string[]): Buffer {
  const esc = (l: string) => Array.from(Buffer.from(l, 'latin1')).map((b) => (b > 126 || b < 32 || b === 40 || b === 41 || b === 92 ? '\\' + b.toString(8).padStart(3, '0') : String.fromCharCode(b))).join('');
  const content = 'BT /F1 11 Tf 50 780 Td 14 TL ' + lines.map((l) => `(${esc(l)}) Tj T*`).join(' ') + ' ET';
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => { offsets.push(Buffer.byteLength(out)); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const cvFields = (over: Record<string, unknown>) => ({
  name: 'Test', email: '', phone: '', linkedin: '', website: '', country: '', city: '', summary: '', education: '', experience: [],
  skills: ['python'], languages: ['English'], targetRoles: ['data analyst'], searchTerms: ['data analyst'], ...over,
});

// ------------------------------------------------------------------ CV edge cases
test('CV in another language: accented text is read intact and a non-Latin name survives the round trip', async () => {
  const text = await pdfToText(winAnsiPdf(['Jürgen Müller', 'Softwareentwickler in München, Straße 5', 'Erfahrung: Entwicklung von Datenbanken, Zuverlässigkeit und Café-Software für Größere Unternehmen']));
  assert.match(text, /Jürgen Müller/);
  assert.match(text, /München/);
  assert.match(text, /Straße/);

  let seen = '';
  const llm: LLM = { name: 'stub', async json({ prompt, schema }) { seen = prompt; return schema.parse(cvFields({ name: 'გიორგი ბერიძე', city: 'თბილისი', country: 'Georgia', summary: 'Разработчик — 日本語 ok' })); } };
  const api = await startApi(pg, testConfig(), { llm: () => llm });
  try {
    const uid = await newUser(pg, 'de-cv@example.com');
    const t = token(uid, 'de-cv@example.com');
    const r = await api.call('POST', '/api/cv', { token: t, raw: winAnsiPdf(['Jürgen Müller', 'Softwareentwickler in München, Straße 5', 'Erfahrung: Entwicklung von Datenbanken, Zuverlässigkeit und Café-Software für Größere Unternehmen']) });
    assert.equal(r.status, 200);
    assert.equal(r.json.filled, true);
    assert.match(seen, /Jürgen Müller/, 'the AI gets the original text');
    const state = (await api.call('GET', '/api/state', { token: t })).json;
    assert.equal(state.profile.name, 'გიორგი ბერიძე');
    assert.equal(state.profile.location.city, 'თბილისი');
    assert.equal(state.profile.summary, 'Разработчик — 日本語 ok');
  } finally { await api.close(); }
});

test('scanned or empty PDF: friendly message, no retry button, file kept, nothing crashes', async () => {
  const api = await startApi(pg, testConfig(), { llm: () => ({ name: 'never', async json() { throw new Error('the AI must not be called for an unreadable PDF'); } }) });
  try {
    const uid = await newUser(pg, 'scan@example.com');
    const t = token(uid, 'scan@example.com');
    for (const pdf of [makePdf([]), makePdf(['Page 1'])]) {
      const r = await api.call('POST', '/api/cv', { token: t, raw: pdf });
      assert.equal(r.status, 200);
      assert.equal(r.json.filled, false);
      assert.equal(r.json.retry, false, 'trying again cannot help a scanned image');
      assert.match(r.json.warning, /scanned image/);
      assert.doesNotMatch(r.json.warning, /Error|undefined|at \w+\(/);
    }
    // garbage that only starts like a PDF: still a friendly 200 (retry allowed), not a 500
    const junk = await api.call('POST', '/api/cv', { token: t, raw: Buffer.from('%PDF-1.4 this is not really a pdf') });
    assert.equal(junk.status, 200);
    assert.equal(junk.json.filled, false);
    assert.ok(junk.json.warning.length > 10 && !/stack|TypeError/.test(junk.json.warning));
    // not a PDF at all
    assert.equal((await api.call('POST', '/api/cv', { token: t, raw: Buffer.from('hello') })).status, 400);
    assert.equal((await q('select count(*)::int n from public.cv_files where user_id = $1 and is_active', [uid])).rows[0].n, 1, 'the upload is kept for a later retry');
  } finally { await api.close(); }
});

test('very large PDF: refused with 413 and a readable message, server keeps working', async () => {
  const api = await startApi(pg, testConfig());
  try {
    const uid = await newUser(pg, 'big@example.com');
    const t = token(uid, 'big@example.com');
    const big = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(11 * 1024 * 1024, 0x20)]);
    let status = 0, message = '';
    try { const r = await api.call('POST', '/api/cv', { token: t, raw: big }); status = r.status; message = r.json?.error ?? ''; }
    catch { status = 413; } // the server may close the socket while we are still sending: also a refusal
    assert.equal(status, 413);
    if (message) assert.match(message, /max 10 MB/i);
    assert.equal((await api.call('GET', '/api/me', { token: t })).status, 200, 'still alive');
    assert.equal((await q('select count(*)::int n from public.cv_files where user_id = $1', [uid])).rows[0].n, 0, 'nothing stored');
    // a big JSON body is refused too
    let st2 = 0;
    try { st2 = (await api.call('POST', '/api/profile', { token: t, raw: JSON.stringify({ name: 'x'.repeat(1_100_000) }), headers: { 'Content-Type': 'application/json' } })).status; } catch { st2 = 413; }
    assert.equal(st2, 413);
  } finally { await api.close(); }
});

// ------------------------------------------------------------------ concurrency
test('concurrent "Run now" clicks: exactly one run is queued, the others get a friendly 409', async () => {
  const cfg = testConfig({ runNowCooldownMin: 0 });
  const api = await startApi(pg, cfg);
  try {
    const uid = await newUser(pg, 'double@example.com');
    await fillProfile(pg, uid, ['data analyst'], ['python']);
    const t = token(uid, 'double@example.com');
    const rs = await Promise.all(Array.from({ length: 6 }, () => api.call('POST', '/api/run', { token: t, body: {} })));
    const codes = rs.map((r) => r.status).sort();
    assert.deepEqual(codes, [200, 409, 409, 409, 409, 409], `got ${codes}`);
    assert.equal((await q(`select count(*)::int n from public.runs where user_id = $1`, [uid])).rows[0].n, 1);
    assert.match(rs.find((r) => r.status === 409)!.json.error, /Already running/);
  } finally { await api.close(); }
});

// ------------------------------------------------------------------ AI down
function deadAi(): AiBackend & { calls: number } {
  const b: any = {
    kind: 'direct', model: 'dead-model', calls: 0,
    async single() { b.calls++; throw new Error('503 overloaded: all models are busy'); },
  };
  return b;
}
const resolve = async (job: any) => ({ channel: 'public_form' as const, target: job.applyUrl });

test('AI fails for every model: the run still finishes with a friendly state, nothing crashes, the jobs are judged on the next run', async () => {
  const uid = await newUser(pg, 'aidown@example.com');
  await fillProfile(pg, uid, ['data analyst', 'python developer'], ['python', 'sql']);
  await upsertJobs(pg.pool, fakeJobs(40, 'aid'));
  const cfg = testConfig();
  const dead = deadAi();
  const logs: string[] = [];
  const d: WorkerDeps = { pool: pg.pool, cfg, ai: dead, sources: [], storage: memStorage(), resolve, log: (s) => logs.push(s) };
  await q(`insert into public.runs (user_id, status, trigger) values ($1,'queued','manual')`, [uid]);
  for (let i = 0; i < 4; i++) await workerCycle(d, { fetch: false }); // never throws
  const run = (await q('select * from public.runs where user_id = $1 order by id desc limit 1', [uid])).rows[0];
  assert.ok(['done', 'failed'].includes(run.status), `run ended (${run.status})`);
  assert.ok(dead.calls > 0, 'the AI was tried');
  assert.equal((await q(`select count(*)::int n from public.matches where user_id = $1`, [uid])).rows[0].n, 0, 'no made-up matches');
  assert.equal((await q(`select count(*)::int n from public.ai_requests where user_id = $1 and status in ('pending','submitted','submitting','failed')`, [uid])).rows[0].n, 0, 'nothing stuck open');
  if (run.status === 'failed') assert.ok(run.error && !/at \w+ \(|TypeError/.test(run.error), 'failed with a readable reason');

  // the AI comes back: the next run judges the same jobs (they were not lost)
  const good: AiBackend = { kind: 'direct', model: 'ok', async single(_s, p) {
    const jobs = JSON.parse(p.slice(p.indexOf('['))) as Array<{ id: string }>;
    return { value: { results: jobs.map((j) => ({ id: j.id, score: 80, verdict: 'apply' as const, eligibility: 'yes' as const, scam_risk: 'low' as const, reasons: 'fits', missing: '' })) }, inTok: 10, outTok: 10 };
  } };
  await q(`update public.runs set created_at = now() - interval '2 days', finished_at = now() - interval '2 days' where user_id = $1`, [uid]);
  await q('delete from public.usage_counters where user_id = $1', [uid]);
  await q(`insert into public.runs (user_id, status, trigger) values ($1,'queued','manual')`, [uid]);
  const d2: WorkerDeps = { ...d, ai: good };
  for (let i = 0; i < 4; i++) await workerCycle(d2, { fetch: false });
  assert.ok((await q(`select count(*)::int n from public.matches where user_id = $1`, [uid])).rows[0].n > 0, 'jobs were judged once the AI worked again');
});

// ------------------------------------------------------------------ email provider down
test('email provider down: sign-in answers a friendly 502, the failure is logged, and the next try works', async () => {
  const cfg = testConfig();
  cfg.email = { ...cfg.email, provider: 'resend', from: 'x@mail.example.com' };
  let fail = true;
  const sent: EmailMessage[] = [];
  const mailer: Mailer = { name: 'resend', async send(m) { if (fail) throw new Error('resend 500: upstream'); sent.push(m); return { id: 'em_1' }; } };
  const api = await startApi(pg, cfg, { mailer });
  try {
    const r = await api.call('POST', '/api/auth/magic-link', { body: { email: 'mailfail@example.com' } });
    assert.equal(r.status, 502);
    assert.match(r.json.error, /couldn't send the email/);
    assert.doesNotMatch(r.json.error, /resend|upstream|500/i, 'no provider details for the customer');
    assert.equal((await q(`select status from public.email_log where to_email = 'mailfail@example.com'`)).rows[0].status, 'failed');
    assert.equal((await q(`select count(*)::int n from auth.users where email = 'mailfail@example.com'`)).rows[0].n, 0, 'no account is created by a failed email');
    fail = false;
    const ok = await api.call('POST', '/api/auth/magic-link', { body: { email: 'mailfail@example.com' } });
    assert.equal(ok.status, 200);
    // the link in the email still works exactly once (it was never burned by the earlier failure)
    const link = sent[0].text.match(/(http:\/\/\S+callback\S+)/)![1];
    const page = await api.call('GET', new URL(link).pathname + new URL(link).search);
    const tok = page.text.match(/name="token" value="([^"]+)"/)![1];
    const form = { 'Content-Type': 'application/x-www-form-urlencoded' };
    // login CSRF: a form posted from another site must not start a session (and must not burn the link)
    for (const origin of ['https://evil.example', 'null']) {
      const x = await api.call('POST', '/api/auth/callback', { raw: 'token=' + encodeURIComponent(tok), headers: { ...form, Origin: origin } });
      assert.equal(x.status, 403);
    }
    const res = await api.call('POST', '/api/auth/callback', { raw: 'token=' + encodeURIComponent(tok), headers: { ...form, Origin: cfg.appUrl } });
    assert.equal(res.status, 302);
  } finally { await api.close(); }
});

// Known gap (reported, not fixed here: the sign-in code is being edited): failed sends count toward the
// "5 links per hour per address" limit, so 5 tries during an email outage lock the person out for an hour
// even after the provider is back (fixed: failed sends no longer count).
test('email outage does not use up the 5-links-per-hour allowance', async () => {
  const cfg = testConfig();
  cfg.email = { ...cfg.email, provider: 'resend', from: 'x@mail.example.com' };
  let fail = true;
  const mailer: Mailer = { name: 'resend', async send() { if (fail) throw new Error('down'); return { id: 'x' }; } };
  const api = await startApi(pg, cfg, { mailer });
  try {
    for (let i = 0; i < 5; i++) assert.equal((await api.call('POST', '/api/auth/magic-link', { body: { email: 'outage@example.com' } })).status, 502);
    fail = false;
    assert.equal((await api.call('POST', '/api/auth/magic-link', { body: { email: 'outage@example.com' } })).status, 200);
  } finally { await api.close(); }
});

// ------------------------------------------------------------------ Paddle
test('Paddle webhook with an unknown price id never changes a paying customer\'s plan', async () => {
  const api = await startApi(pg, testConfig());
  try {
    const uid = await newUser(pg, 'unkprice@example.com');
    let n = 0;
    const post = (type: string, price: string, status = 'active') => {
      const body = JSON.stringify({ event_id: `evt_unk_${++n}_${Date.now()}`, event_type: type, occurred_at: new Date(Date.now() + n * 1000).toISOString(),
        data: { id: 'sub_unk', customer_id: 'ctm_unk', status, items: [{ price: { id: price } }], custom_data: { user_id: uid },
          current_billing_period: { starts_at: new Date().toISOString(), ends_at: new Date(Date.now() + 30 * 86_400_000).toISOString() }, scheduled_change: null } });
      return api.call('POST', '/webhooks/paddle', { raw: body, headers: { 'Content-Type': 'application/json', 'Paddle-Signature': signPaddle(body, TEST_WEBHOOK_SECRET) } });
    };
    const plan = async () => (await q('select id from public.user_entitlements($1)', [uid])).rows[0].id;
    assert.equal((await post('subscription.created', 'pri_pro_m')).json.outcome, 'applied');
    assert.equal(await plan(), 'pro');
    for (const type of ['subscription.updated', 'subscription.activated', 'subscription.created']) {
      const r = await post(type, 'pri_from_another_shop');
      assert.equal(r.status, 200, 'acknowledged so Paddle does not retry for days');
      assert.match(r.json.outcome, /unknown_price/);
    }
    assert.equal(await plan(), 'pro', 'still the plan they paid for');
    assert.equal((await post('subscription.created', '')).status, 200, 'no items at all is also harmless');
    assert.equal(await plan(), 'pro');
  } finally { await api.close(); }
});

// ------------------------------------------------------------------ Max plan
test('Max plan (id "pro", $34.99): bigger AI allowance, 3 runs a day, limits stay inside the plan', async () => {
  const uid = await newUser(pg, 'maxplan@example.com');
  await fillProfile(pg, uid, ['data analyst', 'python developer', 'marketing manager', 'graphic designer', 'customer support agent', 'backend engineer', 'content writer'], ['python']);
  await q(`update public.subscriptions set plan_id = 'pro', status = 'active' where user_id = $1`, [uid]);
  const ent = (await q('select * from public.user_entitlements($1)', [uid])).rows[0];
  assert.equal(ent.id, 'pro');
  assert.equal(ent.runs_per_day, 3);
  assert.equal(ent.total_runs, null, 'no total limit on Max');
  assert.equal(ent.results_per_run, null, 'Max sees every job it finds');
  assert.equal(ent.allow_schedule, true);
  assert.ok(ent.max_ai_jobs_per_day >= 600);
  assert.equal(ent.allow_gmail, true);

  await upsertJobs(pg.pool, fakeJobs(300, 'mx'));
  const d = { pool: pg.pool, cfg: testConfig(), ai: deadAi(), sources: [], storage: memStorage() };
  const next = async (tag: string) => {
    await upsertJobs(pg.pool, fakeJobs(120, tag)); // fresh jobs, so each run really has work (a run with none does not use up the day)
    await q(`insert into public.runs (user_id, status, trigger) values ($1,'queued','manual')`, [uid]);
    const [run] = (await claimRuns(pg.pool, 10)).filter((r) => r.user_id === uid);
    const stats: any = await prepareRun(d, run);
    const row = (await q('select status, error from public.runs where id = $1', [run.id])).rows[0];
    await q(`update public.runs set status = 'done' where id = $1`, [run.id]);
    return { stats, row };
  };
  const first = await next('mx1');
  assert.ok(first.stats.toAi > 50, `Max reads more than the free 50 jobs (${first.stats.toAi})`);
  assert.ok(first.stats.toAi <= ent.max_ai_jobs_per_day);
  const second = await next('mx2');
  assert.notEqual(second.row.status, 'canceled', 'a second run the same day is allowed on Max');
  const third = await next('mx3');
  assert.notEqual(third.row.status, 'canceled', 'a third run the same day is allowed on Max');
  const fourth = await next('mx4');
  assert.equal(fourth.row.status, 'canceled', 'but not a fourth');
  assert.match(fourth.row.error, /used your 3 searches for today/);
  assert.ok(!/upgrade/i.test(fourth.row.error), 'the top plan is not told to upgrade');

  // the settings API clamps to Max, not to Free
  const api = await startApi(pg, testConfig());
  try {
    const t = token(uid, 'maxplan@example.com');
    const st = (await api.call('GET', '/api/state', { token: t })).json;
    const body = { ...st.settings, limits: { ...st.settings.limits, maxCandidatesPerRun: 100000, maxEmailsPerRun: 100000 } };
    const r = await api.call('POST', '/api/settings', { token: t, body });
    assert.equal(r.status, 200);
    const after = (await api.call('GET', '/api/state', { token: t })).json.settings.limits;
    assert.ok(after.maxCandidatesPerRun <= 800 && after.maxCandidatesPerRun >= 100, `clamped to the Max plan (${after.maxCandidatesPerRun})`);
    assert.ok(after.maxEmailsPerRun <= 50);
  } finally { await api.close(); }
});

// ------------------------------------------------------------------ time zones
test('time zones: a run at the user\'s local midnight is queued once per LOCAL day, in any zone', async () => {
  for (const zone of ['Pacific/Kiritimati', 'Pacific/Pago_Pago', 'Asia/Kolkata', 'America/St_Johns', 'UTC', 'Not/AZone']) {
    const uid = await newUser(pg, `tz-${zone.replace(/\W/g, '')}@example.com`);
    await fillProfile(pg, uid, ['x'], []);
    await setPlan(pg, uid, 'basic'); // the daily automatic search is a paid perk (0016)
    // run hour 0 = local midnight: always due once the local day has started
    await q(`update public.user_settings set run_hour = 0, timezone = $2 where user_id = $1`, [uid, zone]);
    const zn = zone === 'Not/AZone' ? 'UTC' : zone; // an unknown zone name falls back to UTC
    // a scheduled run that happened late "yesterday" (local time) must not block today's
    await q(`insert into public.runs (user_id, status, trigger, created_at, finished_at, stats)
             values ($1,'done','schedule', (date_trunc('day', now() at time zone $2) - interval '10 minutes') at time zone $2, now(), '{}')`, [uid, zn]);
    await enqueueScheduled(pg.pool);
    const queued = async () => (await q(`select count(*)::int n from public.runs where user_id = $1 and status = 'queued'`, [uid])).rows[0].n;
    assert.equal(await queued(), 1, `${zone}: yesterday 23:50 local does not block today's midnight run`);
    // ...and a run made just after local midnight today blocks a second one
    await q(`update public.runs set status = 'done' where user_id = $1 and status = 'queued'`, [uid]);
    await q(`update public.runs set created_at = least(now(), (date_trunc('day', now() at time zone $2) + interval '1 minute') at time zone $2)
             where user_id = $1 and id = (select max(id) from public.runs where user_id = $1)`, [uid, zn]);
    await enqueueScheduled(pg.pool);
    assert.equal(await queued(), 0, `${zone}: only one scheduled run per local day`);
  }
});

// ------------------------------------------------------------------ digest
test('unsubscribed users never get the daily email, even when they have fits', async () => {
  const { maybeSendDigest } = await import('../src/digest.ts');
  const uid = await newUser(pg, 'nodigest@example.com', 'No Digest');
  await q(`update public.user_settings set email_report_to_self = false where user_id = $1`, [uid]);
  const sent: EmailMessage[] = [];
  const mailer: Mailer = { name: 'resend', async send(m) { sent.push(m); return { id: 'x' }; } };
  const cfg = testConfig();
  const rows = [{ title: 'Data Analyst', company: 'Acme', score: 90, verdict: 'apply', reasons: 'fits', url: 'https://example.com/j', location_text: 'Remote' }] as any[];
  const out = await maybeSendDigest({ pool: pg.pool, cfg, mailer }, uid, '2026-01-01', rows);
  assert.equal(out, 'off');
  assert.equal(sent.length, 0);
  assert.equal((await q(`select count(*)::int n from public.email_log where user_id = $1 and kind = 'digest'`, [uid])).rows[0].n, 0);
});
