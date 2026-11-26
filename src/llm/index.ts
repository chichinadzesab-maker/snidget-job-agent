import { z } from 'zod';
import type { Settings } from '../types.ts';
import { anthropic } from './anthropic.ts';
import { claudeCli } from './claude-cli.ts';
import { gemini } from './gemini.ts';

/** One interface for every AI backend, so switching provider is a settings change.
 *  anthropic  : Claude API, default Claude Haiku 5.5 (cheapest; the product provider)
 *  claude-cli : Claude Code on the user's own plan (personal testing only, not for a product)
 *  gemini     : Google AI Studio (needs GEMINI_API_KEY) */
export interface LLM {
  name: string;
  json<S extends z.ZodType>(opts: { system: string; prompt: string; schema: S; maxTokens?: number; onUsage?: (u: { inTok: number; outTok: number }) => void }): Promise<z.infer<S>>;
  /** Optional bulk path (Anthropic Message Batches: 50% cheaper but slower). Map holds the value, or an Error to retry singly. */
  jsonMany?<S extends z.ZodType>(opts: { system: string; items: { id: string; prompt: string }[]; schema: S; maxTokens?: number; log?: (s: string) => void }): Promise<Map<string, z.infer<S> | Error>>;
}

/** JSON Schema for providers that take plain JSON Schema. */
export const toJsonSchema = (schema: z.ZodType) => {
  const { $schema, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
};

export function getLLM(settings: Settings): LLM {
  switch (settings.llm.provider) {
    case 'anthropic':
      return anthropic(settings.llm.model || 'claude-haiku-5-5');
    case 'claude-cli':
      return claudeCli(settings.llm.model || 'haiku');
    case 'gemini':
      return gemini(settings.llm.model);
    default:
      throw new Error(`Unknown AI provider: ${settings.llm.provider}`);
  }
}
