// Share in-flight lookups. Keep only song metadata, never streams or signed audio URLs.
export function cachedSearch(lookup, { limit = 200, ttl = 5 * 60_000, now = Date.now } = {}) {
  const entries = new Map();
  return async (query, source, count, ...more) => {
    const key = JSON.stringify([source, count, query.trim().toLowerCase()]);
    let entry = entries.get(key);
    if (!entry || entry.expires <= now()) {
      entries.delete(key);
      if (entries.size >= limit) entries.delete(entries.keys().next().value);
      entry = { expires: now() + ttl, result: lookup(query, source, count, ...more) };
      entries.set(key, entry);
    }
    try {
      const tracks = await entry.result;
      if (!tracks.length && entries.get(key) === entry) entries.delete(key);
      return tracks.map((track) => ({ ...track }));
    } catch (error) {
      if (entries.get(key) === entry) entries.delete(key);
      throw error;
    }
  };
}
