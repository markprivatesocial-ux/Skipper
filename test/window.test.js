import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'skipper-window-'));
process.env.SKIPPER_DATA_DIR = folder;
globalThis.fetch = async () => { throw new Error('Unexpected network request'); };
const { storeFor } = await import('../src/store.js');
const { act, describe, listOf } = await import('../src/window-server.js');
const { merge } = await import('../src/sync.js');
const { Player } = await import('../src/player.js');
after(() => fs.rmSync(folder, { recursive: true, force: true }));

const guild = { id: '123', name: 'Server', members: { fetch: async (id) => ({ id }), cache: new Map() } };
const song = (n) => ({ title: `Song ${n}`, artist: 'Band', url: `https://example.org/${n}`, image: '', source: 'custom' });
const store = storeFor(guild.id);
const me = { userId: '11', results: new Map([[1, [{ ...song(1), requested: true, requestedBy: '22' }]]]) };
const other = { userId: '22' };
const mine = store.for(me.userId);
const theirs = store.for(other.userId);
const result = { playlist: 'find', search: 1, index: 0 };

test('save a search result once, by hand, with no queue metadata or client-supplied song data', async () => {
  const list = mine.add({ name: 'Own', tracks: [song(2)] });
  const save = { do: 'save', ...result, target: list.id, track: song(9) };
  assert.match((await act(me, guild, save)).say, /Added/);
  assert.deepEqual(list.tracks[1], { ...song(1), byHand: true });
  assert.equal(list.version, 1);
  assert.match((await act(me, guild, save)).say, /Already/);
  assert.equal(list.tracks.length, 2);
  assert.equal(list.version, 1);
  assert.deepEqual(merge(list.tracks, [song(2)], true).tracks, list.tracks);
});

test('the source, destination and search results must belong to this visit', async () => {
  const target = theirs.add({ name: 'Own', tracks: [song(3)] });
  const save = { do: 'save', ...result, target: target.id };
  await assert.rejects(act(me, guild, save), /deleted/);
  await assert.rejects(act({}, guild, save), /tell who/);
  await assert.rejects(act(other, guild, save), /Search/);
  await assert.rejects(act(me, guild, { do: 'create', name: 'Copy', playlist: target.id, index: 0 }), /anymore/);
  assert.deepEqual(target.tracks, [song(3)]);
  assert.equal(mine.get('Copy'), null);
});

test('start a private playlist containing the selected song', async () => {
  await act(me, guild, { do: 'create', ...result, name: '  Road trip ', addedBy: other.userId });
  const list = mine.get('Road trip');
  assert.deepEqual(list.tracks, [{ ...song(1), byHand: true }]);
  assert.equal(theirs.get(list.id), null);
  await assert.rejects(act(me, guild, { do: 'create', ...result, name: ' ' }), /name/);
});

test('playlist starter is copied onto each song without relabelling pending requests', () => {
  const p = new Player({ resolveAudio: () => new Promise(() => {}) });
  const tracks = [song(1), song(2)];
  p.add([song(3), { ...song(4), requestedBy: '22', requested: true }]);
  p.playList(tracks, '11');
  assert.deepEqual(p.tracks.slice(1).map((t) => t.requestedBy), ['11', '22', '11']);
  assert.deepEqual(tracks, [song(1), song(2)]);
  p.destroy();
});

test('recent is private per person and server, capped at 50, unique, newest first and persisted', async () => {
  const record = (n) => mine.record({ ...song(n), requestedBy: me.userId, requested: true });
  for (let n = 1; n <= 52; n++) record(n);
  record(8);
  const recent = listOf(guild, me, 'recent');
  const expected = [8, ...Array.from({ length: 50 }, (_, i) => 52 - i).filter((n) => n !== 8)];
  assert.deepEqual(recent.tracks, expected.map(song));
  assert.deepEqual(listOf(guild, other, 'recent').tracks, []);
  assert.equal(listOf(guild, {}, 'recent'), null);
  assert.deepEqual(storeFor('456').for(me.userId).recent().tracks, []);
  const state = describe(guild, me);
  assert.equal(state.recentVersion, 53);
  assert.equal(describe(guild, other).recentVersion, 0);
  assert.ok(!Object.hasOwn(state, 'recent'));
  const body = { do: 'create', name: 'Replay', playlist: 'recent', index: 0, version: 53 };
  await assert.rejects(act(other, guild, body), /anymore/);
  record(10);
  await assert.rejects(act(me, guild, body), /changed/);
  assert.ok(store.timer);
  await new Promise((resolve) => setTimeout(resolve, 2100));
  const { storeFor: reload } = await import('../src/store.js?reload');
  assert.deepEqual(reload('123').for('11').recent(), mine.recent());
});

test('the virtual list uses the same height as its CSS', () => {
  const read = (file) => fs.readFileSync(new URL('../src/window/' + file, import.meta.url), 'utf8');
  const height = read('app.js').match(/const ROW = (\d+)/)[1];
  assert.equal(read('app.css').match(/\.song \{[^}]* height: (\d+)px/)[1], height);
});
