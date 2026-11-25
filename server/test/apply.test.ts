import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { applyForRun } from '../src/apply.ts';
import { planFor, upsertJobs } from '../src/repo.ts';
import { profileFromRow, settingsFromRow } from '../src/mappers.ts';
import { fakeJobs, fillProfile, memStorage, newUser, startLocalPg, type LocalPg } from './helpers.ts';

let pg: LocalPg;
before(async () => { pg = await startLocalPg(); });
after(async () => { await pg.close(); });

async function setup(email: string, planId: string, n: number) {
  const uid = await newUser(pg, email);
  await fillProfile(pg, uid, ['x'], []);
  await pg.pool.query(`update public.subscriptions set plan_id = $2 where user_id = $1`, [uid, planId]);
  const jobs = fakeJobs(n, email.split('@')[0]).map((j) => ({ ...j, applyEmail: `jobs@company${j.sourceId}.com` }));
  await upsertJobs(pg.pool, jobs);
  const run = (await pg.pool.query(`insert into public.runs (user_id, status, trigger) values ($1,'running','manual') returning id`, [uid])).rows[0].id;
  for (const j of jobs) await pg.pool.query(`insert into public.matches (user_id, job_id, score, verdict, eligibility, scam_risk, run_id) values ($1,$2,80,'apply','yes','low',$3)`, [uid, j.id, run]);
  const storage = memStorage();
  await storage.put(`${uid}/cv.pdf`, Buffer.from('%PDF-1.4'), 'application/pdf');
  await pg.pool.query(`insert into public.cv_files (user_id, storage_path, file_name, size_bytes) values ($1,$2,'cv.pdf',8)`, [uid, `${uid}/cv.pdf`]);
  const profile = profileFromRow((await pg.pool.query('select * from public.profiles where id = $1', [uid])).rows[0]);
  return { uid, run, storage, profile, plan: await planFor(pg.pool, uid) };
}

const fakeGmail = () => {
  const drafts: any[] = [];
  return { drafts, gmail: { email: 'me@gmail.com', createDraft: async (m: any) => { drafts.push(m); return `d${drafts.length}`; }, send: async () => { throw new Error('must not send'); } } };
};
const resolve = async (job: any) => ({ channel: 'email' as const, target: job.applyEmail });

test("apply 'show' mode only lists jobs, even when Gmail is connected", async () => {
  const s = await setup('show@example.com', 'basic', 5);
  const g = fakeGmail();
  const settings = settingsFromRow({ apply_mode: 'show' }, { provider: 'anthropic', model: 'm', chunkSize: 5 });
  const st = await applyForRun({ pool: pg.pool, storage: s.storage, resolve, gmailFor: async () => g.gmail as any, gmailSendEnabled: true }, s.run, s.profile, settings, s.plan);
  assert.equal(st.drafted, 0);
  assert.equal(g.drafts.length, 0);
  assert.equal((await pg.pool.query(`select count(*)::int n from public.applications where user_id = $1 and status = 'listed'`, [s.uid])).rows[0].n, 5);
});

test("apply 'draft' mode: off unless the feature flag is on; capped by the plan's drafts per day; CV attached", async () => {
  const s = await setup('draft@example.com', 'basic', 30);
  const g = fakeGmail();
  const settings = settingsFromRow({ apply_mode: 'draft', max_per_company: 5, max_emails_per_run: 100 }, { provider: 'anthropic', model: 'm', chunkSize: 5 });
  const off = await applyForRun({ pool: pg.pool, storage: s.storage, resolve, gmailFor: async () => g.gmail as any, gmailSendEnabled: false }, s.run, s.profile, settings, s.plan);
  assert.equal(off.drafted, 0, 'flag off: nothing goes to Gmail');
  const on = await applyForRun({ pool: pg.pool, storage: s.storage, resolve, gmailFor: async () => g.gmail as any, gmailSendEnabled: true }, s.run, s.profile, settings, s.plan);
  assert.equal(on.drafted, 20, 'basic plan: 20 drafts per day');
  assert.equal(g.drafts[0].attachments[0].filename, 'cv.pdf');
  const usage = (await pg.pool.query('select drafts from public.usage_counters where user_id = $1', [s.uid])).rows[0].drafts;
  assert.equal(usage, 20);
  const again = await applyForRun({ pool: pg.pool, storage: s.storage, resolve, gmailFor: async () => g.gmail as any, gmailSendEnabled: true }, s.run, s.profile, settings, s.plan);
  assert.equal(again.drafted, 0, 'daily cap reached');
});
