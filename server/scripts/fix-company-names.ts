// One-off backfill: old company-board jobs from Lever, Ashby and BambooHR (whose feeds carry no company name) were
// stored with the board slug as the company ("acme-corp" instead of "Acme Corp"). New fetches name them with the
// mappers' helpers in src/sources/companies.ts, but upsertJobs never rewrites an existing row, so old rows keep the slug.
// This gives them the same name a fresh fetch would: prettify(slug) for Lever/Ashby, bambooName(slug) for BambooHR
// (one public GET to {slug}.bamboohr.com/careers/company-info per board; falls back to prettify).
// Only rows whose company is exactly the slug inside their source_id are touched ("lever-acme-corp-<id>" with company
// "acme-corp"); Greenhouse/Recruitee/Teamtailor names come from the feed (often lowercase brands like "trivago") and
// are left alone. Each update re-checks the old value, so it is safe to re-run. The dedupe key ignores case and
// punctuation, so it does not change. Votes (match_feedback) copied from those jobs get the same name.
//   DATABASE_URL=... node scripts/fix-company-names.ts            dry run (default): counts + 20 samples, writes nothing
//   DATABASE_URL=... node scripts/fix-company-names.ts --apply    updates in batches of 500 rows
import { createPool } from '../src/db.ts';
import { bambooName, prettify } from '../../src/sources/companies.ts';

const apply = process.argv.includes('--apply');
const url = process.env.DATABASE_URL;
if (!url) { console.error('Set DATABASE_URL (the Supabase connection string).'); process.exit(2); }
const BATCH = 500;

// "<platform>-<slug>-<job id>" with company = slug (lowercase, no spaces), on the platforms that have no name in the feed.
const match = (t = '') => `${t}source = 'companies'
  and split_part(${t}source_id, '-', 1) in ('lever', 'ashby', 'bamboo')
  and ${t}company ~ '^[a-z0-9][a-z0-9._-]*$'
  and starts_with(${t}source_id, split_part(${t}source_id, '-', 1) || '-' || ${t}company || '-')`;

const pool = createPool(url, 1);
try {
  const groups = (await pool.query(
    `select split_part(source_id, '-', 1) platform, company, count(*)::int n
       from public.jobs where ${match()} group by 1, 2 order by 3 desc, 2`)).rows as Array<{ platform: string; company: string; n: number }>;
  const total = groups.reduce((s, r) => s + r.n, 0);
  console.log(`${apply ? 'APPLY' : 'DRY RUN'}: ${total} job rows (${groups.length} boards) with the board slug as company name`);
  const per = new Map<string, { n: number; boards: number }>();
  for (const g of groups) { const p = per.get(g.platform) ?? { n: 0, boards: 0 }; p.n += g.n; p.boards++; per.set(g.platform, p); }
  for (const [p, v] of per) console.log(`  ${p.padEnd(8)} ${String(v.n).padStart(6)} rows, ${v.boards} boards`);

  const fixes: Array<{ platform: string; company: string; n: number; name: string }> = [];
  for (const g of groups) {
    const name = g.platform === 'bamboo' ? await bambooName(g.company) : prettify(g.company);
    if (name && name !== g.company) fixes.push({ ...g, name });
  }
  console.log(`Would change: ${fixes.reduce((s, r) => s + r.n, 0)} rows, ${fixes.length} boards (the others come out the same, e.g. "1password").`);
  console.log('Samples (most rows first):');
  for (const r of fixes.slice(0, 20)) console.log(`  ${r.platform.padEnd(7)} ${JSON.stringify(r.company)} -> ${JSON.stringify(r.name)}  (${r.n} rows)`);
  const fb = await pool.query(
    `select count(*)::int n from public.match_feedback f join public.jobs j on j.id = f.job_id and f.company = j.company where ${match('j.')}`);
  console.log(`Votes (match_feedback) copied from those jobs: ${fb.rows[0].n}`);

  if (!apply) console.log('Nothing written. Run with --apply to update.');
  else {
    let jobs = 0, votes = 0;
    for (const f of fixes) {
      const prefix = `${f.platform}-${f.company}-`;
      for (;;) {
        const ids = (await pool.query(
          `select id from public.jobs where source = 'companies' and company = $1 and starts_with(source_id, $2) limit ${BATCH}`,
          [f.company, prefix])).rows.map((r) => r.id as string);
        if (!ids.length) break;
        const u = await pool.query('update public.jobs set company = $1 where id = any($2::text[]) and company = $3', [f.name, ids, f.company]);
        const v = await pool.query('update public.match_feedback set company = left($1, 200) where job_id = any($2::text[]) and company = $3', [f.name, ids, f.company]);
        jobs += u.rowCount ?? 0; votes += v.rowCount ?? 0;
        if (!u.rowCount) break; // nothing changed (renamed meanwhile): do not loop on the same ids
      }
      console.log(`  ${f.company} -> ${f.name}: ${jobs} jobs, ${votes} votes so far`);
    }
    console.log(`Done: ${jobs} jobs and ${votes} votes renamed.`);
  }
} finally { await pool.end(); }
