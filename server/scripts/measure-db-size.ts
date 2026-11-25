// Measures how much database space the shared jobs table (and per-user rows) really take, using real jobs
// copied READ ONLY from a local app database (data/job-agent.db or a copy). Nothing is written to that file.
//   node scripts/measure-db-size.ts <sqlite file> <empty scratch dir> [migrations dir]
// Prints rows and MB per table (heap + TOAST + indexes) and bytes per row, after VACUUM.
import fs from 'node:fs';
import path from 'node:path';
import { rowToJob } from '../../src/db.ts';
import { prefilter } from '../../src/pipeline/prefilter.ts';
import type { Profile } from '../../src/types.ts';
import { defaultSettings } from '../src/fetch.ts';
import { startLocalPg } from '../src/pglite.ts';
import { upsertJobs } from '../src/repo.ts';

const [file, dir, migDir] = process.argv.slice(2);
if (!file || !dir) { console.error('usage: node scripts/measure-db-size.ts <sqlite file> <empty dir> [migrations dir]'); process.exit(2); }
fs.mkdirSync(dir, { recursive: true });
const t0 = Date.now();
const pg = await startLocalPg(path.join(dir, 'pg'), () => {}, migDir);
const { DatabaseSync } = await import('node:sqlite');
const db = new DatabaseSync(file, { readOnly: true });
const rows = db.prepare('select * from jobs').all();
db.close();
const jobs = rows.map(rowToJob).map((j) => ({ ...j, workMode: j.workMode ?? 'unknown' }));
for (let i = 0; i < jobs.length; i += 5000) await upsertJobs(pg.pool, jobs.slice(i, i + 5000));

// One made-up user: what the per-user rows cost (filtered rows in "matches" before 0005, the small queue after).
const uid = (await pg.pool.query(`insert into auth.users (email) values ('measure@example.com') returning id`)).rows[0].id;
const profile: Profile = {
  id: 'm', name: 'M', email: '', location: { country: 'United States', utcOffset: -5 }, cvFile: '', summary: '', education: '', experience: [],
  skills: ['sql', 'excel', 'tableau', 'python'], languages: ['English'], targetRoles: ['data analyst', 'business analyst'],
  searchTerms: ['data analyst', 'analytics'], preferences: { workModes: ['remote', 'hybrid', 'onsite'], countries: [], employmentTypes: [], notes: '', avoidInTitle: [] },
  application: { subjectTemplate: '', bodyTemplate: '' },
};
const s = defaultSettings();
const r = prefilter(jobs, profile, { ...s, limits: { ...s.limits, maxCandidatesPerRun: 1e9, maxPerCompany: 1e9 } });
const hasFilteredRows = (await pg.pool.query(`select 1 from information_schema.tables where table_name = 'prefilter_queue'`)).rowCount === 0;
if (hasFilteredRows) {
  // old behaviour: one 'filtered' row per job per user
  const run = (await pg.pool.query(`insert into public.runs (user_id) values ($1) returning id`, [uid])).rows[0].id;
  const { saveFiltered } = await import('../src/repo.ts') as any;
  if (saveFiltered) await saveFiltered(pg.pool, uid, run, r.rejected);
} else {
  const top = r.top.sort((a, b) => b.score - a.score).slice(0, 2000);
  await pg.pool.query(`insert into public.prefilter_queue (user_id, job_id, score) select $1, x.id, x.s from jsonb_to_recordset($2::jsonb) x(id text, s real)`,
    [uid, JSON.stringify(top.map((c) => ({ id: c.job.id, s: c.score })))]);
}
await pg.pool.query('vacuum analyze');
const mb = (b: number) => (b / 1048576).toFixed(1);
const out: any[] = [];
for (const t of ['jobs', 'matches', 'prefilter_queue']) {
  const q = await pg.pool.query(`select c.oid, (select count(*) from public.${t})::int n, pg_relation_size(c.oid) heap,
      coalesce(pg_total_relation_size(nullif(c.reltoastrelid, 0)), 0) toast, pg_indexes_size(c.oid) idx, pg_total_relation_size(c.oid) total
    from pg_class c where c.oid = to_regclass('public.${t}')`).catch(() => null);
  const x = q?.rows[0];
  if (!x) continue;
  out.push({ table: t, rows: x.n, heapMB: mb(x.heap), toastMB: mb(x.toast), indexMB: mb(x.idx), totalMB: mb(x.total), bytesPerRow: x.n ? Math.round(x.total / x.n) : 0 });
}
const desc = (await pg.pool.query(`select avg(length(description))::int avg, max(length(description)) max from public.jobs`)).rows[0];
const dbSize = (await pg.pool.query(`select pg_database_size(current_database()) b`)).rows[0].b;
console.table(out);
console.log(`description chars avg ${desc.avg}, max ${desc.max}; prefilter for one user: ${r.rejected.length} dropped, ${r.top.length} candidates`);
console.log(`whole database ${mb(Number(dbSize))} MB; took ${((Date.now() - t0) / 1000).toFixed(0)} s`);
await pg.close();
