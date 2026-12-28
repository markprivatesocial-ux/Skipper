// Checks that playlists follow their Apple Music link without losing or doubling songs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'skipper-sync-'));
process.env.SKIPPER_DATA_DIR = folder;
globalThis.fetch = async () => new Response('', { status: 404 }); // no real network in tests
const { followedLink, merge, syncAll, syncMessage, syncPlaylist } = await import('../src/sync.js');
const { storeFor } = await import('../src/store.js');
const { handleInteraction } = await import('../src/commands.js');
after(() => fs.rmSync(folder, { recursive: true, force: true }));

const LINK = 'https://music.apple.com/us/playlist/favorites/pl.u-abc';
const song = (id, title = `Song ${id}`, artist = 'Someone') => ({ title, artist, durationMs: 1000, url: `https://music.apple.com/us/song/${id}`, source: 'apple', playable: false, image: '' });
const titles = (list) => list.map((t) => t.title);

test('new songs at the top of a long playlist are added at the top, and nothing is removed', () => {
  const saved = Array.from({ length: 3000 }, (_, i) => song(i + 1));
  const { tracks, added, removed } = merge(saved, [song(9001), song(9002), ...saved.slice(0, 298)], false);
  assert.deepEqual([tracks.length, added, removed], [3002, 2, 0]);
  assert.deepEqual(titles(tracks.slice(0, 3)), ['Song 9001', 'Song 9002', 'Song 1']);
  assert.equal(merge(tracks, [song(9001), song(9002), ...saved.slice(0, 298)], false).added, 0);
});

test('a song in the middle of the page lands next to its neighbour', () => {
  const { tracks } = merge([song(1), song(2), song(3)], [song(1), song(7), song(2)], false);
  assert.deepEqual(titles(tracks), ['Song 1', 'Song 7', 'Song 2', 'Song 3']);
});

test('the same song written differently is not added twice', () => {
  const saved = [song(1, 'LA CLIPPERZ (feat. Mdot 59)', 'KdotB OT3'), song(2, 'Sunflower', 'Post Malone & Swae Lee'), { ...song(3, 'Real Spill', 'Mdot 59'), url: '' }];
  const fresh = [song(11, 'LA Clipperz', 'KdotB OT3, Mdot 59'), song(12, 'Sunflower', 'Post Malone, Swae Lee'), song(13, 'Real Spill', 'Mdot 59')];
  assert.equal(merge(saved, fresh, false).added, 0);
  assert.equal(merge(saved, [song(14, 'Sunflower', 'Rex Orange County')], false).added, 1);
  assert.equal(merge(saved, [song(15, 'Sunflower (Remix)', 'Post Malone')], false).added, 1);
});

test('a fully shown playlist also loses removed songs, but keeps ones added by hand', () => {
  const hand = { ...song(5), byHand: true };
  const { tracks, added, removed } = merge([song(1), song(2), hand], [song(3), song(1)], true);
  assert.deepEqual(titles(tracks), ['Song 3', 'Song 1', 'Song 5']);
  assert.deepEqual([added, removed], [1, 1]);
});

test('songs are never removed when Apple didn\'t clearly show them all', async () => {
  const store = storeFor('1');
  const list = store.for('9').add({ name: 'A', url: LINK, source: 'apple', tracks: [song(1), song(2), song(3)] });
  for (const extra of [{ total: 0 }, { total: 3, partial: true }]) {
    await syncPlaylist(store, list, async () => ({ source: 'apple', tracks: [song(4)], ...extra }));
    assert.ok(titles(list.tracks).includes('Song 1'));
  }
  assert.equal(list.version, 1);
  await assert.rejects(syncPlaylist(store, list, async () => ({ source: 'apple', total: 0, tracks: [] })));
  assert.equal(list.tracks.length, 4);
});

test('checking everything skips unconnected playlists and survives a broken link', async () => {
  const store = storeFor('2');
  const shelf = store.for('9');
  shelf.add({ name: 'Made here', source: 'custom', tracks: [song(1)] });
  const broken = shelf.add({ name: 'Broken', url: `${LINK}x`, source: 'apple', tracks: [song(1)] });
  const good = shelf.add({ name: 'Good', source: 'custom', tracks: [song(1)] });
  good.follow = LINK;
  const asked = [];
  const quiet = console.error; const log = console.log; console.error = console.log = () => {};
  await syncAll([store], async (url) => { asked.push(url.href); if (url.href.endsWith('x')) throw new Error('gone'); return { source: 'apple', total: 2, tracks: [song(2), song(1)] }; });
  console.error = quiet; console.log = log;
  assert.deepEqual(asked.sort(), [LINK, `${LINK}x`]);
  assert.deepEqual(titles(good.tracks), ['Song 2', 'Song 1']);
  assert.equal(broken.tracks.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(store.file)).playlists[good.id].follow, LINK);
});

test('/playlist sync connects a link, and a bad link leaves the playlist alone', async () => {
  const list = storeFor('123').for('42').add({ name: 'Road trip mix', source: 'custom', tracks: [song(1)] });
  const page = { data: [{ title: 'Song 77', subtitleLinks: [{ title: 'New Artist' }], duration: 1000, contentDescriptor: { url: 'https://music.apple.com/us/song/77', identifiers: { storeAdamID: '77' } } }] };
  const run = async (link, ok) => {
    globalThis.fetch = async () => (ok ? new Response(`<meta name="description" content="Playlist · 3,077 Songs"><script id="serialized-server-data">${JSON.stringify(page)}</script>`) : new Response('', { status: 404 }));
    const log = [];
    await handleInteraction({ guildId: '123', user: { id: '42' }, commandName: 'playlist', inCachedGuild: () => true, isAutocomplete: () => false, isChatInputCommand: () => true, options: { getString: (k) => ({ name: 'Road trip mix', link })[k], getSubcommand: () => 'sync' }, async deferReply() { this.deferred = true; }, editReply: async (v) => log.push(v) });
    return JSON.stringify(log);
  };
  await run('https://example.com/playlist/1', true); assert.equal(followedLink(list), null);
  await run(LINK, false); assert.equal(followedLink(list), null);
  assert.match(await run(LINK, true), /updates by itself. Added 1 song/);
  assert.equal(followedLink(list), LINK);
  assert.deepEqual(titles(list.tracks), ['Song 77', 'Song 1']);
});

const batch = (n) => Array.from({ length: n }, (_, i) => song(i + 1));

test('100 saved songs survive missing, low and short totals, an empty read, an error and a timeout on disk', async () => {
  const store = storeFor('21');
  const list = store.for('42').add({ name: 'Saved', url: LINK, source: 'apple', tracks: batch(100) });
  const saved = () => JSON.parse(fs.readFileSync(store.file)).playlists[list.id];
  for (const total of [null, 1, 2, 100]) {
    const result = await syncPlaylist(store, list, async () => ({ source: 'youtube', tracks: batch(2), total }));
    assert.equal(result.removed, 0);
    assert.equal(Boolean(result.blocked), total === 2);
    assert.deepEqual(saved().tracks, batch(100));
  }
  for (const load of [
    async () => ({ tracks: [], total: 0 }),
    async () => { throw new Error('offline'); },
    async () => { throw new DOMException('Timed out', 'TimeoutError'); },
  ]) {
    await assert.rejects(syncPlaylist(store, list, load), /Sync failed/);
    assert.ok(saved().lastCheck.error);
    assert.deepEqual(saved().tracks, batch(100));
    assert.deepEqual(list.tracks, batch(100));
  }
  assert.match(list.lastCheck.error, /too long/);
});

test('a quarter can be removed, more than a quarter is blocked even when new songs hide the drop', async () => {
  const store = storeFor('22');
  const list = store.for('42').add({ name: 'Mix', url: LINK, source: 'apple', tracks: batch(100) });
  const check = (tracks) => syncPlaylist(store, list, async () => ({ tracks, total: tracks.length, source: 'apple' }));
  const blocked = await check([...batch(74), ...batch(26).map((_, i) => song(101 + i))]);
  assert.match(syncMessage(blocked), /more than a quarter/);
  assert.deepEqual([blocked.added, blocked.removed, list.tracks.length], [26, 0, 126]);
  list.tracks = batch(100);
  const complete = await check(batch(75).reverse());
  assert.deepEqual([complete.removed, complete.added, list.tracks.length], [25, 0, 75]);
  assert.deepEqual(list.tracks, batch(75).reverse());
  const version = list.version;
  await check(batch(75));
  assert.equal(list.version, version + 1);
  list.tracks.splice(4, 1);
  assert.equal((await check(batch(75))).added, 1);
  assert.deepEqual(list.tracks, batch(75));
});

test('the service count is checked against rows before filtering', async () => {
  const list = { url: LINK, tracks: batch(4) };
  const result = await syncPlaylist({ save() {} }, list, async () => ({ tracks: batch(3), total: 4, shown: 4 }));
  assert.deepEqual([result.shown, result.total, result.removed], [4, 4, 1]);
});

test('whole artist names distinguish Heartless, including on a repeat sync', async () => {
  const list = { url: LINK, tracks: [song(1, 'Heartless', 'The Fray')] };
  const load = async () => ({ tracks: [song(2, 'Heartless', 'The Weeknd'), song(3, 'Heartless', 'The Weeknd ft. X')] });
  for (const expected of [1, 0]) assert.equal((await syncPlaylist({ save() {} }, list, load)).added, expected);
  assert.deepEqual(list.tracks.map((t) => t.artist), ['The Weeknd', 'The Fray']);
  assert.equal(merge([song(1, 'Same', '')], [song(2, 'Same', '')], false).added, 1);
});

test('a bad replacement leaves the old link and songs, a late check cannot undo a good replacement', async () => {
  const store = storeFor('23');
  const list = store.for('42').add({ name: 'Mix', source: 'custom', tracks: batch(3) });
  list.follow = LINK;
  const link = LINK + '2';
  await assert.rejects(syncPlaylist(store, list, async () => ({ tracks: [] }), { link }));
  assert.equal(list.follow, LINK);
  assert.deepEqual(list.tracks, batch(3));
  const slow = Promise.withResolvers();
  const old = syncPlaylist(store, list, () => slow.promise);
  const latest = await syncPlaylist(store, list, async () => ({ tracks: [song(1), song(4)], total: 2 }), { link });
  slow.resolve({ tracks: [song(5)] });
  await assert.rejects(old, /newer sync/);
  assert.equal(list.follow, link);
  assert.equal(list.lastCheck, latest);
  assert.deepEqual(list.tracks, [song(1), song(4), song(2), song(3)]);
});

test('an idle timer checks in memory without rewriting the file', async () => {
  const list = { url: LINK, source: 'apple', tracks: batch(4) };
  let saves = 0;
  const store = { playlists: { list }, save() { saves++; } };
  await syncAll([store], async () => ({ tracks: batch(4), total: 4 }));
  assert.ok(list.lastCheck.at);
  assert.equal(saves, 0);
});

test('Apple page claiming 300 of 300 cannot remove a saved song, a complete short page can', async () => {
  const store = storeFor('24');
  const list = store.for('42').add({ name: 'Mix', source: 'apple', url: LINK, tracks: batch(301) });
  const page = (n, more) => {
    const items = batch(n).map((t) => ({ title: t.title, subtitleLinks: [{ title: t.artist }], duration: 1000, contentDescriptor: { url: t.url } }));
    const data = { items, intent: more ? { type: 'PlaylistPaginationIntent' } : null };
    return new Response(`<meta name="description" content="Mix · ${n} songs"><script id="serialized-server-data">${JSON.stringify(data)}</script>`);
  };
  for (const more of [true, false]) {
    globalThis.fetch = async () => page(300, more);
    const check = await syncPlaylist(store, list);
    assert.deepEqual([check.shown, check.total, check.partial, list.tracks.length], [300, null, true, 301]);
    assert.match(syncMessage(check), /Apple only shows the first 300 songs of this playlist, so newer ones may be missing\./);
  }
  list.tracks = batch(4);
  globalThis.fetch = async () => page(3, true);
  assert.equal((await syncPlaylist(store, list)).removed, 0);
  globalThis.fetch = async () => page(3, false);
  assert.equal((await syncPlaylist(store, list)).removed, 1);
  assert.deepEqual(list.tracks, batch(3));
});
