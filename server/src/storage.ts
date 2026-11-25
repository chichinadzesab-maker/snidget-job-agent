import fs from 'node:fs';
import path from 'node:path';
import type { Pool } from './db.ts';

// CV files (private bucket "cvs", path "<user_id>/<file>.pdf") and admin auth actions.
// Production: Supabase Storage + Auth admin REST APIs with the service-role key.
// Preview/tests: a local folder and the stub auth.users table.

export interface Storage {
  put(objectPath: string, data: Buffer, contentType: string): Promise<void>;
  get(objectPath: string): Promise<Buffer | null>;
  removePrefix(prefix: string): Promise<number>;
  /** Objects directly under prefix (used for backups). */
  list?(prefix: string): Promise<Array<{ name: string; size?: number }>>;
  remove?(paths: string[]): Promise<void>;
}
export interface AuthAdmin {
  deleteUser(uid: string): Promise<void>;
  /** Login id for this email; creates the login if it does not exist (server-sent magic links). */
  ensureUser(email: string): Promise<string>;
}

export function supabaseStorage(url: string, serviceKey: string, bucket = 'cvs', fetchImpl: typeof fetch = fetch): Storage {
  const h = { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey };
  const enc = (p: string) => p.split('/').map(encodeURIComponent).join('/');
  return {
    async put(p, data, contentType) {
      const res = await fetchImpl(`${url}/storage/v1/object/${bucket}/${enc(p)}`, {
        method: 'POST', headers: { ...h, 'Content-Type': contentType, 'x-upsert': 'true' }, body: new Uint8Array(data),
      });
      if (!res.ok) throw new Error(`Storage upload failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    },
    async get(p) {
      const res = await fetchImpl(`${url}/storage/v1/object/${bucket}/${enc(p)}`, { headers: h });
      if (res.status === 404 || res.status === 400) return null;
      if (!res.ok) throw new Error(`Storage download failed: HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    },
    async removePrefix(prefix) {
      const list = await fetchImpl(`${url}/storage/v1/object/list/${bucket}`, {
        method: 'POST', headers: { ...h, 'Content-Type': 'application/json' }, body: JSON.stringify({ prefix, limit: 1000 }),
      });
      if (!list.ok) throw new Error(`Storage list failed: HTTP ${list.status}`);
      const names = ((await list.json()) as any[]).map((o) => `${prefix.replace(/\/$/, '')}/${o.name}`);
      if (!names.length) return 0;
      const del = await fetchImpl(`${url}/storage/v1/object/${bucket}`, {
        method: 'DELETE', headers: { ...h, 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: names }),
      });
      if (!del.ok) throw new Error(`Storage delete failed: HTTP ${del.status}`);
      return names.length;
    },
    async list(prefix) {
      const res = await fetchImpl(`${url}/storage/v1/object/list/${bucket}`, {
        method: 'POST', headers: { ...h, 'Content-Type': 'application/json' }, body: JSON.stringify({ prefix, limit: 1000, sortBy: { column: 'name', order: 'desc' } }),
      });
      if (!res.ok) throw new Error(`Storage list failed: HTTP ${res.status}`);
      return ((await res.json()) as any[]).filter((o) => o.id).map((o) => ({ name: (prefix ? prefix.replace(/\/$/, '') + '/' : '') + o.name, size: o.metadata?.size }));
    },
    async remove(paths) {
      if (!paths.length) return;
      const res = await fetchImpl(`${url}/storage/v1/object/${bucket}`, {
        method: 'DELETE', headers: { ...h, 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: paths }),
      });
      if (!res.ok) throw new Error(`Storage delete failed: HTTP ${res.status}`);
    },
  };
}

export function supabaseAuthAdmin(url: string, serviceKey: string, fetchImpl: typeof fetch = fetch): AuthAdmin {
  return {
    async deleteUser(uid) {
      const res = await fetchImpl(`${url}/auth/v1/admin/users/${encodeURIComponent(uid)}`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey },
      });
      if (!res.ok && res.status !== 404) throw new Error(`Could not delete login: HTTP ${res.status}`);
    },
    async ensureUser(email) {
      // generate_link (magiclink) returns the user and creates it when it is new; Supabase does NOT email anything here.
      const res = await fetchImpl(`${url}/auth/v1/admin/generate_link`, {
        method: 'POST', headers: { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'magiclink', email }),
      });
      const body = await res.json().catch(() => ({})) as any;
      const id = body?.user?.id ?? body?.id;
      if (!res.ok || !id) throw new Error(`Could not create the login: HTTP ${res.status}`);
      return String(id);
    },
  };
}

export function localStorage(dir: string): Storage {
  const safe = (p: string) => {
    const full = path.resolve(dir, p);
    if (!full.startsWith(path.resolve(dir) + path.sep)) throw new Error('bad path');
    return full;
  };
  return {
    async put(p, data) { fs.mkdirSync(path.dirname(safe(p)), { recursive: true }); fs.writeFileSync(safe(p), data); },
    async get(p) { const f = safe(p); return fs.existsSync(f) ? fs.readFileSync(f) : null; },
    async removePrefix(prefix) {
      const d = safe(prefix.replace(/\/$/, ''));
      if (!fs.existsSync(d)) return 0;
      const n = fs.readdirSync(d).length;
      fs.rmSync(d, { recursive: true, force: true });
      return n;
    },
    async list(prefix) {
      const d = prefix ? safe(prefix.replace(/\/$/, '')) : path.resolve(dir);
      if (!fs.existsSync(d)) return [];
      return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isFile())
        .map((e) => ({ name: (prefix ? prefix.replace(/\/$/, '') + '/' : '') + e.name, size: fs.statSync(path.join(d, e.name)).size }));
    },
    async remove(paths) { for (const p of paths) fs.rmSync(safe(p), { force: true }); },
  };
}

export function localAuthAdmin(pool: Pool): AuthAdmin {
  return {
    async deleteUser(uid) { await pool.query('delete from auth.users where id = $1', [uid]); },
    async ensureUser(email) {
      const found = (await pool.query('select id from auth.users where lower(email) = lower($1)', [email])).rows[0]?.id;
      if (found) return found;
      return (await pool.query(`insert into auth.users (email, raw_user_meta_data) values ($1, '{}') returning id`, [email])).rows[0].id;
    },
  };
}
