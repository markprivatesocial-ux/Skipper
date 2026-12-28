// Finds album pictures for songs that came without one, using each service's public lookup.
import { fromItunes, lookup } from './sources/apple.js';
import { get } from './sources/http.js';

const json = async (url) => {
  const response = await get(url);
  if (response.status === 404) return null; // it's gone, so don't ask again
  if (!response.ok) throw new Error(`status ${response.status}`);
  return response.json();
};

const finders = {
  async youtube(track) {
    const id = track.url.match(/(?:v=|youtu\.be\/|shorts\/)([\w-]{11})/)?.[1];
    return id && { image: `https://i.ytimg.com/vi/${id}/hqdefault.jpg` };
  },
  async spotify(track) {
    const found = await json(`https://open.spotify.com/oembed?${new URLSearchParams({ url: track.url })}`);
    return found && { image: found.thumbnail_url };
  },
  async soundcloud(track) {
    const found = await json(`https://soundcloud.com/oembed?${new URLSearchParams({ format: 'json', url: track.url })}`);
    return found && { image: found.thumbnail_url };
  },
  // Songs imported from a file only have names, so look those up.
  async custom(track) {
    if (track.url) return null;
    const found = await json(`https://api.deezer.com/search?${new URLSearchParams({ q: `${track.artist} ${track.title}`.trim(), limit: '1' })}`);
    if (found?.error) throw new Error('busy'); // Deezer allows 50 lookups in 5 seconds
    const song = found?.data?.[0];
    if (song && !track.durationMs) track.durationMs = song.duration * 1000;
    return song && { image: song.album?.cover_medium, album: song.album?.title };
  },
  async deezer(track) {
    const id = track.url.match(/track\/(\d+)/)?.[1];
    const found = id && await json(`https://api.deezer.com/track/${id}`);
    return found && { image: found.album?.cover_medium, album: found.album?.title };
  },
};

const appleId = (track) => track.url.match(/[?&]i=(\d+)/)?.[1] ?? track.url.match(/\/(\d+)(?:\?|$)/)?.[1];

/** Apple answers for many songs at once. */
async function findApple(tracks) {
  const byCountry = Map.groupBy(tracks, (t) => t.url.match(/music\.apple\.com\/([a-z]{2})\//)?.[1] ?? 'us');
  for (const [country, group] of byCountry) {
    for (let i = 0; i < group.length; i += 100) {
      const part = group.slice(i, i + 100);
      const ids = part.map(appleId).filter(Boolean);
      const songs = ids.length ? await lookup(ids.join(','), country) : [];
      const found = new Map(songs.filter((s) => s.trackId).map((s) => [String(s.trackId), fromItunes(s)]));
      for (const track of part) apply(track, found.get(appleId(track)));
    }
  }
}

function apply(track, found) {
  track.image = /^https:\/\//.test(found?.image ?? '') ? found.image : ''; // '' means we looked and there isn't one
  if (found?.album && !track.album) track.album = found.album;
  if (found?.durationMs && !track.durationMs) track.durationMs = found.durationMs; // lists from a file often leave this out
}

const RETRY_MS = 60_000;
const rested = new WeakMap(); // track -> when a lookup that failed may be tried again
const busy = new WeakMap(); // track -> the lookup already running for it

/**
 * Fills in `image` (and `album` when known) on the given tracks. Returns after `waitMs` even if
 * some are still loading; those are ready next time. Resolves to true if anything changed.
 */
export async function ensureArt(tracks, waitMs = 2500) {
  const missing = tracks.filter((t) => t && t.image === undefined && (t.url || t.source === 'custom') && !busy.has(t) && (rested.get(t) ?? 0) < Date.now());
  const apple = missing.filter((t) => t.source === 'apple');
  const others = missing.filter((t) => finders[t.source]);
  if (apple.length) {
    const work = findApple(apple).catch(() => { for (const t of apple) if (t.image === undefined) rested.set(t, Date.now() + RETRY_MS); }).finally(() => apple.forEach((t) => busy.delete(t)));
    apple.forEach((t) => busy.set(t, work));
  }
  let next = 0;
  const worker = async () => {
    while (next < others.length) {
      const track = others[next++];
      try { apply(track, await finders[track.source](track)); } catch { rested.set(track, Date.now() + RETRY_MS); }
      busy.delete(track);
    }
  };
  if (others.length) {
    const work = Promise.all(Array.from({ length: 6 }, worker));
    others.forEach((t) => busy.set(t, work));
  }
  const running = new Set(tracks.map((t) => t && busy.get(t)).filter(Boolean));
  if (waitMs === Infinity) await Promise.all(running);
  else if (running.size) await Promise.race([Promise.all(running), new Promise((r) => { setTimeout(r, waitMs).unref(); })]);
  return missing.some((t) => t.image !== undefined);
}
