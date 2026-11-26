import { test } from 'node:test';
import assert from 'node:assert/strict';
import { llmBackend } from '../src/ai.ts';

// The monthly AI budget guard reads token counters; direct calls must report them (they were always 0 before).
test('direct AI calls report token usage to the budget counters', async () => {
  const fake = {
    name: 'fake',
    async json(o: any) {
      o.onUsage?.({ inTok: 1200, outTok: 300 });
      return { results: [] };
    },
  } as any;
  const out = await llmBackend(fake).single('system', 'prompt');
  assert.equal(out.inTok, 1200);
  assert.equal(out.outTok, 300);
});

test('providers that report no usage count as 0, never undefined', async () => {
  const silent = { name: 'silent', async json() { return { results: [] }; } } as any;
  const out = await llmBackend(silent).single('s', 'p');
  assert.equal(out.inTok, 0);
  assert.equal(out.outTok, 0);
});
