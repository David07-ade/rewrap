import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signSession, readSession, cookie, authorizeUrl, exchangeCode, saveSack, rememberUser, loadAccount, forget, asOf, MAX_SACKS, type Sack } from "../head/accounts.ts";

const SECRET = "test-secret";

test("a session cookie says who you are, and can't be forged or kept forever", () => {
  const now = Date.parse("2026-12-31T10:00:00Z");
  const v = signSession("user_01ABC", SECRET, now);
  assert.equal(readSession(v, SECRET, now), "user_01ABC");
  assert.equal(readSession(v, "another-secret", now), null, "signed with a different secret");
  const [, exp, sig] = v.split(".");
  assert.equal(readSession(`${Buffer.from("user_EVIL").toString("base64url")}.${exp}.${sig}`, SECRET, now), null, "someone else's id");
  assert.equal(readSession(v, SECRET, now + 31 * 86400_000), null, "out of date after 30 days");
  assert.equal(readSession(undefined, SECRET, now), null);
  assert.equal(readSession("junk", SECRET, now), null);
});

test("cookies are read by name", () => {
  assert.equal(cookie("a=1; elf_session=xyz%3D; b=2", "elf_session"), "xyz=");
  assert.equal(cookie("a=1", "elf_session"), undefined);
  assert.equal(cookie(undefined, "elf_session"), undefined);
});

test("sign-in goes to AuthKit with our callback and state", () => {
  const u = new URL(authorizeUrl({ client_id: "client_1", api_key: "sk_x" }, "https://elves.example/auth/callback", "nonce.run-1"));
  assert.equal(u.origin + u.pathname, "https://api.workos.com/user_management/authorize");
  assert.equal(u.searchParams.get("provider"), "authkit");
  assert.equal(u.searchParams.get("response_type"), "code");
  assert.equal(u.searchParams.get("redirect_uri"), "https://elves.example/auth/callback");
  assert.equal(u.searchParams.get("state"), "nonce.run-1");
  assert.equal(u.searchParams.get("api_key"), null, "the secret never goes in a URL");
  assert.ok(!u.toString().includes("sk_x"));
});

test("the code from AuthKit is swapped for the person, and a failure says so", async () => {
  let sent: Record<string, string> = {};
  const ok = (async (_u: string, init: RequestInit) => { sent = JSON.parse(String(init.body)); return new Response(JSON.stringify({ user: { id: "user_1", email: "ada@example.com", first_name: "Ada" } })); }) as typeof fetch;
  assert.deepEqual(await exchangeCode("code_9", { client_id: "client_1", api_key: "sk_x" }, ok), { id: "user_1", email: "ada@example.com", name: "Ada" });
  assert.equal(sent.grant_type, "authorization_code");
  assert.equal(sent.code, "code_9");
  const noName = (async () => new Response(JSON.stringify({ user: { id: "user_2", email: "ben@example.com", first_name: null } }))) as typeof fetch;
  assert.equal((await exchangeCode("c", { client_id: "c", api_key: "k" }, noName)).name, "ben");
  const bad = (async () => new Response("{}", { status: 400 })) as typeof fetch;
  await assert.rejects(exchangeCode("c", { client_id: "c", api_key: "k" }, bad), /sign-in failed/);
});

const sack = (id: string, x: Partial<Sack> = {}): Sack => ({ id, saved: "2026-12-31T10:00:00Z", today: "2026-12-29", results: [], notes: [], briefing: "", ...x });

test("saved sacks: newest first, the same run replaces itself, at most ten, and forget wipes them", () => {
  const dir = mkdtempSync(join(tmpdir(), "elves-acct-"));
  const ada = { id: "user_1", email: "ada@example.com", name: "Ada" };
  rememberUser(dir, ada);
  saveSack(dir, ada, sack("run-a"));
  saveSack(dir, ada, sack("run-b"));
  saveSack(dir, ada, sack("run-a", { briefing: "updated" }));
  let acct = loadAccount(dir, "user_1")!;
  assert.deepEqual(acct.sacks.map((s) => s.id), ["run-a", "run-b"]);
  assert.equal(acct.sacks[0].briefing, "updated");
  for (let i = 0; i < 12; i++) saveSack(dir, ada, sack(`run-${i}`));
  acct = loadAccount(dir, "user_1")!;
  assert.equal(acct.sacks.length, MAX_SACKS);
  assert.equal(acct.sacks[0].id, "run-11");
  rememberUser(dir, { ...ada, name: "Ada L" });
  assert.equal(loadAccount(dir, "user_1")!.sacks.length, MAX_SACKS, "signing in again keeps your sacks");
  forget(dir, "user_1");
  assert.equal(loadAccount(dir, "user_1"), null);
  assert.equal(loadAccount(dir, "../../etc/passwd"), null, "an odd id can't reach outside the folder");
});

test("coming back later works out the days left again", () => {
  const s = sack("run-a", { results: [
    { id: "g1", item: "jumper", store: "Woolly", lastDay: "2027-01-05", daysLeft: 7, reason: "", finalSale: false, found: "", conditions: "", candidates: [] },
    { id: "g2", item: "game", store: "Meeple", lastDay: null, daysLeft: null, reason: "", finalSale: true, found: "", conditions: "", candidates: [] },
  ] });
  const later = asOf(s, "2027-01-03");
  assert.equal(later.results[0].daysLeft, 2);
  assert.equal(later.results[1].daysLeft, null);
  assert.equal(asOf(s, "2027-01-07").results[0].daysLeft, -2, "past the last day shows as negative");
});
