// The Timekeeper: finds each shop's return policy with Pinecone hybrid search, works out the last day
// with plain date arithmetic, and pins its notes on the shared workshop board. Connectors: Pinecone
// (granted by the elf-brain label). No Box, no voice, no receipts: it only ever sees what the Clerk
// sends it, which is already text.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { homedir } from "node:os";
import { connections } from "../common/gateway.ts";
import { ensureIndex, fields, hybrid, upsert } from "../common/pinecone.ts";
import { daysBetween, deadline, matchStore, receiptRule, type Policy } from "../common/deadline.ts";

const PORT = Number(process.env.PORT ?? 8080);
const INDEX = process.env.ELVES_INDEX ?? "elves";
const policies = JSON.parse(readFileSync(new URL("../data/policies.json", import.meta.url), "utf8")) as Policy[];
const keyFile = process.env.ELF_KEY_FILE ?? `${homedir()}/elf-key`;
const key = existsSync(keyFile) ? readFileSync(keyFile, "utf8").trim() : "";

let pinecone: "starting" | "ready" | "unavailable" = "starting";
// Load the policies into Pinecone once. If Pinecone is down the Timekeeper still answers from its own copy.
(async () => {
  for (let attempt = 1; attempt <= 12; attempt++) {
    try {
      await ensureIndex(INDEX);
      await upsert(INDEX, "policies", policies.map((p) => ({ _id: p.id, body: p.body ?? "", store: p.store, category: p.category ?? "" })));
      pinecone = "ready";
      console.log("policies loaded into pinecone");
      return;
    } catch (e) { pinecone = "unavailable"; console.error(`pinecone (try ${attempt}):`, (e as Error).message); }
    await new Promise((r) => setTimeout(r, 15_000));
  }
})();

export type Gift = { id: string; giver?: string; item: string; store: string; purchase_date: string | null; receipt_text?: string };
type Found = { policy: Policy | null; how: string; candidates: Array<{ store: string; score: number }> };

/** The policy for a gift's shop: Pinecone hybrid search first, checked against the shop's name. */
async function findPolicy(g: Gift): Promise<Found> {
  if (pinecone === "ready") {
    try {
      const hits = await hybrid(INDEX, "policies", `${g.store} ${g.item}`, { topK: 4, fields: ["store", "body", "category"] });
      const candidates = hits.map((h) => ({ store: String(fields(h).store ?? h._id), score: Math.round(h.fused * 10000) / 10000 }));
      for (const h of hits) {
        const p = policies.find((x) => x.id === h._id);
        if (p && matchStore(g.store, [p])) return { policy: p, how: "Pinecone hybrid search (keywords + meaning), name confirmed", candidates };
      }
      return { policy: null, how: "Pinecone found no policy for this shop's name", candidates };
    } catch (e) { console.error("search:", (e as Error).message); }
  }
  const p = matchStore(g.store, policies);
  return { policy: p, how: p ? "the Timekeeper's own copy of the policies (Pinecone unavailable)" : "no policy known for this shop", candidates: [] };
}

export async function work(run: string, today: string, gifts: Gift[]) {
  const results = await Promise.all(gifts.slice(0, 20).map(async (g) => {
    const found = await findPolicy(g);
    const d = deadline(g.purchase_date, found.policy, receiptRule(g.receipt_text ?? ""), `${g.item} ${g.receipt_text ?? ""}`);
    const left = d.lastDay ? daysBetween(today, d.lastDay) : null;
    return { id: g.id, giver: g.giver, item: g.item, store: found.policy?.store ?? g.store, ...d, daysLeft: left, found: found.how, candidates: found.candidates, conditions: found.policy?.conditions ?? "" };
  }));
  // Pin a note per gift on the workshop board, so the other helpers (and next year's run) can find it.
  if (pinecone === "ready") {
    await upsert(INDEX, "board-deadline", results.map((r) => ({
      _id: `${run}-${r.id}`, run, elf: "deadline", gift: r.id,
      body: r.lastDay ? `${r.giver ?? "Someone"}'s ${r.item} from ${r.store}: return by ${r.lastDay} (${r.daysLeft} days left). ${r.reason}` : `${r.giver ?? "Someone"}'s ${r.item} from ${r.store}: ${r.reason}`,
    }))).catch((e) => console.error("board:", (e as Error).message));
  }
  return results;
}

/** Shops whose policy fits a description ("pine candle"), by meaning and keywords at once. For a gift
 *  whose receipt couldn't be trusted: the Clerk then asks you to confirm the shop. */
export async function shopsFor(query: string) {
  const q = query.replace(/[^\p{L}\p{N} &'-]/gu, " ").slice(0, 80);
  if (pinecone !== "ready" || !q.trim()) return [];
  const hits = await hybrid(INDEX, "policies", q, { topK: 3, fields: ["store", "body", "category"] });
  return hits.flatMap((h) => {
    const p = policies.find((x) => x.id === h._id);
    return p ? [{ store: p.store, category: p.category ?? "", window_days: p.window_days ?? null, conditions: p.conditions ?? "", body: p.body ?? "", score: Math.round(h.fused * 10000) / 10000 }] : [];
  });
}

function allowed(req: IncomingMessage): boolean {
  const given = Buffer.from(String(req.headers["x-elf-key"] ?? ""));
  const want = Buffer.from(key);
  return want.length > 0 && given.length === want.length && timingSafeEqual(given, want);
}
const send = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };

createServer(async (req, res) => {
  try {
    if (req.method === "GET" && req.url === "/health") {
      const list = await connections().then((c) => c.map((x) => x.provider), (e: Error) => [`error: ${e.message}`]);
      return send(res, 200, { elf: "deadline", connectors: list, policies: policies.length, pinecone });
    }
    if (req.method === "POST" && req.url === "/deadline") {
      if (!allowed(req)) return send(res, 401, { error: "only the Clerk can send me work" });
      let raw = "";
      for await (const chunk of req) { raw += chunk; if (raw.length > 200_000) return send(res, 413, { error: "too much" }); }
      const { run, today, gifts } = JSON.parse(raw) as { run: string; today: string; gifts: Gift[] };
      if (!/^[a-z0-9-]{4,40}$/.test(run) || !/^\d{4}-\d\d-\d\d$/.test(today) || !Array.isArray(gifts)) return send(res, 400, { error: "bad request" });
      return send(res, 200, { results: await work(run, today, gifts) });
    }
    if (req.method === "POST" && req.url === "/shops") {
      if (!allowed(req)) return send(res, 401, { error: "only the Clerk can send me work" });
      let raw = "";
      for await (const chunk of req) { raw += chunk; if (raw.length > 2_000) return send(res, 413, { error: "too much" }); }
      const { query } = JSON.parse(raw) as { query?: string };
      return send(res, 200, { shops: await shopsFor(String(query ?? "")) });
    }
    send(res, 404, { error: "not here" });
  } catch (e) { send(res, 500, { error: (e as Error).message }); }
}).listen(PORT, () => console.log(`deadline elf on ${PORT}`));
