import { cachedSearch } from './search-cache.js';
import { config, UserError } from '../config.js';
import { makeTrack, rankMatches, trackLabel } from '../tracks.js';
import { ytdlpFetch, ytdlpJson } from '../ytdlp.js';
import { loadApple } from './apple.js';
import { loadDeezer } from './deezer.js';
import { get } from './http.js';
import { loadSpotify } from './spotify.js';

const hostIs = (url, ...domains) => domains.some((d) => url.hostname === d || url.hostname.endsWith(`.${d}`));
const platformOf = (url) => {
  if (hostIs(url, 'spotify.com', 'spotify.link')) return 'spotify';
  if (hostIs(url, 'music.apple.com', 'itunes.apple.com')) return 'apple';
  if (hostIs(url, 'youtube.com', 'youtu.be')) return 'youtube';
  if (hostIs(url, 'soundcloud.com')) return 'soundcloud';
  if (hostIs(url, 'deezer.com', 'deezer.page.link')) return 'deezer';
  return null;
};
const SHORT_LINKS = ['spotify.link', 'on.soundcloud.com', 'link.deezer.com', 'deezer.page.link'];

export function parseLink(text) {
  const cleaned = text.trim().replace(/^<|>$/g, '');
  const uri = cleaned.match(/^spotify:(track|album|playlist):([A-Za-z0-9]+)$/);
  if (uri) return new URL(`https://open.spotify.com/${uri[1]}/${uri[2]}`);
  if (!/^https?:\/\//i.test(cleaned)) return null;
  try { return new URL(cleaned); } catch { return null; }
}

async function followShortLink(url) {
  for (let hop = 0; hop < 5 && SHORT_LINKS.includes(url.hostname); hop++) {
    const response = await get(url.href, { redirect: 'manual' });
    const target = response.headers.get('location')
      ?? (await response.text()).match(/https:\/\/open\.spotify\.com\/(?:track|album|playlist)\/[A-Za-z0-9]+/)?.[0];
    if (!target) break;
    url = new URL(target, url);
    // Only ever follow a short link to a music site we know.
    if (!platformOf(url)) throw new UserError('That short link doesn\'t lead to a music site I know.');
  }
  return url;
}

const fromYtdlp = (entry, source) => makeTrack({
  title: entry.track || entry.title,
  artist: entry.artist || entry.channel || entry.uploader,
  durationMs: (entry.duration || 0) * 1000,
  url: entry.webpage_url || entry.url,
  source,
  album: entry.album,
  image: source === 'youtube' && entry.id ? `https://i.ytimg.com/vi/${entry.id}/hqdefault.jpg` : entry.thumbnail ?? entry.thumbnails?.at(-1)?.url,
  playable: true,
});

async function loadWithYtdlp(url, source) {
  // A link to a song inside a playlist means the song; a link to the playlist means all of it.
  const isList = source === 'youtube'
    ? url.pathname.startsWith('/playlist')
    : /\/sets\/|\/(likes|tracks|albums|reposts)\/?$/.test(url.pathname);
  const args = isList
    ? ['--yes-playlist', '--ignore-errors',
      ...(source === 'youtube' ? ['--flat-playlist'] : ['--ignore-no-formats-error'])]
    : ['--no-playlist'];
  const info = await ytdlpJson(url.href, args, { timeoutMs: isList ? 10 * 60_000 : 60_000 });
  if (!info.entries) return { name: info.title, tracks: [fromYtdlp(info, source)], single: true };
  const tracks = info.entries.filter((e) => e?.title && !/^\[(private|deleted) video\]$/i.test(e.title)).map((e) => fromYtdlp(e, source));
  if (!tracks.length) throw new UserError('That playlist is empty or private.');
  return { name: info.title, tracks };
}

/** Opens any supported link. Returns { name, tracks, single?, partial?, source, url }. */
export async function loadLink(link) {
  if (!platformOf(link)) throw new UserError('I know Spotify, Apple Music, YouTube, SoundCloud and Deezer links. That one isn\'t from any of them.');
  const url = await followShortLink(link);
  const source = platformOf(url);
  const loaders = { spotify: loadSpotify, apple: loadApple, deezer: loadDeezer };
  const result = await (loaders[source] ? loaders[source](url) : loadWithYtdlp(url, source));
  return { ...result, source, url: url.href };
}

export async function search(query, source = config.audioSources[0], count = 5) {
  return searchPages(query, source, count);
}

const searchPages = cachedSearch(async (query, source, count) => {
  const info = source === 'soundcloud'
    ? await ytdlpJson(`scsearch${Math.min(count, 3)}:${query}`, ['--ignore-errors', '--ignore-no-formats-error'])
    : await ytdlpJson(`ytsearch${count}:${query}`, ['--flat-playlist']);
  return (info.entries ?? []).filter((e) => e?.title).map((e) => fromYtdlp(e, source));
});

/** What /play does with whatever was typed: open a link, or search for the words. */
export async function find(query) {
  const link = parseLink(query);
  if (link) return loadLink(link);
  let failure;
  for (const source of config.audioSources) {
    try {
      const [track] = await search(query, source);
      if (track) return { name: track.title, tracks: [track], single: true, source, url: track.url };
    } catch (error) { failure = error; }
  }
  throw failure ?? new UserError(`I couldn't find anything for "${query.slice(0, 100)}".`);
}

const matches = new Map(); // "title – artist" -> pages that play it, best first
async function pagesFor(track) {
  if (track.playable) return [track.url];
  const key = trackLabel(track).toLowerCase();
  if (matches.has(key)) return matches.get(key);
  const pages = [];
  let failure;
  for (const source of config.audioSources) {
    try {
      const results = await search(`${track.artist} ${track.title}`.trim(), source);
      pages.push(...rankMatches(track, results).slice(0, 3).map((r) => r.url));
      if (pages.length) break;
    } catch (error) { failure = error; }
  }
  if (!pages.length) throw failure ?? new UserError('I couldn\'t find a playable version.');
  if (matches.size > 2000) matches.delete(matches.keys().next().value);
  matches.set(key, pages);
  return pages;
}

/**
 * Finds a track's audio and starts downloading it. `attempt` is the first match to try, so the
 * player can move on to the next-best one; the match actually used comes back as `attempt`.
 * Whoever calls this must call `stop()` when done with the result.
 */
export async function resolveAudio(track, attempt = 0) {
  const pages = await pagesFor(track);
  let failure;
  for (let i = attempt; i < pages.length; i++) {
    try {
      const { info, stream, stop, problem } = await ytdlpFetch(pages[i]);
      const live = Boolean(info.is_live);
      if (live) stop(); // live streams never end, so ffmpeg follows those directly
      return {
        url: info.url, headers: info.http_headers ?? {}, durationMs: (info.duration || 0) * 1000,
        live, stream: live ? null : stream, stop, problem, page: pages[i], attempt: i,
      };
    } catch (error) { failure = error; }
  }
  throw failure ?? new UserError('I couldn\'t find a playable version.');
}
