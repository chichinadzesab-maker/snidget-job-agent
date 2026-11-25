import fs from 'node:fs';
import path from 'node:path';
import { SECRETS_DIR } from '../paths.ts';
import { toJsonSchema, type LLM } from './index.ts';

export const DEFAULT_FALLBACK_MODELS = ['gemini-flash-lite-latest', 'gemini-3.1-flash-lite'];

/** Models to try after the main one: env AI_FALLBACK_MODELS (comma separated; empty = none), else the defaults. */
export function fallbackModels(main: string, env: string | undefined = process.env.AI_FALLBACK_MODELS): string[] {
  const list = env === undefined ? DEFAULT_FALLBACK_MODELS : env.split(',').map((m) => m.trim()).filter(Boolean);
  return list.filter((m, i) => m !== main && list.indexOf(m) === i);
}

/** Google AI Studio (free tier for testing). Key: argument, GEMINI_API_KEY or secrets/gemini-key.txt.
 *  Note: on the free tier Google may use the data sent to improve its models, so it is for testing only.
 *  When a model answers 429/5xx (busy) twice, the next model in the fallback chain is tried.
 *  The whole call gives up after about `budgetMs` (default 60 s) because users often wait for it. */
export function gemini(model: string, apiKey?: string, opts: { fallbacks?: string[]; budgetMs?: number; retryWaitMs?: number } = {}): LLM {
  const keyFile = path.join(SECRETS_DIR, 'gemini-key.txt');
  const key = apiKey || process.env.GEMINI_API_KEY || (fs.existsSync(keyFile) ? fs.readFileSync(keyFile, 'utf8').trim() : '');
  if (!key) throw new Error('Gemini: set GEMINI_API_KEY or create secrets/gemini-key.txt');
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const chain = [model, ...(opts.fallbacks ?? fallbackModels(model))];
  const budget = opts.budgetMs ?? 60_000;
  const retryWait = opts.retryWaitMs ?? 3000;
  return {
    name: `gemini:${model}`,
    async json({ system, prompt, schema, maxTokens }) {
      const deadline = Date.now() + budget;
      let lastError = '';
      for (const m of chain) {
        for (let attempt = 1; attempt <= 2; attempt++) {
          const left = deadline - Date.now();
          if (left < 1000) throw new Error(lastError || 'gemini: ran out of time');
          let res: Response;
          try {
            res = await fetch(
              `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
                body: JSON.stringify({
                  systemInstruction: { parts: [{ text: system }] },
                  contents: [{ role: 'user', parts: [{ text: prompt }] }],
                  generationConfig: {
                    responseMimeType: 'application/json', responseJsonSchema: toJsonSchema(schema), temperature: 0,
                    ...(maxTokens ? { maxOutputTokens: maxTokens } : {}),
                  },
                }),
                signal: AbortSignal.timeout(Math.min(120_000, left)),
              },
            );
          } catch (e) { // network error or timeout: treat like "busy" and move on
            lastError = `gemini ${m}: ${(e as Error).message}`;
            break;
          }
          if (res.status === 429 || res.status >= 500) {
            const body = await res.text().catch(() => '');
            lastError = `gemini ${m} HTTP ${res.status}: ${body.slice(0, 300)}`;
            const hint = Number(body.match(/"retryDelay":\s*"(\d+)s"/)?.[1]);
            // A long quota wait will not pass in time: go straight to the next model.
            if (attempt === 2 || (hint && hint > 15)) break;
            await wait(Math.max(0, Math.min(retryWait * attempt, deadline - Date.now() - 1000)));
            continue;
          }
          if (!res.ok) throw new Error(`gemini HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
          const data: any = await res.json();
          const text = (data.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? '').join('');
          if (!text) throw new Error(`gemini: empty answer (${data.candidates?.[0]?.finishReason ?? data.promptFeedback?.blockReason ?? 'unknown'})`);
          return schema.parse(JSON.parse(text));
        }
      }
      throw new Error(lastError || 'gemini: no model answered');
    },
  };
}
