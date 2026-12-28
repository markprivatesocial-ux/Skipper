import { createRequire } from 'node:module';
import { EndBehaviorType } from '@discordjs/voice';
import { getLargeModel } from './large-model.js';
import { createSpeechDetector, loadTranscriber } from './transcriber.js';

const { OpusEncoder } = createRequire(import.meta.url)('mediaplex');
const RATE = 16000;
const WINDOW = 512;
const STOPPED = Buffer.from([0xf8, 0xff, 0xfe]); // Discord sends this when someone stops transmitting
const QUIET_MS = 400; // Discord stops sending audio when someone stops talking
const SECOND_LOOK_S = 5; // longer than this is a conversation, not worth a second look
const MAX_COMMAND_S = 7;
const PAUSE_S = 0.75; // this much silence ends a sentence, so "next song... Skipper" stays together
const EARLY_S = 4; // up to this long, a short pause is worth checking for a finished command
const TAIL_S = 5; // a command can come at the end of a long sentence
const MAX_GAP_MS = 300;
const TARGET = 0.09; // the loudness speech is brought up to
const QUIET_NOISE = 0.0025; // anything softer than this is background, not someone talking
const MAX_BOOST = 10;
const LEAD_IN = 0.35 * RATE; // the detector tends to miss soft first sounds, like the S in "skip"

/** One person's audio: Discord packets in, finished sentences out. */
export class SpeakerPipeline {
  constructor(onSentence, onPause = () => {}) {
    this.onSentence = onSentence;
    this.onPause = onPause; // a short gap, which may be the end of a command
    this.decoder = OpusEncoder.create(RATE, 2);
    this.detector = createSpeechDetector();
    this.voice = this.voiceBefore = TARGET; // how loud this person usually is
    this.#clear();
  }

  packet(opus, now = Date.now()) {
    const stopped = STOPPED.equals(opus);
    if (stopped && this.flushed) return; // it's sent five times
    this.flushed = false;
    let pcm;
    try { pcm = this.decoder.decode(opus); } catch { return; } // skip a damaged packet
    // Put back the short silences Discord leaves out, so words don't run together.
    const gap = this.lastPacketAt ? now - this.lastPacketAt - 20 : 0;
    if (gap > 60) this.#feed(new Float32Array(Math.round(Math.min(gap, MAX_GAP_MS) * RATE / 1000)));
    this.lastPacketAt = now;

    // Decoded as stereo and mixed down: this codec pads mono output with silence.
    const samples = new Float32Array(Math.floor(pcm.length / 4));
    for (let i = 0; i < samples.length; i++) samples[i] = (pcm.readInt16LE(i * 4) + pcm.readInt16LE(i * 4 + 2)) / 65536;
    this.#feed(this.#level(samples));
    // With background noise the detector may never hear a pause, but this is one.
    if (stopped && this.detector.isDetected()) {
      this.detector.flush();
      this.#collect();
      this.flushed = true;
    }
  }

  /** Turns quiet microphones up, so whispery commands are heard like loud ones. */
  #level(samples) {
    let sum = 0;
    for (const v of samples) sum += v * v;
    const loudness = Math.sqrt(sum / samples.length);
    // Follows speech up quickly and forgets it slowly, so gaps between words aren't boosted into hiss.
    if (loudness > QUIET_NOISE) this.voice += (loudness - this.voice) * (loudness > this.voice ? 0.4 : 0.01);
    const gain = Math.min(MAX_BOOST, Math.max(1, TARGET / this.voice));
    if (gain > 1) for (let i = 0; i < samples.length; i++) samples[i] = Math.max(-1, Math.min(1, samples[i] * gain));
    return samples;
  }

  /** They stopped sending audio, so finish the sentence. */
  end() {
    if (!this.flushed) {
      this.#feed(new Float32Array(WINDOW));
      this.detector.flush();
      this.#collect();
    }
    this.#finish();
    this.detector.reset();
    // Keyboard clicks are loud. If that's all it was, don't turn this person down for it.
    if (!this.spoke) this.voice = this.voiceBefore;
    this.voiceBefore = this.voice;
    this.#clear();
  }

  #clear() {
    this.pending = new Float32Array(0);
    this.recent = []; // the last few seconds, in detector-sized windows
    this.recentStart = 0; // where `recent` begins, in samples since the last clear
    this.lastPacketAt = 0;
    this.turn = null; // the sentence being said: where it starts and ends, in samples
    this.spoke = false;
    this.flushed = false; // the detector has handed over everything up to the last packet
  }

  /** Everything up to `to` was a command that has been carried out. */
  take(turn, to) {
    if (this.turn !== turn) return;
    this.turn = turn.to > to ? { from: to, to: turn.to } : null;
  }

  #feed(samples) {
    const all = new Float32Array(this.pending.length + samples.length);
    all.set(this.pending);
    all.set(samples, this.pending.length);
    let at = 0;
    for (; at + WINDOW <= all.length; at += WINDOW) {
      const window = all.slice(at, at + WINDOW);
      this.detector.acceptWaveform(window);
      this.recent.push(window);
      if (this.recent.length * WINDOW > 12 * RATE) { this.recent.shift(); this.recentStart += WINDOW; }
    }
    this.pending = all.slice(at);
    this.#collect();
    const heard = this.recentStart + this.recent.length * WINDOW;
    if (this.turn && !this.detector.isDetected() && heard - this.turn.to >= PAUSE_S * RATE) this.#finish();
  }

  #collect() {
    let paused = false;
    while (!this.detector.isEmpty()) {
      const { samples, start } = this.detector.front(false);
      this.detector.pop();
      this.turn ??= { from: start };
      this.turn.to = start + samples.length;
      this.spoke = paused = true;
    }
    if (paused && this.turn.to - this.turn.from <= EARLY_S * RATE) this.onPause(this.#said(), this.turn, this.turn.to);
  }

  #finish() {
    const { turn } = this;
    if (!turn) return;
    const samples = this.#said();
    this.turn = null;
    this.onSentence(samples, turn, turn.to);
  }

  #said() {
    const { from, to } = this.turn;
    if (to - from > MAX_COMMAND_S * RATE) return this.#recentAudio(to - TAIL_S * RATE, to);
    return this.#recentAudio(from - LEAD_IN, to + 0.2 * RATE); // the detector also cuts the end a little short
  }

  #recentAudio(from, to) {
    const out = new Float32Array(Math.max(0, to - from)); // anything we no longer have stays silent
    for (let i = 0; i < out.length; i++) {
      const at = from + i - this.recentStart;
      if (at >= 0) out[i] = this.recent[Math.floor(at / WINDOW)]?.[at % WINDOW] ?? 0;
    }
    return out;
  }
}

/** Listens to everyone in one voice call and reports what each person said. */
export class Listener {
  constructor({ connection, isIgnored, onHeard, onEarly, onForget }) {
    this.connection = connection;
    this.isIgnored = isIgnored;
    this.onHeard = onHeard;
    this.onEarly = onEarly;
    this.onForget = onForget;
    this.speakers = new Map();
    this.open = new Set();
    this.running = false;
    this.onStart = (userId) => this.#listenTo(userId);
  }

  async start() {
    this.transcriber = await loadTranscriber();
    if (this.closed) return;
    this.running = true;
    const { speaking } = this.connection.receiver;
    speaking.on('start', this.onStart);
    for (const id of speaking.users.keys()) this.#listenTo(id);
    if (process.env.SMALL_VOICE_MODEL !== '1') {
      getLargeModel().then((ready) => ready && this.running && this.transcriber.loadLarge()).catch(() => {});
    }
  }

  stop() {
    this.closed = true;
    this.running = false;
    this.connection.receiver.speaking.off('start', this.onStart);
    for (const stream of this.open) stream.destroy();
    this.speakers.clear();
  }

  forget(userId) {
    this.speakers.delete(userId);
    this.onForget?.(userId);
    this.connection.receiver.subscriptions.get(userId)?.destroy();
  }

  /**
   * Discord encrypts calls. When the keys go wrong right after joining, @discordjs/voice 0.19.2
   * never asks for new ones (discord.js issue 11653), so everyone would stay unheard.
   */
  #unlock() {
    const dave = this.connection.state.networking?.state.dave;
    if (dave?.lastTransitionId !== 0 || dave.reinitializing) return;
    console.log('Couldn\'t hear someone, so I asked Discord for new call keys.');
    dave.recoverFromInvalidTransition(0);
  }

  #listenTo(userId) {
    const { receiver } = this.connection;
    if (!this.running || receiver.subscriptions.has(userId) || this.isIgnored(userId)) return;

    let speaker = this.speakers.get(userId);
    if (!speaker) {
      const active = () => this.running && this.speakers.get(userId) === speaker && !this.isIgnored(userId);
      const onPause = (samples, turn, to) => {
        if (!active()) return;
        const at = Date.now();
        const text = this.transcriber.opinions(samples)[0](active, true).catch(() => null);
        turn.early = { to, text };
        speaker.work = speaker.work.then(async () => {
          const said = await text;
          if (!said || turn.done || !active() || !await this.onEarly(userId, said, at, active)) return;
          turn.done = true;
          speaker.take(turn, to);
        }).catch(() => console.error('Voice command failed.'));
      };
      speaker = new SpeakerPipeline((samples, turn = {}, to = 0) => {
        if (!active() || turn.done) return;
        const at = Date.now();
        const [first, second] = this.transcriber.opinions(samples);
        const decode = () => first(active).catch(() => '');
        // The last pause may have been the end, so that text can be used again.
        const result = turn.early?.to === to ? turn.early.text.then((text) => text ?? decode()) : decode();
        const again = second && samples.length < SECOND_LOOK_S * RATE ? () => second(active).catch(() => '') : null;
        // Queue first passes immediately, but apply wake decisions in speech order for this person.
        speaker.work = speaker.work.then(async () => {
          const text = await result;
          if (text !== null && !turn.done && active()) await this.onHeard(userId, text, again, at, active);
        }).catch(() => console.error('Voice command failed.'));
      }, onPause);
      speaker.work = Promise.resolve();
      this.speakers.set(userId, speaker);
    }
    const stream = receiver.subscribe(userId, { end: { behavior: EndBehaviorType.AfterSilence, duration: QUIET_MS } });
    this.open.add(stream);
    stream.on('data', (packet) => { if (this.speakers.get(userId) === speaker) speaker.packet(packet); });
    stream.on('error', () => this.#unlock()); // packets couldn't be decrypted; "close" restarts below
    stream.once('close', () => {
      this.open.delete(stream);
      if (!this.running || this.speakers.get(userId) !== speaker) return;
      speaker.end();
      // If they're still mid-sentence after a hiccup, pick them straight back up.
      setTimeout(() => { if (receiver.speaking.users.has(userId)) this.#listenTo(userId); }, 50);
    });
  }
}
