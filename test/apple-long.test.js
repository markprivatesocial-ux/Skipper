// Checks reading a whole Apple playlist, with a stand-in for the hidden browser.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'skipper-long-'));
process.env.SKIPPER_DATA_DIR = folder;
globalThis.fetch = async () => new Response('', { status: 404 }); // no real network in tests
const { readApplePlaylist } = await import('../src/sources/apple-long.js');
const { readingNow, readWhole, stopReading, syncAll, syncMessage, syncPlaylist, syncReply } = await import('../src/sync.js');
after(() => fs.rmSync(folder, { recursive: true, force: true }));

const LINK = 'https://music.apple.com/us/playlist/favorites/pl.u-abc';
const row = (index) => ({ index, title: `Song ${index}`, artist: 'Someone', time: '3:05', url: `https://music.apple.com/us/song/x/${1000 + index}` });
const song = (n) => ({ title: `Song ${n}`, artist: 'Someone', durationMs: 1, url: `https://music.apple.com/us/song/x/${1000 + n}`, source: 'apple' });
const list = (n, from = 0) => Array.from({ length: n }, (_, i) => song(from + i));

/** Shows 100 more rows on every look and drops the oldest ones. */
function fakePage({ rows, finished = true }) {
  const page = { closed: 0, clock: 0 };
  let end = 0;
  page.options = {
    now: () => page.clock,
    sleep: async (ms) => { page.clock += ms; },
    open: () => ({
      start: async () => {},
      read: async (from) => {
        end = Math.min(rows, end + 100);
        const start = Math.max(0, end - 150);
        return { rows: Array.from({ length: end - start }, (_, i) => row(start + i)).filter((r) => r.index >= from), done: finished && end === rows };
      },
      close: async () => { page.closed++; },
    }),
  };
  return page;
}

test('700 rows in parts are all read once, in order', async () => {
  const page = fakePage({ rows: 700 });
  const { tracks, status } = await readApplePlaylist(LINK, page.options);
  assert.deepEqual([tracks.length, status, page.closed], [700, 'footer', 1]);
  assert.deepEqual(tracks.map((t) => t.title), Array.from({ length: 700 }, (_, i) => `Song ${i}`));
  assert.deepEqual([tracks[5].appleId, tracks[5].durationMs], ['1005', 185_000]);
});

test('it gives up when Apple stops answering, and always closes the browser', async () => {
  const page = fakePage({ rows: 400, finished: false });
  const { tracks, status } = await readApplePlaylist(LINK, page.options);
  assert.deepEqual([tracks.length, status, page.closed], [400, 'incomplete', 1]);
  assert.ok(page.clock >= 15_000 && page.clock < 30_000);

  const endless = fakePage({ rows: 1e9 });
  const long = await readApplePlaylist(LINK, endless.options);
  assert.deepEqual([long.status, endless.closed], ['limit', 1]);

  let closed = 0;
  const broken = { open: () => ({ start: async () => { throw new Error('no browser'); }, close: async () => { closed++; } }) };
  assert.deepEqual(await readApplePlaylist(LINK, broken), { tracks: [], status: 'unavailable' });
  assert.equal(closed, 1);
  await assert.rejects(readApplePlaylist('https://example.com/playlist/pl.u-abc'));
});

const store = () => ({ saves: 0, save() { this.saves++; }, saveSoon() {} });
const settled = () => new Promise((r) => { setTimeout(r, 5); });
const capped = (tracks) => async () => ({ tracks, source: 'apple', shown: 300, total: null, capped: true, partial: true });

test('a song at the very end of 1,000 is added, nothing is lost, and only one reading runs', async () => {
  const s = store();
  const playlist = { id: 'a', name: 'Big', source: 'custom', follow: LINK, tracks: list(1000) };
  const old = [...playlist.tracks];
  const check = await syncPlaylist(s, playlist, capped(list(300)));
  let finish;
  let starts = 0;
  const read = (link, { progress }) => { starts++; progress(700); return new Promise((r) => { finish = r; }); };
  assert.match(readWhole(s, playlist, read), /can take a few minutes/);
  assert.equal(readingNow(playlist), 700);
  assert.match(syncReply(s, playlist, check), /No changes\. Still reading/);
  assert.match(readWhole(s, { id: 'b', follow: LINK, tracks: [] }, read), /Another long playlist/);
  finish({ tracks: list(1001), status: 'footer' });
  await settled();
  assert.equal(starts, 1);
  assert.equal(readingNow(playlist), undefined);
  assert.deepEqual([playlist.tracks.length, playlist.tracks.at(-1).title], [1001, 'Song 1000']);
  assert.ok(old.every((t) => playlist.tracks.includes(t)));
  assert.equal(syncMessage(playlist.lastCheck), 'Added 1 song. Read all 1,001 songs.');

  // The timer sees only 300, keeps that result, and has no way to start a browser.
  globalThis.WebSocket = class { constructor() { throw new Error('the timer opened a browser'); } };
  const message = syncMessage(playlist.lastCheck);
  await syncAll([{ ...s, playlists: { a: playlist } }], capped(list(300)));
  assert.equal(syncMessage(playlist.lastCheck), message);
  assert.equal(readingNow(playlist), undefined);
});

test('a reading that stops early or fails removes nothing and says so', async () => {
  const s = store();
  const playlist = { id: 'c', name: 'Big', source: 'custom', follow: LINK, tracks: list(1000) };
  await syncPlaylist(s, playlist, capped(list(300)));
  readWhole(s, playlist, async () => ({ tracks: list(420), status: 'incomplete' }));
  await settled();
  assert.equal(playlist.tracks.length, 1000);
  assert.match(syncMessage(playlist.lastCheck), /Read 420 songs before Apple stopped answering/);

  await syncPlaylist(s, playlist, capped(list(300)));
  readWhole(s, playlist, async () => ({ tracks: [], status: 'unavailable' }));
  await settled();
  assert.match(syncMessage(playlist.lastCheck), /only shows the first 300/);

  // The link was replaced, or Skipper is stopping: a late result is ignored.
  readWhole(s, playlist, async () => { playlist.follow = LINK + 'd'; return { tracks: list(5, 5000), status: 'footer' }; });
  await settled();
  readWhole(s, playlist, (link, { signal }) => new Promise((r) => { signal.addEventListener('abort', () => r({ tracks: list(5, 6000), status: 'stopped' })); }));
  stopReading();
  await settled();
  assert.equal(playlist.tracks.length, 1000);
});
