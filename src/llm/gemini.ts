import fs from 'node:fs';
import path from 'node:path';
import { SECRETS_DIR } from '../paths.ts';
import { toJsonSchema, type LLM } from './index.ts';

/** Google AI Studio free tier. Key from GEMINI_API_KEY or secrets/gemini-key.txt.
 *  Note: on the free tier Google may use the data sent to improve its models. */
export function gemini(model: string): LLM {
  const keyFile = path.join(SECRETS_DIR, 'gemini-key.txt');
  const key = process.env.GEMINI_API_KEY ?? (fs.existsSync(keyFile) ? fs.readFileSync(keyFile, 'utf8').trim() : '');
  if (!key) throw new Error('Gemini: set GEMINI_API_KEY or create secrets/gemini-key.txt');
  return {
    name: `gemini:${model}`,
    async json({ system, prompt, schema }) {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: system }] },
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: 'application/json', responseJsonSchema: toJsonSchema(schema), temperature: 0 },
          }),
          signal: AbortSignal.timeout(120_000),
        },
      );
      if (!res.ok) throw new Error(`gemini HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const data: any = await res.json();
      const text = (data.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? '').join('');
      return schema.parse(JSON.parse(text));
    },
  };
}
