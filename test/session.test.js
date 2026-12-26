import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from './helpers/session.mjs';
const { Listener } = await import('../src/voice/listener.js');

test('music session is available before speech loads and off cancels startup', { timeout: 2000 }, async (t) => {
  const ready = Promise.withResolvers();
  const start = t.mock.method(Listener.prototype, 'start', () => ready.promise);
  const { session, messages } = await join(t, true);
  const again = session.setVoice(true);
  assert.equal(start.mock.callCount(), 1);
  await session.setVoice(false);
  ready.resolve();
  assert.equal(await again, false);
  assert.equal(session.voiceOn, false);
  assert.equal(messages.length, 0);
});

test('controls arrive before the cover and the same panel gets updated', async (t) => {
  const cover = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', () => cover.promise);
  const { session, messages } = await join(t);
  session.player.tracks.push({ source: 'spotify', url: 'https://open.spotify.com/track/1', title: 'First' });
  session.player.emit('track');
  await session.panelWork;
  assert.ok(messages[0].components.length);
  const image = 'https://example.org/cover.jpg';
  cover.resolve(Response.json({ thumbnail_url: image }));
  await new Promise((resolve) => setImmediate(resolve));
  await session.panelWork;
  assert.equal(messages[1].embeds[0].toJSON().thumbnail.url, image);
});

test('late speech failure cannot turn a newer listener off', async (t) => {
  const old = Promise.withResolvers();
  t.mock.method(Listener.prototype, 'start', () => old.promise, { times: 1 });
  const { session } = await join(t, true);
  const first = session.setVoice(true);
  await session.setVoice(false);
  t.mock.method(Listener.prototype, 'start', async () => {});
  await session.setVoice(true);
  old.reject(new Error('cancelled'));
  assert.equal(await first, false);
  assert.ok(session.voiceOn && session.store.settings.voice);
});

test('a delayed cover never edits the next track', async (t) => {
  const cover = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', () => cover.promise);
  const { session, messages } = await join(t);
  session.player.tracks.push({ source: 'spotify', url: 'https://open.spotify.com/track/1', title: 'First' });
  session.player.emit('track');
  await session.panelWork;
  session.player.tracks[0] = { title: 'Second', image: '' };
  session.player.emit('track');
  await session.panelWork;
  cover.resolve(Response.json({ thumbnail_url: 'https://example.org/late.jpg' }));
  await new Promise((resolve) => setImmediate(resolve));
  await session.panelWork;
  assert.equal(messages.length, 2);
});
