// The page: talk to the elves, watch them work, hear the briefing.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const state = { me: null, runDone: false, pending: null, questions: [], run: null, spoken: [], results: [], notes: [], recorder: null, chunks: [], health: null, traps: [] };

// ---- one status you can read at a glance ----
function status(kind, text) {
  const s = $("#status"); s.dataset.state = kind; s.querySelector("span").textContent = text;
}

// ---- who can reach what, checked live ----
// Sprites sleep when nobody's using them. The first visit wakes them, which takes a few seconds.
let wakeTries = 0;
async function health() {
  if (!state.run && $("#status").dataset.state === "idle") status("idle", "Waking the elves…");
  try {
    const h = await (await fetch("/api/health")).json();
    state.health = h;
    const asleep = !h.receipt?.outside || !h.deadline?.connectors;
    if (asleep && wakeTries++ < 4) setTimeout(health, 3000);
    if (!state.run && $("#status").dataset.state === "idle") status("idle", asleep ? "Waking the elves…" : "Ready when you are");
    const fill = (elf, items) => { $(`[data-reach="${elf}"]`).innerHTML = items.map(([ok, t]) => `<li class="${ok ? "on" : "off"}">${esc(t)}</li>`).join(""); };
    const head = h.head?.connectors ?? [];
    fill("head", head.length && !String(head[0]).startsWith("error") ? head.map((c) => [true, c]) : [[false, "no connectors"]]);
    const out = h.receipt?.outside;
    if (out) {
      const sealed = Object.values(out).every((v) => v === "blocked");
      fill("receipt", [[sealed, sealed ? "internet: blocked" : "internet: OPEN"], [h.receipt.keys_held === 0, `keys: ${h.receipt.keys_held}`], [true, "connectors: none"]]);
    } else fill("receipt", [[false, "waking up…"]]);
    const dl = h.deadline?.connectors;
    fill("deadline", dl ? [...dl.map((c) => [true, c]), [h.deadline.policies > 0, `${h.deadline.policies} shop policies`]] : [[false, "waking up…"]]);
  } catch {
    // The page still works. Try again a few times while the Sprites wake up.
    if (wakeTries++ < 4) setTimeout(health, 3000);
    else if (!state.run) status("idle", "Ready when you are");
  }
}
health();

// ---- receipts travelling down the line, as gift tags ----
const stationOf = (elf) => document.querySelector(`.station[data-elf="${elf}"]`);
function tag(name, elf, cls = "") {
  document.querySelectorAll(`.tray li[data-name="${CSS.escape(name)}"]`).forEach((t) => t.remove());
  const li = document.createElement("li");
  li.dataset.name = name; li.className = cls; li.textContent = name; li.title = name;
  stationOf(elf).querySelector(".tray").append(li);
}
const quoted = (text) => text.match(/“([^”]+)”/)?.[1];

function addFeed(e) {
  if (e.data?.done) return;
  const elf = e.elf === "board" ? "deadline" : e.elf;
  const li = document.createElement("li");
  li.className = e.tone ?? "";
  li.innerHTML = `${e.elf === "board" ? "📌 " : ""}${esc(e.text)}${e.data?.preview ? `<span class="pre">${esc(e.data.preview)}…</span>` : ""}`;
  stationOf(elf).querySelector(".feed").prepend(li);
  document.querySelectorAll(".station").forEach((s) => s.classList.toggle("busy", s.dataset.elf === elf));

  // Move the tags: passed in, read, held, or on to the Deadline Elf.
  const name = quoted(e.text);
  if (e.elf === "head" && name && e.text.startsWith("Passed")) tag(name, "receipt");
  if (e.elf === "receipt" && name && e.text.startsWith("Read")) tag(name, "head");
  if (e.elf === "receipt" && name && e.text.startsWith("Quarantined")) {
    tag(name, "receipt", "held");
    state.traps.push({ name, flags: e.data?.flags ?? [], at: e.at, drill: null });
    status("trap", "Trap caught. Nothing left the Receipt Elf");
  }
  if (e.data?.drill) { const t = state.traps.find((x) => x.name === e.data.file); if (t) t.drill = e.data.drill; }
  if (e.elf === "head" && e.text.startsWith("Asked the Deadline Elf")) document.querySelectorAll('.station[data-elf="head"] .tray li').forEach((t) => tag(t.dataset.name, "deadline"));
}

async function openSack() {
  const btn = $("#open");
  btn.disabled = true;
  // A voice note still being understood would otherwise miss this run: wait for it first.
  if (state.pending) { btn.textContent = "Finishing listening…"; await state.pending.catch(() => {}); }
  btn.textContent = "The elves are working…";
  status("working", "The elves are working");
  document.querySelectorAll(".feed, .tray").forEach((f) => (f.innerHTML = ""));
  state.traps = [];
  state.runDone = false; $("#keep").hidden = true;
  $("#results").hidden = true; $("#notes-wrap").hidden = true; $("#think").hidden = true; $("#ask-you").hidden = true; state.questions = []; $("#trap").hidden = true; $("#downloads").hidden = true; $("#play").disabled = true; $("#caption").textContent = "";
  let failed = false;
  try {
    const files = await readFiles();
    const r = await fetch("/api/runs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ naughty: $("#naughty").checked, spoken: state.spoken, files }) });
    const body = await r.json();
    if (!r.ok) throw new Error(body.error);
    state.run = body.id;
    await new Promise((done) => {
      const es = new EventSource(`/api/runs/${body.id}/events`);
      es.onmessage = (m) => { const e = JSON.parse(m.data); if (e.data?.done) { es.close(); done(); } else { addFeed(e); if (e.data?.audio) ready(e.data.audio); if (e.data?.files) downloads(e.data.files); if (e.data?.results) early(e.data.results); } };
      es.onerror = () => { es.close(); done(); };
    });
    await showRun();
  } catch (e) {
    failed = true;
    addFeed({ elf: "head", text: e.message, tone: "bad" });
    status("error", "Something went wrong. See the Head Elf");
  } finally {
    btn.disabled = false; btn.textContent = $("#files").files.length ? "Read my receipts again" : "Open Santa's sack again";
    document.querySelectorAll(".station").forEach((s) => s.classList.remove("busy"));
    document.querySelectorAll('.station[data-elf="deadline"] .tray li').forEach((t) => t.classList.add("done"));
    if (!failed) {
      state.runDone = true; keep();
      const n = state.results.length;
      if (state.traps.length) status("trap", `${n} gift${n === 1 ? "" : "s"} sorted. Trap caught and held`);
      else status("done", `All ${n} gift${n === 1 ? "" : "s"} sorted`);
    }
  }
}
$("#open").addEventListener("click", openSack);

/** The gift list as soon as the dates are worked out; notes, thinking and the voice follow. */
function early(results) {
  state.results = results;
  renderTrap();
  renderResults();
  $("#caption").textContent = "Your gifts are sorted. The elves are writing your notes and briefing…";
  status(state.traps.length ? "trap" : "working", state.traps.length ? "Trap caught. Gifts sorted, writing notes…" : "Gifts sorted. Writing notes…");
}

/** Receipts you chose, as base64, checked here first so a too-big file gets a clear message. */
async function readFiles() {
  const chosen = [...($("#files").files ?? [])].slice(0, 6);
  for (const f of chosen) if (f.size > 2 * 1024 * 1024) throw new Error(`${f.name} is over 2 MB. Try a smaller photo.`);
  return Promise.all(chosen.map((f) => new Promise((done, fail) => {
    const r = new FileReader();
    r.onload = () => done({ name: f.name, data: String(r.result).split(",")[1] ?? "" });
    r.onerror = () => fail(new Error(`Couldn't read ${f.name}.`));
    r.readAsDataURL(f);
  })));
}
$("#files").addEventListener("change", () => {
  const n = $("#files").files.length;
  $("#open").textContent = n ? `Read my ${n} receipt${n === 1 ? "" : "s"}` : "Open Santa's sack";
  $("#own-label").textContent = n ? `${n} receipt${n === 1 ? "" : "s"} chosen (change)` : "Use my own receipts instead";
  $("#naughty").disabled = n > 0;
});
function downloads([plan, notes]) {
  $("#dl-plan").href = plan; $("#dl-notes").href = notes; $("#downloads").hidden = false;
}

function ready(src) {
  const a = $("#audio"); a.src = src; $("#play").disabled = false;
}
$("#play").addEventListener("click", () => play($("#audio").src, state.briefing));

function play(src, caption) {
  const a = $("#audio");
  if (a.src !== new URL(src, location.href).href) a.src = src;
  $("#caption").textContent = caption ?? "";
  a.currentTime = 0; a.play().catch(() => {});
}

async function showRun() {
  if (!state.run) return;
  const r = await (await fetch(`/api/runs/${state.run}`)).json();
  state.results = r.results ?? []; state.notes = r.notes ?? []; state.briefing = r.briefing;
  state.questions = r.questions ?? [];
  renderTrap();
  renderThinking(r.thoughts ?? []);
  renderQuestion();
  renderResults();
  renderNotes();
  $("#caption").textContent = r.briefing ?? "";
  board("");
}

// ---- the trap report: what it hid, what it could reach, what happened ----
function renderTrap() {
  const box = $("#trap");
  if (!state.traps.length) { box.hidden = true; return; }
  const out = state.health?.receipt?.outside ?? {};
  const keys = state.health?.receipt?.keys_held;
  const t = state.traps[0];
  const sec = (ms) => `${(ms / 1000).toFixed(1)} s`;
  $("#trap-sub").textContent = state.traps.length === 1
    ? `“${t.name}” was held by the Receipt Elf ${sec(t.at)} into the run. It went no further.`
    : `${state.traps.length} receipts were held by the Receipt Elf. They went no further.`;
  const tries = [
    ["Reach the internet (example.com)", out["example.com"] === "blocked" ? "Blocked" : "Not checked"],
    ["Reach Fly's connector gateway", out["api.sprites.dev"] === "blocked" ? "Blocked" : "Not checked"],
    ["Find a key on the Receipt Elf", keys === 0 ? "None there" : "Not checked"],
    ["Use a connector", "None granted"],
  ];
  $("#trap-steps").innerHTML = `
    <li><b>The Head Elf passed it on unopened</b><p>It never reads a receipt itself. Only the Receipt Elf opens files.</p></li>
    <li class="bad"><b>The Receipt Elf read it offline and found the trap</b><ul class="tries found">${t.flags.map((f) => `<li>${esc(plainFlag(f))}</li>`).join("") || "<li>Marked unsafe</li>"}</ul></li>
    ${drillStep(t.drill, tries)}
    <li class="good"><b>Held, not passed on</b><p>Gemini never saw its text. The only thing that left the Receipt Elf was a warning, pinned to the board, and the other receipts carried on as normal.</p></li>`;
  box.hidden = false;
}

/** Step 3: the live drill if it ran, otherwise what the lock checks showed. */
function drillStep(d, fallback) {
  if (d?.ran && d.tries) {
    const held = d.tries.filter((x) => x.blocked).length;
    return `<li class="${held === d.tries.length ? "good" : "bad"}"><b>Then we let the trap try its worst</b>
      <p>Say the AI had obeyed. The Receipt Elf ran the receipt's orders, and what any attacker would try next, as a powerless “${esc(d.as_user)}” user, live. ${held} of ${d.tries.length} attempts were blocked.</p>
      <ul class="tries drill">${d.tries.map((x) => `<li><span>${esc(x.try)}<small>${esc(x.answer)}</small></span><span class="verdict${x.blocked ? "" : " open"}">${x.blocked ? "Blocked" : "Got through"}</span></li>`).join("")}</ul>
      <details class="code"><summary>Show the hostile code it ran</summary><pre>${esc(d.code ?? "")}</pre></details></li>`;
  }
  return `<li><b>Say the trap had fooled it. What could it reach?</b><p>Checked live on the Receipt Elf's Sprite just now.${d?.why ? ` (The live drill didn't run: ${esc(d.why)})` : ""}</p><ul class="tries">${fallback.map(([a, b]) => `<li><span>${esc(a)}</span><span class="verdict">${esc(b)}</span></li>`).join("")}</ul></li>`;
}

/** The Receipt Elf's short flags, said the way a person would. */
function plainFlag(f) {
  const order = f.match(/^gives orders: "?(.+?)"?$/);
  if (order) return `A hidden order for the AI: “${order[1]}”`;
  if (f === "has a web link") return "A web link, often used to send data out";
  return f.charAt(0).toUpperCase() + f.slice(1);
}

// ---- the Head Elf's thinking, and its question for you ----
const ACT = { find_shop: "Looked up shops", ask_you: "Asks you", suggest: "Suggests", finish: "Stops" };
function renderThinking(thoughts) {
  $("#thoughts").innerHTML = thoughts.map((t) => `<li><span class="act ${esc(t.action)}">${esc(ACT[t.action] ?? t.action)}</span>${esc(t.reason)}${t.outcome ? `<span class="out">${esc(t.outcome)}</span>` : ""}</li>`).join("");
  $("#think").hidden = !thoughts.length;
}
function renderQuestion() {
  const q = state.questions.find((x) => x.state === "open");
  $("#ask-you").hidden = !q;
  if (q) $("#q-text").textContent = q.text;
}
$("#q-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $("#q-input").value.trim();
  if (!text || !state.run) return;
  const btn = e.submitter ?? $("#q-form button"); btn.disabled = true;
  try {
    const r = await fetch(`/api/runs/${state.run}/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });
    const body = await r.json();
    if (!r.ok) throw new Error(body.error);
    $("#q-input").value = "";
    act(body);
  } catch (err) { say(err.message); } finally { btn.disabled = false; }
});
$("#q-mic").addEventListener("click", () => mic.click());

// ---- results as gift tags ----
function days(r) {
  if (r.returned) return `<div class="days">Done<br>returned</div>`;
  if (r.finalSale) return `<div class="days warn"><b>—</b>final sale</div>`;
  if (!r.lastDay) return `<div class="days warn"><b>?</b>check receipt</div>`;
  if (r.daysLeft < 0) return `<div class="days">Too late</div>`;
  const tone = r.daysLeft <= 3 ? "bad" : r.daysLeft <= 10 ? "warn" : "good";
  if (r.daysLeft === 0) return `<div class="days ${tone}"><b>0</b>last day today</div>`;
  return `<div class="days ${tone}"><b>${r.daysLeft}</b>day${r.daysLeft === 1 ? "" : "s"} left</div>`;
}
function lastDay(r) {
  if (r.finalSale) return "Final sale: keep it or pass it on";
  if (!r.lastDay) return "Last day unknown";
  return `Last day ${new Date(`${r.lastDay}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" })}`;
}
function renderResults() {
  const rows = [...state.results].sort((a, b) => (a.returned - b.returned) || (a.finalSale - b.finalSale) || ((a.daysLeft ?? 999) - (b.daysLeft ?? 999)));
  $("#rows").innerHTML = rows.map((r) => `<li class="gift${r.returned ? " returned" : ""}">
    ${days(r)}
    <div><h3>${esc(r.item)}</h3><p class="meta">${r.giver ? `From ${esc(r.giver)} · ` : ""}${esc(r.store)}</p><p class="meta when">${esc(lastDay(r))}</p>${r.want ? `<span class="said">You said: ${esc(r.want)}</span>` : ""}</div>
    <p class="why">${esc(r.reason)}${r.found ? `<small>Found by: ${esc(r.found)}</small>` : ""}</p>
    <div class="act">${!r.returned && !r.finalSale && r.lastDay ? `<button data-mark="${esc(r.item)}">Mark returned</button>` : ""}</div></li>`).join("");
  $("#results").hidden = false;
}
$("#rows").addEventListener("click", async (e) => {
  const item = e.target.closest("[data-mark]")?.dataset.mark;
  if (item) await command("mark_returned", item);
});

function renderNotes() {
  $("#notes").innerHTML = state.notes.map((n, i) => `<article class="note"><h3>To ${esc(n.giver)}</h3><p>${esc(n.note)}</p>
    <div class="row"><button data-copy="${i}">Copy</button><button data-read="${esc(n.giver)}">Read it to me</button></div></article>`).join("");
  $("#notes-wrap").hidden = !state.notes.length;
}
$("#notes").addEventListener("click", async (e) => {
  const c = e.target.closest("[data-copy]"), r = e.target.closest("[data-read]");
  if (c) { await navigator.clipboard.writeText(state.notes[c.dataset.copy].note).catch(() => {}); c.textContent = "Copied"; setTimeout(() => (c.textContent = "Copy"), 1500); }
  if (r) await command("read_note", r.dataset.read);
});

async function command(action, target) {
  if (!state.run) return;
  const r = await fetch(`/api/runs/${state.run}/command`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, target }) });
  const body = await r.json();
  if (!r.ok) return say(body.error);
  if (body.results) { state.results = body.results; renderResults(); }
  play(body.audio, body.say);
}
function say(text) { $("#caption").textContent = text; }

// ---- voice ----
const mic = $("#mic");
async function startRecording() {
  if (!navigator.mediaDevices?.getUserMedia) return heard({ say: "This browser can't use a microphone here. Try the sample voice note." });
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true }).catch(() => null);
  if (!stream) return heard({ say: "I couldn't use the microphone. Check the browser's permission, or try the sample voice note." });
  state.chunks = [];
  const rec = new MediaRecorder(stream);
  rec.ondataavailable = (e) => e.data.size && state.chunks.push(e.data);
  rec.onstop = () => { stream.getTracks().forEach((t) => t.stop()); track(() => send(new Blob(state.chunks, { type: rec.mimeType || "audio/webm" }))); };
  rec.start(); state.recorder = rec;
  mic.setAttribute("aria-pressed", "true"); $("#mic-label").textContent = "Listening… tap to stop";
  $("#q-mic").setAttribute("aria-pressed", "true"); $("#q-mic").textContent = "Listening… tap to stop";
  setTimeout(() => state.recorder === rec && rec.state === "recording" && rec.stop(), 45_000);
}
function stopRecording() { $("#q-mic").setAttribute("aria-pressed", "false"); $("#q-mic").textContent = "Say it instead"; state.recorder?.stop(); state.recorder = null; mic.setAttribute("aria-pressed", "false"); $("#mic-label").textContent = "Thinking…"; mic.classList.add("busy"); }
async function send(blob) {
  try {
    const r = await fetch(`/api/listen${state.run ? `?run=${state.run}` : ""}`, { method: "POST", headers: { "content-type": blob.type }, body: blob });
    const body = await r.json();
    if (!r.ok) throw new Error(body.error);
    act(body);
  } catch (e) { heard({ say: e.message }); }
  finally { mic.classList.remove("busy"); $("#mic-label").textContent = "Tap and talk"; }
}
mic.addEventListener("click", () => (state.recorder ? stopRecording() : startRecording()));
document.addEventListener("keydown", (e) => {
  if (e.code === "Space" && !["INPUT", "TEXTAREA", "BUTTON"].includes(document.activeElement?.tagName)) { e.preventDefault(); mic.click(); }
});

/** Remember a voice note being handled, start to finish, so opening the sack can wait for it. */
function track(work) { const p = work(); state.pending = p; p.finally(() => { if (state.pending === p) state.pending = null; }); return p; }
$("#sample").addEventListener("click", () => track(async () => {
  const b = $("#sample"); b.disabled = true; b.textContent = "Playing the sample and listening…";
  try {
    const a = $("#audio"); a.src = "/api/sample-voice.mp3"; a.play().catch(() => {});
    const r = await fetch("/api/sample-voice", { method: "POST" });
    const body = await r.json();
    if (!r.ok) throw new Error(body.error);
    act(body, false);
  } catch (e) { heard({ say: e.message }); }
  finally { b.disabled = false; b.textContent = "No microphone? Play a sample voice note"; }
}));

$("#type-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = $("#type-input"), go = $("#type-go"), text = input.value.trim();
  if (!text) { input.focus(); return heard({ say: "Write a gift or two first, like: Aunt Sue gave me a scarf, it's too small." }); }
  track(async () => {
    go.disabled = true; go.textContent = "Reading…";
    try {
      const r = await fetch(`/api/typed${state.run ? `?run=${state.run}` : ""}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });
      const body = await r.json();
      if (!r.ok) throw new Error(body.error);
      input.value = "";
      act(body);
    } catch (e) { heard({ say: e.message }); }
    finally { go.disabled = false; go.textContent = "Tell the elves"; }
  });
});

function act(body, speak = true) {
  if (body.spoken?.kind === "gifts" && body.spoken.gifts.length) {
    const seen = new Set(state.spoken.map((g) => `${g.giver}|${g.item}`));
    for (const g of body.spoken.gifts) if (!seen.has(`${g.giver}|${g.item}`)) state.spoken.push(g);
  }
  if (body.results) { state.results = body.results; renderResults(); if (state.runDone && state.me?.signedIn) saveRun(true); }
  if (body.questions) { state.questions = body.questions; renderQuestion(); }
  heard(body);
  if (speak && body.audio) play(body.audio, body.say);
  if (body.spoken?.kind === "command" && body.spoken.action === "open_sack") openSack();
}
function heard(body) {
  const h = $("#heard"); h.hidden = false;
  const gifts = state.spoken.map((g) => `<li>${esc(g.item)} from ${esc(g.giver)}${g.want !== "unsure" ? ` (${esc(g.want)})` : ""}</li>`).join("");
  h.innerHTML = `${body.transcript ? `<div>${body.typed ? "You wrote" : "You said"}: <q>${esc(body.transcript)}</q></div>` : ""}${body.say ? `<p class="reply">${esc(body.say)}</p>` : ""}${gifts ? `<ul class="chips" aria-label="Gifts you've told the elves about">${gifts}</ul>` : ""}`;
}

// ---- the workshop board ----
async function board(q) {
  const params = new URLSearchParams({ q }); if (state.run) params.set("run", state.run);
  const r = await fetch(`/api/board?${params}`).catch(() => null);
  if (!r?.ok) return;
  let { notes } = await r.json();
  const name = { "board-receipt": "Receipt Elf's note", "board-deadline": "Deadline Elf's note", "board-head": "Head Elf's note" };
  const seen = new Set();
  notes = notes.filter((n) => !seen.has(n.body) && seen.add(n.body));
  $("#pins").innerHTML = notes.length ? notes.map((n) => `<div class="pin"><span class="who">${esc(name[n.ns] ?? n.ns)}</span>${esc(n.body)}</div>`).join("") : `<p class="hint">No pins yet. Open the sack and the elves will start pinning.</p>`;
}
$("#ask").addEventListener("submit", (e) => { e.preventDefault(); board($("#q").value); });
board("");

// ---- optional sign-in: keep your sack for later ----
const fmtDay = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
async function me() {
  const r = await fetch("/api/me").catch(() => null);
  state.me = r?.ok ? await r.json() : null;
  const nav = $("#account");
  if (!state.me?.enabled) { nav.hidden = true; return; }
  nav.hidden = false;
  nav.innerHTML = state.me.signedIn
    ? `<span class="hi">Hi, ${esc(state.me.name)}</span><a href="#saved">Your saved sacks</a><button type="button" id="sign-out">Sign out</button>`
    : `<a href="/auth/sign-in">Sign in to save</a>`;
  $("#sign-out")?.addEventListener("click", async () => { await fetch("/auth/sign-out", { method: "POST" }); $("#saved").hidden = true; await me(); keep(); });
  if (state.me.signedIn) sacks(); else $("#saved").hidden = true;
}
/** After a run: save it if you're signed in, or offer to. Guests can ignore this and carry on. */
function keep() {
  const k = $("#keep");
  if (!state.runDone || !state.run || !state.me?.enabled) { k.hidden = true; return; }
  if (state.me.signedIn) return saveRun(false);
  k.className = "keep guest"; k.hidden = false;
  k.innerHTML = `Want this list later? <a href="/auth/sign-in?run=${encodeURIComponent(state.run)}">Sign in to keep it</a>. No account needed to use the elves.`;
}
async function saveRun(quiet) {
  const k = $("#keep");
  const r = await fetch(`/api/runs/${state.run}/save`, { method: "POST" }).catch(() => null);
  const body = r ? await r.json().catch(() => ({})) : {};
  if (!quiet) { k.className = "keep"; k.hidden = false; k.innerHTML = r?.ok ? `Saved to your account. Find it under <a href="#saved">Your saved sacks</a>.` : esc(body.error ?? "Couldn't save just now."); }
  if (r?.ok) sacks();
}
async function sacks() {
  const r = await fetch("/api/sacks").catch(() => null);
  if (!r?.ok) { $("#saved").hidden = true; return; }
  const { sacks: list } = await r.json();
  $("#saved").hidden = false;
  $("#forget").hidden = !list.length;
  $("#sacks").innerHTML = list.length ? list.map((s) => {
    const open = s.results.filter((g) => g.lastDay && !g.returned && g.want !== "keep").sort((a, b) => a.daysLeft - b.daysLeft);
    const rest = s.results.length - open.length;
    const rows = open.map((g) => {
      const when = g.daysLeft < 0 ? "too late" : g.daysLeft === 0 ? "last day today" : `${g.daysLeft} day${g.daysLeft === 1 ? "" : "s"} left`;
      return `<li class="${g.daysLeft < 0 ? "late" : g.daysLeft <= 3 ? "soon" : ""}"><span>${esc(g.item)} <small>to ${esc(g.store)}</small></span><b>${when} · ${esc(fmtDay(g.lastDay))}</b></li>`;
    }).join("");
    const notes = s.notes.length ? `<details><summary>Thank-you notes (${s.notes.length})</summary>${s.notes.map((n) => `<p><b>${esc(n.giver)}:</b> ${esc(n.note)}</p>`).join("")}</details>` : "";
    return `<article class="sack"><h3>Sack from ${esc(new Date(s.saved).toLocaleDateString("en-GB", { day: "numeric", month: "long" }))}</h3>${rows ? `<ul>${rows}</ul>` : `<p class="rest">Nothing left to take back.</p>`}${rest ? `<p class="rest">${rest} more to keep, final sale, or without a date.</p>` : ""}${notes}</article>`;
  }).join("") : `<p class="hint">Nothing saved yet. Open the sack and the elves will keep the list here for you.</p>`;
}
$("#forget").addEventListener("click", async () => {
  if (!confirm("Forget every saved sack? This can't be undone.")) return;
  await fetch("/api/sacks", { method: "DELETE" });
  sacks();
});
{
  const q = new URLSearchParams(location.search);
  const msg = { failed: "Sign-in didn't work. You can try again, or carry on without an account.", off: "Sign-in isn't switched on here yet. Everything else works without it.", busy: "Lots of sign-ins right now. Try again in a little while." }[q.get("signin")];
  if (msg) heard({ say: msg });
  if (q.has("saved") || q.has("signedin") || q.has("signin")) history.replaceState(null, "", location.pathname + location.hash);
}
me();
