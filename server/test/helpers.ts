import http from 'node:http';
import type { Source } from '../../src/sources/common.ts';
import { makeJob } from '../../src/sources/common.ts';
import type { Job } from '../../src/types.ts';
import type { AiBackend, BatchLine } from '../src/ai.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { createApp, type AppDeps } from '../src/http.ts';
import { mockLlm, mockMatch } from '../src/mock-ai.ts';
import { startLocalPg, type LocalPg } from '../src/pglite.ts';
import { localAuthAdmin, type Storage } from '../src/storage.ts';

export { startLocalPg, type LocalPg };

export const TEST_JWT_SECRET = 'test-jwt-secret-0123456789abcdef0123456789';
export const TEST_WEBHOOK_SECRET = 'pdl_ntfset_test_secret';

export function testConfig(over: Partial<Config> = {}): Config {
  const cfg = loadConfig({
    SESSION_SECRET: 'test-session-secret-0123456789abcdef0123',
    SUPABASE_JWT_SECRET: TEST_JWT_SECRET, SUPABASE_JWT_MODE: 'auto', SUPABASE_JWT_ISSUER: '',
    PADDLE_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET, PADDLE_PRICE_IDS_BASIC: 'pri_basic_m,pri_basic_y', PADDLE_PRICE_IDS_PRO: 'pri_pro_m',
    PADDLE_CLIENT_TOKEN: 'test_abc', GMAIL_TOKEN_KEY: Buffer.alloc(32, 7).toString('base64'),
    AI_CHUNK_SIZE: '5', WORKER_CLAIM_LIMIT: '10',
  }, 'test');
  return { ...cfg, ...over };
}

export async function newUser(pg: LocalPg, email: string, name = ''): Promise<string> {
  const r = await pg.pool.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, JSON.stringify({ full_name: name })]);
  return r.rows[0].id;
}

/** Puts a user on a plan ('free' | 'basic' = Pro | 'pro' = Max), as an active subscription. */
export async function setPlan(pg: LocalPg, uid: string, planId: 'free' | 'basic' | 'pro') {
  await pg.pool.query(`update public.subscriptions set plan_id = $2, status = 'active' where user_id = $1`, [uid, planId]);
}

/** Fills a profile so the prefilter finds candidates. */
export async function fillProfile(pg: LocalPg, uid: string, roles: string[], skills: string[]) {
  await pg.pool.query(`update public.profiles set name = 'Test', country = 'United States', target_roles = $2, search_terms = $2,
                       skills = $3, work_modes = '{remote,hybrid,onsite}', onboarding_done = true where id = $1`, [uid, roles, skills]);
}

const TITLES = ['Data Analyst', 'Python Developer', 'Marketing Manager', 'Graphic Designer', 'Customer Support Agent',
  'Sales Representative', 'Backend Engineer', 'Content Writer', 'Product Designer', 'Accountant'];

export function fakeJobs(n: number, source = 'fake'): Job[] {
  return Array.from({ length: n }, (_, i) => makeJob({
    source, sourceId: String(i), workMode: 'remote', url: `https://boards.greenhouse.io/acme${i}/jobs/${i}`,
    applyUrl: `https://boards.greenhouse.io/acme${i}/jobs/${i}`,
    title: `${TITLES[i % TITLES.length]} ${i}`, company: `Company ${source} ${i}`, locationText: 'Remote',
    descriptionText: `We need a ${TITLES[i % TITLES.length].toLowerCase()} with python, sql, figma, marketing or support skills.`,
    postedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
  }));
}

export function fakeSource(jobs: Job[], name = 'fake'): Source {
  return { name, label: 'Fake board', homepage: 'https://example.com', commercialUse: 'allowed-with-credit', fetch: async () => jobs };
}

/** In-memory Anthropic Message Batches: batches stay in_progress until end() is called. */
export function mockBatchBackend(opts: { failIds?: Set<string> } = {}) {
  const batches = new Map<string, { requests: Array<{ custom_id: string; params: any }>; ended: boolean; created_at: string }>();
  const calls = { create: 0, single: 0, retrieve: 0, submittedIds: [] as string[] };
  let createShouldThrow: any = null;
  const backend: AiBackend = {
    kind: 'batch',
    model: 'claude-haiku-5-5',
    async createBatch(requests) {
      calls.create++;
      const id = `msgbatch_${String(batches.size + 1).padStart(4, '0')}`;
      batches.set(id, { requests, ended: false, created_at: new Date().toISOString() });
      calls.submittedIds.push(...requests.map((r) => r.custom_id));
      if (createShouldThrow) { const e = createShouldThrow; createShouldThrow = null; throw e; } // batch created, answer lost
      return { id };
    },
    async retrieveBatch(id) { calls.retrieve++; return { id, processing_status: batches.get(id)?.ended ? 'ended' : 'in_progress' }; },
    async batchResults(id) {
      const b = batches.get(id)!;
      async function* gen(): AsyncGenerator<BatchLine> {
        for (const r of b.requests) {
          if (opts.failIds?.has(r.custom_id)) { yield { custom_id: r.custom_id, result: { type: 'errored', error: { error: { message: 'overloaded' } } } }; continue; }
          const value = mockMatch(r.params.system[0].text, r.params.messages[0].content);
          yield { custom_id: r.custom_id, result: { type: 'succeeded', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(value) }], usage: { input_tokens: 1000, output_tokens: 100 } } } };
        }
      }
      return gen();
    },
    async listBatches() {
      return [...batches.entries()].reverse().map(([id, b]) => ({ id, created_at: b.created_at, request_counts: { processing: b.ended ? 0 : b.requests.length, succeeded: b.ended ? b.requests.length : 0 } }));
    },
    async single(system, prompt) { calls.single++; return { value: mockMatch(system, prompt), inTok: 500, outTok: 50 }; },
  };
  return {
    backend, calls, batches,
    endAll() { for (const b of batches.values()) b.ended = true; },
    throwOnNextCreate(e: any) { createShouldThrow = e; },
  };
}

export function memStorage(): Storage & { files: Map<string, Buffer> } {
  const files = new Map<string, Buffer>();
  return {
    files,
    async put(p, data) { files.set(p, data); },
    async get(p) { return files.get(p) ?? null; },
    async removePrefix(prefix) { let n = 0; for (const k of [...files.keys()]) if (k.startsWith(prefix)) { files.delete(k); n++; } return n; },
    async list(prefix) { return [...files.entries()].filter(([k]) => k.startsWith(prefix)).map(([name, b]) => ({ name, size: b.length })); },
    async remove(paths) { for (const p of paths) files.delete(p); },
  };
}

/** Starts the HTTP app on a random port. */
export async function startApi(pg: LocalPg, cfg: Config, extra: Partial<AppDeps> = {}) {
  const deps: AppDeps = { pool: pg.pool, cfg, storage: memStorage(), authAdmin: localAuthAdmin(pg.pool), llm: () => mockLlm(), ...extra };
  const server = http.createServer(createApp(deps));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as any).port;
  cfg.port = port;
  const base = `http://127.0.0.1:${port}`;
  return {
    base, deps,
    close: () => new Promise<void>((r) => server.close(() => r())),
    async call(method: string, p: string, o: { token?: string; body?: unknown; raw?: Buffer | string; headers?: Record<string, string> } = {}) {
      const headers: Record<string, string> = { ...(o.headers ?? {}) };
      if (o.token) headers.Authorization = `Bearer ${o.token}`;
      if (o.body !== undefined) headers['Content-Type'] = 'application/json';
      const res = await fetch(base + p, { method, headers, body: o.raw !== undefined ? (typeof o.raw === 'string' ? o.raw : new Uint8Array(o.raw)) : o.body !== undefined ? JSON.stringify(o.body) : undefined, redirect: 'manual' });
      const text = await res.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch { /* not json */ }
      return { status: res.status, json, text, headers: res.headers };
    },
  };
}

/** A small valid PDF with one line of text per entry (for CV upload tests). */
export function makePdf(lines: string[]): Buffer {
  const content = 'BT /F1 11 Tf 50 780 Td 14 TL ' + lines.map((l) => `(${l.replace(/[()\\]/g, '')}) Tj T*`).join(' ') + ' ET';
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => { offsets.push(Buffer.byteLength(out)); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
