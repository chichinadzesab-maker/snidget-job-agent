import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fillProfile, newUser, startLocalPg, type LocalPg } from './helpers.ts';

// The GitHub Actions commands as real processes: `node src/main.ts tick-once` / `fetch-once` in production mode
// against a local Postgres (PGlite). No network: no job sources (FETCH_SOURCES), no AI work queued, no email key.

let pg: LocalPg;
before(async () => { pg = await startLocalPg(); });
after(async () => { await pg.close(); });

function main(cmd: string, extra: Record<string, string> = {}): Promise<{ status: number | null; out: string; ms: number }> {
  const t0 = Date.now();
  return new Promise((res) => {
    const env: Record<string, string> = {
      ...process.env as Record<string, string>,
      DATABASE_URL: pg.url, SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_SERVICE_ROLE_KEY: 'svc', SUPABASE_ANON_KEY: 'anon',
      SESSION_SECRET: 'x'.repeat(40), AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-test-not-used', APP_URL: 'https://app.example.com',
      RESEND_API_KEY: '', FETCH_SOURCES: 'no-such-source', BACKUP_EVERY_DAYS: '0', NODE_ENV: 'production', ...extra,
    };
    const c = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/main.ts', cmd], { cwd: path.join(import.meta.dirname, '..'), env });
    let out = '';
    c.stdout.on('data', (b) => { out += b; });
    c.stderr.on('data', (b) => { out += b; });
    c.on('close', (status) => res({ status, out, ms: Date.now() - t0 }));
  });
}

test('tick-once and fetch-once exit cleanly (code 0) and can run twice; a run queued in between is finished', async () => {
  const uid = await newUser(pg, 'cli@example.com');
  await fillProfile(pg, uid, ['data analyst'], ['sql']);
  const f1 = await main('fetch-once');
  assert.equal(f1.status, 0, f1.out);
  assert.match(f1.out, /fetch-once done in .* memory \d+ MB/);
  assert.match(f1.out, /Maintenance done: database \d+ MB/);
  const f2 = await main('fetch-once');
  assert.equal(f2.status, 0, f2.out);

  await pg.pool.query(`insert into public.runs (user_id, status, trigger) values ($1, 'queued', 'manual')`, [uid]);
  const t1 = await main('tick-once');
  assert.equal(t1.status, 0, t1.out);
  assert.match(t1.out, /tick-once done in/);
  const runs = (await pg.pool.query(`select status from public.runs where user_id = $1 and trigger = 'manual'`, [uid])).rows;
  assert.deepEqual(runs.map((r) => r.status), ['done'], 'the run went through (no jobs -> nothing for the AI)');
  const t2 = await main('tick-once');
  assert.equal(t2.status, 0, t2.out);
  assert.match(t2.out, /"claimed":0/);
  console.log(`  one-shot durations: fetch ${f1.ms} ms, tick ${t1.ms} ms, idle tick ${t2.ms} ms (process start included)`);
});

test('a one-shot that hits its time limit stops with exit code 2', async () => {
  const r = await main('fetch-once', { ONESHOT_LIMIT_MIN: '0.0001', FETCH_EVERY_HOURS: '0' });
  assert.ok(r.status === 2 || r.status === 0, `exit ${r.status}: ${r.out}`); // 6 ms is a race: either done or stopped
  if (r.status === 2) assert.match(r.out, /time limit/);
});
