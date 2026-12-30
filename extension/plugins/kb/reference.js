// Large reference datasets (fingerprints, web-features) are downloaded at runtime and cached for a
// week: Cache Storage in the extension, in-memory elsewhere (CLI).

export const TTL = 7 * 86_400_000;
const CACHE_NAME = 'harplus-reference-data';
const memory = new Map();

/** Fetch JSON with a week-long cache. With `offline: true`, returns a cached value or null without hitting the network. */
export async function cachedJSON(fetchFn, url, { offline = false } = {}) {
  const mem = memory.get(url);
  if (mem) {
    if (Date.now() - mem.at < TTL) return mem.value;
    memory.delete(url);
  }
  const store = globalThis.caches ? await caches.open(CACHE_NAME).catch(() => null) : null;
  if (store) {
    const hit = await store.match(url).catch(() => null);
    const fetchedAt = Number(hit?.headers?.get('x-harplus-fetched') || 0);
    if (hit && Date.now() - fetchedAt < TTL) {
      try {
        const value = JSON.parse(await hit.text());
        if (value == null || typeof value !== 'object') throw new Error(`Invalid JSON object for ${url}`);
        memory.set(url, { at: fetchedAt || Date.now(), value });
        return value;
      } catch {
        await store.delete(url).catch(() => {});
      }
    }
  }
  if (offline) return null;
  const r = await fetchFn(url);
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  const text = await r.text();
  const value = JSON.parse(text);
  if (value == null || typeof value !== 'object') throw new Error(`Invalid JSON object for ${url}`);
  const now = Date.now();
  if (store) {
    await store.put(url, new Response(text, { headers: { 'content-type': 'application/json', 'x-harplus-fetched': String(now) } }))
      .catch(() => {});
  }
  memory.set(url, { at: now, value });
  return value;
}
