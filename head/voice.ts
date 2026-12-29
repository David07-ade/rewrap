// Deepgram through the connector: speech to text for what you say, text to speech for the briefing.
import { call } from "../common/gateway.ts";

const VOICE = process.env.ELF_VOICE ?? "aura-2-thalia-en";

/** What was said in a recording. */
export async function listen(audio: Uint8Array, mime: string): Promise<string> {
  const r = await call("deepgram", "/v1/listen?model=nova-3&smart_format=true&punctuate=true", {
    method: "POST", headers: { "content-type": mime || "audio/webm" }, body: audio, timeoutMs: 60_000,
  });
  if (!r.ok) throw new Error(`Deepgram couldn't hear that (${r.status}).`);
  const out = await r.json() as { results?: { channels?: Array<{ alternatives?: Array<{ transcript?: string }> }> } };
  return out.results?.channels?.[0]?.alternatives?.[0]?.transcript?.trim() ?? "";
}

/** Text read aloud, as an MP3. Long text is spoken in parts and joined. */
export async function speak(text: string): Promise<Uint8Array> {
  // Sentences are voiced in parallel, a few at a time, then joined in order: a long briefing in seconds.
  const parts = chunk(text, 400);
  const audio: Uint8Array[] = new Array(parts.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, parts.length) }, async () => {
    for (let i = next++; i < parts.length; i = next++) {
      const r = await call("deepgram", `/v1/speak?model=${VOICE}&encoding=mp3`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: parts[i] }), timeoutMs: 60_000,
      });
      if (!r.ok) throw new Error(`Deepgram couldn't speak (${r.status}).`);
      audio[i] = new Uint8Array(await r.arrayBuffer());
    }
  }));
  const out = new Uint8Array(audio.reduce((n, a) => n + a.byteLength, 0));
  let at = 0;
  for (const a of audio) { out.set(a, at); at += a.byteLength; }
  return out;
}

/** Split text at sentence ends into pieces no longer than `max` characters. */
export function chunk(text: string, max: number): string[] {
  const sentences = text.match(/[^.!?]+[.!?]+|\S[^.!?]*$/g) ?? [text];
  const out: string[] = [];
  let cur = "";
  for (const s of sentences) {
    if ((cur + s).length > max && cur) { out.push(cur.trim()); cur = ""; }
    cur += s;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
