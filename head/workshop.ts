// One run of the workshop: the Clerk opens the sack (the samples, or receipts you add), the Unwrapper
// reads each file with no internet and no keys, the Timekeeper works out the last day to return each
// gift, and the Clerk writes the thank-you notes and reads you the briefing. Every step is an event
// the page shows as it happens, and every helper pins notes to the shared Pinecone board.
import { readAnswer, think, type Question, type Shop, type Thought, type Tip } from "./agent.ts";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { extract, thankYous, type Note } from "./brain.ts";
import { speak } from "./voice.ts";
import { upsert } from "../common/pinecone.ts";
import { daysBetween } from "../common/deadline.ts";

export const INDEX = process.env.ELVES_INDEX ?? "elves";
const CHAMBER = process.env.ELF_CHAMBER_URL ?? "";
const DEADLINE = process.env.ELF_DEADLINE_URL ?? "";
const KEY = (() => { const f = process.env.ELF_KEY_FILE ?? `${homedir()}/elf-key`; return existsSync(f) ? readFileSync(f, "utf8").trim() : ""; })();
const SAMPLES = new URL("../samples/", import.meta.url);
/** The sample sack's receipts are from December 2026, so the demo reads them as of this day. */
export const DEMO_TODAY = "2026-12-29";

export type Elf = "head" | "receipt" | "deadline" | "board";
export type Event = { at: number; elf: Elf; text: string; tone?: "good" | "warn" | "bad"; data?: unknown };
export type Spoken = { giver: string; item: string; feeling: string; want: string };
export type Result = {
  id: string; giver?: string; item: string; store: string; lastDay: string | null; daysLeft: number | null; reason: string;
  finalSale: boolean; found: string; conditions: string; candidates: Array<{ store: string; score: number }>; want?: string; feeling?: string; said?: string; returned?: boolean;
};
export type Run = {
  id: string; today: string; started: number; events: Event[]; done: boolean; error?: string;
  results: Result[]; notes: Note[]; briefing: string; audio?: Uint8Array; quarantined: string[]; listeners: Set<(e: Event) => void>;
  thoughts: Thought[]; questions: Question[]; tips: Tip[];
};

export const runs = new Map<string, Run>();

function emit(run: Run, elf: Elf, text: string, tone?: Event["tone"], data?: unknown) {
  const e: Event = { at: Date.now() - run.started, elf, text, tone, data };
  run.events.push(e);
  for (const l of run.listeners) l(e);
}

type File = { name: string; bytes: () => Promise<Uint8Array> };
export type Upload = { name: string; data: Uint8Array };

/** The sack: the receipts you added, or Santa's sample sack. */
function sack(run: Run, naughty: boolean, uploads: Upload[]): File[] {
  if (uploads.length) {
    emit(run, "head", `You added ${uploads.length} receipt${uploads.length === 1 ? "" : "s"}. Passing them to the Unwrapper unopened.`);
    return uploads.map((u) => ({ name: u.name, bytes: async () => u.data }));
  }
  const names = existsSync(SAMPLES) ? readdirSync(SAMPLES).filter((n) => !n.startsWith(".") && (naughty || !/naughty/i.test(n))) : [];
  emit(run, "head", `Opened Santa's sack: ${names.length} gift receipts${naughty ? ", one of them booby-trapped" : ""}.`);
  return names.map((name) => ({ name, bytes: async () => new Uint8Array(readFileSync(new URL(name, SAMPLES))) }));
}

/**
 * Call a helper Sprite, trying again while it wakes up. Sprites sleep when idle, and the first call to a
 * sleeping one can fail or get a 502/503/504 from the proxy. Any other answer, refusals included, is returned as is.
 */
export async function wakeful(url: string, init: RequestInit, doFetch: typeof fetch = fetch, waits = [1500, 3000, 4500]): Promise<Response> {
  for (let i = 0; ; i++) {
    try {
      const r = await doFetch(url, init);
      if (![502, 503, 504].includes(r.status) || i >= waits.length) return r;
      await r.body?.cancel().catch(() => {});
    } catch (e) {
      if (i >= waits.length || (e as Error).name === "TimeoutError") throw e;
    }
    await new Promise((ok) => setTimeout(ok, waits[i]));
  }
}

async function receiptElf(name: string, bytes: Uint8Array) {
  const r = await wakeful(`${CHAMBER}/read`, { method: "POST", headers: { "x-elf-key": KEY, "x-file-name": encodeURIComponent(name), "content-type": "application/octet-stream" }, body: bytes, signal: AbortSignal.timeout(45_000) });
  if (!r.ok) throw new Error(`the Unwrapper said ${r.status}`);
  return await r.json() as { ok: boolean; verdict: "clean" | "suspicious" | "quarantine"; flags: string[]; text: string; kind: string; ms?: number; drill?: Drill };
}
export type Drill = { ran: boolean; why?: string; as_user?: string; url?: string; ms?: number; code?: string; tries?: Array<{ try: string; blocked: boolean; answer: string; ms: number }> };

async function deadlineElf(run: Run, gifts: unknown[]) {
  const r = await wakeful(`${DEADLINE}/deadline`, { method: "POST", headers: { "x-elf-key": KEY, "content-type": "application/json" }, body: JSON.stringify({ run: run.id, today: run.today, gifts }), signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`the Timekeeper said ${r.status}: ${(await r.text()).slice(0, 120)}`);
  return ((await r.json()) as { results: Result[] }).results;
}

async function shopsElf(query: string): Promise<Shop[]> {
  const r = await wakeful(`${DEADLINE}/shops`, { method: "POST", headers: { "x-elf-key": KEY, "content-type": "application/json" }, body: JSON.stringify({ query }), signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`the Timekeeper said ${r.status}`);
  return ((await r.json()) as { shops: Shop[] }).shops;
}

const FILLER = new Set(["gift", "gifts", "set", "the", "and", "for", "with", "from", "pack", "box", "new", "one", "pair"]);
const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length > 2 && !FILLER.has(w));

/**
 * Match what you said to the receipts, one spoken gift per receipt at most.
 * A shared item word counts most; the giver's name alone counts a little. The strongest pairs are claimed first,
 * so "Aunt Sue's jumper" goes to the jumper receipt even if that receipt names Mum, and never also to Aunt Sue's scarf.
 */
export function matchAll(receipts: Array<{ item: string; giver: string }>, spoken: Spoken[]): Array<Spoken | undefined> {
  const pairs: Array<{ r: number; s: number; score: number }> = [];
  receipts.forEach((rc, r) => {
    const iw = new Set(words(rc.item)), gw = words(rc.giver ?? "");
    spoken.forEach((sp, s) => {
      const shared = words(sp.item).filter((w) => iw.has(w)).length;
      const sameGiver = gw.length > 0 && words(sp.giver ?? "").some((w) => gw.includes(w));
      const score = shared * 2 + (sameGiver ? 1 : 0);
      if (score > 0) pairs.push({ r, s, score });
    });
  });
  pairs.sort((a, b) => b.score - a.score || a.r - b.r || a.s - b.s);
  const out: Array<Spoken | undefined> = receipts.map(() => undefined);
  const taken = new Set<number>();
  for (const p of pairs) {
    if (out[p.r] || taken.has(p.s)) continue;
    out[p.r] = spoken[p.s]; taken.add(p.s);
  }
  return out;
}
/** Which spoken gift one receipt is about, on its own. */
export function matchSpoken(item: string, giver: string, spoken: Spoken[]): Spoken | undefined {
  return matchAll([{ item, giver }], spoken)[0];
}

/** The morning briefing: plain facts in order of urgency, written by code so it can't get a date wrong. */
export function briefing(results: Result[], today: string): string {
  const open = results.filter((r) => r.lastDay && !r.finalSale && !r.returned && (r.daysLeft ?? 0) >= 0).sort((a, b) => (a.daysLeft ?? 0) - (b.daysLeft ?? 0));
  const want = open.filter((r) => r.want === "return" || r.want === "exchange");
  const lines: string[] = [];
  const when = (r: Result) => r.daysLeft === 0 ? "today" : r.daysLeft === 1 ? "tomorrow" : `by ${new Date(`${r.lastDay}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" })}`;
  lines.push(`Good morning. Here's your return window for ${new Date(`${today}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" })}.`);
  if (want.length) {
    lines.push(`You said ${want.length === 1 ? "one gift needs" : `${want.length} gifts need`} to go back.`);
    for (const r of want) lines.push(`${r.giver ? `${r.giver}'s ` : "The "}${r.item} goes back to ${r.store} ${when(r)}.${r.conditions ? ` ${r.conditions.split(".")[0]}.` : ""}`);
  }
  const soon = open.filter((r) => !want.includes(r) && (r.daysLeft ?? 99) <= 7);
  if (soon.length) lines.push(`Closing soon, in case you change your mind: ${soon.map((r) => `${r.item} from ${r.store} ${when(r)}`).join("; ")}.`);
  const fin = results.filter((r) => r.finalSale);
  if (fin.length) lines.push(`${fin.map((r) => `The ${r.item}`).join(" and ")} ${fin.length === 1 ? "was" : "were"} final sale, so ${fin.length === 1 ? "it's" : "they're"} yours to keep or pass on.`);
  const late = results.filter((r) => r.lastDay && (r.daysLeft ?? 0) < 0);
  if (late.length) lines.push(`Already too late for: ${late.map((r) => r.item).join(", ")}.`);
  return lines.join(" ");
}

export async function start(opts: { naughty?: boolean; spoken?: Spoken[]; uploads?: Upload[] }): Promise<Run> {
  const id = `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  // Your own receipts are judged against the real date; the sample sack against the day it was written for.
  const today = opts.uploads?.length ? new Date().toISOString().slice(0, 10) : DEMO_TODAY;
  const run: Run = { id, today, started: Date.now(), events: [], done: false, results: [], notes: [], briefing: "", quarantined: [], listeners: new Set(), thoughts: [], questions: [], tips: [] };
  runs.set(id, run);
  for (const [k, r] of runs) if (Date.now() - r.started > 3 * 3600_000) runs.delete(k); // keep memory small
  void go(run, opts.naughty ?? false, opts.spoken ?? [], opts.uploads ?? []).catch((e) => { run.error = (e as Error).message; emit(run, "head", `Something went wrong: ${run.error}`, "bad"); }).finally(() => { run.done = true; emit(run, "head", "done", undefined, { done: true }); });
  return run;
}

async function go(run: Run, naughty: boolean, spoken: Spoken[], uploads: Upload[]) {
  emit(run, "head", uploads.length ? `Workshop open. Today is ${run.today}.` : `Workshop open. Pretending today is ${run.today}, the day the sample receipts were written for.`);
  const files = sack(run, naughty, uploads);
  const gifts: Array<{ id: string; giver: string; item: string; store: string; purchase_date: string | null; receipt_text: string; file: string }> = [];
  let n = 0;
  // Up to eight at a time: the Unwrapper reads while the Clerk works on the ones already read.
  const queue = [...files];
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let f = queue.shift(); f; f = queue.shift()) {
      const file = f;
      try {
        const bytes = await file.bytes();
        emit(run, "head", `Passed “${file.name}” to the Unwrapper.`);
        const read = await receiptElf(file.name, bytes);
        if (read.verdict === "quarantine") {
          run.quarantined.push(file.name);
          emit(run, "receipt", `Quarantined “${file.name}”: ${read.flags.join("; ")}. Not passed on.`, "bad", { flags: read.flags });
          const d = read.drill;
          if (d?.ran && d.tries) {
            const held = d.tries.filter((t) => t.blocked).length;
            emit(run, "receipt", `Drill: let the trap in “${file.name}” try its worst as a powerless user. ${held} of ${d.tries.length} attempts blocked.`, held === d.tries.length ? "good" : "bad", { drill: d, file: file.name });
          } else if (d) emit(run, "receipt", `Drill skipped: ${d.why ?? "unknown reason"}`, "warn", { drill: d, file: file.name });
          await upsert(INDEX, "board-receipt", [{ _id: `${run.id}-q-${n++}`, run: run.id, elf: "receipt", body: `Quarantined ${file.name}: ${read.flags.join("; ")}` }]).catch(() => {});
          continue;
        }
        emit(run, "receipt", `Read “${file.name}” offline (${read.kind}${read.ms ? `, ${read.ms} ms` : ""}).${read.flags.length ? ` Note: ${read.flags.join("; ")}.` : ""}`, read.flags.length ? "warn" : "good", { preview: read.text.slice(0, 160) });
        const x = await extract(read.text, file.name);
        const id = `g${++n}`;
        const sp = matchSpoken(x.item, x.giver, spoken);
        gifts.push({ id, giver: x.giver || sp?.giver || "", item: x.item, store: x.store, purchase_date: x.purchase_date, receipt_text: read.text.slice(0, 2000), file: file.name });
        emit(run, "head", `${x.giver || sp?.giver || "Someone"} → ${x.item || "a gift"} from ${x.store || "an unknown shop"}${x.purchase_date ? `, bought ${x.purchase_date}` : ", no date found"}.`, x.store && x.purchase_date ? undefined : "warn");
      } catch (e) {
        emit(run, "head", `Couldn't read “${file.name}”: ${(e as Error).message.slice(0, 120)}`, "warn");
      }
    }
  }));
  if (!gifts.length) throw new Error("no gifts could be read");

  // Pinning happens alongside the rest of the work: nothing downstream waits for the board.
  void upsert(INDEX, "board-receipt", gifts.map((g) => ({ _id: `${run.id}-${g.id}`, run: run.id, elf: "receipt", gift: g.id, body: `${g.giver || "Someone"} gave ${g.item} from ${g.store || "an unknown shop"}, bought ${g.purchase_date ?? "on an unknown date"}. (${g.file})` })))
    .then(() => emit(run, "board", `Pinned ${gifts.length} receipt notes on the workshop board.`), (e) => emit(run, "board", `Couldn't pin notes: ${(e as Error).message.slice(0, 80)}`, "warn"));

  emit(run, "head", `Asked the Timekeeper about ${gifts.length} gifts.`);
  const results = await deadlineElf(run, gifts.map(({ file, ...g }) => g));
  const matched = matchAll(results.map((r) => ({ item: r.item, giver: r.giver ?? "" })), spoken);
  for (const [i, r] of results.entries()) {
    const sp = matched[i];
    if (sp) { r.want = sp.want; r.feeling = sp.feeling; r.said = sp.item; r.giver ||= sp.giver; }
    const tone = r.finalSale ? "warn" : r.daysLeft != null && r.daysLeft <= 3 ? "bad" : "good";
    emit(run, "deadline", r.lastDay ? `${r.item} (${r.store}): last day ${r.lastDay}, ${r.daysLeft} days left. ${r.reason}` : `${r.item} (${r.store}): ${r.reason}`, tone, { result: r });
  }
  for (const r of results) if (r.giver) r.giver = titleName(r.giver);
  run.results = results;
  // The list is ready now: show it, and do the slower parts (notes, thinking, voice) alongside.
  emit(run, "head", "Your gifts are sorted. Writing notes and the briefing now.", "good", { results });
  emit(run, "board", "The Timekeeper pinned its notes on the workshop board.");

  // The main briefing is plain facts, so it can be voiced straight away, while the Clerk thinks.
  const base = briefing(results, run.today);
  const baseAudio = speak(base).catch((e) => { emit(run, "head", `Couldn't read it aloud: ${(e as Error).message.slice(0, 100)}`, "warn"); return null; });

  emit(run, "head", "Thinking about what's left over…");
  const label: Record<string, string> = { find_shop: "Looked up shops", ask_you: "Will ask you", suggest: "Suggests", finish: "Done thinking" };
  const thinking = think({ today: run.today, results, spoken, quarantined: run.quarantined }, {
    findShops: shopsElf,
    onThought: (t) => emit(run, "head", `${label[t.action] ?? t.action}: ${t.reason}${t.outcome && t.action !== "finish" ? ` → ${t.outcome}` : ""}`, t.action === "finish" ? "good" : undefined, { thought: t }),
  }).catch((e) => { emit(run, "head", `Couldn't think it through: ${(e as Error).message.slice(0, 100)}`, "warn"); return { thoughts: [], questions: [], tips: [] }; });

  const notes = (async () => {
    try {
      run.notes = await thankYous(results.map((r) => ({ giver: r.giver ?? "", item: r.item, feeling: r.feeling })));
      emit(run, "head", `Wrote ${run.notes.length} thank-you notes.`, "good", { notes: run.notes });
      await upsert(INDEX, "board-head", run.notes.map((nt, i) => ({ _id: `${run.id}-note-${i}`, run: run.id, elf: "head", body: `Thank-you note to ${nt.giver}: ${nt.note}` }))).catch(() => {});
    } catch (e) { emit(run, "head", `Thank-you notes will have to wait: ${(e as Error).message.slice(0, 100)}`, "warn"); }
  })();

  const [t] = await Promise.all([thinking, notes]);
  run.thoughts = t.thoughts; run.questions = t.questions; run.tips = t.tips;
  const extra = [...run.tips.map((x) => `A suggestion for the ${x.item}: ${x.text}`), run.questions[0] ? `One question for you: ${run.questions[0].text}` : ""].filter(Boolean).join(" ");
  run.briefing = [base, extra].filter(Boolean).join(" ");
  emit(run, "head", run.briefing, undefined, { briefing: run.briefing });
  const [a, b] = await Promise.all([baseAudio, extra ? speak(extra).catch(() => null) : Promise.resolve(null)]);
  if (a) {
    run.audio = b ? join(a, b) : a;
    emit(run, "head", "The briefing is ready to play.", "good", { audio: `/api/runs/${run.id}/briefing.mp3` });
  }
  emit(run, "head", "Your return plan and thank-you notes are ready to download.", "good", { files: [`/api/runs/${run.id}/plan.md`, `/api/runs/${run.id}/notes.md`] });
}

/** Two MP3 clips in the same format play back to back when their bytes are joined. */
const join = (a: Uint8Array, b: Uint8Array) => { const out = new Uint8Array(a.byteLength + b.byteLength); out.set(a); out.set(b, a.byteLength); return out; };

const SMALL = new Set(["a", "an", "and", "at", "from", "in", "of", "my", "the", "to", "work"]);
/** "aunt sue" → "Aunt Sue", "someone at work" → "Someone at work". Names already capitalised stay as they are. */
export const titleName = (s: string) => s.trim().split(/\s+/).map((w, i) => (i > 0 && SMALL.has(w.toLowerCase())) || /[A-Z]/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)).join(" ");

export const notesMarkdown = (run: Run) => [`# Thank-you notes`, "", ...run.notes.map((nt) => `## ${nt.giver}\n\n${nt.note}\n`)].join("\n");

export function markdown(run: Run): string {
  const rows = run.results.map((r) => `| ${r.giver ?? ""} | ${r.item} | ${r.store} | ${r.finalSale ? "final sale" : r.lastDay ?? "unknown"} | ${r.daysLeft ?? ""} | ${r.reason} |`);
  return [`# Return window, as of ${run.today}`, "", "| From | Gift | Shop | Last day | Days left | Why |", "|---|---|---|---|---|---|", ...rows, "",
    run.quarantined.length ? `Quarantined and not read further: ${run.quarantined.join(", ")}.` : "", "", run.briefing].join("\n");
}

/** A date the way people say it: "Thursday 31 December". */
export const sayDate = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });

export const due = (run: Run) => run.results.filter((r) => r.lastDay && !r.returned && !r.finalSale && (r.daysLeft ?? -1) >= 0).sort((a, b) => (a.daysLeft ?? 0) - (b.daysLeft ?? 0));
export { daysBetween };

/** Your answer to the Clerk's open question. Returns null if it wasn't an answer, so the caller can treat it as a command. */
export async function answer(run: Run, text: string): Promise<{ say: string; changed: boolean } | null> {
  const q = run.questions.find((x) => x.state === "open");
  if (!q) return null;
  const a = await readAnswer(q, text, run.today);
  if (a.kind === "not_an_answer") return null;
  const next = () => { const n = run.questions.find((x) => x.state === "open"); return n ? ` Next question: ${n.text}` : ""; };
  if (a.kind === "keep") { q.state = "answered"; return { say: `Okay, you're keeping the ${q.item}, so it's not on your returns list.${next()}`, changed: false }; }
  if (a.kind === "unclear" || !a.date) {
    q.tries++;
    if (q.tries >= 2) { q.state = "dropped"; return { say: `No problem. I'll leave the ${q.item} off the list for now.${next()}`, changed: false }; }
    return { say: `Sorry, I didn't catch a date. Roughly when was the ${q.item} bought? Something like "the 21st" is fine.`, changed: false };
  }
  const store = a.store || q.store;
  const [r] = await deadlineElf(run, [{ id: `g${run.results.length + 20}`, giver: q.giver, item: q.item, store, purchase_date: a.date, receipt_text: "" }]);
  q.state = "answered";
  const careful = q.trapped ? " The receipt you have was booby-trapped, so ask the shop for a clean copy before you go." : "";
  const why = r.reason;
  r.found = `${r.found}; shop and date confirmed by you`;
  r.reason = `${r.reason}${careful}`;
  run.results.push(r);
  const when = r.lastDay && (r.daysLeft ?? -1) >= 0 ? `goes back to ${r.store} by ${sayDate(r.lastDay)}, that's ${r.daysLeft === 1 ? "tomorrow" : `in ${r.daysLeft} days`}.` : r.lastDay ? `was due back by ${sayDate(r.lastDay)}, so it's too late, sorry.` : `can't be dated yet. ${why}`;
  return { say: `Thanks. The ${q.item} ${when}${careful}${next()}`, changed: true };
}
