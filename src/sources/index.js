import fs from 'node:fs';
import path from 'node:path';
import { config, DATA_DIR, UserError } from '../config.js';
import { cachedLookup, quickAudio, quickLookup, quickSearch, videoPage } from '../helper.js';
import { writeFileSafely } from '../store.js';
import { cachedSearch } from './search-cache.js';
import { mainArtist, mainTitle, makeTrack, rankMatches, trackLabel } from '../tracks.js';
import { ytdlpFetch, ytdlpJson } from '../ytdlp.js';
import { loadApple, searchApple } from './apple.js';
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
  if (source === 'youtube' && !/^\/(playlist|watch|shorts\/|live\/|embed\/)/.test(url.pathname) && !hostIs(url, 'youtu.be')) {
    throw new UserError('I can open YouTube videos and playlists. That link is something else, like a channel.');
  }
  // A link to a song inside a playlist means the song; a link to the playlist means all of it.
  const isList = source === 'youtube'
    ? url.pathname.startsWith('/playlist')
    : /\/sets\/|\/(likes|tracks|albums|reposts)\/?$/.test(url.pathname);
  const page = source === 'youtube' && !isList && videoPage(url.href);
  const lookup = page && lookupFor(page);
  if (lookup) {
    try {
      const info = await lookup;
      if (info.title) {
        // Keep the public page on the track. The expiring audio address stays in the helper.
        const track = fromYtdlp({ ...info, webpage_url: page }, source);
        if (info.thumbnail?.startsWith('https://')) track.image = info.thumbnail;
        return { name: info.title, tracks: [track], single: true };
      }
    } catch (error) { if (refused(error)) helperMissed(error); }
  }
  const args = isList
    ? ['--yes-playlist', '--ignore-errors',
      ...(source === 'youtube' ? ['--flat-playlist'] : ['--ignore-no-formats-error'])]
    : ['--no-playlist'];
  const info = await ytdlpJson(url.href, args, { timeoutMs: isList ? 10 * 60_000 : 60_000 });
  if (!info.entries) {
    const track = fromYtdlp(page ? { ...info, webpage_url: page } : info, source);
    if (info.is_live) track.live = true;
    return { name: info.title, tracks: [track], single: true };
  }
  return playlistFromYtdlp(info, source);
}

export function playlistFromYtdlp(info, source) {
  const tracks = info.entries.filter((e) => e?.title && !/^\[(private|deleted) video\]$/i.test(e.title)).map((e) => fromYtdlp(e, source));
  if (!tracks.length) throw new UserError('That playlist is empty or private.');
  // n_entries describes the download itself, even when extraction stopped early.
  const total = info.playlist_count ?? null;
  const shown = info.entries.length;
  return { name: info.title, tracks, total, shown, partial: Boolean(info.partial) || shown < total };
}

/** Opens any supported link. Returns { name, tracks, single?, partial?, shown?, total?, source, url }. */
export async function loadLink(link) {
  if (!platformOf(link)) throw new UserError('I know Spotify, Apple Music, YouTube, SoundCloud and Deezer links. That one isn\'t from any of them.');
  const url = await followShortLink(link);
  const source = platformOf(url);
  const loaders = { spotify: loadSpotify, apple: loadApple, deezer: loadDeezer };
  const result = await (loaders[source] ? loaders[source](url) : loadWithYtdlp(url, source));
  return { ...result, source, url: url.href };
}

export async function search(query, source = config.audioSources[0], count = 5, rank = 0) {
  return searchPages(query, source, count, rank);
}

const searchPages = cachedSearch(async (query, source, count, rank) => {
  if (source === 'youtube' && helperWorks()) {
    try {
      const entries = await quickSearch(query, count, rank);
      if (entries.length) return entries.filter((e) => e.title).map((e) => fromYtdlp(e, source));
    } catch (error) { if (refused(error)) helperMissed(error); }
  }
  const info = source === 'soundcloud'
    ? await ytdlpJson(`scsearch${Math.min(count, 3)}:${query}`, ['--ignore-errors', '--ignore-no-formats-error'])
    : await ytdlpJson(`ytsearch${count}:${query}`, ['--flat-playlist']);
  return (info.entries ?? []).filter((e) => e?.title).map((e) => fromYtdlp(e, source));
});

const within = (promise, ms) => Promise.race([promise, new Promise((resolve) => { setTimeout(resolve, ms, []).unref(); })]);
const appleSearch = cachedSearch((words) => searchApple(words));

/** Everything that matches some words, for the window's search bar: Apple's songs first, then a few videos for what Apple doesn't have. */
export async function findSongs(words) {
  let failure;
  const nothing = (error) => { failure = error; return []; };
  const [songs, videos] = await Promise.all([
    within(appleSearch(words, 'apple', 20).catch(nothing), 6000),
    config.audioSources.includes('youtube') ? within(search(words, 'youtube', 6).catch(nothing), 6000) : [],
  ]);
  const seen = new Set();
  const list = songs.filter((t) => { const key = trackLabel(t).toLowerCase(); return !seen.has(key) && seen.add(key); });
  if (!list.length && !videos.length && failure) throw failure;
  return [...list, ...videos];
}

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

// Which pages play a song, best first. Kept on disk, so each song only has to be searched for once.
const MATCHES = path.join(DATA_DIR, 'matches.json');
const MATCH_VERSION = 2;
const matchKey = (track) => JSON.stringify([config.audioSources, track.title.toLowerCase(), (track.artist ?? '').toLowerCase()]);
let matches = null;
let saving = null;
function loadMatches() {
  if (matches) return matches;
  try {
    const saved = JSON.parse(fs.readFileSync(MATCHES, 'utf8'));
    matches = new Map(saved.version === MATCH_VERSION ? Object.entries(saved.matches) : []);
  } catch { matches = new Map(); }
  return matches;
}
function saveMatches() {
  saving ??= setTimeout(() => {
    saving = null;
    try { writeFileSafely(MATCHES, JSON.stringify({ version: MATCH_VERSION, matches: Object.fromEntries(matches) })); } catch (error) { console.error('Couldn\'t save song matches:', error.message); }
  }, 5000).unref();
}

const searching = new Map(); // song -> the search already running for it
function pagesFor(track, rank = 0) {
  if (track.playable) return Promise.resolve([track.url]);
  const key = matchKey(track);
  const found = loadMatches().get(key);
  if (found) return Promise.resolve(found);
  if (!searching.has(key)) searching.set(key, findPages(track, key, rank).finally(() => searching.delete(key)));
  return searching.get(key);
}

export class NoMatch extends UserError {}

async function findPages(track, key, rank) {
  const artist = mainArtist(track.artist);
  const title = mainTitle(track.title);
  if (!artist || !title) throw new NoMatch(`Couldn't verify the title and artist for ${track.title}, so I skipped it`);
  const pages = [];
  let failure;
  for (const source of config.audioSources) {
    const queries = [`${track.artist} ${track.title}`.trim()];
    if (source === 'youtube') queries.push(`${artist} "${title}"`);
    for (const query of queries) {
      try {
        const results = await search(query, source, 5, rank);
        pages.push(...rankMatches(track, results).map((r) => r.url).filter(Boolean).slice(0, 3));
        if (pages.length) break;
      } catch (error) { failure = error; }
    }
    if (pages.length) break;
  }
  if (!pages.length) throw failure ?? new NoMatch(`Couldn't find ${track.title} by ${track.artist} anywhere, so I skipped it`);
  if (matches.size > 20_000) matches.delete(matches.keys().next().value);
  matches.set(key, pages);
  saveMatches();
  return pages;
}

const onYouTube = (page) => { try { return hostIs(new URL(page), 'youtube.com', 'youtu.be'); } catch { return false; } };

// If YouTube changes something and the quick way keeps failing, stop trying it for a while.
let misses = 0;
let restUntil = 0;
let pauseMs = 30_000;
const refused = (error) => /not a bot/i.test(error.message);
const counted = new WeakSet(); // several callers may share a single failed lookup
const helperEnabled = () => !process.env.YOUTUBE_CLIENT && !config.cookies;
const helperWorks = () => helperEnabled() && Date.now() >= restUntil;
// During a pause pass the cached promise itself, so expiry cannot trigger another request.
const lookupFor = (page) => helperEnabled() && (Date.now() >= restUntil ? quickLookup(page) : cachedLookup(page));
function helperMissed(error) {
  // When YouTube asks for proof of being human, don't keep asking it.
  if (counted.has(error)) return;
  counted.add(error);
  const asked = refused(error);
  if (!asked && ++misses < 4) return;
  misses = 0;
  const delay = asked ? pauseMs : 10 * 60_000;
  if (asked) pauseMs = Math.min(2 * pauseMs, 10 * 60_000);
  restUntil = Math.max(restUntil, Date.now() + delay);
  console.error(`Using the slower way to load songs for ${delay / 1000} seconds:`, error.message);
}

/** Gets a song ready to start quickly, without downloading it. Used when someone points at a song. */
export async function warm(track) {
  if (!track || track.live || !helperWorks()) return;
  const [page] = await pagesFor(track, 1);
  if (onYouTube(page) && helperWorks()) {
    try { await quickLookup(page, 1); } catch (error) {
      if (refused(error)) helperMissed(error);
      throw error;
    }
  }
}

/**
 * Finds a track's audio and starts downloading it. `attempt` is the first match to try, so the
 * player can move on to the next-best one; the match actually used comes back as `attempt`.
 * Whoever calls this must call `stop()` when done with the result.
 */
export async function resolveAudio(track, attempt = 0) {
  const pages = await pagesFor(track);
  let failure;
  let quickFailure;
  for (let i = attempt; i < pages.length; i++) {
    if (track.live || !onYouTube(pages[i])) continue;
    const lookup = lookupFor(pages[i]);
    if (!lookup) continue;
    try {
      const { info, ...rest } = await quickAudio(pages[i], lookup);
      misses = 0;
      if (Date.now() >= restUntil) restUntil = 0;
      pauseMs = 30_000;
      return { url: info.url, headers: info.http_headers ?? {}, durationMs: (info.duration || 0) * 1000, live: false, ...rest, page: pages[i], attempt: i, quick: true };
    } catch (error) {
      if (refused(error)) helperMissed(error);
      else quickFailure = error;
    }
  }
  for (let i = attempt; i < pages.length; i++) {
    try {
      const { info, stream, stop, problem } = await ytdlpFetch(pages[i]);
      const live = Boolean(info.is_live);
      if (quickFailure) helperMissed(quickFailure); // the song was fine, so the quick way is what failed
      if (live) stop(); // live streams never end, so ffmpeg follows those directly
      return {
        url: info.url, headers: info.http_headers ?? {}, durationMs: (info.duration || 0) * 1000,
        live, stream: live ? null : stream, stop, problem, page: pages[i], attempt: i,
      };
    } catch (error) { failure = error; }
  }
  if (!track.playable && attempt === 0 && matches?.delete(matchKey(track))) saveMatches(); // search again next time
  throw failure ?? new UserError('I couldn\'t find a playable version.');
}
