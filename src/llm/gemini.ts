import fs from 'node:fs';
import path from 'node:path';
import { SECRETS_DIR } from '../paths.ts';
import { toJsonSchema, type LLM } from './index.ts';

/** Google AI Studio (free tier for testing). Key: argument, GEMINI_API_KEY or secrets/gemini-key.txt.
 *  Note: on the free tier Google may use the data sent to improve its models, so it is for testing only. */
export function gemini(model: string, apiKey?: string): LLM {
  const keyFile = path.join(SECRETS_DIR, 'gemini-key.txt');
  const key = apiKey || process.env.GEMINI_API_KEY || (fs.existsSync(keyFile) ? fs.readFileSync(keyFile, 'utf8').trim() : '');
  if (!key) throw new Error('Gemini: set GEMINI_API_KEY or create secrets/gemini-key.txt');
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  return {
    name: `gemini:${model}`,
    async json({ system, prompt, schema, maxTokens }) {
      // The free tier allows only a few requests a minute: wait and retry on 429/5xx (up to 4 tries).
      for (let attempt = 1; ; attempt++) {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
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
            signal: AbortSignal.timeout(120_000),
          },
        );
        if ((res.status === 429 || res.status >= 500) && attempt < 4) {
          const body = await res.text().catch(() => '');
          const hint = Number(body.match(/"retryDelay":\s*"(\d+)s"/)?.[1]);
          await wait(Math.min(60_000, (hint || 10 * attempt) * 1000));
          continue;
        }
        if (!res.ok) throw new Error(`gemini HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
        const data: any = await res.json();
        const text = (data.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? '').join('');
        if (!text) throw new Error(`gemini: empty answer (${data.candidates?.[0]?.finishReason ?? data.promptFeedback?.blockReason ?? 'unknown'})`);
        return schema.parse(JSON.parse(text));
      }
    },
  };
}
