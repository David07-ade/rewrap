// The last day a gift can go back. Plain date arithmetic, so the answer can be checked and tested.
// What the receipt itself says beats the store's general policy; a holiday extension only ever helps.

export type Policy = {
  id: string; store: string; aliases?: string[]; category?: string; window_days: number;
  holiday?: { from: string; to: string; until: string } | null; final_sale_words?: string[]; conditions?: string; body?: string;
};
export type ReceiptRule = { days?: number; until?: string; finalSale?: boolean };
export type Deadline = {
  lastDay: string | null; source: "receipt" | "policy" | "holiday" | "none"; reason: string; finalSale: boolean;
};

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/** Add days to a YYYY-MM-DD date, in calendar days (no time zones involved). */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);
}

/** A date written on a receipt (2026-12-20, 20/12/2026, 20 Dec 2026, December 20, 2026) as YYYY-MM-DD. */
export function parseDate(text: string): string | null {
  const t = text.toLowerCase();
  let m = t.match(/\b(20\d\d)-(\d\d)-(\d\d)\b/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = t.match(/\b(\d{1,2})[/.](\d{1,2})[/.](20\d\d)\b/);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`; // day first, as most of the world writes it
  m = t.match(/\b(\d{1,2})(?:st|nd|rd|th)? (jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*,? (20\d\d)\b/);
  if (m) return `${m[3]}-${String(MONTHS.findIndex((x) => x.startsWith(m![2])) + 1).padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  m = t.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* (\d{1,2})(?:st|nd|rd|th)?,? (20\d\d)\b/);
  if (m) return `${m[3]}-${String(MONTHS.findIndex((x) => x.startsWith(m![1])) + 1).padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  return null;
}

/** What a receipt says about returns, if anything. */
export function receiptRule(text: string): ReceiptRule {
  const t = text.toLowerCase().replace(/\s+/g, " ");
  const rule: ReceiptRule = {};
  if (/\b(final sale|non[- ]?returnable|no returns|clearance)\b/.test(t)) rule.finalSale = true;
  const days = t.match(/(?:within|in|up to) (\d{1,3}) days/);
  if (days) rule.days = Number(days[1]);
  const until = t.match(/(?:return(?:s|ed)?|refund|exchange)[^.]{0,40}?(?:until|by|before) ([^.\n]{6,30})/);
  if (until) rule.until = parseDate(until[1]) ?? undefined;
  return rule;
}

/** The last day to return a gift bought on `purchase`, from the receipt and the store's policy. */
export function deadline(purchase: string | null, policy: Policy | null, rule: ReceiptRule, item = ""): Deadline {
  const finalSale = Boolean(rule.finalSale) || Boolean(policy?.final_sale_words?.some((w) => item.toLowerCase().includes(w)));
  if (finalSale) return { lastDay: null, source: rule.finalSale ? "receipt" : "policy", reason: "Final sale: it can't be returned. Keep it, or pass it on.", finalSale: true };
  if (rule.until) return { lastDay: rule.until, source: "receipt", reason: `The receipt says returns until ${rule.until}.`, finalSale: false };
  if (!purchase) return { lastDay: null, source: "none", reason: "No purchase date found, so the deadline can't be worked out. Check the receipt.", finalSale: false };
  const days = rule.days ?? policy?.window_days;
  if (!days) return { lastDay: null, source: "none", reason: "No return rule found for this shop. Ask them before it's too late.", finalSale: false };
  const normal = addDays(purchase, days);
  const h = policy?.holiday;
  if (h && purchase >= h.from && purchase <= h.to && h.until > normal) {
    return { lastDay: h.until, source: "holiday", reason: `Holiday gift: ${policy!.store} extends returns to ${h.until} (normally ${days} days).`, finalSale: false };
  }
  const where = rule.days ? "the receipt" : `${policy!.store}'s policy`;
  return { lastDay: normal, source: rule.days ? "receipt" : "policy", reason: `${days} days from purchase, per ${where}.`, finalSale: false };
}

/** The policy for a store name, matching the name or a known alias, ignoring case and punctuation. */
export function matchStore(name: string, policies: Policy[]): Policy | null {
  const clean = (s: string) => s.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, " ").trim();
  const n = clean(name);
  if (n.length < 3) return null;
  // Whole words only, so "co" or "the" can't match half the shops; a short name has to match exactly.
  const within = (hay: string, needle: string) => needle.length >= 4 && ` ${hay} `.includes(` ${needle} `);
  return policies.find((p) => [p.store, ...(p.aliases ?? [])].some((a) => { const c = clean(a); return n === c || within(n, c) || within(c, n); })) ?? null;
}
