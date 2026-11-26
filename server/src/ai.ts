import crypto from 'node:crypto';
import type Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import type { z } from 'zod';
import type { LLM } from '../../src/llm/index.ts';
import { RESULTS, toMatchResults } from '../../src/pipeline/match.ts';
import { tx, type Pool } from './db.ts';
import { addUsage, saveMatches } from './repo.ts';

// AI matching for many users at once.
// Every AI request (one chunk of jobs for one run) is a row in ai_requests. Pending rows of ALL users
// are pooled into one Anthropic Message Batch (50% cheaper). The batch id is stored before we wait,
// so a restarted worker resumes polling instead of paying again. Rules that prevent double paying:
//  - a row is only sent when status = 'pending' (claimed with FOR UPDATE SKIP LOCKED);
//  - 'submitted' rows are never sent again while their batch runs; 'succeeded' rows never;
//  - a crash between "create batch" and "save batch id" leaves rows in 'submitting': on restart we look
//    for an unknown batch created in that time window and adopt it, and only resend if none exists;
//  - an entry that failed inside a batch is retried ONCE with a normal call (row goes to 'dead' first,
//    so a crash during the retry never causes a third payment).

type Results = z.infer<typeof RESULTS>;

export interface BatchLine { custom_id: string; result: { type: string; message?: any; error?: any } }
export interface AiBackend {
  kind: 'batch' | 'direct';
  model: string;
  createBatch?(requests: Array<{ custom_id: string; params: any }>): Promise<{ id: string }>;
  retrieveBatch?(id: string): Promise<{ id: string; processing_status: string }>;
  batchResults?(id: string): Promise<AsyncIterable<BatchLine>>;
  /** Recent batches (newest first), used only to recover after a crash during submit. */
  listBatches?(): Promise<Array<{ id: string; created_at: string; request_counts: Record<string, number> }>>;
  /** One normal (non-batch) call. */
  single(system: string, prompt: string): Promise<{ value: Results; inTok: number; outTok: number }>;
}

const FORMAT = zodOutputFormat(RESULTS);

/** Same request shape as src/llm/anthropic.ts (Haiku, thinking off, low effort, cached system prompt). */
export function requestParams(model: string, system: string, prompt: string) {
  return {
    model,
    max_tokens: 8000,
    thinking: { type: 'disabled' as const },
    system: [{ type: 'text' as const, text: system, cache_control: { type: 'ephemeral' as const } }],
    messages: [{ role: 'user' as const, content: prompt }],
    output_config: { effort: 'low' as const, format: { type: 'json_schema' as const, schema: FORMAT.schema } },
  };
}

export function anthropicBackend(client: Anthropic, model: string): AiBackend {
  return {
    kind: 'batch',
    model,
    createBatch: (requests) => client.messages.batches.create({ requests } as any),
    retrieveBatch: (id) => client.messages.batches.retrieve(id),
    batchResults: async (id) => (await client.messages.batches.results(id)) as any,
    async listBatches() {
      const page = await client.messages.batches.list({ limit: 50 });
      return page.data.map((b) => ({ id: b.id, created_at: b.created_at, request_counts: b.request_counts as any }));
    },
    async single(system, prompt) {
      const res = await client.messages.create(requestParams(model, system, prompt) as any) as any;
      if (res.stop_reason === 'refusal' || res.stop_reason === 'max_tokens') throw new Error(`stop_reason ${res.stop_reason}`);
      const text = res.content.map((b: any) => (b.type === 'text' ? b.text : '')).join('');
      return { value: RESULTS.parse(JSON.parse(text)), inTok: res.usage?.input_tokens ?? 0, outTok: res.usage?.output_tokens ?? 0 };
    },
  };
}

/** Normal calls only (claude-cli for the owner's preview, or the mock). */
export function llmBackend(llm: LLM): AiBackend {
  return {
    kind: 'direct',
    model: llm.name,
    async single(system, prompt) {
      let inTok = 0, outTok = 0; // token counts feed the monthly AI budget guard (providers that do not report usage count as 0)
      const value = await llm.json({ system, prompt, schema: RESULTS, onUsage: (u) => { inTok += u.inTok; outTok += u.outTok; } });
      return { value, inTok, outTok };
    },
  };
}

/** Parses one batch result line into Results, or an Error. */
export function parseBatchLine(line: BatchLine): { value: Results; inTok: number; outTok: number } | Error {
  const r = line.result;
  if (r.type !== 'succeeded') return new Error(`batch entry ${r.type}${r.error?.error?.message ? ': ' + r.error.error.message : ''}`);
  const m = r.message;
  if (m.stop_reason === 'refusal' || m.stop_reason === 'max_tokens') return new Error(`stop_reason ${m.stop_reason}`);
  try {
    const text = m.content.map((b: any) => (b.type === 'text' ? b.text : '')).join('');
    return { value: RESULTS.parse(JSON.parse(text)), inTok: m.usage?.input_tokens ?? 0, outTok: m.usage?.output_tokens ?? 0 };
  } catch (e) {
    return new Error(`unparseable result: ${(e as Error).message.slice(0, 100)}`);
  }
}

/** Saves one finished request (matches + usage) if it is still in `fromStatus`. Idempotent. */
async function saveResult(pool: Pool, customId: string, fromStatus: string[], out: { value: Results; inTok: number; outTok: number }, model: string): Promise<boolean> {
  return tx(pool, async (c) => {
    const row = (await c.query('select * from public.ai_requests where custom_id = $1 for update', [customId])).rows[0];
    if (!row || !fromStatus.includes(row.status)) return false;
    const results = toMatchResults(out.value, row.job_ids);
    await saveMatches(c, row.user_id, row.run_id, results, row.prefilter, model);
    await c.query(`update public.ai_requests set status = 'succeeded', input_tokens = $2, output_tokens = $3, error = null,
                     system = null, prompt = null, updated_at = now() where custom_id = $1`, [customId, out.inTok, out.outTok]);
    if (out.inTok || out.outTok) await addUsage(c, row.user_id, { inTok: out.inTok, outTok: out.outTok });
    return true;
  });
}

async function markFailed(pool: Pool, customId: string, fromStatus: string[], error: string) {
  await pool.query(`update public.ai_requests set status = 'failed', error = $2, updated_at = now()
                    where custom_id = $1 and status = any($3::text[])`, [customId, error.slice(0, 500), fromStatus]);
}

/** Sends all pending requests (all users) as one batch. Returns the batch id or null. */
export async function submitPending(pool: Pool, ai: AiBackend, maxRequests: number, log: (s: string) => void = () => {}): Promise<string | null> {
  if (ai.kind !== 'batch') return null;
  const token = crypto.randomUUID();
  const rows = await tx(pool, async (c) => {
    const r = await c.query(
      `select custom_id, system, prompt from public.ai_requests where status = 'pending'
       order by created_at limit $1 for update skip locked`, [maxRequests]);
    if (!r.rowCount) return [];
    await c.query(`update public.ai_requests set status = 'submitting', submit_token = $2, attempts = attempts + 1, updated_at = now()
                   where custom_id = any($1::text[])`, [r.rows.map((x) => x.custom_id), token]);
    return r.rows;
  });
  if (!rows.length) return null;
  let batch: { id: string };
  try {
    batch = await ai.createBatch!(rows.map((r) => ({ custom_id: r.custom_id, params: requestParams(ai.model, r.system, r.prompt) })));
  } catch (e: any) {
    const status = Number(e?.status);
    if (status >= 400 && status < 500 && status !== 408 && status !== 409 && status !== 429) {
      // The request itself is bad: it will never be accepted. One normal-call retry each, then give up.
      await pool.query(`update public.ai_requests set status = 'failed', error = $2, updated_at = now() where submit_token = $1 and status = 'submitting'`,
        [token, `batch rejected: ${String(e?.message).slice(0, 300)}`]);
    } else {
      // Unknown outcome (network/5xx): the batch MAY exist. Leave rows in 'submitting'; recoverSubmitting decides.
      log(`  ! batch submit failed (${String(e?.message).slice(0, 120)}); will check before resending`);
    }
    return null;
  }
  await tx(pool, async (c) => {
    await c.query(`insert into public.ai_batches (id, request_count, submit_token) values ($1,$2,$3) on conflict (id) do nothing`, [batch.id, rows.length, token]);
    await c.query(`update public.ai_requests set status = 'submitted', batch_id = $1, updated_at = now() where submit_token = $2 and status = 'submitting'`, [batch.id, token]);
    await c.query(`update public.runs set ai_batch_id = $1 where id in (select distinct run_id from public.ai_requests where submit_token = $2)`, [batch.id, token]);
  });
  log(`  AI batch ${batch.id} submitted (${rows.length} requests)`);
  return batch.id;
}

/** After a crash during submit: adopt the batch that was created, or put the rows back to 'pending'. */
export async function recoverSubmitting(pool: Pool, ai: AiBackend, olderThanSec = 120, log: (s: string) => void = () => {}) {
  const groups = (await pool.query(
    `select submit_token, count(*)::int n, min(updated_at) t0 from public.ai_requests
     where status = 'submitting' and updated_at < now() - make_interval(secs => $1) group by submit_token`, [olderThanSec])).rows;
  if (!groups.length) return;
  if (ai.kind !== 'batch') {
    await pool.query(`update public.ai_requests set status = 'pending', submit_token = null where status = 'submitting'`);
    return;
  }
  const known = new Set((await pool.query('select id from public.ai_batches')).rows.map((r) => r.id));
  const recent = (await ai.listBatches!()).filter((b) => !known.has(b.id));
  for (const g of groups) {
    const t0 = new Date(g.t0).getTime();
    const match = recent.find((b) => {
      const at = Date.parse(b.created_at);
      const total = Object.values(b.request_counts ?? {}).reduce((s, n) => s + Number(n || 0), 0);
      return at >= t0 - 60_000 && at <= t0 + 15 * 60_000 && total === g.n;
    });
    if (match) {
      recent.splice(recent.indexOf(match), 1);
      await tx(pool, async (c) => {
        await c.query(`insert into public.ai_batches (id, request_count, submit_token) values ($1,$2,$3) on conflict (id) do nothing`, [match.id, g.n, g.submit_token]);
        await c.query(`update public.ai_requests set status = 'submitted', batch_id = $1, updated_at = now() where submit_token = $2 and status = 'submitting'`, [match.id, g.submit_token]);
        await c.query(`update public.runs set ai_batch_id = $1 where id in (select distinct run_id from public.ai_requests where submit_token = $2)`, [match.id, g.submit_token]);
      });
      log(`  recovered batch ${match.id} for ${g.n} requests (no resend)`);
    } else {
      await pool.query(`update public.ai_requests set status = 'pending', submit_token = null, updated_at = now()
                        where submit_token = $1 and status = 'submitting'`, [g.submit_token]);
      log(`  ${g.n} requests were never sent; queued again`);
    }
  }
}

/** Checks open batches; for ended ones saves every result. Safe to run again after a crash. */
export async function pollBatches(pool: Pool, ai: AiBackend, log: (s: string) => void = () => {}): Promise<number> {
  if (ai.kind !== 'batch') return 0;
  const open = (await pool.query(`select id from public.ai_batches where status in ('in_progress','ended') order by created_at`)).rows;
  let done = 0;
  for (const { id } of open) {
    let b;
    try { b = await ai.retrieveBatch!(id); } catch (e) { log(`  ! could not check batch ${id}: ${(e as Error).message.slice(0, 120)}`); continue; }
    if (b.processing_status !== 'ended') continue;
    await pool.query(`update public.ai_batches set status = 'ended', ended_at = coalesce(ended_at, now()) where id = $1 and status = 'in_progress'`, [id]);
    let ok = 0, bad = 0;
    for await (const line of await ai.batchResults!(id)) {
      const out = parseBatchLine(line);
      if (out instanceof Error) { await markFailed(pool, line.custom_id, ['submitted'], out.message); bad++; }
      else if (await saveResult(pool, line.custom_id, ['submitted'], out, ai.model)) ok++;
    }
    const missing = await pool.query(`update public.ai_requests set status = 'failed', error = 'missing from batch results', updated_at = now()
                                      where batch_id = $1 and status = 'submitted'`, [id]);
    await pool.query(`update public.ai_batches set status = 'processed', processed_at = now() where id = $1`, [id]);
    log(`  batch ${id} done: ${ok} saved, ${bad + (missing.rowCount ?? 0)} to retry`);
    done++;
  }
  return done;
}

/** Each failed request gets exactly one normal call. */
export async function retryFailed(pool: Pool, ai: AiBackend, limit = 50, log: (s: string) => void = () => {}): Promise<number> {
  const rows = (await pool.query(
    `update public.ai_requests set status = 'dead', attempts = attempts + 1, updated_at = now()
     where custom_id in (select custom_id from public.ai_requests where status = 'failed' order by created_at limit $1 for update skip locked)
     returning custom_id, system, prompt`, [limit])).rows;
  let ok = 0;
  for (const r of rows) {
    try {
      const out = await ai.single(r.system, r.prompt);
      if (await saveResult(pool, r.custom_id, ['dead'], out, ai.model)) ok++;
    } catch (e) {
      await pool.query(`update public.ai_requests set error = $2, system = null, prompt = null where custom_id = $1`, [r.custom_id, `retry failed: ${(e as Error).message.slice(0, 300)}`]);
      log(`  ! AI request ${r.custom_id} failed twice; its jobs wait for the next run`);
    }
  }
  return ok;
}

/** Direct mode (no batches): process pending requests with normal calls. */
export async function processDirect(pool: Pool, ai: AiBackend, limit = 20, log: (s: string) => void = () => {}): Promise<number> {
  if (ai.kind !== 'direct') return 0;
  const rows = (await pool.query(
    `update public.ai_requests set status = 'submitted', attempts = attempts + 1, updated_at = now()
     where custom_id in (select custom_id from public.ai_requests where status = 'pending' order by created_at limit $1 for update skip locked)
     returning custom_id, system, prompt`, [limit])).rows;
  let ok = 0;
  for (const r of rows) {
    try {
      const out = await ai.single(r.system, r.prompt);
      if (await saveResult(pool, r.custom_id, ['submitted'], out, ai.model)) ok++;
    } catch (e) {
      await markFailed(pool, r.custom_id, ['submitted'], (e as Error).message);
      log(`  ! AI call failed: ${(e as Error).message.slice(0, 150)}`);
    }
  }
  return ok;
}
