import fs from 'node:fs';
import path from 'node:path';
import type { z } from 'zod';
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { SECRETS_DIR } from '../paths.ts';
import type { LLM } from './index.ts';

export const ANTHROPIC_KEY_FILE = path.join(SECRETS_DIR, 'anthropic-key.txt');

export function anthropicKey(): string | null {
  if (process.env.ANTHROPIC_API_KEY) return process.env.ANTHROPIC_API_KEY;
  return fs.existsSync(ANTHROPIC_KEY_FILE) ? fs.readFileSync(ANTHROPIC_KEY_FILE, 'utf8').trim() || null : null;
}

/** Claude through the Anthropic API: the product provider.
 *  Default model Claude Haiku 5.5 ($0.10 / $0.50 per million tokens): job matching and CV reading are
 *  simple extraction/classification, so the smallest model is enough. Thinking is off and effort low
 *  to keep output tokens minimal; the system prompt (rules + candidate profile) is cached across batches.
 *  `injected`, `pollMs`, `timeoutMs` exist for tests (mock client, fast polling). */
export function anthropic(model: string, injected?: Anthropic, pollMs = 30_000, timeoutMs = 2 * 3600_000): LLM {
  let client = injected;
  if (!client) {
    const apiKey = anthropicKey();
    if (!apiKey) throw new Error('Claude API: add an API key in Settings (or set ANTHROPIC_API_KEY).');
    client = new Anthropic({ apiKey });
  }
  const c = client;
  const baseParams = (system: string, prompt: string, maxTokens?: number) => ({
    model,
    max_tokens: maxTokens ?? 8000,
    thinking: { type: 'disabled' as const },
    system: [{ type: 'text' as const, text: system, cache_control: { type: 'ephemeral' as const } }],
    messages: [{ role: 'user' as const, content: prompt }],
  });
  return {
    name: `anthropic:${model}`,
    async json({ system, prompt, schema, maxTokens, onUsage }) {
      const res = await c.messages.parse({
        ...baseParams(system, prompt, maxTokens),
        output_config: { effort: 'low', format: zodOutputFormat(schema) },
      });
      onUsage?.({ inTok: (res.usage?.input_tokens ?? 0) + (res.usage?.cache_creation_input_tokens ?? 0) + (res.usage?.cache_read_input_tokens ?? 0), outTok: res.usage?.output_tokens ?? 0 });
      if (res.stop_reason === 'refusal') throw new Error('Claude declined this request');
      if (res.stop_reason === 'max_tokens') throw new Error('Claude answer was cut off (max_tokens)');
      if (!res.parsed_output) throw new Error('Claude returned no valid JSON');
      return res.parsed_output;
    },
    /** Message Batches (50% cheaper; usually done within an hour, max 24 h). One entry per item id:
     *  the parsed value, or an Error for entries that errored/expired/were canceled (caller retries singly). */
    async jsonMany({ system, items, schema, maxTokens, log }) {
      const fmt = zodOutputFormat(schema);
      const format = { type: 'json_schema' as const, schema: fmt.schema };
      const ids = new Map<string, string>(); // custom_id -> item id
      const requests = items.map((it, n) => {
        const customId = `c${n}`;
        ids.set(customId, it.id);
        return { custom_id: customId, params: { ...baseParams(system, it.prompt, maxTokens), output_config: { effort: 'low' as const, format } } };
      });
      const out = new Map<string, z.infer<typeof schema> | Error>();
      let batch = await c.messages.batches.create({ requests });
      log?.(`  Batch ${batch.id} submitted (${requests.length} requests); waiting…`);
      const t0 = Date.now();
      while (batch.processing_status !== 'ended') {
        if (Date.now() - t0 > timeoutMs) {
          try { await c.messages.batches.cancel(batch.id); } catch { /* ignore */ }
          throw new Error('Claude batch timed out');
        }
        await new Promise((r) => setTimeout(r, pollMs));
        batch = await c.messages.batches.retrieve(batch.id);
        const rc = batch.request_counts;
        log?.(`  Batch ${batch.processing_status}: ${rc.succeeded + rc.errored + rc.expired + rc.canceled}/${requests.length} done`);
      }
      for await (const line of await c.messages.batches.results(batch.id)) {
        const id = ids.get(line.custom_id);
        if (id === undefined) continue;
        const r = line.result;
        if (r.type !== 'succeeded') { out.set(id, new Error(`batch entry ${r.type}`)); continue; }
        if (r.message.stop_reason === 'refusal' || r.message.stop_reason === 'max_tokens') { out.set(id, new Error(`stop_reason ${r.message.stop_reason}`)); continue; }
        try {
          const text = r.message.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
          out.set(id, schema.parse(JSON.parse(text)));
        } catch (e) {
          out.set(id, new Error(`unparseable batch result: ${(e as Error).message.slice(0, 100)}`));
        }
      }
      for (const id of ids.values()) if (!out.has(id)) out.set(id, new Error('missing from batch results'));
      return out;
    },
  };
}
