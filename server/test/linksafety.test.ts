import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { checkUrl, isOpenSource, scamReason, screenJob } from '../../src/linksafety.ts';
import { makeJob } from '../../src/sources/common.ts';
import { sharedFetch } from '../src/fetch.ts';
import { signHs256 } from '../src/jwt.ts';
import { HIDE_AFTER } from '../src/reports.ts';
import { pendingJobs, upsertJobs } from '../src/repo.ts';
import { createWebRisk } from '../src/webrisk.ts';
import { createPublic } from '../src/public.ts';
import { fakeJobs, fakeSource, newUser, startApi, startLocalPg, testConfig, TEST_JWT_SECRET, type LocalPg } from './helpers.ts';

// Link safety + scam text (src/linksafety.ts), the optional Web Risk lookup (server/src/webrisk.ts), the screen at
// ingestion (server/src/fetch.ts) and "Report this job" (server/src/reports.ts, migration 0017).

// ---------------------------------------------------------------- URLs

test('safe links: ATS boards, company sites, job boards, normal IDNs', () => {
  for (const u of ['https://boards.greenhouse.io/acme/jobs/123', 'https://jobs.lever.co/acme/abc-def', 'https://jobs.ashbyhq.com/acme/1',
    'https://apply.workable.com/acme/j/ABC/', 'https://acme.bamboohr.com/careers/12', 'https://acme.wd5.myworkdayjobs.com/en-US/careers/job/x',
    'https://www.linkedin.com/jobs/view/123', 'https://news.ycombinator.com/item?id=1', 'https://www.freelancer.com/projects/x',
    'http://careers.example-company.co.uk/jobs/7', 'https://www.google.com/about/careers/applications/jobs/results/1',
    'https://linkedin.greenhouse.io/jobs/1', 'https://www.paypay.ne.jp/recruit/', 'https://www.müller.de/karriere/', 'https://xn--mller-kva.de/jobs',
    'https://forms.gle/abc', 'https://docs.google.com/forms/d/e/x/viewform', 'https://www.cloud.com/careers', 'https://stride.com/careers',
    'https://remoteok.com/remote-jobs/1', 'https://himalayas.app/companies/acme/jobs/x', 'https://www.indeed.com/viewjob?jk=1'])
    assert.deepEqual(checkUrl(u), { ok: true, reason: '' }, u);
});

test('unsafe links: schemes, credentials, IPs, local hosts, shorteners, chat invites', () => {
  const bad: Array<[string, RegExp]> = [
    ['javascript:alert(1)', /scheme/], ['data:text/html,hi', /scheme/], ['ftp://files.acme.com/job.pdf', /scheme/], ['file:///etc/passwd', /scheme/],
    ['https://user:pass@acme.com/jobs', /credentials/], ['https://www.google.com@evil.example.net/apply', /credentials/],
    ['http://192.168.1.10/apply', /IP/], ['http://2130706433/', /IP/], ['http://[::1]:8080/', /IP/], ['https://8.8.8.8/x', /IP/],
    ['http://localhost:3000/apply', /local/], ['http://intranet/apply', /local/], ['https://jobs.corp/x', /local/],
    ['https://bit.ly/3abcd', /shortener/], ['https://tinyurl.com/y7x', /shortener/], ['https://t.co/xyz', /shortener/], ['https://goo.gl/abc', /shortener/],
    ['https://is.gd/x', /shortener/], ['https://cutt.ly/x', /shortener/], ['https://rb.gy/x', /shortener/], ['https://shorturl.at/abc', /shortener/],
    ['https://www.bit.ly/x', /shortener/],
    ['https://t.me/hr_recruiter_jane', /chat/], ['https://wa.me/15551234567', /chat/], ['https://chat.whatsapp.com/AbCdEf', /chat/],
    ['https://discord.gg/abc', /chat/], ['https://discord.com/invite/abc', /chat/], ['https://api.whatsapp.com/send?phone=1', /chat/],
    ['', /empty/], ['not a url', /valid/],
  ];
  for (const [u, re] of bad) { const v = checkUrl(u); assert.equal(v.ok, false, u); assert.match(v.reason, re, u); }
  assert.equal(checkUrl('https://discord.com/careers').ok, true, 'Discord careers page is fine');
  assert.equal(checkUrl('https://www.whatsapp.com/join').ok, true, 'WhatsApp careers is fine');
});

test('look-alikes: punycode homographs, typos, brand inside a hyphenated or subdomain name', () => {
  const bad = ['https://xn--pypal-4ve.com/login', // pаypal with a Cyrillic а
    'https://xn--lnkedin-rog.com/jobs', 'https://xn--ggle-55da.com/careers', 'https://linkedln.com/jobs/1', 'https://llnkedin.com/x', 'https://linkedin-careers.net/apply',
    'https://paypa1.com/x', 'https://gooogle.com/careers', 'https://rnicrosoft.com/jobs', 'https://glassdoorr.com/x', 'https://upwork-hiring.com/x',
    'https://linkedin.com.jobs-apply.xyz/x', 'https://indeed.com.apply-now.top/x', 'https://amazom.jobs/x', 'https://link-edin.com/x'];
  for (const u of bad) { const v = checkUrl(u); assert.equal(v.ok, false, u); assert.match(v.reason, /look-alike|mixed-script/, u); }
});

// ---------------------------------------------------------------- scam text

test('scam text: realistic scams are caught', () => {
  const scams: Array<[string, string]> = [
    ['Data Entry Clerk (Remote)', 'Work from home! To get started you must pay a $50 registration fee, which is refundable after your first week.'],
    ['Customer Service Rep', 'Selected candidates will be required to pay a one-time training fee of $120 before onboarding.'],
    ['Virtual Assistant', 'Training fee: $99. After that you can start earning immediately.'],
    ['Online Tutor', 'There is a small registration fee to activate your tutor profile.'],
    ['Remote Admin Assistant', 'We will send you a check to purchase your home office equipment from our approved vendor. Deposit it and send the balance to the vendor.'],
    ['Work From Home Assistant', 'You will purchase software and a laptop from our certified vendor. We will mail a cheque and reimburse you.'],
    ['Payment Processing Agent', 'Your job is to receive payments from our clients into your personal bank account and forward them to our partners.'],
    ['Package Handler (Home)', 'Receive packages at your home, inspect them and reship them using our prepaid labels.'],
    ['Reshipping Coordinator', 'Flexible hours.'],
    ['Finance Assistant', 'To set up payroll, send us your online banking login so we can deposit your salary.'],
    ['Executive Assistant', 'Your first task: buy two Google Play gift cards for a client meeting and text me the codes.'],
    ['Crypto Task Operator', 'New members need to deposit 100 USDT (TRC20) to unlock the first set of tasks.'],
    ['Product Optimizer (Part-time)', 'Recharge your account balance to receive more orders and higher commissions.'],
    ['Remote Typist', 'No experience needed. Interested candidates should contact us on Telegram for an interview.'],
    ['Hiring Now', 'Send your CV via WhatsApp to apply. Earn $300 per day, daily payout.'],
    ['Social Media Evaluator', 'Limited slots available! Contact the recruiter on WhatsApp. WhatsApp: +1 555 123 4567'],
    ['Marketing Intern', 'Guaranteed income from home. Apply now through Telegram: @HiringManagerJane'],
    ['Online Job', 'No experience needed! Earn $500 per day from your phone. Limited slots available. DM me.'],
  ];
  for (const [t, d] of scams) assert.ok(scamReason(t, d), `${t}: ${d}`);
});

test('scam text: normal posts that mention the same words are kept', () => {
  const ok: Array<[string, string]> = [
    ['Software Engineer', 'We pay for equipment and training. Home office budget of $1,000. We cover certification fees.'],
    ['Recruiter', 'We will never ask you to pay a fee or provide bank details during our hiring process.'],
    ['Data Analyst', 'There is no application fee. Candidates never have to pay to apply.'],
    ['Bookkeeper', 'Prepare and deposit checks, reconcile bank accounts, process vendor invoices and pay suppliers on time.'],
    ['Accounts Payable Specialist', 'You will pay vendor invoices and track late fees in NetSuite.'],
    ['Backend Engineer (Fintech)', 'Build features that let users deposit crypto, and reduce payment processing fees. Experience with online banking login flows is a plus.'],
    ['Growth Marketer', 'Reach customers through WhatsApp and Telegram channels; run campaigns on Signal and WeChat.'],
    ['Bot Developer', 'Build Telegram bots and integrate the WhatsApp Business API.'],
    ['Waiter (Tbilisi)', 'Send your CV via WhatsApp to +995 555 12 34 56. Interview at our restaurant.'],
    ['Sales Manager', 'Contact us on Telegram or email hr@example.ge with your CV.'],
    ['Payroll Specialist', 'Salaries are paid by direct deposit; paychecks go into your bank account every two weeks.'],
    ['HR Coordinator', 'Purchase Amazon gift cards for employee rewards and organise team events.'],
    ['Procurement Specialist', 'Purchase IT equipment through approved vendors and negotiate contracts.'],
    ['Customer Success (Crypto)', 'Help users understand how to top up their wallet and trade. Salary can be paid in USDT.'],
    ['Junior Support Agent', 'No experience needed: we train you. Competitive pay and health insurance.'],
    ['Delivery Driver', 'Earn up to $25 per hour. Same-day pay available through our app.'],
    ['Nurse', 'Pass a background check. Pay attention to detail in training sessions.'],
    ['Sales Executive', 'Clients pay a one-time fee for our software; you will sell memberships and manage renewals.'],
    ['Property Manager', 'Collect security deposits and rent from tenants.'],
    ['Teacher', 'You will be asked to pay attention to student needs and follow the training program.'],
  ];
  for (const [t, d] of ok) assert.equal(scamReason(t, d), null, `${t}: ${d}`);
});

// ---------------------------------------------------------------- one job at ingestion

const j = (o: Partial<Parameters<typeof makeJob>[0]> = {}) => makeJob({
  source: 'hnjobs', sourceId: String(Math.random()), workMode: 'remote', url: 'https://news.ycombinator.com/item?id=1',
  title: 'Backend Engineer', company: 'Acme', descriptionText: 'Build APIs.', ...o });

test('screenJob: unsafe apply link dropped, listing kept; unsafe listing replaced; neither safe = dropped; scam = dropped', () => {
  let s = screenJob(j({ applyUrl: 'https://bit.ly/x' }));
  assert.equal(s.job?.applyUrl, null);
  assert.equal(s.job?.url, 'https://news.ycombinator.com/item?id=1');
  s = screenJob(j({ applyUrl: 'https://jobs.lever.co/acme/1' }));
  assert.equal(s.job?.applyUrl, 'https://jobs.lever.co/acme/1');
  s = screenJob(j({ url: 'https://t.me/acme', applyUrl: 'https://acme.com/jobs/1' }));
  assert.equal(s.job?.url, 'https://acme.com/jobs/1');
  s = screenJob(j({ url: 'https://t.me/acme', applyUrl: 'https://wa.me/1555' }));
  assert.equal(s.job, null); assert.match(s.dropped!, /unsafe link/);
  s = screenJob(j({ descriptionText: 'Pay a small fee to start working today.' }));
  assert.equal(s.job, null); assert.match(s.dropped!, /scam text/);
  assert.equal(isOpenSource('hnjobs'), true);
  assert.equal(isOpenSource('companies'), false);
});

// ---------------------------------------------------------------- Web Risk

function fakeWebRiskApi(bad: Set<string>, opts: { fail?: boolean } = {}) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string) => {
    const u = new URL(url);
    calls.push(u.searchParams.get('uri')!);
    assert.deepEqual(u.searchParams.getAll('threatTypes'), ['MALWARE', 'SOCIAL_ENGINEERING', 'UNWANTED_SOFTWARE']);
    assert.equal(u.searchParams.get('key'), 'test-key');
    if (opts.fail) return new Response('nope', { status: 500 });
    const host = new URL(u.searchParams.get('uri')!).hostname;
    return Response.json(bad.has(host) ? { threat: { threatTypes: ['SOCIAL_ENGINEERING'], expireTime: '2030-01-01T00:00:00Z' } } : {});
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

test('web risk: off without a key, one lookup per host, cap, fails open', async () => {
  const off = createWebRisk({ apiKey: '' });
  assert.equal(off.enabled, false);
  assert.equal(await off.threat('https://evil.example.net/x'), null);

  const api = fakeWebRiskApi(new Set(['phish.example.net']));
  const wr = createWebRisk({ apiKey: 'test-key', fetchImpl: api.fetchImpl, maxLookups: 2 });
  assert.equal(await wr.threat('https://phish.example.net/a'), 'SOCIAL_ENGINEERING');
  assert.equal(await wr.threat('https://phish.example.net/b?x=1'), 'SOCIAL_ENGINEERING');
  assert.equal(await wr.threat('https://fine.example.org/'), null);
  assert.equal(await wr.threat('https://third.example.org/'), null, 'over the cap: not checked, kept');
  assert.deepEqual(api.calls, ['https://phish.example.net/', 'https://fine.example.org/'], 'host root only, cached');
  assert.equal(wr.stats().capped, 1);

  const down = fakeWebRiskApi(new Set(), { fail: true });
  const wr2 = createWebRisk({ apiKey: 'test-key', fetchImpl: down.fetchImpl });
  for (let i = 0; i < 8; i++) assert.equal(await wr2.threat(`https://h${i}.example.org/`), null);
  assert.equal(down.calls.length, 5, 'stops after 5 errors in a row');
});

// ---------------------------------------------------------------- shared fetch + reports (PGlite)

let pg: LocalPg;
let api: Awaited<ReturnType<typeof startApi>>;
const cfg = testConfig();
const sent: Array<{ to: string; subject: string; text: string }> = [];
const mailer = { name: 'resend' as const, async send(m: any) { sent.push(m); return { id: 'm' + sent.length }; } } as any;
before(async () => { pg = await startLocalPg(); api = await startApi(pg, cfg, { mailer }); await upsertJobs(pg.pool, fakeJobs(6, 'rpt')); });
after(async () => { await api.close(); await pg.close(); });
const token = (uid: string, email: string) => signHs256({ sub: uid, email, aud: 'authenticated', role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 600 }, TEST_JWT_SECRET);

test('shared fetch: scam posts, unsafe links and Web Risk hits are not stored', async () => {
  const jobs = [
    j({ sourceId: 'ok', title: 'Fine Job', applyUrl: 'https://jobs.lever.co/acme/1' }),
    j({ sourceId: 'short', title: 'Short Link Job', company: 'B', applyUrl: 'https://bit.ly/abc' }),
    j({ sourceId: 'scam', title: 'Data Entry', company: 'C', descriptionText: 'You must pay a $40 registration fee to begin.' }),
    j({ sourceId: 'nolink', title: 'Chat Job', company: 'D', url: 'https://t.me/x' }),
    j({ sourceId: 'phish', title: 'Phish Job', company: 'E', url: 'https://phish.example.net/job' }),
  ];
  const wr = createWebRisk({ apiKey: 'test-key', fetchImpl: fakeWebRiskApi(new Set(['phish.example.net'])).fetchImpl });
  const lines: string[] = [];
  const r = await sharedFetch(pg.pool, [fakeSource(jobs, 'hnjobs')], { profile: {} as any, settings: { sources: {} } as any, webRisk: wr, log: (s) => lines.push(s) });
  const ids = (await pg.pool.query(`select id, apply_url from public.jobs where source = 'hnjobs' order by id`)).rows;
  assert.deepEqual(ids.map((x) => x.id), ['hnjobs:ok', 'hnjobs:short']);
  assert.equal(ids.find((x) => x.id === 'hnjobs:short').apply_url, null, 'shortener apply link removed, listing kept');
  assert.equal(r.dropped, 3);
  assert.ok(lines.some((l) => /Safety screen: 3 jobs not stored/.test(l)), lines.join('\n'));
});

async function userWithMatches(email: string) {
  const uid = await newUser(pg, email);
  for (const i of [0, 1, 2, 3]) await pg.pool.query(`insert into public.matches (user_id, job_id, verdict, score, eligibility, scam_risk, reasons) values ($1,$2,'apply',80,'yes','low','fits')`, [uid, `rpt:${i}`]);
  return { uid, t: token(uid, email) };
}

test('POST /api/jobs/report: hidden for the reporter at once, for everyone after 3 people, owner alerted, not stored again', async () => {
  const users = [];
  for (let i = 0; i < HIDE_AFTER + 1; i++) users.push(await userWithMatches(`rpt${i}@example.com`));
  const ids = async (t: string) => (await api.call('GET', '/api/jobs', { token: t })).json.map((x: any) => x.id).sort();
  assert.deepEqual(await ids(users[0].t), ['rpt:0', 'rpt:1', 'rpt:2', 'rpt:3']);

  const tryIt = () => createPublic(pg.pool)('GET', '/api/public/try', new URL('http://x/api/public/try?q=python%20developer&where=worldwide'), '1.2.3.4');
  assert.ok(JSON.stringify((await tryIt())?.body).includes('Company rpt 1'), 'shown on the landing page before');
  sent.length = 0;
  let r = await api.call('POST', '/api/jobs/report', { token: users[0].t, body: { jobId: 'rpt:1' } });
  assert.equal(r.status, 200); assert.equal(r.json.hiddenForAll, false);
  assert.deepEqual(await ids(users[0].t), ['rpt:0', 'rpt:2', 'rpt:3'], 'gone for the reporter');
  assert.deepEqual(await ids(users[1].t), ['rpt:0', 'rpt:1', 'rpt:2', 'rpt:3'], 'still there for others');
  assert.equal(sent.length, 1); assert.match(sent[0].subject, /\[Snidget jobs\] A user reported a job/); assert.equal(sent[0].to, 'hello@snidget.online');
  // same person again: nothing new, no second count
  r = await api.call('POST', '/api/jobs/report', { token: users[0].t, body: { jobId: 'rpt:1' } });
  assert.equal(r.status, 200);
  assert.equal((await pg.pool.query(`select count(*)::int n from public.job_reports where job_id = 'rpt:1'`)).rows[0].n, 1);
  // the reporter's next search does not bring it back (even with the old match gone)
  await pg.pool.query(`delete from public.matches where user_id = $1 and job_id = 'rpt:1'`, [users[0].uid]);
  assert.ok(!(await pendingJobs(pg.pool, users[0].uid, 30, true)).some((x) => x.id === 'rpt:1'));
  const fresh = await newUser(pg, 'rpt-fresh@example.com');
  assert.ok((await pendingJobs(pg.pool, fresh, 30, true)).some((x) => x.id === 'rpt:1'), 'others still get it');

  await api.call('POST', '/api/jobs/report', { token: users[1].t, body: { jobId: 'rpt:1', reason: 'scam' } });
  assert.equal(sent.length, 1, 'report alerts are throttled (one per hour)');
  r = await api.call('POST', '/api/jobs/report', { token: users[2].t, body: { jobId: 'rpt:1' } });
  assert.equal(r.json.hiddenForAll, true);
  assert.deepEqual(await ids(users[3].t), ['rpt:0', 'rpt:2', 'rpt:3'], 'hidden for everyone after 3 reports');
  assert.equal(sent.length, 2); assert.match(sent[1].subject, /hidden for everyone after 3 reports/);
  const pend = await pendingJobs(pg.pool, fresh, 30, true);
  assert.ok(!pend.some((x) => x.id === 'rpt:1') && pend.some((x) => x.id === 'rpt:0'), 'nobody gets it in a new search');

  // gone from the public "try it" search too, and a fresh copy (same id or dedupe key) is not stored again
  const res = await tryIt();
  assert.ok(!JSON.stringify(res?.body).includes('Company rpt 1'), JSON.stringify(res?.body));
  await pg.pool.query(`delete from public.jobs where id = 'rpt:1'`);
  const again = fakeJobs(6, 'rpt')[1];
  assert.equal((await upsertJobs(pg.pool, [again])).added, 0);
  assert.equal((await upsertJobs(pg.pool, [{ ...again, id: 'other:1', source: 'other' }])).added, 0, 'same dedupe key from another source');

  // bad input, jobs never shown to this user, no login, only own rows readable by the browser role
  for (const body of [{ jobId: 'a\u0000b' }, {}, { jobId: 'rpt:0', reason: 'ugly' }])
    assert.equal((await api.call('POST', '/api/jobs/report', { token: users[0].t, body })).status, 400, JSON.stringify(body));
  assert.equal((await api.call('POST', '/api/jobs/report', { token: users[0].t, body: { jobId: 'rpt:5' } })).status, 404);
  assert.equal((await api.call('POST', '/api/jobs/report', { body: { jobId: 'rpt:0' } })).status, 401);
  const priv = async (t: string, p: string) => (await pg.pool.query(`select has_table_privilege('authenticated', 'public.${t}', '${p}') ok`)).rows[0].ok;
  assert.equal(await priv('job_reports', 'SELECT'), true);
  for (const p of ['INSERT', 'UPDATE', 'DELETE']) assert.equal(await priv('job_reports', p), false, p);
  assert.equal(await priv('hidden_jobs', 'SELECT'), false);
  // the account export lists the user's own reports
  const exp = (await api.call('GET', '/api/account/export', { token: users[0].t })).json;
  assert.deepEqual(exp.jobReports.map((x: any) => x.job_id), ['rpt:1']);
});

test('POST /api/jobs/report is rate limited per user', async () => {
  const uid = await newUser(pg, 'rpt-limit@example.com'), t = token(uid, 'rpt-limit@example.com');
  await pg.pool.query(`insert into public.matches (user_id, job_id, verdict, score, eligibility, scam_risk, reasons) values ($1,'rpt:0','apply',80,'yes','low','fits')`, [uid]);
  await pg.pool.query(`insert into public.rate_events (user_id, action) select $1, 'job-report' from generate_series(1, 30)`, [uid]);
  assert.equal((await api.call('POST', '/api/jobs/report', { token: t, body: { jobId: 'rpt:0' } })).status, 429);
});
