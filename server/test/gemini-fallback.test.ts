import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { fallbackModels, gemini } from '../../src/llm/gemini.ts';
import { cvFailureMessage } from '../../src/cv.ts';

const schema = z.object({ ok: z.boolean() });
const okBody = () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }), { status: 200 });
const busy = () => new Response('{"error":{"code":503,"message":"high demand"}}', { status: 503 });

async function withFetch<T>(impl: (url: string) => Response, fn: (calls: string[]) => Promise<T>): Promise<T> {
  const real = globalThis.fetch; const calls: string[] = [];
  globalThis.fetch = (async (u: any) => { calls.push(String(u).match(/models\/([^:]+):/)![1]); return impl(calls.at(-1)!); }) as any;
  try { return await fn(calls); } finally { globalThis.fetch = real; }
}
const llm = (o = {}) => gemini('main-m', 'k', { fallbacks: ['b1', 'b2'], retryWaitMs: 1, ...o });

test('fallbackModels: defaults, env override, no duplicates of main', () => {
  assert.deepEqual(fallbackModels('gemini-3.5-flash-lite', undefined), ['gemini-flash-lite-latest', 'gemini-3.1-flash-lite']);
  assert.deepEqual(fallbackModels('a', 'a, b ,c,b'), ['b', 'c']);
  assert.deepEqual(fallbackModels('a', ''), []);
});

test('gemini: busy main model falls back to the next model', async () => {
  await withFetch((m) => (m === 'b1' ? okBody() : busy()), async (calls) => {
    const r = await llm().json({ system: 's', prompt: 'p', schema });
    assert.deepEqual(r, { ok: true });
    assert.deepEqual(calls, ['main-m', 'main-m', 'b1']);
  });
});

test('gemini: all models busy gives one error, and a 400 is not retried', async () => {
  await withFetch(() => busy(), async (calls) => {
    await assert.rejects(llm().json({ system: 's', prompt: 'p', schema }), /503/);
    assert.equal(calls.length, 6);
  });
  await withFetch(() => new Response('bad', { status: 400 }), async (calls) => {
    await assert.rejects(llm().json({ system: 's', prompt: 'p', schema }), /HTTP 400/);
    assert.equal(calls.length, 1);
  });
});

test('cvFailureMessage hides technical errors', () => {
  const m = cvFailureMessage(new Error('gemini HTTP 503: { "error": {} }'));
  assert.doesNotMatch(m, /503|gemini|\{/);
  assert.match(m, /try again/i);
});
