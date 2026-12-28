import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import test, { before } from 'node:test';
import { recognitionQueue } from '../src/voice/transcriber.js';
import { setImmediate as tick } from 'node:timers/promises';

// Only replace the external edges. Exercise the actual session, listener, parser and panel.
let joinFor, connection, store, search;
export const VoiceConnectionStatus = { Ready: 'ready', Connecting: 'connecting', Disconnected: 'disconnected', Destroyed: 'destroyed' };
export const EndBehaviorType = { AfterSilence: 1 };
export const entersState = async () => {};
export const joinVoiceChannel = (joinConfig) => Object.assign(connection, { joinConfig });
export const storeFor = () => store;
export const find = (query) => search(query);
export class NoMatch extends Error {}
export const windowAvailable = () => false;
export const ensureArt = async () => {};
let detector, transcriber;
export const getLargeModel = async () => true;
export const loadTranscriber = async () => transcriber;
export const createSpeechDetector = () => detector;
export class Player extends EventEmitter {
  tracks = [{ title: 'Current', durationMs: 1000, image: null }];
  index = 0;
  current = this.tracks[0];
  upcoming = [];
  volume = 50;
  loop = 'off';
  actions = [];
  skip() { this.actions.push('skip'); }
  pause() { this.actions.push('pause'); this.paused = true; }
  resume() { this.actions.push('resume'); this.paused = false; }
  add([track], where) { this.actions.push([track.title, track.requestedBy, where]); }
  playList(tracks) { this.actions.push(tracks[0].title); }
  setVolume(value) { this.actions.push(value); return value; }
  destroy() {}
}

const replacements = new Set(['@discordjs/voice', './art.js', './player.js', './sources/index.js', './store.js',
  './window-server.js', './large-model.js', './transcriber.js']);
before(async () => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (replacements.has(specifier) && /\/(session|listener)\.js$/.test(context.parentURL)) {
        return { shortCircuit: true, url: import.meta.url };
      }
      return next(specifier, context);
    },
  });
  try { ({ joinFor } = await import('../src/session.js')); } finally { hooks.deregister(); }
});

async function call(t, { beforeStart, loadLarge = async () => {} } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: 10000 });
  store = {
    settings: { voice: false, ignored: [] },
    set(changes) { Object.assign(this.settings, changes); },
    for: () => ({ list: () => [] }),
  };
  search = async (title) => ({ tracks: [{ title }] });
  detector = { acceptWaveform() {}, isEmpty: () => true, isDetected: () => false, flush() {}, reset() {} };
  transcriber = { loadLarge, opinions: ({ text, again }) => [async () => text, again] };
  const speaking = Object.assign(new EventEmitter(), { users: new Map() });
  connection = Object.assign(new EventEmitter(), {
    state: { status: 'ready' }, receiver: { speaking, subscriptions: new Map() },
    subscribe() {}, rejoin(config) { this.joinConfig = config; },
    destroy() { this.emit('destroyed'); },
  });
  const { receiver } = connection;
  receiver.subscribe = (id, { end }) => {
    const stream = new EventEmitter();
    stream.duration = end.duration;
    stream.destroy = () => { receiver.subscriptions.delete(id); stream.emit('close'); };
    receiver.subscriptions.set(id, stream);
    return stream;
  };
  const cache = new Map();
  const channel = { id: 'voice', joinable: true, speakable: true, guild: { id: '1', members: { cache }, channels: { cache: new Map() } } };
  for (const id of ['a', 'b']) cache.set(id, { id, displayName: id, user: { bot: false }, voice: { channel, channelId: channel.id } });
  const session = joinFor(cache.get('a'));
  t.after(() => session.leave());
  await session.connected;
  beforeStart?.(receiver);
  await session.setVoice(true);
  const say = (text, id = 'a', again = null) => {
    speaking.emit('start', id);
    const speaker = session.listener.speakers.get(id);
    if (!speaker) return;
    speaker.onSentence({ text, again, length: 16000 });
    return speaker.work;
  };
  return { session, say, actions: session.player.actions, cache, receiver };
}

for (const seconds of [1, 2, 6]) {
  test(`"Skipper, play" followed by a song after ${seconds}s`, async (t) => {
    const { say, actions } = await call(t);
    await say('Skipper, play');
    await say('Wrong person', 'b');
    t.mock.timers.tick(seconds * 1000);
    await say('Blinding Lights');
    await say('Only one title');
    assert.deepEqual(actions, seconds < 5 ? [['blinding lights', 'a', 'now']] : []);
  });
}

test('play resumes a paused track and does not wait for a title', async (t) => {
  const { session, say, actions } = await call(t);
  session.player.paused = true;
  await say('Skipper play');
  await say('Blinding Lights');
  assert.deepEqual(actions, ['resume']);
});

test('a wake belongs to one speaker and survives silence and an unmatched result', async (t) => {
  const { say, actions } = await call(t);
  await say('Skipper');
  await say('');
  await say('pause', 'b');
  assert.deepEqual(actions, []);
  await say('aardvark');
  t.mock.timers.tick(5000);
  await say('pause');
  t.mock.timers.tick(2000);
  await say('pause');
  assert.deepEqual(actions, ['pause']);
});

test('wake decisions follow capture order even when a second opinion takes longer than six seconds', async (t) => {
  const { say, actions } = await call(t);
  const wake = Promise.withResolvers();
  const first = say('nothing', 'a', () => wake.promise);
  await tick();
  t.mock.timers.tick(1000);
  const second = say('pause');
  t.mock.timers.tick(7000);
  wake.resolve('Skipper');
  await Promise.all([first, second]);
  assert.deepEqual(actions, ['pause']);
  await say('Skipper');
  t.mock.timers.tick(6001);
  await say('pause');
  assert.deepEqual(actions, ['pause']);
});

test('simultaneous skips advance once, distinct titles and volumes both count', async (t) => {
  const { say, actions } = await call(t);
  await Promise.all([say('Skipper skip'), say('Skipper next song', 'b')]);
  await Promise.all([say('Skipper play Red'), say('Skipper play Blue', 'b')]);
  await say('Skipper play Red');
  await say('Skipper volume fifty');
  await say('Skipper volume twenty');
  assert.deepEqual(actions, ['skip', ['red', 'a', 'now'], ['blue', 'b', 'soon'], 50, 20]);
});

for (const cancel of ['opt out', 'voice off']) {
  test(`${cancel} cancels pending recognition, search and wake even after re-enabling`, async (t) => {
    const { session, say, actions } = await call(t);
    const disable = async () => {
      if (cancel === 'voice off') {
        await session.setVoice(false);
        await session.setVoice(true);
      } else {
        store.settings.ignored = ['a'];
        session.listener.forget('a');
        store.settings.ignored = [];
      }
    };
    await say('Skipper');
    const first = Promise.withResolvers();
    const decode = say(first.promise);
    await disable();
    first.resolve('Skipper skip');
    await decode;
    await say('pause');
    const retry = Promise.withResolvers();
    const second = say('nonsense', 'a', () => retry.promise);
    await tick();
    await disable();
    retry.resolve('Skipper pause');
    await second;
    const lookup = Promise.withResolvers();
    let started = false;
    search = () => { started = true; return lookup.promise; };
    const song = say('Skipper play Stay');
    await tick();
    assert.ok(started);
    await disable();
    lookup.resolve({ tracks: [{ title: 'Stay' }] });
    await song;
    await tick();
    assert.deepEqual(actions, []);
    assert.equal(session.heard, null);
  });
}

test('a speaker who changes channels during a search cannot start playback', async (t) => {
  const { say, actions, cache } = await call(t);
  const lookup = Promise.withResolvers();
  search = () => lookup.promise;
  const song = say('Skipper play Stay');
  await tick();
  cache.get('a').voice.channelId = 'elsewhere';
  lookup.resolve({ tracks: [{ title: 'Stay' }] });
  await song;
  await tick();
  assert.deepEqual(actions, []);
});

test('unknown commands get one example in the panel only, including when idle', async (t) => {
  const { session, say } = await call(t);
  const chat = [];
  session.say = (s) => chat.push(s);
  const panel = () => session.panelContent().embeds[0].toJSON().description;
  await say('Skipper flibber the jib');
  assert.match(panel(), /flibber the jib.*Try “Skipper, next song”/);
  session.player.current = null;
  assert.match(panel(), /flibber the jib/);
  await say('Skipper pause');
  assert.doesNotMatch(panel(), /flibber|Skipper pause/);
  assert.deepEqual(chat, []);
});

test('private playlists stay owner-scoped and never appear in panel or chat', async (t) => {
  const { session, say, actions } = await call(t);
  const chat = [];
  session.say = (s) => chat.push(s);
  store.for = (id) => ({ list: () => [{ name: 'Secret Garden', tracks: [{ title: id }] }] });
  for (const id of ['a', 'b']) {
    await say('Skipper play playlist Secret Garden', id);
    assert.equal(session.heard, null);
  }
  assert.deepEqual(actions, ['a', 'b']);
  await say('Skipper play playlist Hidden Moon');
  await tick();
  assert.equal(chat.length, 3);
  assert.match(chat.at(-1), /couldn't play that playlist/);
  await say('Skipper what about my Secret Garden');
  const panel = () => session.panelContent().embeds[0].toJSON().description;
  assert.doesNotMatch(panel(), /secret garden/i);
  await say('Skipper my play list Hidden Moon');
  assert.doesNotMatch(panel(), /hidden moon/i);
  assert.doesNotMatch(chat.join(' '), /secret garden|hidden moon/i);
});

test('listeners pick up current speakers without waiting for the large model and skip ignored users', async (t) => {
  const large = Promise.withResolvers();
  const { receiver, session } = await call(t, {
    beforeStart({ speaking }) {
      store.settings.ignored = ['b'];
      for (const id of ['a', 'b']) speaking.users.set(id, Date.now());
    },
    loadLarge: () => large.promise,
  });
  assert.ok(session.listener.running);
  const stream = receiver.subscriptions.get('a');
  assert.equal(stream.duration, 400);
  receiver.speaking.emit('start', 'a');
  assert.equal(receiver.subscriptions.get('a'), stream);
  assert.ok(!receiver.subscriptions.has('b'));
  large.resolve();
});

test('an eight-second utterance sends the last five seconds to recognition', async (t) => {
  const { receiver, session } = await call(t);
  const samples = Float32Array.from({ length: 8 * 16000 }, (_, i) => i);
  detector.isEmpty = () => false;
  detector.front = () => ({ start: 0, samples });
  detector.pop = () => { detector.isEmpty = () => true; };
  receiver.speaking.emit('start', 'a');
  const speaker = session.listener.speakers.get('a');
  speaker.recent = Array.from({ length: 250 }, (_, i) => samples.slice(i * 512, (i + 1) * 512)); // what it heard before this
  let tail;
  speaker.onSentence = (s) => { tail = s; };
  speaker.end();
  assert.deepEqual(tail, samples.slice(3 * 16000));
});

test('the forced small model skips the large loader', async (t) => {
  const previous = process.env.SMALL_VOICE_MODEL;
  process.env.SMALL_VOICE_MODEL = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.SMALL_VOICE_MODEL;
    else process.env.SMALL_VOICE_MODEL = previous;
  });
  let loads = 0;
  await call(t, { loadLarge: async () => { loads++; } });
  await tick();
  assert.equal(loads, 0);
});

test('first passes jump ahead of retries and can replace one in a full queue', async () => {
  const { run, stats } = recognitionQueue();
  const gate = Promise.withResolvers();
  const order = [];
  const model = {
    createStream: () => ({ acceptWaveform({ samples }) { this.label = samples; } }),
    async decodeAsync({ label }) {
      order.push(label);
      if (label === 'busy') await gate.promise;
      if (label === 'error') throw new Error('decode failed');
    },
    getResult: ({ label }) => ({ text: label }),
  };
  const jobs = [run(model, 'busy'), run(model, 'retry', true), run(model, 'displaced', true),
    run(model, 'one'), run(model, 'two'), run(model, 'three')];
  const fourth = run(model, 'four');
  assert.equal(await jobs[2], null);
  assert.equal(await run(model, 'extra', true), null);
  assert.deepEqual(order, ['busy']);
  gate.resolve();
  await Promise.all([...jobs, fourth]);
  assert.deepEqual(order, ['busy', 'one', 'two', 'three', 'four', 'retry']);
  assert.equal(await run(model, 'cancelled', false, () => false), null);
  assert.equal(await run(model, 'error'), '');
  assert.equal(await run(model, '   '), '');
  assert.equal(await run(model, 'recovered'), 'recovered');
  assert.deepEqual(stats, { overload: 2, errors: 1, empty: 1 });
  assert.ok(!order.includes('cancelled'));
});

test('a slow search does not block pause or expose a failed query', async (t) => {
  const { session, say, actions } = await call(t);
  const lookup = Promise.withResolvers();
  const chat = [];
  search = () => lookup.promise;
  session.say = (s) => chat.push(s);
  const song = say('Skipper play Hidden Moon');
  const pause = say('Skipper pause');
  await tick();
  assert.deepEqual(actions, ['pause']);
  lookup.reject(new Error('Hidden Moon'));
  await Promise.all([song, pause]);
  await tick();
  assert.deepEqual(chat, ["I couldn't play that song."]);
});

/** Someone says `text` and pauses for a moment, but hasn't clearly finished. */
function pause(session, text, turn, to = 16000, id = 'a') {
  session.listener.connection.receiver.speaking.emit('start', id);
  const speaker = session.listener.speakers.get(id);
  speaker.turn = turn;
  turn.to = to;
  speaker.onPause({ text, length: to }, turn, to);
  return speaker;
}

test('a finished command runs at the first pause, once, and leaves the next one alone', async (t) => {
  const { session, actions } = await call(t);
  const turn = { from: 0 };
  const speaker = pause(session, 'Skipper pause', turn);
  await speaker.work;
  assert.deepEqual(actions, ['pause']);
  assert.equal(speaker.turn, null);
  speaker.onSentence({ text: 'Skipper pause', length: 16000 }, turn, 16000); // the same words when the sentence ends
  await speaker.work;
  assert.deepEqual(actions, ['pause']);
  speaker.onSentence({ text: 'Skipper skip', length: 16000 }, { from: 20000 }, 40000);
  await speaker.work;
  assert.deepEqual(actions, ['pause', 'skip']);
});

test('nothing runs early without the name, or while a song title may follow', async (t) => {
  const { session, say, actions } = await call(t);
  for (const words of ['pause', 'next song', 'Skipper', 'Skipper play', 'Skipper play blinding', 'Skipper loop']) {
    const turn = { from: 0 };
    const speaker = pause(session, words, turn);
    await speaker.work;
    assert.equal(speaker.turn, turn, words);
  }
  assert.deepEqual(actions, []);
  await say('Skipper');
  await pause(session, 'pause', { from: 0 }).work; // the name, a breath, then the command
  assert.deepEqual(actions, ['pause']);
});

test('text from the last pause is used again instead of being worked out twice', async (t) => {
  const { session, actions } = await call(t);
  let decodes = 0;
  transcriber.opinions = ({ text }) => [async () => { decodes++; return text; }];
  const turn = { from: 0 };
  const speaker = pause(session, 'Skipper play Stay', turn);
  speaker.onSentence({ text: 'Skipper play Stay', length: 16000 }, turn, 16000);
  await speaker.work;
  await tick();
  assert.deepEqual([decodes, actions], [1, [['stay', 'a', 'now']]]);
});

test('broken call keys are replaced, once at a time', async (t) => {
  const { receiver } = await call(t);
  const asked = [];
  const dave = { lastTransitionId: 0, reinitializing: false, recoverFromInvalidTransition(id) { asked.push(id); this.reinitializing = true; } };
  connection.state.networking = { state: { dave } };
  receiver.speaking.emit('start', 'a');
  receiver.subscriptions.get('a').emit('error', new Error('Failed to decrypt'));
  receiver.subscriptions.get('a').emit('error', new Error('Failed to decrypt'));
  assert.deepEqual(asked, [0]);
  dave.reinitializing = false;
  dave.lastTransitionId = 7; // the library recovers from these itself
  receiver.subscriptions.get('a').emit('error', new Error('Failed to decrypt'));
  assert.deepEqual(asked, [0]);
});

test('a loud click does not make someone quieter', async (t) => {
  const { receiver, session } = await call(t);
  receiver.speaking.emit('start', 'a');
  const speaker = session.listener.speakers.get('a');
  const before = speaker.voice;
  speaker.decoder = { decode: () => Buffer.alloc(1280, 0x40) };
  for (let i = 0; i < 10; i++) speaker.packet(Buffer.from([1]));
  assert.ok(speaker.voice > before * 2);
  speaker.end();
  assert.equal(speaker.voice, before);
});

test('when Discord says someone stopped talking, the command is checked right away', async (t) => {
  const { receiver, session } = await call(t);
  receiver.speaking.emit('start', 'a');
  const speaker = session.listener.speakers.get('a');
  const paused = [];
  speaker.onPause = (samples, turn, to) => paused.push(to);
  speaker.decoder = { decode: () => Buffer.alloc(1280) };
  detector.isDetected = () => true; // background noise, so it never hears a pause by itself
  detector.flush = () => { detector.isEmpty = () => false; detector.isDetected = () => false; };
  detector.front = () => ({ start: 0, samples: new Float32Array(16000) });
  detector.pop = () => { detector.isEmpty = () => true; };
  speaker.packet(Buffer.from([1]));
  assert.deepEqual(paused, []);
  speaker.packet(Buffer.from([0xf8, 0xff, 0xfe]));
  speaker.packet(Buffer.from([0xf8, 0xff, 0xfe]));
  assert.deepEqual(paused, [16000]);
});
