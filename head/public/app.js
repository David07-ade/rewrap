// The page: talk to the elves, watch them work, hear the briefing.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const state = { run: null, spoken: [], results: [], notes: [], recorder: null, chunks: [] };

// ---- who can reach what ----
async function health() {
  try {
    const h = await (await fetch("/api/health")).json();
    const set = (elf, ok, text) => { const li = $(`#health [data-elf="${elf}"] span`); li.textContent = text; li.className = ok ? "ok" : "no"; };
    const head = h.head?.connectors ?? [];
    set("head", head.length > 0 && !String(head[0]).startsWith("error"), head.length ? head.join(", ") : "no connectors");
    const out = h.receipt?.outside;
    set("receipt", out && Object.values(out).every((v) => v === "blocked"), out ? `internet ${Object.values(out).every((v) => v === "blocked") ? "blocked" : "OPEN"}, ${h.receipt.keys_held} keys` : "asleep, waking…");
    set("deadline", (h.deadline?.connectors ?? []).length > 0, h.deadline?.connectors ? `${h.deadline.connectors.join(", ")}, ${h.deadline.policies} policies` : "asleep, waking…");
  } catch { /* the page still works; the chips just stay as they are */ }
}
health();

// ---- the elves' feeds ----
function addFeed(e) {
  if (e.data?.done) return;
  const lane = document.querySelector(`.lane[data-elf="${e.elf === "board" ? "deadline" : e.elf}"]`);
  const li = document.createElement("li");
  li.className = e.tone ?? "";
  li.innerHTML = `${e.elf === "board" ? "📌 " : ""}${esc(e.text)}${e.data?.preview ? `<span class="pre">${esc(e.data.preview)}…</span>` : ""}`;
  lane.querySelector(".feed").prepend(li);
  document.querySelectorAll(".lane").forEach((l) => l.classList.toggle("working", l === lane));
}

async function openSack() {
  const btn = $("#open");
  btn.disabled = true; btn.textContent = "The elves are working…";
  document.querySelectorAll(".feed").forEach((f) => (f.innerHTML = ""));
  $("#results").hidden = true; $("#notes-wrap").hidden = true; $("#downloads").hidden = true; $("#play").disabled = true; $("#caption").textContent = "";
  try {
    const files = await readFiles();
    const r = await fetch("/api/runs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ naughty: $("#naughty").checked, spoken: state.spoken, files }) });
    const body = await r.json();
    if (!r.ok) throw new Error(body.error);
    state.run = body.id;
    await new Promise((done) => {
      const es = new EventSource(`/api/runs/${body.id}/events`);
      es.onmessage = (m) => { const e = JSON.parse(m.data); if (e.data?.done) { es.close(); done(); } else { addFeed(e); if (e.data?.audio) ready(e.data.audio); if (e.data?.files) downloads(e.data.files); } };
      es.onerror = () => { es.close(); done(); };
    });
    await showRun();
  } catch (e) {
    addFeed({ elf: "head", text: e.message, tone: "bad" });
  } finally {
    btn.disabled = false; btn.textContent = $("#files").files.length ? "Read my receipts again" : "Open Santa's sack again";
    document.querySelectorAll(".lane").forEach((l) => l.classList.remove("working"));
  }
}
$("#open").addEventListener("click", openSack);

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
  $("#own-label").textContent = n ? `${n} receipt${n === 1 ? "" : "s"} chosen (change)` : "Or add your own receipts";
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
  renderResults(r.quarantined ?? []);
  renderNotes();
  $("#caption").textContent = r.briefing ?? "";
  board("");
}

function when(r) {
  if (r.returned) return `<span class="tag done">Returned</span>`;
  if (r.finalSale) return `<span class="tag warn">Final sale</span><small>Keep it or pass it on</small>`;
  if (!r.lastDay) return `<span class="tag warn">Unknown</span><small>Check the receipt</small>`;
  const d = new Date(`${r.lastDay}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
  if (r.daysLeft < 0) return `${d}<small><span class="tag done">Too late</span></small>`;
  const tone = r.daysLeft <= 3 ? "bad" : r.daysLeft <= 10 ? "warn" : "good";
  const left = r.daysLeft === 0 ? "Today" : r.daysLeft === 1 ? "Tomorrow" : `${r.daysLeft} days`;
  return `${d}<small><span class="tag ${tone}">${left}</span></small>`;
}
function renderResults(quarantined) {
  const rows = [...state.results].sort((a, b) => (a.finalSale - b.finalSale) || ((a.daysLeft ?? 999) - (b.daysLeft ?? 999)));
  $("#rows").innerHTML = rows.map((r) => `<div class="tr${r.returned ? " returned" : ""}" role="row">
    <span role="cell"><b>${esc(r.item)}</b>${r.want ? `<small class="why"> · you said: ${esc(r.want)}</small>` : ""}</span>
    <span role="cell">${esc(r.giver || "")}</span><span role="cell">${esc(r.store)}</span>
    <span role="cell" class="when">${when(r)}</span>
    <span role="cell" class="why">${esc(r.reason)}${r.found ? `<small>Found by: ${esc(r.found)}</small>` : ""}</span>
    <span role="cell">${!r.returned && !r.finalSale && r.lastDay ? `<button data-mark="${esc(r.item)}">Mark returned</button>` : ""}</span></div>`).join("");
  const q = $("#quarantine");
  q.hidden = !quarantined.length;
  q.innerHTML = quarantined.length ? `<b>Quarantined:</b> ${quarantined.map(esc).join(", ")}. The Receipt Elf found instructions aimed at the AI hidden in it. It held no keys and had no internet, so the trap had nothing to steal and nowhere to send it, and the file went no further.` : "";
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
  if (body.results) { state.results = body.results; renderResults([]); }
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
  rec.onstop = () => { stream.getTracks().forEach((t) => t.stop()); send(new Blob(state.chunks, { type: rec.mimeType || "audio/webm" })); };
  rec.start(); state.recorder = rec;
  mic.setAttribute("aria-pressed", "true"); $("#mic-label").textContent = "Listening… tap to stop";
  setTimeout(() => state.recorder === rec && rec.state === "recording" && rec.stop(), 45_000);
}
function stopRecording() { state.recorder?.stop(); state.recorder = null; mic.setAttribute("aria-pressed", "false"); $("#mic-label").textContent = "Thinking…"; mic.classList.add("busy"); }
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

$("#sample").addEventListener("click", async () => {
  const b = $("#sample"); b.disabled = true; b.textContent = "Playing the sample and listening…";
  try {
    const a = $("#audio"); a.src = "/api/sample-voice.mp3"; a.play().catch(() => {});
    const r = await fetch("/api/sample-voice", { method: "POST" });
    const body = await r.json();
    if (!r.ok) throw new Error(body.error);
    act(body, false);
  } catch (e) { heard({ say: e.message }); }
  finally { b.disabled = false; b.textContent = "No microphone? Play a sample voice note"; }
});

function act(body, speak = true) {
  if (body.spoken?.kind === "gifts" && body.spoken.gifts.length) {
    const seen = new Set(state.spoken.map((g) => `${g.giver}|${g.item}`));
    for (const g of body.spoken.gifts) if (!seen.has(`${g.giver}|${g.item}`)) state.spoken.push(g);
  }
  if (body.results) { state.results = body.results; renderResults([]); }
  heard(body);
  if (speak && body.audio) play(body.audio, body.say);
  if (body.spoken?.kind === "command" && body.spoken.action === "open_sack") openSack();
}
function heard(body) {
  const h = $("#heard"); h.hidden = false;
  const gifts = state.spoken.map((g) => `<li>${esc(g.item)} from ${esc(g.giver)}${g.want !== "unsure" ? ` (${esc(g.want)})` : ""}</li>`).join("");
  h.innerHTML = `${body.transcript ? `<div>You said: <q>${esc(body.transcript)}</q></div>` : ""}${body.say ? `<p class="reply">${esc(body.say)}</p>` : ""}${gifts ? `<ul class="chips" aria-label="Gifts you've told the elves about">${gifts}</ul>` : ""}`;
}

// ---- the workshop board ----
async function board(q) {
  const params = new URLSearchParams({ q }); if (state.run) params.set("run", state.run);
  const r = await fetch(`/api/board?${params}`).catch(() => null);
  if (!r?.ok) return;
  const { notes } = await r.json();
  const name = { "board-receipt": "Receipt Elf's note", "board-deadline": "Deadline Elf's note", "board-head": "Head Elf's note" };
  $("#pins").innerHTML = notes.length ? notes.map((n) => `<div class="pin"><span class="who">${esc(name[n.ns] ?? n.ns)}</span>${esc(n.body)}</div>`).join("") : `<p class="hint">No pins yet. Open the sack and the elves will start pinning.</p>`;
}
$("#ask").addEventListener("submit", (e) => { e.preventDefault(); board($("#q").value); });
board("");
