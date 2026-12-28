import { UserError } from '../config.js';
import { makeTrack } from '../tracks.js';
import { get } from './http.js';

const API = 'https://api.deezer.com';

async function api(url) {
  const body = await (await get(url)).json().catch(() => null);
  if (!body || body.error) throw new UserError('Deezer couldn\'t open that link. If it\'s a playlist, make sure it\'s public.');
  return body;
}

const fromDeezer = (t, album) => makeTrack({
  album: t.album?.title ?? album?.title, image: t.album?.cover_medium ?? album?.cover_medium,
  title: t.title, artist: t.artist?.name, durationMs: t.duration * 1000, url: t.link, source: 'deezer',
});

export async function loadDeezer(url) {
  const match = url.pathname.match(/\/(track|album|playlist)\/(\d+)/);
  if (!match) throw new UserError('I can open Deezer songs, albums and playlists. That link is something else.');
  const [, type, id] = match;
  const info = await api(`${API}/${type}/${id}`);
  if (type === 'track') return { name: info.title, tracks: [fromDeezer(info)], single: true };

  const tracks = [];
  let total = info.nb_tracks ?? info.tracks?.total ?? null;
  let shown = 0;
  let partial = false;
  let next = `${API}/${type}/${id}/tracks?limit=100`;
  while (next?.startsWith(`${API}/`)) {
    const page = await api(next);
    if (page.total != null && total != null && total !== page.total) partial = true;
    total ??= page.total ?? null;
    shown += page.data.length;
    tracks.push(...page.data.filter((t) => t?.title).map((t) => fromDeezer(t, type === 'album' ? info : null)));
    next = page.next;
  }
  return { name: info.title, image: info.picture_medium ?? info.cover_medium, tracks, total, shown, partial: partial || Boolean(next) || shown < total };
}
