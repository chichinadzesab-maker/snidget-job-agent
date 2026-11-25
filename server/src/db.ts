import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';

// Postgres access (Supabase in production, PGlite in preview/tests). The worker connects with the
// database owner / service role, which bypasses RLS: every query here MUST filter by user_id itself.

export type Pool = pg.Pool;
export type Client = pg.PoolClient;
export type Q = Pick<pg.Pool, 'query'>; // a pool or a transaction client

// bigint (int8) ids fit easily in a JS number; dates stay 'YYYY-MM-DD' strings.
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1082, (v) => v);

export const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
export const MIGRATIONS_DIR = path.join(REPO_ROOT, 'supabase', 'migrations');

/** TLS for remote databases. Supabase: download the CA certificate (Database settings > SSL) and set
 *  DATABASE_CA_CERT to its PEM text or file path for full verification; without it the connection is still
 *  encrypted but the certificate is not checked. Local addresses (preview/tests) use no TLS. */
function sslFor(url: string): pg.PoolConfig['ssl'] {
  const host = new URL(url).hostname;
  if (['127.0.0.1', 'localhost', '::1'].includes(host) || process.env.DATABASE_SSL === 'off') return false;
  const ca = process.env.DATABASE_CA_CERT;
  if (ca) return { ca: ca.includes('BEGIN CERTIFICATE') ? ca : fs.readFileSync(ca, 'utf8'), rejectUnauthorized: true };
  return { rejectUnauthorized: false };
}

export function createPool(url: string, max = 5): Pool {
  const u = new URL(url);
  u.searchParams.delete('sslmode'); // TLS is set below (sslmode in the URL would override it)
  const pool = new pg.Pool({ connectionString: u.toString(), ssl: sslFor(url), max, idleTimeoutMillis: 30_000 });
  pool.on('error', (e) => console.error('[db] idle client error:', e.message));
  return pool;
}

/** Runs fn inside one transaction on one connection. Inside fn use ONLY `c` (never the pool), or PGlite deadlocks. */
export async function tx<T>(pool: Pool, fn: (c: Client) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('begin');
    const r = await fn(c);
    await c.query('commit');
    return r;
  } catch (e) {
    try { await c.query('rollback'); } catch { /* connection may be broken */ }
    throw e;
  } finally {
    c.release();
  }
}

/** Applies supabase/migrations/*.sql in name order, once each (tracked in app_private.migrations). */
export async function migrate(pool: Pool, log: (s: string) => void = () => {}, dir = MIGRATIONS_DIR): Promise<string[]> {
  await pool.query(`create schema if not exists app_private;
    create table if not exists app_private.migrations (name text primary key, applied_at timestamptz not null default now());
    revoke all on schema app_private from public;`);
  const done = new Set((await pool.query('select name from app_private.migrations')).rows.map((r) => r.name));
  const files = fs.readdirSync(dir).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
  const applied: string[] = [];
  for (const f of files) {
    if (done.has(f)) continue;
    const sql = fs.readFileSync(path.join(dir, f), 'utf8');
    await tx(pool, async (c) => {
      await c.query(sql);
      await c.query('insert into app_private.migrations (name) values ($1)', [f]);
    });
    log(`  migration applied: ${f}`);
    applied.push(f);
  }
  return applied;
}

/** Supabase has the auth/storage schemas and roles already. Preview and tests need a small stand-in. */
export async function applyLocalStub(pool: Pool) {
  const exists = (await pool.query(`select 1 from information_schema.tables where table_schema='auth' and table_name='users'`)).rowCount;
  if (exists) return;
  await pool.query(fs.readFileSync(path.join(import.meta.dirname, '..', 'sql', 'local_stub.sql'), 'utf8'));
}
