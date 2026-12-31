import { test } from "node:test";
import assert from "node:assert/strict";
import { check, giverName, tidySpoken } from "../head/brain.ts";
import { briefing, matchSpoken, matchAll, wakeful, type Result } from "../head/workshop.ts";
import { chunk } from "../head/voice.ts";
import { fuse } from "../common/pinecone.ts";

const RECEIPT = "NORTHPOLE ELECTRONICS\nUnit 4, Reindeer Retail Park\nDate: 20/12/2026 11:05\nWireless noise-cancelling headphones 149.00\nGIFT NOTE: For you, from Ben";

test("the AI's reading of a receipt is kept only where the receipt agrees", () => {
  const ok = check({ store: "Northpole Electronics", item: "wireless headphones", purchase_date: "2026-12-20", giver: "Ben", price: "149.00" }, RECEIPT);
  assert.equal(ok.store, "Northpole Electronics");
  assert.equal(ok.purchase_date, "2026-12-20");
  const made_up = check({ store: "Amazon", item: "headphones", purchase_date: "2026-12-28", giver: "Ben", price: "" }, RECEIPT);
  assert.equal(made_up.store, "", "a shop the receipt never names is dropped");
  assert.equal(made_up.purchase_date, "2026-12-20", "the AI's invented date is replaced by the one date the receipt prints");
  assert.equal(check({ purchase_date: "2026-05-12" }, "Date: 05/12/2026").purchase_date, "2026-12-05", "day-first, as printed: not the model's US reading");
  const two = "Date: 20/12/2026\nReturns until 31 January 2027";
  assert.equal(check({ purchase_date: "2026-12-28" }, two).purchase_date, null, "with two printed dates, a third one is still refused");
  assert.equal(check({ purchase_date: "2026-12-20" }, two).purchase_date, "2026-12-20");
  assert.equal(check({ purchase_date: "2026-12-20" }, "no dates here").purchase_date, null);
});

test("a gift note's signature becomes a name", () => {
  assert.equal(giverName("Love, Mum xx"), "Mum");
  assert.equal(giverName("from Ben!"), "Ben");
  assert.equal(giverName("Aunt Sue"), "Aunt Sue");
  assert.equal(giverName("Grandpa x"), "Grandpa");
  assert.equal(giverName("a secret Santa"), "a secret Santa");
});

test("speech is tidied into a known shape, whatever the model returns", () => {
  assert.deepEqual(tidySpoken({ kind: "command", action: "rm -rf /", target: "x" }), { kind: "command", action: "help", target: "x" });
  assert.equal(tidySpoken({ kind: "command", action: "read_note", target: "Ben" }).kind, "command");
  const g = tidySpoken({ kind: "gifts", gifts: [{ giver: "Sue", item: "scarf", feeling: "too small", want: "burn it" }, { giver: "", item: "" }] });
  assert.equal(g.kind, "gifts");
  if (g.kind === "gifts") { assert.equal(g.gifts.length, 1); assert.equal(g.gifts[0].want, "unsure"); }
});

test("what you said is matched to the right receipt", () => {
  const spoken = [{ giver: "Aunt Sue", item: "blue scarf", feeling: "too small", want: "return" }, { giver: "Grandpa", item: "cookbook", feeling: "have it", want: "return" }];
  assert.equal(matchSpoken("Lambswool scarf", "Aunt Sue", spoken)?.giver, "Aunt Sue");
  assert.equal(matchSpoken("One-Pot Winter Kitchen cookbook", "", spoken)?.giver, "Grandpa");
  assert.equal(matchSpoken("smart mug", "Chi", spoken), undefined);
});

test("one thing you said is matched to one receipt, and the item beats the name", () => {
  // You mixed up who gave the jumper: the receipt says Mum, and Aunt Sue's receipt is a scarf.
  const spoken = [{ giver: "Aunt Sue", item: "forest green jumper", feeling: "too small", want: "return" as const }];
  const got = matchAll([{ item: "Lambswool scarf", giver: "Aunt Sue" }, { item: "Forest green jumper", giver: "Mum" }], spoken);
  assert.equal(got[0], undefined, "the scarf must not take what you said about the jumper");
  assert.equal(got[1]?.item, "forest green jumper");
  // A name alone still matches when nothing else claims what you said.
  const sweater = [{ giver: "Aunt Sue", item: "woolly sweater", feeling: "itchy", want: "exchange" as const }];
  assert.equal(matchAll([{ item: "Lambswool scarf", giver: "Aunt Sue" }, { item: "smart mug", giver: "Chi" }], sweater)[0]?.item, "woolly sweater");
  // Two receipts from the same person: each spoken gift goes to its own item.
  const two = [{ giver: "Ben", item: "headphones", feeling: "love them", want: "keep" as const }, { giver: "Ben", item: "socks", feeling: "too small", want: "exchange" as const }];
  const m = matchAll([{ item: "Christmas socks", giver: "Ben" }, { item: "Wireless headphones", giver: "Ben" }], two);
  assert.deepEqual(m.map((x) => x?.item), ["socks", "headphones"]);
  // Filler words like "gift" or "set" don't make a match.
  assert.equal(matchAll([{ item: "Candle gift set", giver: "" }], [{ giver: "Dee", item: "perfume gift set", feeling: "", want: "keep" as const }])[0], undefined);
});

const r = (x: Partial<Result>): Result => ({ id: "g", item: "thing", store: "Shop", lastDay: null, daysLeft: null, reason: "", finalSale: false, found: "", conditions: "", candidates: [], ...x });
test("the briefing puts what you want to return first, most urgent first, and never forgets final sale", () => {
  const text = briefing([
    r({ item: "scarf", giver: "Aunt Sue", store: "Tinsel & Thread", lastDay: "2027-01-31", daysLeft: 33, want: "return" }),
    r({ item: "cookbook", giver: "Grandpa", store: "Pageturner Books", lastDay: "2026-12-31", daysLeft: 2, want: "return" }),
    r({ item: "headphones", store: "Northpole Electronics", lastDay: "2027-01-04", daysLeft: 6, want: "keep" }),
    r({ item: "board game", store: "Meeple Market", finalSale: true }),
  ], "2026-12-29");
  assert.ok(text.indexOf("cookbook") < text.indexOf("scarf"), "the cookbook is more urgent");
  assert.match(text, /Grandpa's cookbook goes back to Pageturner Books by Thursday 31 December/);
  assert.match(text, /Closing soon.*headphones/);
  assert.match(text, /board game was final sale/);
});

test("long speech is split at sentence ends", () => {
  const parts = chunk("One. Two two. Three three three.", 14);
  assert.deepEqual(parts, ["One. Two two.", "Three three three."]);
  assert.ok(parts.every((p) => p.length <= 18));
});

test("reciprocal rank fusion rewards being high in both lists", () => {
  const out = fuse([[{ _id: "a" }, { _id: "b" }], [{ _id: "b" }, { _id: "c" }]]);
  assert.equal(out[0]._id, "b");
  assert.deepEqual(out.map((x) => x._id).sort(), ["a", "b", "c"]);
});

test("givers' names are capitalised the way people write them", async () => {
  const { titleName } = await import("../head/workshop.ts");
  assert.equal(titleName("aunt sue"), "Aunt Sue");
  assert.equal(titleName("Aunt sue"), "Aunt Sue");
  assert.equal(titleName("someone at work"), "Someone at work");
  assert.equal(titleName("McKenzie"), "McKenzie");
});

test("a helper Sprite that is still waking up is tried again, but a real refusal is not", async () => {
  let n = 0;
  const waking = (async () => { n++; return n < 3 ? new Response("waking", { status: 502 }) : new Response("{}", { status: 200 }); }) as typeof fetch;
  const r = await wakeful("https://x/deadline", { method: "POST" }, waking, [1, 1, 1]);
  assert.equal(r.status, 200); assert.equal(n, 3);
  let m = 0;
  const refuses = (async () => { m++; return new Response("no", { status: 401 }); }) as typeof fetch;
  assert.equal((await wakeful("https://x", {}, refuses, [1, 1, 1])).status, 401); assert.equal(m, 1);
  let k = 0;
  const down = (async () => { k++; throw new TypeError("fetch failed"); }) as typeof fetch;
  await assert.rejects(wakeful("https://x", {}, down, [1, 1]), /fetch failed/); assert.equal(k, 3);
});
