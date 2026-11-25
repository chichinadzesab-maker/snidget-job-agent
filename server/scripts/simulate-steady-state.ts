// Builds a "steady state" database in PGlite to check the Supabase Free budget (500 MB, DB_BUDGET_MB 400):
// real jobs (copied READ ONLY from a local app database) repeated up to JOBS rows, USERS users with a month of
// AI answers, queues, logs, summaries and emails. Prints MB per table and the whole database.
//   node scripts/simulate-steady-state.ts <sqlite file> <empty scratch dir> [JOBS=160000] [USERS=100] [AI_PER_DAY=50]
import fs from 'node:fs';
import path from 'node:path';
import { rowToJob } from '../../src/db.ts';
import { startLocalPg } from '../src/pglite.ts';
import { upsertJobs } from '../src/repo.ts';
import { cleanupLogs } from '../src/maintenance.ts';
import { exportBackup } from '../src/backup.ts';

const [file, dir, jobsArg, usersArg, aiArg] = process.argv.slice(2);
if (!file || !dir) { console.error('usage: node scripts/simulate-steady-state.ts <sqlite file> <empty dir> [jobs] [users] [aiPerDay]'); process.exit(2); }
const JOBS = Number(jobsArg ?? 160_000), USERS = Number(usersArg ?? 100), AI_PER_DAY = Number(aiArg ?? 50), DAYS = 30;
fs.mkdirSync(dir, { recursive: true });
const t0 = Date.now();
const pg = await startLocalPg(path.join(dir, 'pg'));
const { DatabaseSync } = await import('node:sqlite');
const db = new DatabaseSync(file, { readOnly: true });
const base = db.prepare('select * from jobs').all().map(rowToJob).map((j) => ({ ...j, workMode: j.workMode ?? 'unknown' }));
db.close();
for (let copy = 0, n = 0; n < JOBS; copy++) {
  const part = base.slice(0, JOBS - n).map((j) => copy ? { ...j, id: `${j.id}~${copy}`, sourceId: `${j.sourceId}~${copy}`, dedupeKey: `${j.dedupeKey}~${copy}` } : j);
  for (let i = 0; i < part.length; i += 5000) await upsertJobs(pg.pool, part.slice(i, i + 5000));
  n += part.length;
}
const q = (s: string, p: unknown[] = []) => pg.pool.query(s, p);
await q(`insert into auth.users (email) select 'user' || g || '@example.com' from generate_series(1, $1) g`, [USERS]);
await q(`update public.profiles set name = 'Test Person', country = 'United States', city = 'Columbus',
  summary = repeat('Experienced marketing coordinator with HubSpot, SEO and analytics. ', 6),
  skills = array['seo','hubspot','google analytics','content','email marketing','excel','canva','social media'],
  target_roles = array['marketing coordinator','marketing specialist'], search_terms = array['marketing','seo','content'],
  experience = array['Marketing Coordinator at Acme 2021-2025', 'Assistant at Beta 2019-2021'], onboarding_done = true`);
const reasons = 'Strong match: the role asks for SEO, HubSpot and content work that the CV shows for three years; remote in the US is allowed. Salary fits the stated range and the seniority is right for this candidate.';
const missing = 'No Salesforce experience; no paid ads budget ownership mentioned.';
// one run per user per day; AI answers per user: AI_PER_DAY a day for DAYS days (30 % good/maybe with texts,
// 70 % "skip" whose texts the daily clean-up removes after 3 days)
await q(`insert into public.runs (user_id, status, trigger, phase, started_at, finished_at, stats, created_at)
  select u.id, 'done', 'schedule', 'done', now() - make_interval(days => d), now() - make_interval(days => d),
         '{"pending":5200,"filtered":5100,"candidates":400,"toAi":50,"aiRequests":4,"plan":"free"}'::jsonb, now() - make_interval(days => d)
  from auth.users u, generate_series(0, $1 - 1) d`, [DAYS]);
const N = AI_PER_DAY * DAYS;
await q(`insert into public.matches (user_id, job_id, prefilter_score, score, verdict, eligibility, scam_risk, reasons, missing, model, created_at)
  select u.id, j.id, 12, 40 + (j.rn % 55)::int, case when j.rn % 10 < 3 then (case when j.rn % 2 = 0 then 'apply' else 'maybe' end) else 'skip' end,
         'yes', 'low', $2, $3, 'claude-haiku-5-5', now() - make_interval(days => (j.rn % $4)::int)
  from (select id, row_number() over (order by id) rn from public.jobs) j
  join (select id, row_number() over (order by id) un from auth.users) u
    on j.rn > (u.un * 1543) % ($5::bigint - $1) and j.rn <= (u.un * 1543) % ($5::bigint - $1) + $1`, [N, reasons, missing, DAYS, JOBS]);
const mcount = (await q('select count(*)::int n from public.matches')).rows[0].n;
await q(`update public.matches set created_at = now() - interval '10 days' where verdict = 'skip'`); // older than 3 days
await q(`insert into public.prefilter_queue (user_id, job_id, score)
  select u.id, j.id, 5 from auth.users u cross join lateral (select id from public.jobs where id not in (select job_id from public.matches m where m.user_id = u.id) order by md5(id || u.id::text) limit 250) j`);
await q(`insert into public.run_logs (run_id, user_id, message, at) select r.id, r.user_id, m, r.created_at from public.runs r,
  unnest(array['5200 new jobs checked: 5100 filtered out by free rules, 50 sent to the AI.','AI is checking your matches (batch mode, usually under an hour)…','I found 4 good fits and 9 maybes today.']) m
  where r.created_at > now() - interval '14 days'`);
await q(`insert into public.usage_counters (user_id, day, candidates, ai_jobs, ai_input_tokens, ai_output_tokens)
  select u.id, (now() - make_interval(days => d))::date, 50, 50, 60000, 6000 from auth.users u, generate_series(0, $1 - 1) d`, [DAYS]);
const html = '<html><body>' + Array.from({ length: 60 }, (_, i) => `<div class="job"><h3>Marketing Coordinator ${i}</h3><p>${reasons}</p><a href="https://boards.greenhouse.io/acme/jobs/${i}">Open</a></div>`).join('') + '</body></html>';
await q(`insert into public.daily_summaries (user_id, day, counts, headline, report_html, emailed_at)
  select u.id, (now() - make_interval(days => d))::date, '{"fits":4,"maybes":9}', 'I found 4 good fits and 9 maybes today.', $2, now()
  from auth.users u, generate_series(0, $1 - 1) d`, [DAYS, html]);
await q(`insert into public.email_log (user_id, kind, to_email, subject, provider, provider_id, status, created_at)
  select u.id, 'digest', u.email, 'I found 4 good fits today', 'resend', md5(u.email || d), 'sent', now() - make_interval(days => d)
  from auth.users u, generate_series(0, $1 - 1) d`, [DAYS]);
await cleanupLogs(pg.pool); // what the daily clean-up leaves behind
await q('vacuum full');
await q('analyze');
const rows = (await q(`select c.relname t, pg_total_relation_size(c.oid) b, c.reltuples::bigint n from pg_class c join pg_namespace s on s.oid = c.relnamespace
  where s.nspname in ('public','auth') and c.relkind = 'r' order by 2 desc limit 14`)).rows;
const mb = (b: number) => (Number(b) / 1048576).toFixed(1);
console.table(rows.map((r) => ({ table: r.t, rows: Number(r.n), MB: mb(r.b) })));
const size = Number((await q('select pg_database_size(current_database()) b')).rows[0].b);
const emptyDb = 9; // MB of an empty PGlite database with the schema (system catalogs); measured separately
console.log(`users ${USERS}, jobs ${JOBS}, AI answers kept ${mcount} (${AI_PER_DAY}/user/day x ${DAYS} days)`);
console.log(`WHOLE DATABASE: ${mb(size)} MB (of which ~${emptyDb} MB is the empty schema); took ${((Date.now() - t0) / 1000).toFixed(0)} s`);
const bk = await exportBackup(pg.pool);
console.log(`weekly backup file: ${(bk.data.length / 1048576).toFixed(2)} MB gzipped (${Object.entries(bk.counts).map(([k, v]) => `${k} ${v}`).join(', ')}); 8 kept = ${(8 * bk.data.length / 1048576).toFixed(1)} MB of the 1 GB Storage`);
await pg.close();
