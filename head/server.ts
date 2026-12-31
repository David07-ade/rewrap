// The Clerk's front door: the page, a live feed of every helper's work, and voice in and out.
// Public, so judges can try it with no sign-in; every costly route is rate-limited.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname } from "node:path";
import { randomBytes } from "node:crypto";
import { connections } from "../common/gateway.ts";
import { hybrid, fields } from "../common/pinecone.ts";
import { understand } from "./brain.ts";
import { listen, speak } from "./voice.ts";
import { signSession, readSession, cookie, authorizeUrl, exchangeCode, rememberUser, loadAccount, saveSack, forget, asOf, SESSION_DAYS, type WorkOS } from "./accounts.ts";
import { runs, start, due, sayDate, markdown, notesMarkdown, answer, INDEX, type Run, type Spoken, type Upload } from "./workshop.ts";

const PORT = Number(process.env.PORT ?? 8080);
const PUBLIC = new URL("./public/", import.meta.url);
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml", ".png": "image/png", ".mp3": "audio/mpeg", ".ico": "image/x-icon", ".webmanifest": "application/manifest+json" };
export const SAMPLE_SPEECH = "Okay Rewrap. Aunt Sue gave me a blue scarf, it's lovely but way too small, so that has to go back. My friend Ben gave me noise cancelling headphones. I love them, so I'm keeping those. Grandpa gave me a cookbook, I already have it, so I'd like to return it. Mum's jumper is the wrong size, I'll swap it for a bigger one. Ada gave me a board game, but we already have it. Oh, and someone at work gave me a pine candle for Secret Santa. It smells way too strong, so I'd like to take it back.";

// ---- small helpers ----
const send = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(body)); };
const audio = (res: ServerResponse, mp3: Uint8Array) => { res.writeHead(200, { "content-type": "audio/mpeg", "content-length": mp3.byteLength, "cache-control": "no-store" }); res.end(mp3); };
async function body(req: IncomingMessage, max: number): Promise<Uint8Array> {
  const parts: Buffer[] = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > max) throw Object.assign(new Error("That's too big."), { status: 413 }); parts.push(c); }
  return new Uint8Array(Buffer.concat(parts));
}
const ip = (req: IncomingMessage) => String(req.headers["fly-client-ip"] ?? req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "?").split(",")[0].trim();
const hits = new Map<string, number[]>();
/** At most `max` of `what` per visitor per hour, and `all` for everyone together, so a demo can't run up a bill. */
function allow(req: IncomingMessage, what: string, max: number, all: number): boolean {
  const now = Date.now(), keep = (k: string) => (hits.get(k) ?? []).filter((t) => now - t < 3600_000);
  const mine = keep(`${what}:${ip(req)}`), everyone = keep(`${what}:*`);
  if (mine.length >= max || everyone.length >= all) return false;
  hits.set(`${what}:${ip(req)}`, [...mine, now]); hits.set(`${what}:*`, [...everyone, now]);
  return true;
}
// ---- optional sign-in ----
// Sign-in is switched on only when a WorkOS file is on this Sprite. Guests never need it.
const WORKOS: WorkOS | null = (() => { const f = process.env.ELF_WORKOS_FILE ?? `${homedir()}/workos.json`; try { const c = JSON.parse(readFileSync(f, "utf8")); return c.client_id && c.api_key ? c : null; } catch { return null; } })();
const SESSION_SECRET = (() => {
  const f = process.env.ELF_SESSION_FILE ?? `${homedir()}/session-secret`;
  if (!existsSync(f)) writeFileSync(f, randomBytes(32).toString("hex"), { mode: 0o600 });
  return readFileSync(f, "utf8").trim();
})();
const ACCOUNTS = process.env.ELF_ACCOUNTS_DIR ?? `${homedir()}/elves-data/accounts`;
const PUBLIC_URL = (process.env.ELF_PUBLIC_URL ?? "").replace(/\/$/, "");
const today = () => new Date().toISOString().slice(0, 10);
const setCookie = (name: string, value: string, maxAge: number) => `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
const who = (req: IncomingMessage) => readSession(cookie(req.headers.cookie, "elf_session"), SESSION_SECRET);
const redirect = (res: ServerResponse, to: string, cookies: string[] = []) => { res.writeHead(302, { location: to, "set-cookie": cookies, "cache-control": "no-store" }); res.end(); };
const sackOf = (run: Run) => ({ id: run.id, saved: new Date().toISOString(), today: run.today, results: run.results, notes: run.notes, briefing: run.briefing });

// Spoken replies are made only from text this server wrote, so the voice can't be used to read out anything.
const said = new Map<string, { text: string; mp3?: Uint8Array }>();
function sayLater(text: string): string { const id = randomBytes(8).toString("hex"); said.set(id, { text }); if (said.size > 300) said.delete(said.keys().next().value!); return `/api/said/${id}.mp3`; }

const fuzzy = (a: string, b: string) => { const w = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((x) => x.length > 2); return w(a).some((x) => w(b).includes(x)); };

/** Do what a voice (or keyboard) command asked, and say what happened. */
function command(run: Run | undefined, action: string, target: string): { say: string; changed?: boolean } {
  if (action === "help") return { say: "You can say things like: what's due first, read Ben's note, mark the scarf returned, or read the briefing. Or just tell me who gave you what." };
  if (!run || !run.results.length) return { say: "Open Santa's sack first, or tell me what you got, and I'll get the helpers working." };
  if (action === "read_briefing") return { say: run.briefing };
  if (action === "whats_due") {
    const d = due(run);
    if (!d.length) return { say: "Nothing is waiting to go back. Enjoy your presents." };
    const r = d[0];
    return { say: `First up: ${r.giver ? `${r.giver}'s ` : "the "}${r.said ?? r.item} goes back to ${r.store} by ${sayDate(r.lastDay!)}, that's ${r.daysLeft === 0 ? "today" : r.daysLeft === 1 ? "tomorrow" : `in ${r.daysLeft} days`}.${d.length > 1 ? ` Then ${d.slice(1, 3).map((x) => `the ${x.said ?? x.item} by ${sayDate(x.lastDay!)}`).join(", and ")}.` : ""}` };
  }
  if (action === "read_note") {
    const n = run.notes.find((x) => fuzzy(x.giver, target)) ?? (target ? undefined : run.notes[0]);
    return n ? { say: `Here's your note to ${n.giver}. ${n.note}` } : { say: `I don't have a note for ${target || "that person"} yet. The notes are for: ${run.notes.map((x) => x.giver).join(", ")}.` };
  }
  if (action === "mark_returned") {
    // Match the words the receipt used, the words you used, the shop, or who gave it.
    const r = run.results.find((x) => [x.item, x.said ?? "", x.store, x.giver ?? ""].some((w) => fuzzy(w, target)));
    if (!r) return { say: `I couldn't find ${target || "that gift"}. Try saying the gift's name, like the scarf.` };
    r.returned = true;
    return { say: `Done. I've marked ${r.giver ? `${r.giver}'s ` : "the "}${r.item} as returned.`, changed: true };
  }
  return { say: "Sorry, I didn't catch what you'd like me to do. Say help to hear what I can do." };
}

async function health() {
  const peek = async (url: string | undefined) => {
    if (!url) return { error: "not set" };
    try { const r = await fetch(`${url}/health`, { signal: AbortSignal.timeout(15_000) }); return await r.json(); } catch (e) { return { error: (e as Error).message }; }
  };
  const [mine, receipt, deadline] = await Promise.all([connections().then((c) => c.map((x) => x.provider), (e: Error) => [`error: ${e.message}`]), peek(process.env.ELF_CHAMBER_URL), peek(process.env.ELF_DEADLINE_URL)]);
  return { head: { elf: "head", connectors: mine }, receipt, deadline };
}

/** What Rewrap does with something you said or typed: answer the Clerk's question, run a command, or note gifts. */
async function heardText(transcript: string, run: Run | undefined) {
  // If the Clerk asked you something, this is probably your answer.
  const replied = run ? await answer(run, transcript) : null;
  if (run && replied) return { transcript, spoken: null, ...replied, audio: sayLater(replied.say), results: run.results, questions: run.questions };
  const spoken = await understand(transcript);
  const out = spoken.kind === "command" ? command(run, spoken.action, spoken.target) : { say: spoken.gifts.length ? `Got it: ${spoken.gifts.map((g) => `${g.item} from ${g.giver}`).join("; ")}. Open the sack and I'll match them to the receipts.` : "I didn't catch a gift there. Try something like: Aunt Sue gave me a scarf, it's too small." };
  return { transcript, spoken, ...out, audio: sayLater(out.say), results: run?.results };
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://elf");
  const p = url.pathname;
  try {
    if (req.method === "GET" && p === "/api/health") return send(res, 200, await health());

    if (req.method === "POST" && p === "/api/runs") {
      if (!allow(req, "run", 8, 120)) return send(res, 429, { error: "The helpers have done 8 runs for you this hour. They need a cocoa break: try again later." });
      const b = JSON.parse(new TextDecoder().decode(await body(req, 14 * 1024 * 1024)) || "{}") as { naughty?: boolean; spoken?: Spoken[]; files?: Array<{ name?: string; data?: string }> };
      // Receipts you add arrive as base64 and go to the Unwrapper unopened: at most 6 files, 2 MB each.
      const uploads: Upload[] = (Array.isArray(b.files) ? b.files.slice(0, 6) : []).map((f) => ({ name: String(f.name ?? "receipt").slice(0, 80), data: new Uint8Array(Buffer.from(String(f.data ?? ""), "base64")) }));
      if (uploads.some((u) => u.data.byteLength === 0 || u.data.byteLength > 2 * 1024 * 1024)) return send(res, 400, { error: "Each receipt must be a photo or PDF under 2 MB." });
      const run = await start({ naughty: Boolean(b.naughty) && !uploads.length, spoken: Array.isArray(b.spoken) ? b.spoken.slice(0, 15) : [], uploads });
      return send(res, 200, { id: run.id });
    }

    // ---- sign-in (optional) ----
    if (req.method === "GET" && p === "/api/me") {
      const uid = who(req), acct = uid ? loadAccount(ACCOUNTS, uid) : null;
      return send(res, 200, { enabled: Boolean(WORKOS), signedIn: Boolean(acct), name: acct?.user.name ?? null, email: acct?.user.email ?? null });
    }
    if (req.method === "GET" && p === "/auth/sign-in") {
      if (!WORKOS || !PUBLIC_URL) return redirect(res, "/?signin=off");
      const run = url.searchParams.get("run") ?? "";
      const nonce = randomBytes(16).toString("hex");
      const state = /^run-[a-z0-9-]+$/.test(run) ? `${nonce}.${run}` : nonce;
      return redirect(res, authorizeUrl(WORKOS, `${PUBLIC_URL}/auth/callback`, state), [setCookie("elf_state", nonce, 600)]);
    }
    if (req.method === "GET" && p === "/auth/callback") {
      if (!WORKOS) return redirect(res, "/?signin=off");
      const [nonce, run] = (url.searchParams.get("state") ?? "").split(".");
      const code = url.searchParams.get("code") ?? "";
      const clear = setCookie("elf_state", "", 0);
      if (!code || !nonce || nonce !== cookie(req.headers.cookie, "elf_state")) {
        console.log(`sign-in: bad return (code=${Boolean(code)} state=${Boolean(nonce)} cookie=${Boolean(cookie(req.headers.cookie, "elf_state"))} error=${url.searchParams.get("error") ?? "-"} ${url.searchParams.get("error_description") ?? ""})`);
        return redirect(res, "/?signin=failed", [clear]);
      }
      if (!allow(req, "signin", 20, 400)) return redirect(res, "/?signin=busy", [clear]);
      const user = await exchangeCode(code, WORKOS).catch((e) => { console.log(`sign-in: code swap failed: ${(e as Error).message}`); return null; });
      if (!user) return redirect(res, "/?signin=failed", [clear]);
      rememberUser(ACCOUNTS, user);
      console.log("sign-in: ok");
      const r = run ? runs.get(run) : undefined;
      if (r?.done && r.results.length) saveSack(ACCOUNTS, user, sackOf(r));
      return redirect(res, r?.done ? "/?saved=1#saved" : "/?signedin=1#saved", [clear, setCookie("elf_session", signSession(user.id, SESSION_SECRET), SESSION_DAYS * 86400)]);
    }
    if (req.method === "POST" && p === "/auth/sign-out") {
      res.writeHead(200, { "content-type": "application/json", "set-cookie": setCookie("elf_session", "", 0), "cache-control": "no-store" });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (p === "/api/sacks") {
      const uid = who(req), acct = uid ? loadAccount(ACCOUNTS, uid) : null;
      if (!acct) return send(res, 401, { error: "Sign in to see your saved sacks." });
      if (req.method === "GET") return send(res, 200, { sacks: acct.sacks.map((s) => asOf(s, today())) });
      if (req.method === "DELETE") { forget(ACCOUNTS, acct.user.id); return send(res, 200, { ok: true }); }
    }

    const m = p.match(/^\/api\/runs\/(run-[a-z0-9-]+)(\/[a-z.0-9]+)?$/);
    if (m) {
      const run = runs.get(m[1]);
      if (!run) return send(res, 404, { error: "That run has finished and been tidied away. Open the sack again." });
      if (req.method === "POST" && m[2] === "/save") {
        const uid = who(req), acct = uid ? loadAccount(ACCOUNTS, uid) : null;
        if (!acct) return send(res, 401, { error: "Sign in to save this list." });
        if (!run.done || !run.results.length) return send(res, 409, { error: "The helpers are still working. Save when they're done." });
        const after = saveSack(ACCOUNTS, acct.user, sackOf(run));
        return send(res, 200, { ok: true, saved: after.sacks.length });
      }
      if (req.method === "GET" && m[2] === "/events") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        const write = (e: unknown) => res.write(`data: ${JSON.stringify(e)}\n\n`);
        run.events.forEach(write);
        if (run.done) return res.end();
        const l = (e: { data?: unknown }) => { write(e); if ((e.data as { done?: boolean })?.done) res.end(); };
        run.listeners.add(l);
        const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
        req.on("close", () => { run.listeners.delete(l); clearInterval(ping); });
        return;
      }
      if (req.method === "GET" && m[2] === "/briefing.mp3") return run.audio ? audio(res, run.audio) : send(res, 404, { error: "No briefing yet." });
      if (req.method === "GET" && (m[2] === "/plan.md" || m[2] === "/notes.md")) {
        res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "content-disposition": `attachment; filename="${m[2] === "/plan.md" ? "return-window" : "thank-you-notes"}.md"` });
        return res.end(m[2] === "/plan.md" ? markdown(run) : notesMarkdown(run));
      }
      if (req.method === "GET" && !m[2]) return send(res, 200, { id: run.id, today: run.today, done: run.done, results: run.results, notes: run.notes, briefing: run.briefing, quarantined: run.quarantined, thoughts: run.thoughts, questions: run.questions, tips: run.tips });
      if (req.method === "POST" && m[2] === "/answer") {
        if (!allow(req, "command", 60, 1500)) return send(res, 429, { error: "That's a lot of answers. Give the helpers a minute." });
        const b = JSON.parse(new TextDecoder().decode(await body(req, 2000)) || "{}") as { text?: string };
        const text = String(b.text ?? "").trim().slice(0, 300);
        if (!text) return send(res, 400, { error: "Type or say an answer first." });
        const replied = await answer(run, text);
        const out = replied ?? { say: "That didn't sound like an answer to my question. Try saying roughly when it was bought, or that you'll keep it.", changed: false };
        return send(res, 200, { ...out, audio: sayLater(out.say), results: run.results, questions: run.questions });
      }
      if (req.method === "POST" && m[2] === "/command") {
        if (!allow(req, "command", 60, 1500)) return send(res, 429, { error: "That's a lot of commands. Give the helpers a minute." });
        const b = JSON.parse(new TextDecoder().decode(await body(req, 4000)) || "{}") as { action?: string; target?: string };
        const out = command(run, String(b.action ?? "help"), String(b.target ?? "").slice(0, 60));
        return send(res, 200, { ...out, audio: sayLater(out.say), results: run.results });
      }
    }

    if (req.method === "POST" && p === "/api/listen") {
      if (!allow(req, "listen", 30, 600)) return send(res, 429, { error: "The helpers have listened a lot this hour. Try again later, or use the buttons." });
      const clip = await body(req, 3 * 1024 * 1024);
      const transcript = await listen(clip, String(req.headers["content-type"] ?? "audio/webm"));
      if (!transcript) return send(res, 200, { transcript: "", spoken: null, say: "I didn't hear anything. Try again a little closer to the microphone." });
      return send(res, 200, await heardText(transcript, runs.get(url.searchParams.get("run") ?? "")));
    }

    if (req.method === "POST" && p === "/api/typed") {
      if (!allow(req, "typed", 40, 800)) return send(res, 429, { error: "The helpers have read a lot this hour. Try again later, or use the buttons." });
      const b = JSON.parse(new TextDecoder().decode(await body(req, 4000)) || "{}") as { text?: unknown };
      const text = String(b.text ?? "").replace(/\s+/g, " ").trim().slice(0, 600);
      if (!text) return send(res, 400, { error: "Write a gift or two first, like: Aunt Sue gave me a scarf, it's too small." });
      return send(res, 200, { typed: true, ...(await heardText(text, runs.get(url.searchParams.get("run") ?? ""))) });
    }

    if (req.method === "POST" && p === "/api/sample-voice") {
      if (!allow(req, "sample", 10, 300)) return send(res, 429, { error: "Try the sample again a little later." });
      const clip = await sampleClip();
      const transcript = await listen(clip, "audio/mpeg");
      const spoken = await understand(transcript);
      return send(res, 200, { transcript, spoken, audio: "/api/sample-voice.mp3" });
    }
    if (req.method === "GET" && p === "/api/sample-voice.mp3") return audio(res, await sampleClip());

    const s = p.match(/^\/api\/said\/([a-f0-9]{16})\.mp3$/);
    if (req.method === "GET" && s) {
      const item = said.get(s[1]);
      if (!item) return send(res, 404, { error: "gone" });
      if (!allow(req, "speak", 80, 2000)) return send(res, 429, { error: "Too much talking for one hour." });
      item.mp3 ??= await speak(item.text);
      return audio(res, item.mp3);
    }

    if (req.method === "GET" && p === "/api/board") {
      if (!allow(req, "board", 60, 1500)) return send(res, 429, { error: "Slow down a little." });
      const q = (url.searchParams.get("q") ?? "").slice(0, 120) || "gift return deadline";
      const run = url.searchParams.get("run") ?? "";
      const filter = /^run-[a-z0-9-]+$/.test(run) ? { run: { $eq: run } } : undefined;
      const lists = await Promise.all(["board-receipt", "board-deadline", "board-head"].map((ns) => hybrid(INDEX, ns, q, { topK: 6, filter, fields: ["body", "elf", "run"] }).then((h) => h.map((x) => ({ ns, ...fields(x) })), () => [])));
      return send(res, 200, { notes: lists.flat().slice(0, 18) });
    }

    if (req.method === "GET") {
      const file = p === "/" ? "index.html" : p.slice(1);
      if (!/^[a-z0-9._-]+$/i.test(file)) return send(res, 404, { error: "not here" });
      const at = new URL(file, PUBLIC);
      if (!existsSync(at)) return send(res, 404, { error: "not here" });
      res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-cache" });
      return res.end(readFileSync(at));
    }
    send(res, 404, { error: "not here" });
  } catch (e) {
    const status = (e as { status?: number }).status ?? 500;
    if (!res.headersSent) send(res, status, { error: (e as Error).message });
  }
}).listen(PORT, () => console.log(`head elf on ${PORT}`));

let sample: Promise<Uint8Array> | null = null;
/** A real voice note for visitors without a microphone: Deepgram speaks it once, then we keep it. */
function sampleClip(): Promise<Uint8Array> {
  sample ??= (async () => {
    const f = new URL("../samples-voice.mp3", import.meta.url);
    if (existsSync(f)) return new Uint8Array(readFileSync(f));
    return speak(SAMPLE_SPEECH);
  })().catch((e) => { sample = null; throw e; });
  return sample;
}
