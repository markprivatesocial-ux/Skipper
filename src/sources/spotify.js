import { config, UserError } from '../config.js';
import { makeTrack } from '../tracks.js';
import { get, scriptJson } from './http.js';

const API = 'https://api.spotify.com/v1';
let cached = { token: null, expires: 0 };

export const hasSpotifyKeys = () => Boolean(config.spotify.clientId && config.spotify.clientSecret);

async function accessToken() {
  if (cached.token && Date.now() < cached.expires) return cached.token;
  const { clientId, clientSecret, refreshToken } = config.spotify;
  const response = await get('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(refreshToken
      ? { grant_type: 'refresh_token', refresh_token: refreshToken }
      : { grant_type: 'client_credentials' }),
  });
  if (!response.ok) {
    throw new UserError(refreshToken
      ? 'The Spotify login expired. Run `npm run spotify-login` again on the computer hosting the bot.'
      : 'Spotify rejected the keys in the .env file. Check the client ID and secret.');
  }
  const body = await response.json();
  cached = { token: body.access_token, expires: Date.now() + (body.expires_in - 60) * 1000 };
  return cached.token;
}

async function api(pathOrUrl) {
  const url = pathOrUrl.startsWith('http') ? pathOrUrl : API + pathOrUrl;
  if (!url.startsWith(`${API}/`)) throw new Error('Unexpected Spotify address');
  const response = await get(url, { headers: { authorization: `Bearer ${await accessToken()}` } });
  if (response.status === 429) throw new UserError('Spotify says I\'m asking too often. Try again in a minute.');
  if (!response.ok) throw Object.assign(new Error(`Spotify returned ${response.status}`), { status: response.status });
  return response.json();
}

const fromApi = (t) => makeTrack({
  title: t.name,
  artist: (t.artists ?? []).map((a) => a.name).join(', '),
  durationMs: t.duration_ms,
  album: t.album?.name,
  image: t.album?.images?.at(-2)?.url ?? t.album?.images?.[0]?.url,
  url: t.external_urls?.spotify,
  source: 'spotify',
});

async function viaApi(type, id) {
  if (type === 'track') {
    const track = fromApi(await api(`/tracks/${id}`));
    return { name: track.title, tracks: [track], single: true };
  }
  const { name, images } = await api(type === 'album' ? `/albums/${id}` : `/playlists/${id}?fields=name,images`);
  const image = images?.[0]?.url;
  const tracks = [];
  let total = null;
  let shown = 0;
  let partial = false;
  let page = type === 'album' ? `/albums/${id}/tracks?limit=50` : `/playlists/${id}/items?limit=50`;
  while (page) {
    const body = await api(page);
    if (body.total != null && total != null && body.total !== total) partial = true;
    total ??= body.total ?? null;
    shown += body.items?.length ?? 0;
    for (const entry of body.items ?? []) {
      const track = type === 'album' ? entry : entry?.item ?? entry?.track;
      if (track?.name && track.type !== 'episode') tracks.push(fromApi(type === 'album' ? { ...track, album: { name, images } } : track));
    }
    page = body.next;
  }
  return { name, image, tracks, total, shown, partial: partial || shown < total };
}

/** Reads the track list out of Spotify's public embed player (about 100 songs at most). */
export function parseEmbed(html, type) {
  const entity = scriptJson(html, '__NEXT_DATA__')?.props?.pageProps?.state?.data?.entity;
  if (!entity?.name) return null;
  const linkOf = (uri) => (uri ? `https://open.spotify.com/${uri.split(':').slice(1).join('/')}` : '');
  const list = entity.trackList ?? (type === 'track' ? [entity] : null);
  if (!Array.isArray(list)) return null;
  return {
    name: entity.name,
    total: entity.tracks?.total ?? entity.trackCount ?? entity.totalTracks ?? null,
    shown: list.length,
    image: (entity.coverArt?.sources ?? entity.visualIdentity?.image)?.[0]?.url,
    tracks: list.filter((t) => t?.title || t?.name).map((t) => makeTrack({
      title: t.title || t.name,
      artist: (t.artists?.map((a) => a.name).join(', ') || t.subtitle || '').replace(/\u00a0/g, ' '),
      durationMs: t.duration,
      url: linkOf(t.uri),
      source: 'spotify',
    })),
  };
}

export async function loadSpotify(url) {
  const match = url.pathname.match(/\/(track|album|playlist)\/([A-Za-z0-9]+)/);
  if (!match) throw new UserError('I can open Spotify songs, albums and playlists. That link is something else.');
  const [, type, id] = match;

  if (hasSpotifyKeys()) {
    try {
      const result = await viaApi(type, id);
      if (result.tracks.length) return result;
    } catch (error) {
      // Spotify hides some playlists (its own editorial ones) from the API.
      if (![401, 403, 404].includes(error.status)) throw error;
    }
  }
  const response = await get(`https://open.spotify.com/embed/${type}/${id}`);
  const result = response.ok ? parseEmbed(await response.text(), type) : null;
  if (!result?.tracks.length) {
    throw new UserError('I couldn\'t read that Spotify link. If the playlist is private, make it public or connect Spotify (see the README).');
  }
  return { ...result, single: type === 'track', partial: type !== 'track' && (result.shown >= 100 || result.shown < result.total) };
}
