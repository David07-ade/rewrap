// Talking to the outside world from a Sprite, through Fly's connector gateway.
// The Sprite never holds a provider key: the gateway works out which Sprite is calling and attaches the
// stored credential. A connector this Sprite isn't allowed to use simply isn't in the list.

const GATEWAY = process.env.SPRITES_GATEWAY ?? "https://api.sprites.dev/v1/gateway";

type Connection = { provider: string; gateway_base_url: string };
let known: Promise<Connection[]> | null = null;

/** The connectors this Sprite may use, asked once and remembered. */
export function connections(): Promise<Connection[]> {
  known ??= fetch(`${GATEWAY}/list`, { signal: AbortSignal.timeout(10_000) })
    .then(async (r) => {
      if (!r.ok) throw new Error(`The connector gateway said ${r.status}.`);
      const body = await r.json() as { connections?: Connection[] } | Connection[];
      return Array.isArray(body) ? body : body.connections ?? [];
    })
    .catch((e) => { known = null; throw e; });
  return known;
}

/** The gateway base URL for a provider, such as "deepgram" or "pinecone". */
export async function base(provider: string): Promise<string> {
  const list = await connections();
  const found = list.find((c) => c.provider.toLowerCase().replace(/[^a-z]/g, "").includes(provider.replace(/[^a-z]/g, "")));
  if (!found) throw new Error(`This helper has no ${provider} connector. Grant it in the Fly dashboard under Sprites → Connectors.`);
  return found.gateway_base_url.replace(/\/$/, "");
}

/** A request to a provider through the gateway. `path` is the provider's own API path. */
export async function call(provider: string, path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<Response> {
  const url = `${await base(provider)}${path.startsWith("/") ? path : `/${path}`}`;
  return fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(init.timeoutMs ?? 60_000) });
}

/** The same, expecting JSON back; a refusal becomes an error that says what the provider said. */
export async function json<T>(provider: string, path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
  const r = await call(provider, path, init);
  const text = await r.text();
  if (!r.ok) throw new Error(`${provider} said ${r.status}: ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}
