import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { applyLocalStub, createPool, migrate, type Pool } from './db.ts';

// PREVIEW / TESTS: Postgres in WebAssembly (PGlite) behind a real Postgres socket, so the
// production `pg` driver and SQL are used unchanged. PGlite runs one statement at a time; the
// socket server keeps each open transaction on its own connection.

export interface LocalPg { pool: Pool; url: string; close(): Promise<void> }

export async function startLocalPg(dataDir?: string, log: (s: string) => void = () => {}, migrationsDir?: string): Promise<LocalPg> {
  const db = dataDir ? await PGlite.create(dataDir) : await PGlite.create();
  const server = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1', maxConnections: 16 });
  await server.start();
  const port = (server as any).port as number;
  const url = `postgres://postgres:postgres@127.0.0.1:${port}/postgres`;
  const pool = createPool(url, 6);
  await applyLocalStub(pool);
  await migrate(pool, log, migrationsDir);
  return {
    pool,
    url,
    async close() {
      await pool.end().catch(() => {});
      await server.stop().catch(() => {});
      await db.close().catch(() => {});
    },
  };
}
