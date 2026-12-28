import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { NoSubscriberBehavior } from '@discordjs/voice';
import { ffmpegPath } from '../src/config.js';
import { Player } from '../src/player.js';
import { NoMatch } from '../src/sources/index.js';

let server;
let base;
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'skipper-'));

before(async () => {
  for (const [name, seconds] of [['short', 1.5], ['long', 30]]) {
    const made = spawnSync(ffmpegPath(), ['-y', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`, '-b:a', '96k', path.join(folder, `${name}.mp3`)]);
    assert.equal(made.status, 0, String(made.stderr));
  }
  server = http.createServer((request, response) => {
    const file = path.join(folder, path.basename(request.url));
    if (!fs.existsSync(file)) { response.writeHead(404).end(); return; }
    const data = fs.readFileSync(file);
    const from = Number(request.headers.range?.match(/bytes=(\d+)/)?.[1] ?? 0);
    response.writeHead(request.headers.range ? 206 : 200, {
      'content-type': 'audio/mpeg', 'accept-ranges': 'bytes', 'content-length': data.length - from,
      ...(request.headers.range ? { 'content-range': `bytes ${from}-${data.length - 1}/${data.length}` } : {}),
    });
    response.end(data.subarray(from));
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); server.close(); fs.rmSync(folder, { recursive: true, force: true }); });

const track = (title, extra = {}) => ({ title, artist: 'Test', durationMs: 0, url: `${base}/${title}`, source: 'youtube', playable: true, ...extra });

function makePlayer(resolveAudio) {
  const player = new Player({
    volume: 50,
    resolveAudio: resolveAudio ?? (async (t) => {
      if (t.title === 'broken') throw new Error('unavailable');
      const file = t.title.startsWith('short') ? 'short.mp3' : t.title.startsWith('missing') ? 'nope.mp3' : 'long.mp3';
      return { url: `${base}/${file}`, headers: { 'X-Test': '1' }, durationMs: file === 'short.mp3' ? 1500 : 30_000 };
    }),
  });
  // Play without a voice connection attached.
  player.audio.behaviors.noSubscriber = NoSubscriberBehavior.Play;
  return player;
}
const until = async (check, ms = 8000) => {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw new Error(`Timed out waiting for ${check}`); await sleep(20); }
};
const playing = (p) => !p.loading && p.positionMs > 100;

test('plays through the queue and reports the end', async () => {
  const p = makePlayer();
  let finished = 0;
  p.on('finished', () => { finished++; });
  p.add([track('short1'), track('short2')], 'now', performance.now() - 2000);
  await until(() => playing(p));
  assert.ok(p.stats.lastMs >= 2000, 'the search before add counts towards startup');
  assert.equal(p.stats.transitions, 0);
  await until(() => p.index === 1 && playing(p));
  assert.equal(p.stats.transitions, 1);
  assert.equal(p.stats.ready, 1);
  await until(() => finished === 1);
  assert.equal(p.current, null);
  p.add([track('long')]); // adding after the end starts again
  await until(() => p.current?.title === 'long' && playing(p));
  p.destroy();
});

test('skip, previous, jump, pause and resume', async () => {
  const p = makePlayer();
  p.add([track('a'), track('b'), track('c')]);
  await until(() => playing(p));
  p.skip();
  assert.equal(p.current.title, 'b');
  await until(() => playing(p));
  assert.equal(p.pause(), true);
  await sleep(100);
  const at = p.positionMs;
  await sleep(200);
  assert.equal(p.positionMs, at, 'no progress while paused');
  assert.equal(p.pause(), false);
  p.resume();
  await until(() => p.positionMs > at + 100);
  p.previous();
  assert.equal(p.current.title, 'a');
  p.jumpTo(2);
  assert.equal(p.current.title, 'c');
  await until(() => playing(p));
  p.destroy();
});

test('fast skipping only plays the last song', async () => {
  const p = makePlayer();
  p.add(['a', 'b', 'c', 'd', 'e'].map((t) => track(t)));
  for (let i = 0; i < 4; i++) p.skip();
  await until(() => playing(p));
  assert.equal(p.current.title, 'e');
  await sleep(300);
  assert.equal(p.current.title, 'e');
  p.destroy();
});

test('add now, next, end; shuffle keeps the current song; clear', async () => {
  const p = makePlayer();
  p.add([track('a'), track('b')]);
  p.add([track('n')], 'next');
  assert.deepEqual(p.tracks.map((t) => t.title), ['a', 'n', 'b']);
  p.add([track('x'), track('y')], 'now');
  assert.deepEqual(p.tracks.map((t) => t.title), ['a', 'x', 'y', 'n', 'b']);
  assert.equal(p.current.title, 'x');
  p.shuffle();
  assert.equal(p.current.title, 'x');
  assert.deepEqual(p.upcoming.map((t) => t.title).sort(), ['b', 'n', 'y']);
  assert.equal(p.clearUpcoming(), 3);
  p.destroy();
});

test('looping', async () => {
  const p = makePlayer();
  p.add([track('short1')]);
  p.setLoop('song');
  let starts = 0;
  p.on('track', () => { starts++; });
  await until(() => starts >= 2);
  p.setLoop('queue');
  await until(() => starts >= 3);
  assert.equal(p.index, 0);
  p.destroy();
});

test('skips a song that cannot be played, and gives up after several', async () => {
  const p = makePlayer();
  const errors = [];
  p.on('trackError', (t) => errors.push(t.title));
  p.add([track('broken'), track('missing'), track('long')]);
  await until(() => p.current?.title === 'long' && playing(p));
  assert.deepEqual(errors, ['broken', 'missing']);
  p.destroy();

  const q = makePlayer();
  let finished = 0;
  q.on('finished', () => { finished++; });
  q.setLoop('queue');
  let failures = 0;
  q.on('trackError', () => { failures++; });
  q.add([track('broken'), track('broken')]);
  await until(() => finished === 1);
  assert.equal(q.current, null);
  assert.equal(failures, 4, 'a short loop of genuine errors keeps the four-failure rule');
  q.destroy();
});

test('picks a dropped song back up where it stopped', async () => {
  let calls = 0;
  const p = makePlayer(async () => {
    calls++;
    // The first address only holds 1.5 of the 30 seconds, like a connection that died.
    return { url: `${base}/${calls === 1 ? 'short' : 'long'}.mp3`, headers: {}, durationMs: 30_000 };
  });
  p.add([track('dropped')]);
  await until(() => calls === 2 && playing(p) && p.positionMs > 1700);
  assert.ok(p.positionMs < 5000, String(p.positionMs));
  assert.equal(p.current.title, 'dropped');
  p.destroy();
});

test('volume changes while playing', async () => {
  const p = makePlayer();
  p.add([track('a')]);
  await until(() => playing(p));
  assert.equal(p.setVolume(150), 100);
  assert.equal(p.setVolume(-5), 0);
  p.destroy();
});

test('a friend\'s request plays before the rest of a playlist', async () => {
  const p = makePlayer();
  const titles = () => p.tracks.map((t) => t.title);
  p.playList(Array.from({ length: 3000 }, (_, i) => track(`list${i}`)));
  await until(() => playing(p));
  p.add([track('friend1', { requested: true })], 'soon');
  p.add([track('friend2', { requested: true })], 'soon');
  assert.deepEqual(titles().slice(0, 4), ['list0', 'friend1', 'friend2', 'list1']);
  p.shuffle();
  assert.deepEqual(titles().slice(0, 3), ['list0', 'friend1', 'friend2'], 'shuffling keeps requests first');
  p.skip();
  assert.equal(p.current.title, 'friend1');
  // Someone picks a different playlist: friend2's turn isn't lost, and the old list is gone.
  p.playList([track('new0'), track('new1')]);
  assert.equal(p.current.title, 'new0');
  assert.deepEqual(p.upcoming.map((t) => t.title), ['friend2', 'new1']);
  p.destroy();
});

test('five missing songs keep their turns and the sixth plays, even with repeat enabled', async (t) => {
  const p = makePlayer(async (song) => {
    if (song.title !== 'six') throw new NoMatch('not found');
    return { url: `${base}/long.mp3`, durationMs: 30_000 };
  });
  t.after(() => p.destroy());
  const missed = [];
  p.on('trackError', (song) => missed.push(song.title));
  p.setLoop('queue');
  const titles = ['one', 'two', 'three', 'four', 'five'];
  p.add([...titles, 'six'].map((name) => track(name)));
  await until(() => playing(p));
  assert.deepEqual(missed, titles);
  assert.equal(p.current.title, 'six');
  assert.equal(p.failures, 0);
  p.stop();
  p.add(titles.map((name) => track(name)));
  await until(() => !p.current);
  assert.equal(missed.length, 10, 'an entirely missing queue stops after one pass');
});

test('prepares B at 300ms, warms C and D once, and cancels stale work on skips and stop', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fetched = [], warmed = [], stopped = [];
  const pending = Promise.withResolvers();
  const p = new Player({
    resolveAudio: async ({ title }) => {
      fetched.push(title);
      if (title === 'D') await pending.promise;
      return { title, stop: () => stopped.push(title) };
    },
    warm: async ({ title }) => { warmed.push(title); },
    openAudio: (source) => ({ stop: source.stop, resource: { playbackDuration: 0 } }),
  });
  t.mock.method(p.audio, 'play', () => {});
  t.after(() => p.destroy());
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  p.add(['A', 'B', 'C', 'D'].map((title) => track(title)));
  await settle();
  t.mock.timers.tick(299);
  assert.deepEqual(fetched, ['A']);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(fetched, ['A', 'B']);
  t.mock.timers.tick(900);
  assert.deepEqual(warmed, ['C', 'D']);
  p.skip();
  p.skip();
  await settle();
  assert.equal(p.current.title, 'C');
  assert.deepEqual(stopped, ['A', 'B']);
  t.mock.timers.tick(300);
  assert.deepEqual(fetched, ['A', 'B', 'C', 'D']);
  p.add([track('E', { requested: true }), track('F')]);
  p.shuffle(); // E must move ahead of the pending D
  pending.resolve();
  await settle();
  assert.deepEqual(stopped, ['A', 'B', 'D']);
  t.mock.timers.tick(300);
  await settle();
  assert.deepEqual(fetched, ['A', 'B', 'C', 'D', 'E']);
  p.stop();
  await settle();
  t.mock.timers.tick(2000);
  assert.deepEqual(stopped, ['A', 'B', 'D', 'C', 'E']);
  assert.deepEqual(warmed, ['C', 'D']);
});
