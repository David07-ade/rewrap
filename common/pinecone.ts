// Pinecone through the connector, using the Documents API: one text field searched both by keyword
// (BM25) and by meaning (Pinecone embeds it), merged with reciprocal rank fusion.
import { json as raw } from "./gateway.ts";

/** Pinecone through the gateway, retried: a brand-new index takes a minute before the gateway can reach it. */
async function json<T>(provider: string, path: string, init: RequestInit & { timeoutMs?: number } = {}, tries = 4): Promise<T> {
  for (let i = 1; ; i++) {
    try { return await raw<T>(provider, path, init); }
    catch (e) {
      const m = (e as Error).message;
      if (i >= tries || !/ 502| 503| 504|could not resolve|fetch failed|aborted/i.test(m)) throw e;
      await new Promise((r) => setTimeout(r, 1500 * i));
    }
  }
}

const V = { "X-Pinecone-Api-Version": "2026-10", "content-type": "application/json" };
export type Doc = Record<string, unknown> & { _id: string };
type Match = { _id: string; _score?: number; score?: number; fields?: Record<string, unknown> } & Record<string, unknown>;

/** Create a document index whose `body` field is both keyword- and meaning-searchable, if it isn't there. */
export async function ensureIndex(name: string): Promise<void> {
  const list = await json<{ indexes?: Array<{ name: string }> }>("pinecone", "/indexes", { headers: V });
  if (list.indexes?.some((i) => i.name === name)) return;
  await json("pinecone", "/indexes", {
    method: "POST", headers: V,
    body: JSON.stringify({ name, schema: { fields: { body: { type: "string", full_text_search: { language: "en" }, embed: {} } } } }),
  });
  for (let i = 0; i < 60; i++) {
    const d = await json<{ status?: { ready?: boolean } }>("pinecone", `/indexes/${name}`, { headers: V });
    if (d.status?.ready) return;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`Pinecone index ${name} didn't become ready.`);
}

export async function upsert(index: string, namespace: string, documents: Doc[]): Promise<void> {
  for (let i = 0; i < documents.length; i += 90) {
    await json("pinecone", `/indexes/${index}/namespaces/${namespace}/documents/upsert`, { method: "POST", headers: V, body: JSON.stringify({ documents: documents.slice(i, i + 90) }) });
  }
}

type ScoreBy = { type: "text"; fields: string[]; query: string } | { type: "embed"; fields: string[]; query: string };
export async function search(index: string, namespace: string, scoreBy: ScoreBy, opts: { filter?: object; topK?: number; fields?: string[] } = {}): Promise<Match[]> {
  const r = await json<{ matches?: Match[] }>("pinecone", `/indexes/${index}/namespaces/${namespace}/documents/search`, {
    method: "POST", headers: V,
    body: JSON.stringify({ score_by: [scoreBy], top_k: opts.topK ?? 5, ...(opts.filter ? { filter: opts.filter } : {}), ...(opts.fields ? { include_fields: opts.fields } : {}) }),
  });
  return r.matches ?? [];
}

/** Keyword search and meaning search over `body`, fused: a store named exactly wins, a vague description still finds it. */
export async function hybrid(index: string, namespace: string, query: string, opts: { filter?: object; topK?: number; fields?: string[] } = {}): Promise<Array<Match & { fused: number }>> {
  const [byWords, byMeaning] = await Promise.all([
    search(index, namespace, { type: "text", fields: ["body"], query }, opts).catch(() => [] as Match[]),
    search(index, namespace, { type: "embed", fields: ["body"], query }, opts),
  ]);
  return fuse([byWords, byMeaning]).slice(0, opts.topK ?? 5);
}

/** Reciprocal rank fusion: each list votes 1/(60 + rank) for its items. */
export function fuse<T extends { _id: string }>(lists: T[][], k = 60): Array<T & { fused: number }> {
  const score = new Map<string, { item: T; fused: number }>();
  for (const list of lists) list.forEach((item, rank) => {
    const s = score.get(item._id) ?? { item, fused: 0 };
    s.fused += 1 / (k + rank + 1);
    score.set(item._id, s);
  });
  return [...score.values()].sort((a, b) => b.fused - a.fused).map(({ item, fused }) => ({ ...item, fused }));
}

/** A document's own fields, wherever the API version put them. */
export const fields = (m: Match): Record<string, unknown> => ({ ...m, ...(m.fields ?? {}) });
