// Optional sign-in (WorkOS AuthKit) and the saved sacks of people who sign in.
// Guests never touch this file's storage: nothing is kept for them beyond the run in memory.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Note } from "./brain.ts";
import type { Result } from "./workshop.ts";

export type WorkOS = { client_id: string; api_key: string };
export type User = { id: string; email: string; name: string };
export type Sack = { id: string; saved: string; today: string; results: Result[]; notes: Note[]; briefing: string };
export type Account = { user: User; sacks: Sack[] };

export const SESSION_DAYS = 30;
export const MAX_SACKS = 10;

const b64 = (b: Buffer) => b.toString("base64url");
const mac = (text: string, secret: string) => b64(createHmac("sha256", secret).update(text).digest());

/** A session cookie value: who you are, until when, and a signature only this server can make. */
export function signSession(userId: string, secret: string, now = Date.now()): string {
  const body = `${b64(Buffer.from(userId))}.${now + SESSION_DAYS * 86400_000}`;
  return `${body}.${mac(body, secret)}`;
}

/** The user id in a session cookie, or null if it is missing, tampered with or out of date. */
export function readSession(value: string | undefined, secret: string, now = Date.now()): string | null {
  const parts = (value ?? "").split(".");
  if (parts.length !== 3) return null;
  const [id, exp, sig] = parts;
  const want = Buffer.from(mac(`${id}.${exp}`, secret)), got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  if (!(Number(exp) > now)) return null;
  return Buffer.from(id, "base64url").toString() || null;
}

/** Read one cookie from a Cookie header. */
export function cookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

/** Where to send someone to sign in with AuthKit. */
export function authorizeUrl(cfg: WorkOS, redirectUri: string, state: string): string {
  const q = new URLSearchParams({ client_id: cfg.client_id, redirect_uri: redirectUri, response_type: "code", provider: "authkit", state });
  return `https://api.workos.com/user_management/authorize?${q}`;
}

/** Swap the code AuthKit sent back for the person who signed in. */
export async function exchangeCode(code: string, cfg: WorkOS, doFetch: typeof fetch = fetch): Promise<User> {
  const r = await doFetch("https://api.workos.com/user_management/authenticate", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_id: cfg.client_id, client_secret: cfg.api_key, grant_type: "authorization_code", code }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`sign-in failed (${r.status}) ${(await r.text().catch(() => "")).slice(0, 200)}`);
  const { user } = (await r.json()) as { user?: { id?: string; email?: string; first_name?: string | null } };
  if (!user?.id) throw new Error("sign-in gave no user");
  const email = String(user.email ?? "");
  return { id: user.id, email, name: String(user.first_name || email.split("@")[0] || "there").slice(0, 40) };
}

/** One file per person, named by a safe form of their id. */
const fileFor = (dir: string, userId: string) => join(dir, `${userId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80)}.json`);

export function loadAccount(dir: string, userId: string): Account | null {
  const f = fileFor(dir, userId);
  if (!existsSync(f)) return null;
  try { return JSON.parse(readFileSync(f, "utf8")) as Account; } catch { return null; }
}

function write(dir: string, acct: Account) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const f = fileFor(dir, acct.user.id), tmp = `${f}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(acct), { mode: 0o600 });
  renameSync(tmp, f);
}

/** Remember who signed in (their name and email), keeping any sacks they saved before. */
export function rememberUser(dir: string, user: User): Account {
  const acct = loadAccount(dir, user.id) ?? { user, sacks: [] };
  acct.user = user;
  write(dir, acct);
  return acct;
}

/** Save a sack: the same run replaces its earlier save, newest first, at most MAX_SACKS kept. */
export function saveSack(dir: string, user: User, sack: Sack): Account {
  const acct = loadAccount(dir, user.id) ?? { user, sacks: [] };
  acct.sacks = [sack, ...acct.sacks.filter((s) => s.id !== sack.id)].slice(0, MAX_SACKS);
  write(dir, acct);
  return acct;
}

/** Forget everything kept for this person. */
export function forget(dir: string, userId: string) { rmSync(fileFor(dir, userId), { force: true }); }

/** Days between two YYYY-MM-DD dates. */
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400_000);

/** A saved sack as of today: days left worked out again, so coming back later shows what is still open. */
export function asOf(sack: Sack, today: string): Sack & { checked: string } {
  const results = sack.results.map((r) => (r.lastDay ? { ...r, daysLeft: daysBetween(today, r.lastDay) } : r));
  return { ...sack, results, checked: today };
}
