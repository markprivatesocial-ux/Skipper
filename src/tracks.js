import { distance } from './voice/intents.js';

/** @typedef {{title:string, artist:string, durationMs:number, url:string, source:string, playable:boolean, album?:string, image?:string, requestedBy?:string}} Track */

export const makeTrack = ({ title, artist, album, image, durationMs, url, source, playable = false }) => ({
  title: String(title || 'Unknown title').trim(),
  artist: String(artist || '').trim(),
  durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
  url: url || '',
  source,
  playable, // true when `url` itself can be streamed (YouTube, SoundCloud)
  ...(album ? { album: String(album).trim() } : {}),
  ...(/^https:\/\//.test(image ?? '') ? { image } : {}), // missing pictures are looked up later, in art.js
});

export function formatDuration(ms) {
  if (!ms) return '–:––';
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

export const trackLabel = (t) => (t.artist ? `${t.title} – ${t.artist}` : t.title);

export function shuffled(list) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const words = (text = '') => text.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);

// Versions people rarely mean unless they asked for them.
const UNWANTED = ['live', 'cover', 'karaoke', 'remix', 'nightcore', 'slowed', 'sped', 'reverb', '8d', 'instrumental', 'reaction', 'tutorial', 'lesson', 'mashup', 'bass', 'hour', 'hours', 'loop', 'clean'];

// The song's name without credits and remaster notes.
export const mainTitle = (title) => title
  .replace(/\s*[(\[]\s*(?:feat(?:uring)?|ft|with|prod|(?:\d{4} )?remaster(?:ed)?)\b[^)\]]*[)\]]/gi, '')
  .replace(/\s+-\s+(?:\d{4} )?remaster(?:ed)?\b.*$/i, '')
  .replace(/\s+(?:feat(?:uring)?|ft|prod)\b\.?\s+.*?(?=\s+[-–—|]\s+|$)/i, '').trim();
const creditsOf = (artist = '') => artist.split(/,\s+|\s+(?:&|x|and|with|vs\.?|feat(?:uring)?\.?|ft\.?)\s+/i).map((s) => s.trim()).filter(Boolean);
export const mainArtist = (artist) => creditsOf(artist)[0] ?? '';

// Words that make it a different recording, unless the wanted song has them too.
const OTHER = /\b(?:covers?|karaoke|remix|nightcore|slowed|sped|reverb|8d|instrumental|reaction|tutorial|lesson|mashup|bass boosted|hours?|loop(?:ed)?|type beat|snippet|teaser|trailer|interview|full (?:album|mixtape|ep)|\d{3} ?hz|(?:pt|part|vol|volume) ?\d+)\b/g;
const EXTRAS = new Set(['official', 'oficial', 'music', 'video', 'audio', 'lyric', 'lyrics', 'letra', 'visualizer', 'visualiser', 'hd', 'hq', '4k', 'mv', 'explicit', 'clean', 'exclusive']);
const JOINERS = new Set(['x', 'and', 'with', 'w']);

/** Comparable text. "*" stays, because "sh*t" can stand for the whole word. */
const plain = (text) => text.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f'\u2019.]/g, '').replace(/\$/g, 's').replace(/&/g, ' and ')
  .replace(/[^\p{L}\p{N}*]+/gu, ' ').trim()
  .replace(/\b(?:ii|ll)\b/g, '2').replace(/\b(?:iii|lll)\b/g, '3').replace(/\b(pt|part|vol)(\d)/g, '$1 $2');
const tight = (text) => text.replace(/ /g, '');
const kinds = (text) => [...new Set((plain(text).match(OTHER) ?? []).map((k) => tight(k).replace(/^part/, 'pt')))].sort().join();

function sameName(a, b) {
  [a, b] = [tight(a), tight(b)];
  if (!a || !b) return false;
  if (a === b) return true;
  const hidden = (x, y) => x.includes('*') && new RegExp(`^${x.replace(/\*+/g, '.{1,6}')}$`, 'u').test(y);
  if (hidden(a, b) || hidden(b, a)) return true;
  // One typo or two swapped letters in a long title are fine, a different number is not.
  if (Math.min(a.length, b.length) < 12 || a.replace(/\D/g, '') !== b.replace(/\D/g, '')) return false;
  const off = distance(a, b);
  return off <= 1 || off === 2 && [...a].sort().join() === [...b].sort().join();
}

/** Whether a search result is this very song: its name and one of its artists both have to be there. */
function matchesSong(wanted) {
  const noBrackets = (text) => text.replace(/[(\[【{][^)\]】}]*[)\]】}]/g, ' ');
  const name = mainTitle(wanted.title);
  const names = [plain(name), plain(noBrackets(name))].filter(Boolean);
  const artists = [...new Set([wanted.artist ?? '', ...creditsOf(wanted.artist), (wanted.artist ?? '').replace(/ the .*/i, ''), ...creditsOf(wanted.artist).map((a) => a.replace(/ official$/i, ''))].map(plain))].filter(Boolean);
  const wantedKinds = kinds(wanted.title);
  const selfTitled = artists.some((a) => names.some((n) => sameName(a, n)));

  /** The piece itself, then without extras at the end, then without artists around it. */
  function* readings(piece) {
    let left = plain(piece).split(' ');
    yield left.join(' ');
    for (let changed = true; changed && left.length > 1;) {
      changed = false;
      const text = left.join(' ');
      const artist = artists.find((a) => text.startsWith(a + ' ') || text.endsWith(' ' + a));
      if (EXTRAS.has(left.at(-1)) || JOINERS.has(left.at(-1))) left.pop();
      else if (JOINERS.has(left[0])) left.shift();
      else if (artist) left = (text.startsWith(artist + ' ') ? text.slice(artist.length) : text.slice(0, -artist.length)).trim().split(' ');
      else break;
      changed = true;
      yield left.join(' ');
    }
  }

  return (candidate) => {
    if (!names.length || !artists.length || kinds(candidate.title) !== wantedKinds) return false;
    const channel = plain((candidate.artist ?? '').replace(/\s*-\s*topic$|vevo$|\s+(?:official|music|tv)$/i, ''));
    if (/\b(?:covers?|karaoke)\b/.test(channel) && !artists.some((a) => a.includes(channel))) return false;
    const title = mainTitle(candidate.title);
    const pieces = (text) => text.split(/\s+[-–—~]+\s*|[-–—~]+\s+|[–—|:"“”/•()\[\]【】{}]+/).filter((s) => s.trim());

    const credited = (a) => tight(a) === tight(channel) || ` ${channel} `.includes(` ${a} `) && a.includes(' ')
      || plain(title).startsWith(a + ' ') || pieces(title).some((p) => ` ${plain(p)} `.includes(` ${a} `) && a.includes(' ')
        || p.split(/,|\s(?:&|x|and)\s/i).some((s) => plain(mainTitle(s)) === a));
    if (!artists.some(credited)) return false;

    // For a song named after its artist, a piece with that name proves nothing. The whole title has to fit.
    if (selfTitled) return [...readings(noBrackets(title))].some((r) => names.some((n) => sameName(r, n) || sameName(r, `${n} ${n}`)))
      && pieces(noBrackets(title)).every((p) => [...readings(mainTitle(p))].some((r) => EXTRAS.has(r) || artists.concat(names).some((n) => sameName(r, n))));
    const whole = [title, noBrackets(title)];
    return [...whole, ...whole.flatMap(pieces).map(mainTitle)].some((p) => [...readings(p)].some((r) => names.some((n) => sameName(r, n))));
  };
}

/** Ranks only verified title and artist matches. */
export function rankMatches(wanted, candidates) {
  const wantTitle = words(mainTitle(wanted.title));
  const wantArtist = words(wanted.artist);
  const wantAll = new Set([...words(wanted.title), ...wantArtist]);
  const covered = (need, have) => (need.length ? need.filter((w) => have.has(w)).length / need.length : 0);

  const score = (candidate, position) => {
    const have = new Set([...words(candidate.title), ...words(candidate.artist)]);
    let points = covered(wantTitle, have) * 50 + covered(wantArtist, have) * 25 - position;
    if (wanted.durationMs && candidate.durationMs) {
      const off = Math.abs(wanted.durationMs - candidate.durationMs) / 1000;
      points += off <= 3 ? 25 : off <= 10 ? 15 : off <= 30 ? 0 : -30;
    }
    if (/ - topic$/i.test(candidate.artist)) points += 8;
    if (/official audio/i.test(candidate.title)) points += 5;
    for (const word of UNWANTED) if (have.has(word) && !wantAll.has(word)) points -= 25;
    return points;
  };
  return candidates
    .filter(matchesSong(wanted))
    .map((candidate, i) => ({ candidate, points: score(candidate, i) }))
    .sort((a, b) => b.points - a.points)
    .map(({ candidate }) => candidate);
}
