import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { backupName, maybeBackup, parseBackup, restoreBackup } from '../src/backup.ts';
import { loadRefreshToken, saveGmailConnection } from '../src/gmail-web.ts';
import { upsertJobs } from '../src/repo.ts';
import { fakeJobs, fillProfile, memStorage, newUser, startLocalPg, testConfig, type LocalPg } from './helpers.ts';

let src: LocalPg, dst: LocalPg;
/** Runs a script in a child process WITHOUT blocking this process (the test database lives in this process). */
function runScript(args: string[], env: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((res) => {
    const c = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ...args], { cwd: path.join(import.meta.dirname, '..'), env: { ...process.env, ...env } });
    let stdout = '', stderr = '';
    c.stdout.on('data', (b) => { stdout += b; });
    c.stderr.on('data', (b) => { stderr += b; });
    c.on('close', (status) => res({ status, stdout, stderr }));
  });
}
before(async () => { src = await startLocalPg(); dst = await startLocalPg(); });
after(async () => { await src.close(); await dst.close(); });

const USER_TABLES: Array<[string, string]> = [
  ['profiles', 'id'], ['user_settings', 'user_id'], ['subscriptions', 'user_id'], ['cv_files', 'user_id'],
  ['gmail_connections', 'user_id'], ['usage_counters', 'user_id'], ['matches', 'user_id'], ['applications', 'user_id'], ['marks', 'user_id'],
];
// columns that legitimately differ after a restore (set by triggers / cleared on purpose)
const SKIP_COLS = ['updated_at', 'prefilter_hash', 'prefilter_seen_at', 'run_id'];
async function dump(pg: LocalPg, uid: string) {
  const out: Record<string, unknown[]> = {};
  for (const [t, col] of USER_TABLES) {
    const rows = (await pg.pool.query(`select to_jsonb(x) r from public.${t} x where ${col} = $1 order by 1::text`, [uid])).rows.map((r) => {
      const o = { ...r.r };
      for (const k of SKIP_COLS) delete o[k];
      return JSON.stringify(o);
    });
    out[t] = rows.sort();
  }
  return out;
}

test('weekly backup -> restore into an empty database: user data identical, Gmail token still encrypted and readable, old backups pruned', async () => {
  const cfg = testConfig();
  const a = await newUser(src, 'alice@example.com', 'Alice');
  const b = await newUser(src, 'bob@example.com', 'Bob');
  await fillProfile(src, a, ['data analyst'], ['sql', 'python']);
  await fillProfile(src, b, ['designer'], ['figma']);
  await src.pool.query(`update public.user_settings set min_score = 72, timezone = 'America/New_York' where user_id = $1`, [a]);
  await src.pool.query(`update public.subscriptions set plan_id = 'basic', provider = 'paddle', provider_subscription_id = 'sub_1', current_period_end = now() + interval '20 days' where user_id = $1`, [a]);
  await upsertJobs(src.pool, fakeJobs(6, 'bk'));
  const run = (await src.pool.query(`insert into public.runs (user_id, status) values ($1, 'done') returning id`, [a])).rows[0].id;
  await src.pool.query(`insert into public.matches (user_id, job_id, verdict, score, reasons, run_id) values
    ($1,'bk:0','apply',88,'great fit',$2), ($1,'bk:1','maybe',61,'close',$2), ($1,'bk:2','skip',10,null,$2)`, [a, run]);
  await src.pool.query(`insert into public.applications (user_id, job_id, channel, status, target, run_id) values ($1,'bk:0','public_form','listed','https://x',$2)`, [a, run]);
  await src.pool.query(`insert into public.marks (user_id, job_id, mark) values ($1,'bk:3','applied'), ($2,'bk:4','hidden')`, [a, b]);
  await src.pool.query(`insert into public.cv_files (user_id, storage_path, file_name, size_bytes) values ($1, $2, 'cv.pdf', 1234)`, [a, `${a}/cv.pdf`]);
  await src.pool.query(`select public.add_usage($1, 10, 10, 0, 0, 5000, 500)`, [a]);
  await saveGmailConnection(src.pool, cfg, a, 'alice@gmail.com', '1//refresh-secret');

  const storage = memStorage();
  for (let i = 1; i <= 9; i++) await storage.put(`backup-2026-01-0${i}T00-00.ndjson.gz`, Buffer.from('old'), 'application/gzip');
  const r = await maybeBackup(src.pool, cfg, storage, () => {});
  assert.ok(r);
  assert.equal(r!.kept, 8, 'keeps the newest 8');
  assert.ok(storage.files.has(r!.name));
  assert.ok(!storage.files.has('backup-2026-01-01T00-00.ndjson.gz') && !storage.files.has('backup-2026-01-02T00-00.ndjson.gz'), 'oldest removed');
  assert.equal(await maybeBackup(src.pool, cfg, storage, () => {}), null, 'not again within the week');

  const data = storage.files.get(r!.name)!;
  const { rows } = parseBackup(data);
  assert.deepEqual(rows.get('jobs')!.map((j) => j.id).sort(), ['bk:0', 'bk:1', 'bk:3', 'bk:4'], 'only jobs users track; other jobs are refetched');
  assert.ok(!data.toString('latin1').includes('refresh-secret'));
  const gm = rows.get('gmail_connections')![0];
  assert.ok(!JSON.stringify(gm).includes('refresh-secret'), 'token stays encrypted in the backup');

  const res = await restoreBackup(dst.pool, data);
  assert.equal(res.skipped.matches, 1, 'the "skip" answer for an untracked job is skipped');
  for (const uid of [a, b]) {
    const before = await dump(src, uid), afterR = await dump(dst, uid);
    for (const [t] of USER_TABLES) {
      if (t === 'matches') { assert.equal(afterR[t].length, before[t].length - (uid === a ? 1 : 0)); continue; }
      assert.deepEqual(afterR[t], before[t], `${t} for ${uid === a ? 'alice' : 'bob'}`);
    }
  }
  assert.deepEqual(await loadRefreshToken(dst.pool, cfg, a), { email: 'alice@gmail.com', token: '1//refresh-secret' });
  assert.equal((await dst.pool.query(`select count(*)::int n from auth.users`)).rows[0].n, 2);
  // restoring twice changes nothing
  const once = await dump(dst, a);
  await restoreBackup(dst.pool, data);
  assert.deepEqual(await dump(dst, a), once);
  assert.equal((await dst.pool.query(`select count(*)::int n from public.marks`)).rows[0].n, 2);

  // the restore script: dry run on a file prints the contents and writes nothing
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bk-')), backupName());
  fs.writeFileSync(tmp, data);
  const p = await runScript(['scripts/restore-backup.ts', tmp], { DATABASE_URL: '' });
  assert.equal(p.status, 0, p.stderr);
  assert.match(p.stdout, /profiles 2/);
  assert.match(p.stdout, /Dry run/);
  // and with --yes into the second database
  const p2 = await runScript(['scripts/restore-backup.ts', tmp, '--yes'], { DATABASE_URL: dst.url });
  assert.equal(p2.status, 0, p2.stderr);
  assert.match(p2.stdout, /Restored backup/);
  fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
});
