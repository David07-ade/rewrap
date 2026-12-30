// Gemini through the "Google Gemini" connector. Answers come back as JSON in a shape we declare, and
// callers still check them: the model fills in fields, code decides what happens.
import { call } from "./gateway.ts";

const MODELS = (process.env.GEMINI_MODELS ?? "gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-flash-latest").split(",");

/** One JSON answer that fits `schema`, from the first model that gives one. */
export async function ask<T>(system: string, user: string, schema: object, opts: { temperature?: number; maxTokens?: number } = {}): Promise<T> {
  let last = "";
  // Two rounds through the models: a busy moment (503) usually passes in a second or two.
  for (const model of [...MODELS, ...MODELS]) {
    if (last && model === MODELS[0]) await new Promise((r) => setTimeout(r, 1500));
    try {
      const r = await call("gemini", `/v1beta/models/${model}:generateContent`, {
        method: "POST", headers: { "content-type": "application/json" }, timeoutMs: 25_000,
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: "user", parts: [{ text: user }] }],
          generationConfig: { responseMimeType: "application/json", responseSchema: schema, temperature: opts.temperature ?? 0.2, maxOutputTokens: opts.maxTokens ?? 2048 },
        }),
      });
      if (!r.ok) { last = `${model} ${r.status}`; continue; }
      const parts = (await r.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> }).candidates?.[0]?.content?.parts;
      const text = parts?.map((p) => p.text ?? "").join("") ?? "";
      if (text) return JSON.parse(text) as T;
      last = `${model} gave no answer`;
    } catch (e) { last = `${model}: ${(e as Error).message}`; }
  }
  throw new Error(`The AI is busy right now (${last}). Try again in a minute.`);
}

export const S = (description: string) => ({ type: "STRING", description });
export const N = (description: string) => ({ type: "NUMBER", description });
