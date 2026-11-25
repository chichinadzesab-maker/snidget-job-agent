import zlib from 'node:zlib';
import type { Config } from './config.ts';
import { tx, type Pool } from './db.ts';
import { hoursSinceState, setState } from './maintenance.ts';
import type { Storage } from './storage.ts';

// Weekly backup of USER data (Supabase Free has no automatic backups). Format: gzipped NDJSON, one line per row:
//   {"backup":1,"createdAt":"...","tables":[...]}            first line (header)
//   {"t":"profiles","r":{...row as JSON...}}                 every following line
// Shared jobs are NOT backed up (the next fetch brings them back), EXCEPT the few jobs a user applied to, marked
// or got as a good fit / maybe: without them those rows could not be restored (they point at the job).
// Gmail tokens stay encrypted (the key lives only in the worker's secrets). CV PDFs are already in Storage ("cvs").

export const BACKUP_TABLES: Array<{ t: string; select: string; pk: string[] }> = [
  { t: 'auth_users', select: `select jsonb_build_object('id', u.id, 'email', u.email) r from auth.users u order by u.id`, pk: ['id'] },
  { t: 'jobs', select: `select to_jsonb(j) r from public.jobs j where exists (select 1 from public.applications a where a.job_id = j.id)
       or exists (select 1 from public.marks k where k.job_id = j.id)
       or exists (select 1 from public.matches m where m.job_id = j.id and m.verdict in ('apply','maybe')) order by j.id`, pk: ['id'] },
  { t: 'profiles', select: 'select to_jsonb(x) r from public.profiles x order by x.id', pk: ['id'] },
  { t: 'user_settings', select: `select to_jsonb(x) - 'prefilter_hash' - 'prefilter_seen_at' r from public.user_settings x order by x.user_id`, pk: ['user_id'] },
  { t: 'subscriptions', select: 'select to_jsonb(x) r from public.subscriptions x order by x.user_id', pk: ['user_id'] },
  { t: 'cv_files', select: 'select to_jsonb(x) r from public.cv_files x order by x.id', pk: ['id'] },
  { t: 'gmail_connections', select: 'select to_jsonb(x) r from public.gmail_connections x order by x.user_id', pk: ['user_id'] },
  { t: 'usage_counters', select: 'select to_jsonb(x) r from public.usage_counters x order by x.user_id, x.day', pk: ['user_id', 'day'] },
  { t: 'matches', select: `select to_jsonb(x) - 'run_id' r from public.matches x where x.verdict <> 'filtered' order by x.user_id, x.job_id`, pk: ['user_id', 'job_id'] },
  { t: 'applications', select: `select to_jsonb(x) - 'run_id' r from public.applications x order by x.user_id, x.job_id`, pk: ['user_id', 'job_id'] },
  { t: 'marks', select: 'select to_jsonb(x) r from public.marks x order by x.user_id, x.job_id', pk: ['user_id', 'job_id'] },
];

/** Streams every backup table through a cursor (low memory) into one gzipped buffer. */
export async function exportBackup(pool: Pool): Promise<{ data: Buffer; counts: Record<string, number> }> {
  const gz = zlib.createGzip({ level: 9 });
  const chunks: Buffer[] = [];
  gz.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<void>((res, rej) => { gz.on('end', () => res()); gz.on('error', rej); });
  const write = (s: string) => new Promise<void>((res) => { if (gz.write(s + '\n')) res(); else gz.once('drain', () => res()); });
  const counts: Record<string, number> = {};
  await write(JSON.stringify({ backup: 1, createdAt: new Date().toISOString(), tables: BACKUP_TABLES.map((x) => x.t) }));
  await tx(pool, async (c) => {
    await c.query('set transaction isolation level repeatable read'); // one consistent picture of all tables
    for (const { t, select } of BACKUP_TABLES) {
      counts[t] = 0;
      await c.query(`declare bk_${t} no scroll cursor for ${select}`);
      for (;;) {
        const r = await c.query(`fetch 2000 from bk_${t}`);
        for (const row of r.rows) await write(JSON.stringify({ t, r: row.r }));
        counts[t] += r.rows.length;
        if (r.rows.length < 2000) break;
      }
      await c.query(`close bk_${t}`);
    }
  });
  gz.end();
  await done;
  return { data: Buffer.concat(chunks), counts };
}

/** Reads a backup made by exportBackup. */
export function parseBackup(data: Buffer): { header: any; rows: Map<string, any[]> } {
  const lines = zlib.gunzipSync(data).toString('utf8').split('\n').filter(Boolean);
  const header = JSON.parse(lines[0]);
  if (header.backup !== 1) throw new Error('Not a Snidget backup file (version 1).');
  const rows = new Map<string, any[]>();
  for (let i = 1; i < lines.length; i++) {
    const { t, r } = JSON.parse(lines[i]);
    if (!rows.has(t)) rows.set(t, []);
    rows.get(t)!.push(r);
  }
  return { header, rows };
}

/** Writes a backup into the database (insert or overwrite by primary key; nothing is deleted). One transaction.
 *  Rows that point at a job that does not exist (e.g. an old "skip" answer) are skipped and counted. */
export async function restoreBackup(pool: Pool, data: Buffer, log: (s: string) => void = () => {}): Promise<{ restored: Record<string, number>; skipped: Record<string, number> }> {
  const { header, rows } = parseBackup(data);
  const restored: Record<string, number> = {}, skipped: Record<string, number> = {};
  await tx(pool, async (c) => {
    for (const { t, pk } of BACKUP_TABLES) {
      const list = rows.get(t) ?? [];
      restored[t] = 0; skipped[t] = 0;
      if (!list.length) continue;
      for (let i = 0; i < list.length; i += 1000) {
        const part = list.slice(i, i + 1000);
        let r;
        if (t === 'auth_users') {
          // Supabase: the database owner may insert logins directly; the new-user trigger creates default rows,
          // which the profile/settings/subscription rows below then overwrite.
          r = await c.query(`insert into auth.users (id, email) select x.id, x.email from jsonb_to_recordset($1::jsonb) as x(id uuid, email text)
                             on conflict (id) do nothing`, [JSON.stringify(part)]);
          restored[t] += part.length; // existing logins count as restored
          continue;
        }
        const cols = Object.keys(part[0]).filter((k) => /^[a-z_]+$/.test(k));
        const set = cols.filter((k) => !pk.includes(k)).map((k) => `${k} = excluded.${k}`).join(', ');
        const needsJob = ['matches', 'applications', 'marks'].includes(t);
        r = await c.query(
          `insert into public.${t} (${cols.join(', ')})
           select ${cols.map((k) => 'x.' + k).join(', ')} from jsonb_populate_recordset(null::public.${t}, $1::jsonb) x
           ${needsJob ? 'where exists (select 1 from public.jobs j where j.id = x.job_id)' : ''}
           on conflict (${pk.join(', ')}) do ${set ? 'update set ' + set : 'nothing'}`,
          [JSON.stringify(part)]);
        restored[t] += r.rowCount ?? 0;
        skipped[t] += part.length - (r.rowCount ?? 0);
      }
    }
    await c.query('update public.user_settings set prefilter_hash = null, prefilter_seen_at = null'); // full check on the next run
  });
  log(`Restored backup from ${header.createdAt}: ${Object.entries(restored).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  return { restored, skipped };
}

export const backupName = (d = new Date()) => `backup-${d.toISOString().slice(0, 16).replace(/:/g, '-')}.ndjson.gz`;

/** Weekly (cfg.backup.everyDays): export, upload to the private bucket, keep the newest cfg.backup.keep files. */
export async function maybeBackup(pool: Pool, cfg: Config, storage: Storage | undefined, log: (s: string) => void = () => {}, force = false) {
  if (!storage?.list || !storage.remove || cfg.backup.everyDays <= 0) return null;
  if (!force && await hoursSinceState(pool, 'backup') < cfg.backup.everyDays * 24 - 2) return null;
  const t0 = Date.now();
  const { data, counts } = await exportBackup(pool);
  const name = backupName();
  await storage.put(name, data, 'application/gzip');
  const all = (await storage.list('')).filter((o) => /^backup-.*\.ndjson\.gz$/.test(o.name)).sort((a, b) => b.name.localeCompare(a.name));
  const old = all.slice(cfg.backup.keep).map((o) => o.name);
  if (old.length) await storage.remove(old);
  const kept = all.slice(0, cfg.backup.keep);
  const out = { name, bytes: data.length, counts, kept: kept.length, keptBytes: kept.reduce((s, o) => s + (o.size ?? 0), 0), ms: Date.now() - t0 };
  await setState(pool, 'backup', out);
  log(`  Backup ${name}: ${(data.length / 1024).toFixed(0)} KB (${Object.values(counts).reduce((a, b) => a + b, 0)} rows), ${kept.length} backups kept`);
  return out;
}
