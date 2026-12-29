// Box through the connector. The Head Elf fetches files for the Receipt Elf (which can't reach anything)
// and files the results back. The Box connector can't delete or share, so neither can this elf.
import { call, json } from "../common/gateway.ts";

type Item = { type: "file" | "folder"; id: string; name: string; size?: number };

export async function items(folderId: string): Promise<Item[]> {
  const r = await json<{ entries: Item[] }>("box", `/2.0/folders/${folderId}/items?fields=type,id,name,size&limit=200`);
  return r.entries;
}

/** The id of `name` inside `parent`, making the folder if it isn't there. */
export async function folder(parent: string, name: string): Promise<string> {
  const found = (await items(parent)).find((i) => i.type === "folder" && i.name === name);
  if (found) return found.id;
  const r = await call("box", "/2.0/folders", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, parent: { id: parent } }) });
  if (r.status === 409) { // made by someone else a moment ago
    const again = (await items(parent)).find((i) => i.type === "folder" && i.name === name);
    if (again) return again.id;
  }
  if (!r.ok) throw new Error(`Box couldn't make the folder ${name}: ${r.status}`);
  return ((await r.json()) as { id: string }).id;
}

/** A path of folders from the root, made as needed. */
export async function path(...names: string[]): Promise<string> {
  let id = "0";
  for (const n of names) id = await folder(id, n);
  return id;
}

export async function download(fileId: string): Promise<Uint8Array> {
  const r = await call("box", `/2.0/files/${fileId}/content`, { redirect: "follow", timeoutMs: 30_000 });
  if (!r.ok) throw new Error(`Box couldn't send file ${fileId}: ${r.status}`);
  const buf = new Uint8Array(await r.arrayBuffer());
  if (buf.byteLength > 10 * 1024 * 1024) throw new Error("That file is too big to be a receipt.");
  return buf;
}

/** Upload a new file, or a new version if one with that name is already there. */
export async function upload(folderId: string, name: string, content: string | Uint8Array, type = "text/markdown"): Promise<string> {
  const existing = (await items(folderId)).find((i) => i.type === "file" && i.name === name);
  const form = new FormData();
  form.append("attributes", JSON.stringify(existing ? { name } : { name, parent: { id: folderId } }));
  form.append("file", new Blob([content], { type }), name);
  const target = existing ? `/api/2.0/files/${existing.id}/content` : "/api/2.0/files/content";
  // The connector may route uploads under the API host or the upload host; try both forms of the path.
  for (const p of [target, target.replace("/api", "")]) {
    const r = await call("box", p, { method: "POST", body: form, timeoutMs: 30_000 });
    if (r.ok) return ((await r.json()) as { entries: Array<{ id: string }> }).entries[0].id;
    if (r.status !== 404 && r.status !== 405) throw new Error(`Box upload failed: ${r.status} ${(await r.text()).slice(0, 200)}`);
  }
  throw new Error("Box upload isn't reachable through the connector.");
}
