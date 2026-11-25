// Restores a weekly user-data backup (made by the worker, see src/backup.ts) into a database.
//   node scripts/restore-backup.ts list                         list backups in the Storage bucket
//   node scripts/restore-backup.ts <file.ndjson.gz> [--yes]     from a local file
//   node scripts/restore-backup.ts latest [--yes]               newest backup from the Storage bucket
//   node scripts/restore-backup.ts storage:<name> [--yes]       a named backup from the Storage bucket
// Needs DATABASE_URL (and SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY for Storage). Without --yes it only shows what
// is inside (dry run). Rows are inserted or overwritten by their primary key; nothing is deleted. Run
// `npm run migrate` first on a new database. Jobs come back with the next daily fetch (npm run fetch).
import fs from 'node:fs';
import path from 'node:path';
import { parseBackup, restoreBackup } from '../src/backup.ts';
import { createPool } from '../src/db.ts';
import { supabaseStorage } from '../src/storage.ts';

const args = process.argv.slice(2);
const what = args.find((a) => !a.startsWith('--'));
const yes = args.includes('--yes');
const envFile = path.join(import.meta.dirname, '..', '.env');
if (fs.existsSync(envFile)) for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
}
if (!what) { console.log('usage: node scripts/restore-backup.ts <list | latest | storage:<name> | file.ndjson.gz> [--yes]'); process.exit(2); }

const bucket = () => {
  const url = (process.env.SUPABASE_URL ?? '').replace(/\/$/, ''), key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
  if (!url || !key) throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to read backups from Storage.');
  return supabaseStorage(url, key, process.env.BACKUP_BUCKET || 'backups');
};

async function main() {
  if (what === 'list') {
    const all = (await bucket().list!('')).sort((a, b) => b.name.localeCompare(a.name));
    for (const o of all) console.log(`${o.name}  ${((o.size ?? 0) / 1024).toFixed(0)} KB`);
    console.log(`${all.length} backups, ${(all.reduce((s, o) => s + (o.size ?? 0), 0) / 1048576).toFixed(1)} MB in total`);
    return;
  }
  let data: Buffer;
  if (what === 'latest' || what.startsWith('storage:')) {
    const b = bucket();
    const name = what === 'latest' ? (await b.list!('')).map((o) => o.name).filter((x) => x.startsWith('backup-')).sort().pop() : what.slice(8);
    if (!name) throw new Error('No backups in the bucket.');
    const got = await b.get(name);
    if (!got) throw new Error(`Backup ${name} not found.`);
    data = got;
    console.log(`Backup ${name} (${(data.length / 1024).toFixed(0)} KB)`);
  } else {
    data = fs.readFileSync(what);
  }
  const { header, rows } = parseBackup(data);
  console.log(`Made at ${header.createdAt}. Rows: ${[...rows].map(([t, r]) => `${t} ${r.length}`).join(', ')}`);
  if (!yes) { console.log('Dry run. Add --yes to write these rows into DATABASE_URL.'); return; }
  if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL (the database to restore into).');
  const pool = createPool(process.env.DATABASE_URL, 1);
  try {
    const r = await restoreBackup(pool, data, console.log);
    const skipped = Object.entries(r.skipped).filter(([, v]) => v > 0);
    if (skipped.length) console.log(`Skipped (their job is not in the database): ${skipped.map(([k, v]) => `${k} ${v}`).join(', ')}`);
    console.log('Done. Users get a full job check on their next run.');
  } finally { await pool.end(); }
}

main().catch((e) => { console.error('Error:', e instanceof Error ? e.message : e); process.exit(1); });
