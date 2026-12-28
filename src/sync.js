// Keeps saved playlists up to date with their source links.
import { ensureArt } from './art.js';
import { UserError } from './config.js';
import { appleLink, readApplePlaylist } from './sources/apple-long.js';
import { loadLink } from './sources/index.js';

const EVERY = 5 * 60_000;

/** The link a playlist is kept up to date from: one added with /playlist sync, or the Apple Music link it was made from. */
export const followedLink = (playlist) => playlist.follow ?? (playlist.source === 'apple' && playlist.url ? playlist.url : null);

const plain = (text) => String(text ?? '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const titleOf = (track) => plain(track.title.replace(/[([]\s*(feat|ft|featuring|with)\b.*?[)\]]/gi, '')) || plain(track.title) || track.title;
const artistsOf = (track) => String(track.artist ?? '').split(/,|&|\b(?:feat(?:uring)?|ft)\b\.?/i).map(plain).filter(Boolean);
function songId(track) {
  const id = track.appleId || track.url?.match(/music\.apple\.com\/.*[?&]i=(\d+)/)?.[1] || track.url?.match(/music\.apple\.com\/.*\/(\d+)(?:\?|$)/)?.[1];
  return id ? `apple:${id}` : track.url || null;
}

/** Match a stable ID first, then a title and at least one whole artist name. */
function finder(tracks) {
  const byId = new Map();
  const byTitle = new Map();
  const add = (track) => {
    const id = songId(track);
    if (id && !byId.has(id)) byId.set(id, track);
    const title = titleOf(track);
    if (!byTitle.has(title)) byTitle.set(title, new Map());
    const names = byTitle.get(title);
    for (const name of artistsOf(track)) if (!names.has(name)) names.set(name, track);
    // A row with neither ID nor artist still needs to match itself on the next check.
    if (!id && !track.artist) names.set('', track);
  };
  tracks.forEach(add);
  const find = (track) => {
    const same = byId.get(songId(track));
    if (same) return same;
    const names = byTitle.get(titleOf(track));
    if (!names) return;
    for (const name of artistsOf(track)) if (names.has(name)) return names.get(name);
    if (!songId(track) && !track.artist) return names.get('');
  };
  return { add, find };
}

/** A partial read inserts new songs after their visible neighbour without moving saved songs. */
export function merge(tracks, fresh, whole) {
  const known = finder(tracks);
  const seen = new Set();
  const next = [];
  const after = new Map();
  let anchor = null;
  let added = 0;
  for (const track of fresh) {
    const old = known.find(track);
    if (old && seen.has(old)) continue;
    if (old) anchor = old;
    else { known.add(track); added++; }
    seen.add(old ?? track);
    if (whole) next.push(old ?? track);
    else if (!old) {
      if (!after.has(anchor)) after.set(anchor, []);
      after.get(anchor).push(track);
    }
  }
  if (whole) {
    const byHand = tracks.filter((t) => t.byHand && !seen.has(t));
    const removed = tracks.length + added - next.length - byHand.length;
    return { tracks: next.concat(byHand), added, removed };
  }
  for (const song of after.get(null) ?? []) next.push(song);
  for (const track of tracks) {
    next.push(track);
    for (const song of after.get(track) ?? []) next.push(song);
  }
  return { tracks: next, added, removed: 0 };
}

const count = (n) => `${n.toLocaleString('en-US')} song${n === 1 ? '' : 's'}`;
const services = { apple: 'Apple', spotify: 'Spotify', deezer: 'Deezer', youtube: 'YouTube', soundcloud: 'SoundCloud' };

export function coverage({ source, shown, total, capped, partial, read }) {
  const service = services[source] ?? 'The service';
  if (read) return read.all ? `Read all ${count(read.count)}.` : `Read ${count(read.count)} before Apple stopped answering, so newer ones may be missing.`;
  if (capped) return `Apple only shows the first ${count(shown)} of this playlist, so newer ones may be missing.`;
  if (total == null) return `${service} showed ${count(shown)} without a total, so newer ones may be missing.`;
  if (partial && shown < total) return `${service} showed ${shown} of ${count(total)}, so newer ones may be missing.`;
  if (partial) return `${service} showed ${count(shown)} and reported ${total} in total. The list may be incomplete.`;
  return `${service} showed all ${count(total)}.`;
}

function changesIn(check) {
  const changes = [];
  if (check.added) changes.push(`Added ${count(check.added)}.`);
  if (check.removed) changes.push(`Removed ${count(check.removed)}.`);
  if (!changes.length) changes.push(check.moved ? 'Updated the song order.' : 'No changes.');
  if (check.blocked) changes.push('Kept all saved songs because more than a quarter were missing.');
  return changes.join(' ');
}

export const syncMessage = (check) => (check.error ? `Sync failed. ${check.error}` : `${changesIn(check)} ${coverage(check)}`);

const reading = new Map(); // playlist -> how many songs have been read. Only one at a time, because it opens a browser.
let reader = null;
export const readingNow = (playlist) => reading.get(playlist);
export const stopReading = () => reader?.abort();

/** Apple's page only starts with 300 songs. This reads the rest in the background, adds what's new and never removes anything. */
export function readWhole(store, playlist, read = readApplePlaylist) {
  if (reading.has(playlist)) return 'Still reading the whole playlist.';
  if (reading.size) return 'Another long playlist is being read right now. Sync this one again when it\'s done.';
  const link = followedLink(playlist);
  reader = new AbortController();
  reading.set(playlist, 0);
  read(link, { signal: reader.signal, progress: (n) => reading.set(playlist, n) }).then(({ tracks, status }) => {
    if (status === 'stopped' || !tracks.length || followedLink(playlist) !== link) return;
    const result = merge(playlist.tracks, tracks, false);
    if (result.added) {
      playlist.tracks = result.tracks;
      playlist.version = (playlist.version ?? 0) + 1;
    }
    const check = playlist.lastCheck ?? { source: 'apple', added: 0, removed: 0, capped: true, shown: tracks.length };
    playlist.lastCheck = { ...check, error: null, at: Date.now(), added: check.added + result.added, read: { count: tracks.length, all: status === 'footer' } };
    store.save();
  }).catch((error) => console.error('Reading a long playlist:', error.message)).finally(() => reading.delete(playlist));
  return 'Reading the whole playlist now. This can take a few minutes.';
}

/** What to tell someone who just asked for a sync. A long playlist carries on by itself. */
export const syncReply = (store, playlist, check) => (check.capped ? `${changesIn(check)} ${readWhole(store, playlist)}` : syncMessage(check));

const pending = new WeakMap();

/** Check a saved link or connect a new Apple playlist only after it loads successfully. */
export async function syncPlaylist(store, playlist, load = loadLink, { link, timed = false } = {}) {
  const original = followedLink(playlist) ?? playlist.url;
  const request = {};
  pending.set(playlist, request);
  const finish = () => {
    if (pending.get(playlist) !== request) throw new UserError('A newer sync replaced this check.');
    pending.delete(playlist);
    if ((followedLink(playlist) ?? playlist.url) !== original) throw new UserError('The playlist link changed during this check.');
  };
  const check = { added: 0, removed: 0, shown: 0, total: null, error: null };
  let url, loaded;
  try {
    if (link === undefined && !original) throw new UserError('Connect an Apple Music playlist with `/playlist sync` first.');
    url = link === undefined ? new URL(original) : appleLink(link);
    loaded = await load(url);
    check.source = loaded.source;
    check.shown = loaded.shown ?? loaded.tracks.length;
    check.total = Number.isSafeInteger(loaded.total) && loaded.total >= 0 ? loaded.total : null;
    check.capped = Boolean(loaded.capped);
    if (loaded.single || !loaded.tracks.length) throw new UserError('That link did not return a playlist with songs.');
  } catch (error) {
    finish();
    check.error = error instanceof UserError ? error.message :
      /timeout|timed out/i.test(error.name + error.message) ? 'The service took too long to answer.' : 'Could not load the playlist. Try again later.';
    const changed = playlist.lastCheck?.error !== check.error;
    playlist.lastCheck = { ...check, at: Date.now() };
    if (!timed || changed) store.save();
    throw new UserError(syncMessage(check));
  }
  finish();
  // A mismatched count in either direction is unreliable. Explicit follows only add to a saved copy.
  check.partial = Boolean(loaded.partial || check.capped || !check.total || check.shown !== check.total || check.shown < loaded.tracks.length);
  const whole = !check.partial && link === undefined && !playlist.follow;
  let result = merge(playlist.tracks, loaded.tracks, whole);
  if (result.removed > playlist.tracks.length / 4) {
    check.blocked = true;
    result = merge(playlist.tracks, loaded.tracks, false);
  }
  const { tracks, added, removed } = result;
  const moved = Boolean(removed || tracks.some((t, i) => t !== playlist.tracks[i]));
  if (link !== undefined) playlist.follow = url.href;
  if (moved) {
    playlist.tracks = tracks;
    playlist.version = (playlist.version ?? 0) + 1;
    if (loaded.image && !playlist.follow) playlist.image = loaded.image;
  }
  const previous = playlist.lastCheck;
  // The timer only sees the first 300, so it shouldn't replace the result of a full read.
  if (timed && check.capped && previous?.read && !moved) return { added, removed };
  playlist.lastCheck = { ...check, at: Date.now(), added, removed, moved };
  // An idle timer updates the in-memory timestamp without rewriting thousands of tracks.
  if (!timed || moved || previous?.error || Boolean(previous?.blocked) !== Boolean(check.blocked)) store.save();
  if (added) {
    const included = new Set(tracks);
    ensureArt(loaded.tracks.filter((t) => included.has(t))).then((changed) => { if (changed) store.saveSoon(); }).catch(() => {});
  }
  return playlist.lastCheck;
}

const complained = new Map(); // playlist -> the last problem, so the same one isn't repeated every few minutes
export async function syncAll(stores, load = loadLink) {
  for (const store of stores) {
    for (const playlist of Object.values(store.playlists)) {
      if (!followedLink(playlist) || pending.has(playlist)) continue;
      try {
        const { added, removed } = await syncPlaylist(store, playlist, load, { timed: true });
        complained.delete(playlist.id);
        if (added || removed) console.log(`Updated ${playlist.name}: ${added} added, ${removed} removed.`);
      } catch (error) {
        if (complained.get(playlist.id) !== error.message) console.error(`Couldn't update ${playlist.name}: ${error.message}`);
        complained.set(playlist.id, error.message);
      }
    }
  }
}

/** Checks every few minutes. `stores` is asked each time, so new servers are included. */
export function startSync(stores) {
  let running = false;
  const check = async () => {
    if (running) return;
    running = true;
    try { await syncAll(stores()); } catch (error) { console.error('Playlist updates:', error); } finally { running = false; }
  };
  setTimeout(check, 15_000).unref();
  setInterval(check, EVERY).unref();
}
