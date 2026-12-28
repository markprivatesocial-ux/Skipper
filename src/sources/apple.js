import { UserError } from '../config.js';
import { makeTrack } from '../tracks.js';
import { get, scriptJson } from './http.js';

/** Apple's picture addresses have blanks for the size: ".../{w}x{h}bb.{f}". */
const picture = (artwork) => (artwork?.dictionary ?? artwork)?.url
  ?.replace('{w}', '300').replace('{h}', '300').replace('{c}', 'bb').replace('{f}', 'jpg');

export const fromItunes = (song) => makeTrack({
  title: song.trackName,
  album: song.collectionName,
  image: song.artworkUrl100?.replace(/\/\d+x\d+(bb)?\./, '/300x300bb.'),
  artist: song.artistName,
  durationMs: song.trackTimeMillis,
  url: song.trackViewUrl,
  source: 'apple',
});

export async function lookup(ids, country, entity = 'song') {
  const query = new URLSearchParams({ id: ids, country, entity, limit: '200' });
  const response = await get(`https://itunes.apple.com/lookup?${query}`);
  if (!response.ok) throw new UserError('Apple Music isn\'t answering right now. Try again in a moment.');
  return (await response.json()).results ?? [];
}

/** Songs in Apple's store that match some words. */
export async function searchApple(words, count = 20) {
  const response = await get(`https://itunes.apple.com/search?${new URLSearchParams({ term: words, media: 'music', entity: 'song', limit: String(count) })}`);
  if (!response.ok) throw new UserError('Apple Music isn\'t answering right now. Try again in a moment.');
  return ((await response.json()).results ?? []).filter((r) => r.trackName).map(fromItunes);
}

/** Finds the song list in the data that every public Apple Music page carries. */
export function parsePlaylistPage(html) {
  const data = scriptJson(html, 'serialized-server-data');
  if (!data) return null;
  const rows = [];
  const catalog = [];
  let name;
  let image;
  const more = html.includes('PlaylistPaginationIntent');
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (typeof node.appleTitle === 'string') { name ??= node.appleTitle; image ??= picture({ url: node.artworkUrl }); }
    if (Array.isArray(node.subtitleLinks) && 'duration' in node) rows.push(node);
    else if (node.attributes?.artistName && 'durationInMillis' in node.attributes) catalog.push(node);
    Object.values(node).forEach(visit);
  };
  visit(data);
  name ??= html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/)?.[1];
  // Catalog metadata often repeats the visible rows. Count only one representation, in page order.
  const visible = rows.length > 0;
  const items = visible ? rows : catalog;
  const shown = items.length;
  const tracks = [];
  for (const item of items) {
    const a = item.attributes;
    const title = visible ? item.title : a.name;
    if (!title?.trim()) continue;
    const id = visible ? item.contentDescriptor?.identifiers?.storeAdamID : item.id;
    const track = makeTrack(visible ? {
      title, artist: item.subtitleLinks.map((l) => l.title).join(', '), durationMs: item.duration,
      url: item.contentDescriptor?.url, source: 'apple', image: picture(item.artwork), album: item.tertiaryLinks?.[0]?.title,
    } : {
      title, artist: a.artistName, durationMs: a.durationInMillis, url: a.url, source: 'apple',
      album: a.albumName, image: picture(a.artwork),
    });
    if (id) track.appleId = String(id);
    tracks.push(track);
  }
  // A capped page can claim its visible count is the entire playlist.
  const capped = more || shown >= 300;
  const description = html.match(/<meta\b(?=[^>]*(?:name=["']description["']|property=["']og:description["']))[^>]*>/i)?.[0];
  const count = description?.match(/content=["'][^>]*?(\d[\d,.]*) songs?\b/i)?.[1];
  const total = capped || !count ? null : Number(count.replace(/[,.]/g, ''));
  return { name: name || 'Apple Music playlist', image, shown, total, tracks, capped, partial: capped || shown < total };
}

export async function loadApple(url) {
  const parts = url.pathname.split('/').filter(Boolean);
  const country = /^[a-z]{2}$/.test(parts[0]) ? parts.shift() : 'us';
  const [type] = parts;
  const id = parts.at(-1);
  const songId = url.searchParams.get('i') || (type === 'song' ? id : null);

  if (songId && /^\d+$/.test(songId)) {
    const song = (await lookup(songId, country)).find((r) => r.trackName);
    if (!song) throw new UserError('Apple Music couldn\'t find that song.');
    return { name: song.trackName, tracks: [fromItunes(song)], single: true };
  }
  if (type === 'album' && /^\d+$/.test(id)) {
    const results = await lookup(id, country);
    const rows = results.filter((r) => r.wrapperType !== 'collection');
    const tracks = rows.filter((r) => r.kind === 'song' && r.trackName).map(fromItunes);
    if (!tracks.length) throw new UserError('Apple Music couldn\'t find that album.');
    const total = results.find((r) => r.wrapperType === 'collection')?.trackCount ?? null;
    return { name: results[0].collectionName, image: tracks[0].image, tracks, total, shown: rows.length, partial: rows.length < total };
  }
  if (type === 'playlist' && /^pl\.[\w-]+$/.test(id)) {
    const response = await get(`https://music.apple.com/${country}/playlist/${id}`);
    const result = response.ok ? parsePlaylistPage(await response.text()) : null;
    if (result?.tracks.length) return result;
    throw new UserError('I couldn\'t read that Apple Music playlist. In Apple Music, open the playlist, turn on "Show on My Profile", then use Share > Copy Link.');
  }
  throw new UserError('I can open Apple Music songs, albums and shared playlists. That link is something else, or a playlist that hasn\'t been shared yet.');
}
