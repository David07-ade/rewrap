import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { addDays, daysBetween, deadline, matchStore, parseDate, receiptRule, type Policy } from "../common/deadline.ts";

const policies = JSON.parse(readFileSync(new URL("../data/policies.json", import.meta.url), "utf8")) as Policy[];
const p = (id: string) => policies.find((x) => x.id === id)!;

test("dates add up across month and year ends", () => {
  assert.equal(addDays("2026-12-20", 15), "2027-01-04");
  assert.equal(addDays("2026-02-20", 10), "2026-03-02");
  assert.equal(daysBetween("2026-12-29", "2027-01-04"), 6);
});

test("receipt dates in the ways shops print them", () => {
  assert.equal(parseDate("Date: 2026-12-20 14:02"), "2026-12-20");
  assert.equal(parseDate("20/12/2026"), "2026-12-20");
  assert.equal(parseDate("Sold 3 Dec 2026"), "2026-12-03");
  assert.equal(parseDate("December 18th, 2026"), "2026-12-18");
  assert.equal(parseDate("no date here"), null);
});

test("what a receipt says about returns", () => {
  assert.deepEqual(receiptRule("Returns accepted within 30 days of purchase."), { days: 30 });
  assert.equal(receiptRule("CLEARANCE - FINAL SALE").finalSale, true);
  assert.equal(receiptRule("Gift returns until 31 January 2027.").until, "2027-01-31");
});

test("the policy window, the holiday extension, and the receipt beating the policy", () => {
  assert.equal(deadline("2026-12-20", p("northpole-electronics"), {}).lastDay, "2027-01-04");
  const scarf = deadline("2026-12-18", p("tinsel-thread"), {});
  assert.equal(scarf.lastDay, "2027-01-31");
  assert.equal(scarf.source, "holiday");
  assert.equal(deadline("2026-12-26", p("tinsel-thread"), {}).lastDay, "2027-01-25", "bought after the holiday window: normal 30 days");
  assert.equal(deadline("2026-12-22", p("woolly-mammoth"), { days: 14 }).lastDay, "2027-01-05", "the receipt's 14 days wins over the shop's 30");
});

test("final sale and missing facts never invent a date", () => {
  const game = deadline("2026-12-19", p("meeple-market"), receiptRule("Clearance item - final sale"));
  assert.equal(game.finalSale, true);
  assert.equal(game.lastDay, null);
  assert.equal(deadline(null, p("pageturner-books"), {}).lastDay, null);
  assert.equal(deadline("2026-12-19", null, {}).lastDay, null);
});

test("store names match with or without the ampersand, but not on a scrap of a word", () => {
  assert.equal(matchStore("TINSEL AND THREAD LTD", policies)?.id, "tinsel-thread");
  assert.equal(matchStore("Glow & Co.", policies)?.id, "glow-co");
  assert.equal(matchStore("North Pole Electronics", policies)?.id, "northpole-electronics");
  assert.equal(matchStore("Co", policies), null);
  assert.equal(matchStore("The", policies), null);
  assert.equal(matchStore("Unknown Boutique", policies), null);
});
