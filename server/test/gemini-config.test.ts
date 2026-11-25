import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkProduction, loadConfig } from '../src/config.ts';

const base = {
  DATABASE_URL: 'postgres://x', SUPABASE_URL: 'https://p.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 's', SUPABASE_ANON_KEY: 'a',
  SESSION_SECRET: 'x'.repeat(40), APP_URL: 'https://app.example.com',
};
const problems = (env: Record<string, string>) => { try { checkProduction(loadConfig(env as any, 'production')); return ''; } catch (e) { return (e as Error).message; } };

test('gemini testing stage: needs only GEMINI_API_KEY, no batches, default model', () => {
  const cfg = loadConfig({ ...base, AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'g' } as any, 'production');
  assert.equal(cfg.ai.provider, 'gemini');
  assert.equal(cfg.ai.batch, false);
  assert.match(cfg.ai.model, /^gemini-/);
  assert.doesNotMatch(problems({ ...base, AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'g' }), /API_KEY|AI_PROVIDER/);
  assert.match(problems({ ...base, AI_PROVIDER: 'gemini' }), /GEMINI_API_KEY/);
});

test('anthropic stays the default and still needs its key', () => {
  assert.equal(loadConfig({ ...base, ANTHROPIC_API_KEY: 'k' } as any, 'production').ai.provider, 'anthropic');
  assert.match(problems(base), /ANTHROPIC_API_KEY/);
  assert.match(problems({ ...base, AI_PROVIDER: 'claude-cli' }), /AI_PROVIDER/);
});
