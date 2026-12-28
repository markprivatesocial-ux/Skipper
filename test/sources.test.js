import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { after, afterEach } from 'node:test';
import { rankMatches } from '../src/tracks.js';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'skipper-sources-'));
process.env.SKIPPER_DATA_DIR = folder;
const { config } = await import('../src/config.js');
const { quickAudio, stopHelper } = await import('../src/helper.js');
const { loadLink, parseLink, playlistFromYtdlp, resolveAudio, NoMatch, warm } = await import('../src/sources/index.js');
after(() => { stopHelper(); fs.rmSync(folder, { recursive: true, force: true }); });

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const asked = [];
function answer(routes) {
  asked.length = 0;
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    const route = Object.entries(routes).find(([start]) => String(url).startsWith(start));
    if (!route) throw new Error(`Unexpected request to ${url}`);
    const [status, body, headers] = route[1];
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
  };
}
const load = (text) => loadLink(parseLink(text));

test('recognises links', () => {
  assert.equal(parseLink('never gonna give you up'), null);
  assert.equal(parseLink('<https://youtu.be/abc>').hostname, 'youtu.be');
  assert.equal(parseLink('spotify:playlist:37i9').pathname, '/playlist/37i9');
});

test('refuses links to anywhere else', async () => {
  for (const bad of ['http://localhost:8080/', 'http://169.254.169.254/', 'https://notspotify.com/playlist/1', 'https://spotify.com.evil.example/playlist/1']) {
    await assert.rejects(load(bad), /I know Spotify/, bad);
  }
  answer({ 'https://spotify.link/': [302, '', { location: 'http://127.0.0.1/' }] });
  await assert.rejects(load('https://spotify.link/xyz'), /short link/);
});

const embed = (entity) => `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { state: { data: { entity } } } } })}</script></html>`;

test('Spotify without keys reads the public player', async () => {
  answer({ 'https://open.spotify.com/embed/playlist/abc': [200, embed({ name: 'Mix', trackList: [
    { title: 'One', subtitle: 'A,\u00a0B', duration: 61000, uri: 'spotify:track:t1' }, { title: 'Two', subtitle: 'C', duration: 5000, uri: 'spotify:track:t2' },
  ] })] });
  const result = await load('https://open.spotify.com/intl-de/playlist/abc?si=1');
  assert.equal(result.name, 'Mix');
  assert.deepEqual([result.shown, result.total], [2, null]);
  assert.deepEqual(result.tracks[0], { title: 'One', artist: 'A, B', durationMs: 61000, url: 'https://open.spotify.com/track/t1', source: 'spotify', playable: false });
  assert.equal(result.tracks.length, 2);
});

test('Spotify does not treat a playlist heading as a song when its rows are missing', async () => {
  answer({
    'https://open.spotify.com/embed/playlist/none': [200, embed({ name: 'Missing' })],
    'https://open.spotify.com/embed/track/one': [200, embed({ name: 'Single', uri: 'spotify:track:one' })],
  });
  await assert.rejects(load('https://open.spotify.com/playlist/none'), /couldn.t read/);
  assert.equal((await load('https://open.spotify.com/track/one')).tracks[0].title, 'Single');
});

test('YouTube and SoundCloud count unavailable rows and never use the download size as a total', () => {
  const entries = [null, { title: '[Deleted video]' }, { title: 'Song', url: 'https://youtu.be/abc' }];
  const unknown = playlistFromYtdlp({ entries, n_entries: 3 }, 'youtube');
  assert.deepEqual([unknown.tracks.length, unknown.shown, unknown.total], [1, 3, null]);
  const short = playlistFromYtdlp({ entries, playlist_count: 10 }, 'soundcloud');
  assert.deepEqual([short.shown, short.total, short.partial], [3, 10, true]);
  assert.equal(playlistFromYtdlp({ entries, playlist_count: 3, partial: true }, 'youtube').partial, true);
});

test('Spotify with keys follows every page, and falls back when the API hides a playlist', async () => {
  Object.assign(config.spotify, { clientId: 'id', clientSecret: 'secret' });
  const item = (n, key = 'item') => ({ [key]: { name: `S${n}`, type: 'track', artists: [{ name: 'X' }], duration_ms: 1000, external_urls: { spotify: `https://open.spotify.com/track/${n}` } } });
  answer({
    'https://accounts.spotify.com/api/token': [200, { access_token: 't', expires_in: 3600 }],
    'https://api.spotify.com/v1/playlists/abc?fields=name': [200, { name: 'Long one' }],
    'https://api.spotify.com/v1/playlists/abc/items?limit=50': [200, { total: 3, items: [item(1), { item: null }], next: 'https://api.spotify.com/v1/playlists/abc/items?offset=50' }],
    'https://api.spotify.com/v1/playlists/abc/items?offset=50': [200, { items: [item(2, 'track')], next: null }],
    'https://api.spotify.com/v1/playlists/editorial': [404, {}],
    'https://open.spotify.com/embed/playlist/editorial': [200, embed({ name: 'Hits', trackList: [{ title: 'Z', subtitle: 'Y', duration: 1, uri: 'spotify:track:z' }] })],
  });
  const playlist = await load('https://open.spotify.com/playlist/abc');
  assert.deepEqual(playlist.tracks.map((t) => t.title), ['S1', 'S2']);
  assert.deepEqual([playlist.total, playlist.shown, playlist.partial], [3, 3, false]);
  assert.equal((await load('https://open.spotify.com/playlist/editorial')).name, 'Hits');
  Object.assign(config.spotify, { clientId: undefined, clientSecret: undefined });
});

test('Apple Music songs, albums and playlists', async () => {
  const song = { kind: 'song', trackName: 'Love', artistName: 'B', trackTimeMillis: 140173, trackViewUrl: 'https://music.apple.com/us/song/1' };
  const page = [{ data: { seoData: { appleTitle: 'Road trip', ogSongs: [{ id: '7', attributes: { name: 'Drive', artistName: 'Q', durationInMillis: 1000, url: 'https://music.apple.com/us/song/7' } }] },
    sections: [{ itemKind: 'trackLockup', items: [
      { title: 'Drive', subtitleLinks: [{ title: 'Q' }], duration: 1000, contentDescriptor: { url: 'u', identifiers: { storeAdamID: '7' } } },
      { title: 'Go', subtitleLinks: [{ title: 'R' }], duration: 2000, contentDescriptor: { url: 'v', identifiers: { storeAdamID: '8' } } }] }] } }];
  answer({
    'https://itunes.apple.com/lookup?id=5&': [200, { results: [song] }],
    'https://itunes.apple.com/lookup?id=9&': [200, { results: [{ wrapperType: 'collection', collectionName: 'Album' }, song, song] }],
    'https://music.apple.com/gb/playlist/pl.u-1': [200, `<script type="application/json" id="serialized-server-data">${JSON.stringify(page)}</script>`],
  });
  assert.equal((await load('https://music.apple.com/us/album/x/9?i=5')).single, true);
  const album = await load('https://music.apple.com/us/album/x/9');
  assert.deepEqual([album.name, album.tracks.length], ['Album', 2]);
  const list = await load('https://music.apple.com/gb/playlist/road-trip/pl.u-1');
  assert.equal(list.name, 'Road trip');
  assert.deepEqual([list.shown, list.total, list.tracks[0].appleId], [2, null, '7']);
  assert.deepEqual(list.tracks.map((t) => t.title), ['Drive', 'Go']);
  await assert.rejects(load('https://music.apple.com/library/playlist/p.abc'), /hasn't been shared/);
});

test('Apple keeps distinct rows without URLs or IDs and counts an unusable row', async () => {
  const items = ['One', '', 'Two'].map((title) => ({ title, subtitleLinks: [{ title: 'Artist' }], duration: 10 }));
  answer({ 'https://music.apple.com/us/playlist/pl.test': [200, `<meta name="description" content="Mix · 3 songs"><script id="serialized-server-data">${JSON.stringify({ items })}</script>`] });
  const list = await load('https://music.apple.com/us/playlist/pl.test');
  assert.deepEqual([list.shown, list.total], [3, 3]);
  assert.deepEqual(list.tracks.map((t) => t.title), ['One', 'Two']);
});

test('Deezer', async () => {
  answer({
    'https://api.deezer.com/playlist/3/tracks': [200, { data: [{ title: 'D', artist: { name: 'E' }, duration: 10, link: 'https://www.deezer.com/track/1' }] }],
    'https://api.deezer.com/playlist/3': [200, { title: 'Dz', nb_tracks: 5 }],
    'https://api.deezer.com/album/4': [200, { error: { code: 800 } }],
  });
  const list = await load('https://www.deezer.com/en/playlist/3');
  assert.equal(list.tracks[0].durationMs, 10000);
  assert.deepEqual([list.shown, list.total, list.partial], [1, 5, true]);
  await assert.rejects(load('https://www.deezer.com/album/4'), /Deezer couldn't/);
});

test('prefers the real song over covers and live versions', () => {
  const wanted = { title: 'Mr. Brightside', artist: 'The Killers', durationMs: 222_000 };
  const best = rankMatches(wanted, [
    { title: 'Mr. Brightside (Karaoke Version)', artist: 'Sing King', durationMs: 222_000 },
    { title: 'The Killers - Mr. Brightside (Live at Glastonbury)', artist: 'BBC', durationMs: 290_000 },
    { title: 'Mr. Brightside', artist: 'The Killers - Topic', durationMs: 223_000 },
  ])[0];
  assert.match(best.artist, /Topic/);
});

test('songs imported from a file get covers', async () => {
  const { parseList } = await import('../src/import-list.js');
  const { ensureArt } = await import('../src/art.js');
  // The columns TuneMyMusic writes.
  const tracks = parseList(Buffer.from('Track name,Artist name,Album,Playlist name,Type,ISRC,Apple - id\n"Love, Me",B,Al,Favorite Songs,Favorite,X1,55\nPlain,C,,Favorite Songs,Favorite,X2,\n'));
  assert.deepEqual(tracks.map((t) => [t.title, t.artist, t.source]), [['Love, Me', 'B', 'apple'], ['Plain', 'C', 'custom']]);
  answer({
    'https://itunes.apple.com/lookup?id=55&': [200, { results: [{ trackId: 55, trackName: 'Love, Me', trackTimeMillis: 180_000, artworkUrl100: 'https://is1.mzstatic.com/a/100x100bb.jpg' }] }],
    'https://api.deezer.com/search?': [200, { data: [{ duration: 200, album: { title: 'Found', cover_medium: 'https://e.dzcdn.net/c.jpg' } }] }],
  });
  assert.equal(await ensureArt(tracks), true);
  assert.deepEqual(tracks.map((t) => t.image), ['https://is1.mzstatic.com/a/300x300bb.jpg', 'https://e.dzcdn.net/c.jpg']);
  assert.equal(tracks[0].durationMs, 180_000);
  assert.deepEqual([tracks[1].album, tracks[1].durationMs], ['Found', 200_000]);
});

test('rejects unrelated songs, partial titles, covers and the wrong artist without needing a duration', () => {
  const wanted = { title: 'Removed Song', artist: 'Small Artist' };
  assert.deepEqual(rankMatches(wanted, [
    { title: 'Baby Shark Dance', artist: 'Other' },
    { title: 'Other Song', artist: 'Small Artist' },
    { title: 'Removed Song Again', artist: 'Small Artist' },
    { title: 'Removed Song', artist: 'Another Artist' },
    { title: 'Small Artist - Removed Song (cover)', artist: 'Other' },
    { title: 'Removed Song (feat. Small Artist)', artist: 'Other' },
    { title: 'Small Artist - Removed Song ft. Guest (Cover)', artist: 'Other' },
  ]), []);
  const right = { title: 'Kendrick Lamar - HUMBLE. (Official Video)', artist: 'KendrickLamarVEVO' };
  assert.deepEqual(rankMatches({ title: 'HUMBLE.', artist: 'Kendrick Lamar' }, [right]), [right]);
  const duet = { title: 'Small Artist ft. Guest - Removed Song (Official Audio)', artist: 'Label' };
  assert.deepEqual(rankMatches(wanted, [duet]), [duet]);
  assert.deepEqual(rankMatches({ title: 'Day', artist: 'Sun' }, [{ title: 'Sunday', artist: 'Other' }]), []);
  const audio = { title: 'Deja Vu (Official Audio)', artist: 'Beyonce - Topic' };
  assert.deepEqual(rankMatches({ title: 'Déjà Vu (feat. Jay-Z)', artist: 'Beyoncé, Jay-Z' }, [audio]), [audio]);
});

// Exercise both yt-dlp interfaces without starting a process or reaching a music service.
const jobs = [];
let answerJob;
function fakeExtractor(command, args) {
  const child = new PassThrough();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => child.emit('close', 0);
  if (args.at(-1) === 'skipper:serve') {
    child.stdin.on('data', (line) => {
      const job = JSON.parse(line);
      jobs.push(job.what);
      child.stdout.write(JSON.stringify({ id: job.id, ...answerJob(job) }) + '\n');
    });
  } else {
    const target = args.at(-1);
    jobs.push(target);
    queueMicrotask(() => {
      if (args.includes('-J')) {
        child.stdout.end(JSON.stringify(answerJob({ do: 'json', what: target }).ok));
        child.emit('close', 0);
      } else {
        child.stderr.write('SKIPPER_FOUND:{"url":"https://example.invalid/test"}\n');
      }
    });
  }
  return child;
}

function offline(t, answer) {
  jobs.length = 0;
  answerJob = answer;
  const mock = t.mock.method(childProcess, 'spawn', fakeExtractor);
  syncBuiltinESMExports();
  quickAudio.http = {
    get(url, options, respond) {
      const response = new PassThrough();
      response.statusCode = 200;
      response.headers = { 'content-length': '1' };
      response.setTimeout = () => {};
      response.end('x');
      respond(response);
      return response;
    },
  };
  t.after(() => { delete quickAudio.http; mock.mock.restore(); syncBuiltinESMExports(); });
}

test('ignores old matches, retries the exact title, saves only the SoundCloud match', async (t) => {
  const file = path.join(folder, 'matches.json');
  fs.writeFileSync(file, JSON.stringify({ 'removed song – small artist': ['https://youtu.be/wrong'] }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const wanted = { title: 'Removed Song', artist: 'Small Artist' };
  const url = 'https://soundcloud.com/test/right';
  const junk = { title: 'Baby Shark Dance', channel: 'Other', url: 'https://youtu.be/wrong' };
  offline(t, ({ what }) => ({ ok: { entries: what.startsWith('scsearch') ? [{ ...wanted, webpage_url: url }] : [junk] } }));
  const source = await resolveAudio(wanted);
  source.stop();
  assert.equal(source.page, url);
  await assert.rejects(resolveAudio({ title: 'No artist', artist: '' }), NoMatch);
  assert.deepEqual(jobs, ['ytsearch5:Small Artist Removed Song', 'ytsearch5:Small Artist "Removed Song"', 'scsearch3:Small Artist Removed Song', url]);
  await assert.rejects(resolveAudio({ ...wanted, title: 'Lost' }), (e) =>
    e instanceof NoMatch && e.message === "Couldn't find Lost by Small Artist anywhere, so I skipped it");
  t.mock.timers.tick(5000);
  const saved = JSON.parse(fs.readFileSync(file));
  assert.equal(saved.version, 2);
  assert.deepEqual(Object.values(saved.matches), [[url]]);
});

const video = (id) => ({ playable: true, url: `https://www.youtube.com/watch?v=${id}` });
const info = { title: 'One', channel: 'Test', thumbnail: 'https://example.invalid/pic', duration: 93, url: 'https://example.invalid/audio' };

test('refusals back off for 30s, 60s and up to 10 minutes, then a quick success resets the delay', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.method(console, 'error', () => {});
  let refusing = true;
  offline(t, () => refusing ? { error: "Confirm you're not a bot" } : { ok: info });
  const play = async (name) => {
    const source = await resolveAudio(video(name));
    source.stop();
    return Boolean(source.quick);
  };
  for (const delay of [30, 60, 120, 240, 480, 600, 600]) {
    jobs.length = 0;
    assert.equal(await play('blocked'), false);
    assert.equal(jobs.length, 2, 'one quick request and the ordinary fallback');
    t.mock.timers.tick(delay * 1000 - 1);
    assert.equal(await play('waiting'), false);
    assert.equal(jobs.length, 3, 'only the ordinary fallback during the pause');
    t.mock.timers.tick(1);
  }
  refusing = false;
  assert.equal(await play('ok'), true);
  await warm(video('expired'));
  t.mock.timers.tick(60 * 60_000);
  await warm(video('ready'));
  refusing = true;
  await assert.rejects(warm(video('refused')), /not a bot/);
  const before = jobs.length;
  assert.equal(await play('ready'), true);
  assert.equal(jobs.length, before, 'the warmed address works without asking again');
  refusing = false;
  assert.equal(await play('expired'), false, 'an expired address takes the ordinary path during a pause');
  assert.equal(jobs.length, before + 1);
  t.mock.timers.tick(30_000);
  assert.equal(await play('afterReset'), true);
});

test('single-video links share one metadata and playback lookup, live videos and errors fall back', async (t) => {
  const page = video('abc_123-xyz').url;
  offline(t, ({ what }) => ({ ok: { ...info, id: 'abc_123-xyz' } }));
  for (const link of [page, 'https://youtu.be/abc_123-xyz?si=test', 'https://youtube.com/shorts/abc_123-xyz', page + '&list=123']) {
    const result = await load(link);
    assert.equal(result.single, true);
    const [song] = result.tracks;
    assert.deepEqual([song.title, song.artist, song.image, song.durationMs, song.url], ['One', 'Test', info.thumbnail, 93000, page]);
    const source = await resolveAudio(song);
    assert.equal(source.quick, true);
    source.stop();
  }
  assert.deepEqual(jobs, [page]);
  for (const live of [true, false]) {
    const link = video(live ? 'broadcast' : 'failed').url;
    answerJob = ({ do: kind }) => kind === 'json' ? { ok: { title: 'Fallback', webpage_url: link, is_live: live } }
      : live ? { ok: { ...info, is_live: true } } : { error: 'offline' };
    const result = await load(link);
    assert.equal(result.name, 'Fallback');
    assert.deepEqual(jobs.splice(-2), [link, link]);
  }
});

// Stub just the session used by the commands. No voice connection or Discord client.
async function offlineCommands() {
  const stub = `
    export const player = { upcoming: [], added: [], add(...args) { this.added.push(args); }, skip() { this.skipped = true; } };
    export const getSession = () => ({ player });
    export const joinFor = getSession;
    export const requireSameChannel = () => {};
    export const voiceNotice = () => '';
  `;
  const url = 'data:text/javascript,' + encodeURIComponent(stub);
  const commands = new URL('../src/commands.js?offline', import.meta.url).href;
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (context.parentURL === commands && name === './session.js') return { url, shortCircuit: true };
      return next(name, context);
    },
  });
  try { return { ...await import(commands), ...await import(url) }; } finally { hooks.deregister(); }
}

test('typing warms only the first result and playback starts before the reply', async (t) => {
  const { handleInteraction, definitions, player } = await offlineCommands();
  assert.equal(definitions.find((c) => c.name === 'play').options[0].autocomplete, true);
  const entries = Array.from({ length: 6 }, (_, i) => ({ ...video('pick' + i), title: 'Song ' + i, channel: 'Band' }));
  offline(t, (job) => ({ ok: job.do === 'search' ? { entries } : info }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const replies = [];
  const base = {
    guildId: '1', user: { id: '2' }, member: { voice: { channel: {} } }, commandName: 'play',
    inCachedGuild: () => true, isAutocomplete: () => true, respond: (value) => replies.push(value),
  };
  const type = (words) => handleInteraction({ ...base, options: { getFocused: () => words } });
  const first = type('so');
  t.mock.timers.tick(200);
  const second = type('song');
  await first;
  t.mock.timers.tick(299);
  assert.deepEqual(jobs, []);
  t.mock.timers.tick(1);
  await second;
  assert.deepEqual(replies[0], []);
  assert.equal(replies[1].length, 5);
  assert.equal(replies[1][0].value, entries[0].url);
  assert.deepEqual(jobs, ['ytsearch5:song', entries[0].url]);

  const ack = Promise.withResolvers();
  const play = {
    ...base, isAutocomplete: () => false, isChatInputCommand: () => true,
    options: { getString: (key) => key === 'song' ? 'unselected text' : null },
    deferReply: () => ack.promise, editReply: async (message) => replies.push(message),
  };
  const started = performance.now();
  const pending = handleInteraction(play);
  assert.equal(jobs.at(-1), 'ytsearch5:unselected text');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(player.added.length, 1);
  const [tracks, where, at] = player.added[0];
  assert.equal(tracks[0].title, 'Song 0');
  assert.equal(where, 'soon');
  assert.ok(at >= started && at <= performance.now());
  assert.equal(replies.length, 2);
  ack.resolve();
  await pending;
  assert.equal(replies.length, 3);
  const button = Promise.withResolvers();
  const pressing = handleInteraction({ ...play, isChatInputCommand: () => false, isButton: () => true,
    customId: 'p|skip', deferUpdate: () => button.promise });
  assert.equal(player.skipped, true);
  button.resolve();
  await pressing;
  const wait = Promise.withResolvers();
  const invalid = handleInteraction({ ...play, member: { voice: {} }, async deferReply() { await wait.promise; this.deferred = true; } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(replies.length, 3);
  wait.resolve();
  await invalid;
  assert.match(JSON.stringify(replies.at(-1)), /Join a voice channel/);
});

test('finds real uploads however they are written, and still refuses other versions', () => {
  const fits = (artist, title, by, upload) => rankMatches({ title, artist }, [{ title: upload, artist: by }]).length === 1;
  for (const song of [
    ['Juice WRLD & Young Thug', 'Bad Boy', 'Lyrical Lemonade', 'Juice WRLD - Bad Boy ft. Young Thug (Official Music Video)'],
    ['Trdee & BabyTron', 'Thursday At Truth', 'Trdee - Topic', 'Thursday At Truth'],
    ['Ivan Cornejo', 'Está Dañada', 'Manzana Records', 'Ivan Cornejo - Está Dañada (Video Oficial)'],
    ['FG Famous', 'For My Thug N****s', 'FG Famous - Topic', 'For My Thug Niggas'],
    ['Sha Gz', 'Talk My Shit Pt 2', 'Raps & Hustles', 'Sha Gz - Talk My Sh*t Pt2 (Prod by @JimmyMcGill83) (Music Video)'],
    ['Yungeen Ace & Rob49', 'Menace ll Society', 'Yungeen Ace', 'Yungeen Ace & Rob49 - Menace II Society (Official Audio)'],
    ['Eurythmics', 'Sweet Dreams (Are Made of This)', 'Eurythmics', 'Eurythmics - Sweet Dreams (Official Video)'],
    ['Bad Bunny', 'Bad Bunny', 'Bad Bunny', 'Bad Bunny - Bad Bunny (Official Audio)'],
  ]) assert.ok(fits(...song), song.join(' | '));
  for (const song of [
    ['Sha Gz', 'Talk My Shit Pt 2', 'SHA GZ', 'Sha Gz x Nesty Floxks -Talk My Sh*t Pt3 (Music Video)'],
    ['The Weeknd', 'Blinding Lights', 'Vibes', 'The Weeknd - Blinding Lights (Slowed + Reverb)'],
    ['The Weeknd', 'Blinding Lights', 'The Weeknd', 'The Weeknd - Blinding Lights (Major Lazer Remix)'],
    ['Drake', 'Stay', 'Drake', 'Drake - Stay Schemin'],
    ['Rihanna', 'Stay', 'Drake', 'Drake - Stay'],
    ['Bad Bunny', 'Bad Bunny', 'Bad Bunny', 'Bad Bunny - Tití Me Preguntó'],
  ]) assert.ok(!fits(...song), song.join(' | '));
});
