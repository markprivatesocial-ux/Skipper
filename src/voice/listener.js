import { createRequire } from 'node:module';
import { EndBehaviorType } from '@discordjs/voice';
import { getLargeModel } from './large-model.js';
import { createSpeechDetector, loadTranscriber } from './transcriber.js';

const { OpusEncoder } = createRequire(import.meta.url)('mediaplex');
const RATE = 16000;
const WINDOW = 512;
const QUIET_MS = 400; // Discord stops sending audio when someone stops talking
const SECOND_LOOK_S = 5; // longer than this is a conversation, not worth a second look
const MAX_COMMAND_S = 7;
const TAIL_S = 5; // a command can come at the end of a long sentence
const MAX_GAP_MS = 300;
const TARGET = 0.09; // the loudness speech is brought up to
const QUIET_NOISE = 0.0025; // anything softer than this is background, not someone talking
const MAX_BOOST = 10;
const LEAD_IN = 0.35 * RATE; // the detector tends to miss soft first sounds, like the S in "skip"

/** One person's audio: Discord packets in, finished sentences out. */
export class SpeakerPipeline {
  constructor(onSentence) {
    this.onSentence = onSentence;
    this.decoder = OpusEncoder.create(RATE, 2);
    this.detector = createSpeechDetector();
    this.voice = TARGET; // how loud this person usually is
    this.#clear();
  }

  packet(opus, now = Date.now()) {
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
    this.#feed(new Float32Array(WINDOW));
    this.detector.flush();
    this.#collect();
    this.detector.reset();
    this.#clear();
  }

  #clear() {
    this.pending = new Float32Array(0);
    this.recent = []; // the last few seconds, in detector-sized windows
    this.recentStart = 0; // where `recent` begins, in samples since the last clear
    this.lastPacketAt = 0;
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
  }

  #collect() {
    while (!this.detector.isEmpty()) {
      const { samples, start } = this.detector.front(false);
      this.detector.pop();
      if (samples.length > MAX_COMMAND_S * RATE) {
        this.onSentence(samples.slice(-TAIL_S * RATE));
        continue;
      }
      const lead = this.#recentAudio(start - LEAD_IN, start);
      const padded = new Float32Array(lead.length + samples.length + RATE * 0.2);
      padded.set(lead);
      padded.set(samples, lead.length);
      this.onSentence(padded);
    }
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
  constructor({ connection, isIgnored, onHeard, onForget }) {
    this.connection = connection;
    this.isIgnored = isIgnored;
    this.onHeard = onHeard;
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

  #listenTo(userId) {
    const { receiver } = this.connection;
    if (!this.running || receiver.subscriptions.has(userId) || this.isIgnored(userId)) return;

    let speaker = this.speakers.get(userId);
    if (!speaker) {
      const active = () => this.running && this.speakers.get(userId) === speaker && !this.isIgnored(userId);
      speaker = new SpeakerPipeline((samples) => {
        if (!active()) return;
        const at = Date.now();
        const [first, second] = this.transcriber.opinions(samples);
        const result = first(active).catch(() => '');
        const again = second && samples.length < SECOND_LOOK_S * RATE ? () => second(active).catch(() => '') : null;
        // Queue first passes immediately, but apply wake decisions in speech order for this person.
        speaker.work = speaker.work.then(async () => {
          const text = await result;
          if (text !== null && active()) await this.onHeard(userId, text, again, at, active);
        }).catch(() => console.error('Voice command failed.'));
      });
      speaker.work = Promise.resolve();
      this.speakers.set(userId, speaker);
    }
    const stream = receiver.subscribe(userId, { end: { behavior: EndBehaviorType.AfterSilence, duration: QUIET_MS } });
    this.open.add(stream);
    stream.on('data', (packet) => { if (this.speakers.get(userId) === speaker) speaker.packet(packet); });
    stream.on('error', () => {}); // a packet couldn't be decrypted; "close" restarts below
    stream.once('close', () => {
      this.open.delete(stream);
      if (!this.running || this.speakers.get(userId) !== speaker) return;
      speaker.end();
      // If they're still mid-sentence after a hiccup, pick them straight back up.
      setTimeout(() => { if (receiver.speaking.users.has(userId)) this.#listenTo(userId); }, 50);
    });
  }
}
