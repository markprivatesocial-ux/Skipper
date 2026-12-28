import { EventEmitter } from 'node:events';
import { AudioPlayerStatus, createAudioPlayer, NoSubscriberBehavior } from '@discordjs/voice';
import { openAudio as realOpenAudio } from './audio.js';
import { NoMatch, resolveAudio as realResolveAudio, warm as realWarm } from './sources/index.js';
import { shuffled } from './tracks.js';

const LOOPS = ['off', 'queue', 'song'];

/**
 * The queue and playback for one server.
 * Events: "update" (something visible changed), "track" (new song), "finished", "trackError".
 */
export class Player extends EventEmitter {
  constructor({ volume = 50, resolveAudio = realResolveAudio, openAudio = realOpenAudio, warm = resolveAudio === realResolveAudio ? realWarm : async () => {} } = {}) {
    super();
    this.tracks = [];
    this.index = 0; // equals tracks.length once the queue has run out
    this.loop = 'off';
    this.volume = volume;
    this.paused = false;
    this.loading = false;
    this.audio = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
    this.audio.on('stateChange', (before, after) => this.#onState(before, after));
    this.audio.on('error', () => {}); // always followed by Idle, which handles it
    this.resolveAudio = resolveAudio;
    this.openAudio = openAudio;
    this.warm = warm;
    this.stats = { starts: 0, transitions: 0, ready: 0, totalMs: 0, lastMs: 0 };
    this.requestTimes = new WeakMap(); // only the first play of a request, never saved on a track
    this.run = 0; // goes up on every start or stop, so late results can be ignored
    this.failures = 0;
    this.missing = 0;
    this.version = 0; // goes up whenever the list of songs changes
    this.stream = null;
    this.prepared = null; // { track, promise }: the next song, already downloading
  }

  get current() { return this.tracks[this.index] ?? null; }
  get upcoming() { return this.tracks.slice(this.index + 1); }
  get positionMs() { return this.stream ? this.stream.offsetMs + this.stream.resource.playbackDuration : 0; }

  /**
   * where: "now", "next", "end", or "soon": after other requested songs but before the rest of a
   * playlist, so a friend's request doesn't wait behind thousands of songs.
   */
  add(tracks, where = 'end', requestedAt) {
    if (!tracks.length) return;
    this.version++;
    const wasIdle = !this.current;
    const copies = tracks.map((t) => ({ ...t })); // the same song may be queued twice
    if (requestedAt !== undefined) this.requestTimes.set(copies[0], requestedAt);
    if (where === 'soon' && !wasIdle) {
      let at = this.index + 1;
      while (this.tracks[at]?.requested) at++;
      this.tracks.splice(at, 0, ...copies);
    } else if (wasIdle || where === 'end' || where === 'soon') this.tracks.push(...copies);
    else this.tracks.splice(this.index + 1, 0, ...copies);
    if (wasIdle) this.#start(this.index);
    else if (where === 'now') this.#start(this.index + 1);
    else { this.#prepareNext(); this.emit('update'); }
  }

  /** Plays a list from its first song, in place of whatever list was playing. Requested songs keep their turn. */
  playList(tracks, requestedBy) {
    if (!tracks.length) return;
    this.version++;
    const requests = this.upcoming.filter((t) => t.requested);
    const [first, ...rest] = tracks.map(({ requested, ...t }) => {
      if (requestedBy) t.requestedBy = requestedBy;
      return t;
    });
    this.tracks.length = Math.min(this.tracks.length, this.index + 1);
    this.tracks.push(first, ...requests, ...rest);
    this.missing = 0;
    this.#start(this.tracks.indexOf(first));
  }

  skip() {
    if (!this.current) return false;
    this.#advance({ manual: true });
    return true;
  }

  previous() {
    if (!this.tracks.length) return false;
    this.#start(Math.max(0, this.index - 1));
    return true;
  }

  jumpTo(index) {
    if (!this.tracks[index]) return false;
    this.#start(index);
    return true;
  }

  pause() {
    if (!this.current || this.paused) return false;
    this.paused = true;
    this.audio.pause(true);
    this.emit('update');
    return true;
  }

  resume() {
    if (!this.current || !this.paused) return false;
    this.paused = false;
    this.audio.unpause();
    this.emit('update');
    return true;
  }

  /** Stops playback and empties the queue. */
  stop() {
    this.run++;
    this.version++;
    this.tracks = [];
    this.index = 0;
    this.failures = this.missing = 0;
    this.paused = false;
    this.loading = false;
    this.#closeStream();
    this.#cancelTimers();
    this.#dropPrepared();
    this.audio.stop(true);
    this.emit('update');
  }

  clearUpcoming() {
    const removed = this.upcoming.length;
    this.version++;
    this.tracks.length = Math.min(this.tracks.length, this.index + 1);
    this.#prepareNext();
    this.emit('update');
    return removed;
  }

  shuffle() {
    const { upcoming } = this;
    const requests = upcoming.filter((t) => t.requested);
    const rest = upcoming.filter((t) => !t.requested);
    if (upcoming.length < 2) return false;
    this.version++;
    this.tracks.splice(this.index + 1, upcoming.length, ...(rest.length > 1 ? [...requests, ...shuffled(rest)] : shuffled(upcoming)));
    this.#prepareNext();
    this.emit('update');
    return true;
  }

  setLoop(mode = LOOPS[(LOOPS.indexOf(this.loop) + 1) % LOOPS.length]) {
    this.loop = mode;
    this.#prepareNext();
    this.emit('update');
    return mode;
  }

  setVolume(percent) {
    this.volume = Math.min(100, Math.max(0, Math.round(percent)));
    this.stream?.setVolume(this.volume);
    this.emit('update');
    return this.volume;
  }

  destroy() {
    this.stop();
    this.removeAllListeners();
  }

  /** What will play when the current song ends by itself. */
  get #upNext() {
    if (!this.current) return null;
    if (this.loop === 'song') return this.current;
    return this.tracks[this.index + 1] ?? (this.loop === 'queue' ? this.tracks[0] : null);
  }

  /** Downloads the next song early so there's no gap. Waits a moment, as the queue may still be changing. */
  #prepareNext() {
    this.#cancelTimers();
    if (this.prepared && this.prepared.track !== this.#upNext) this.#dropPrepared();
    if (this.loading || !this.#upNext) return;
    // The songs after that are looked up too, so skipping a few times in a row stays quick.
    this.warmTimer = setTimeout(() => { for (const t of this.upcoming.slice(1, 3)) this.warm(t).catch(() => {}); }, 1200).unref();
    this.prepareTimer = setTimeout(() => {
      const next = this.#upNext;
      if (!next || this.loading || this.prepared?.track === next) return;
      const prepared = { track: next, promise: this.resolveAudio(next, 0) };
      prepared.promise.then(
        () => { prepared.ready = true; },
        () => { if (this.prepared === prepared) this.prepared = null; },
      );
      this.prepared = prepared;
    }, 300).unref();
  }

  #cancelTimers() {
    clearTimeout(this.prepareTimer);
    clearTimeout(this.warmTimer);
  }

  #dropPrepared() {
    this.prepared?.promise.then((source) => source.stop?.(), () => {});
    this.prepared = null;
  }

  /** The audio for a track, using the early download if there is one. */
  #fetch(track, attempt) {
    this.#cancelTimers();
    if (attempt === 0 && this.prepared?.track === track) {
      const { promise } = this.prepared;
      this.prepared = null;
      const run = this.run;
      return promise.catch((error) => {
        // A preload can fail just as we switch tracks. Retry only if still wanted.
        if (this.run !== run) throw error;
        return this.resolveAudio(track, 0);
      });
    }
    this.#dropPrepared();
    return this.resolveAudio(track, attempt);
  }

  #closeStream() {
    this.stream?.stop();
    this.stream = null;
  }

  async #start(index, { seekMs = 0, attempt = 0, retries = 0, transition = false } = {}) {
    const run = ++this.run;
    const fresh = !seekMs && !attempt && !retries;
    this.index = index;
    this.loading = true;
    if (this.stream && this.positionMs - this.stream.offsetMs > 500) this.failures = this.missing = 0; // the last song really played
    this.startedAt = fresh ? Date.now() : this.startedAt;
    if (fresh) this.paused = false;
    this.#closeStream();
    this.audio.stop(true);
    const track = this.current;
    if (fresh) {
      const at = this.requestTimes.get(track) ?? performance.now();
      this.requestTimes.delete(track);
      this.startup = { at, transition, ready: this.prepared?.track === track && this.prepared.ready };
      this.emit('track', track);
    }
    try {
      const source = await this.#fetch(track, attempt);
      if (run !== this.run) { source.stop?.(); return; } // skipped while it was loading
      if (!track.durationMs) track.durationMs = source.durationMs;
      const opened = this.openAudio(source, { seekMs, volume: this.volume, metadata: { run } });
      this.stream = { ...opened, offsetMs: seekMs, attempt: source.attempt ?? attempt, retries, source };
      this.loading = false;
      this.audio.play(opened.resource);
      if (this.paused) this.audio.pause(true);
      this.#prepareNext();
      this.emit('update');
    } catch (error) {
      if (run === this.run) this.#fail(track, error);
    }
  }

  #fail(track, error) {
    this.loading = false;
    if (error instanceof NoMatch) this.missing++;
    else { this.missing = 0; this.failures++; }
    this.emit('trackError', track, error);
    // One bad song is skipped; several in a row means something bigger is wrong.
    if (this.failures >= 4) { this.stop(); this.emit('finished'); }
    else if (this.loop === 'queue' && this.missing >= this.tracks.length) this.#finish(); // don't repeat an entirely missing list
    else this.#advance({ manual: true });
  }

  #advance({ manual = false } = {}) {
    const next = { transition: true };
    if (this.loop === 'song' && !manual) return this.#start(this.index, next);
    if (this.index + 1 < this.tracks.length) return this.#start(this.index + 1, next);
    if (this.loop === 'queue') return this.#start(0, next);
    this.#finish();
  }

  #finish() {
    this.missing = 0;
    this.run++;
    this.index = this.tracks.length;
    this.paused = false;
    this.loading = false;
    this.#cancelTimers();
    this.#closeStream();
    this.#dropPrepared();
    this.audio.stop(true);
    this.emit('update');
    this.emit('finished');
  }

  #onState(before, after) {
    if (after.status === AudioPlayerStatus.Playing && after.resource.metadata?.run === this.run && this.startup) {
      const stats = this.stats;
      stats.lastMs = performance.now() - this.startup.at;
      stats.totalMs += stats.lastMs;
      stats.starts++;
      if (this.startup.transition) {
        stats.transitions++;
        if (this.startup.ready) stats.ready++;
      }
      this.startup = null; // resuming a paused song isn't another start
      this.emit('sound', stats.lastMs);
    }
    if (after.status !== AudioPlayerStatus.Idle || before.status === AudioPlayerStatus.Idle) return;
    if (before.resource.metadata?.run !== this.run || !this.stream) return; // a song we already left

    const { source, attempt, retries } = this.stream;
    const position = this.positionMs;
    const started = position - this.stream.offsetMs > 500;
    if (!started && !this.stream.offsetMs) {
      // Never made a sound: try the next-best match once or twice before giving up.
      const reason = this.stream.problem();
      if (attempt < 2 && !this.current.playable) return void this.#start(this.index, { attempt: attempt + 1 });
      if (retries < 1) return void this.#start(this.index, { attempt, retries: retries + 1 });
      return this.#fail(this.current, new Error(reason || 'No audio came through'));
    }
    const cutShort = !source.live && source.durationMs && position < source.durationMs - 10_000;
    if (cutShort && retries < 3) {
      // The connection dropped mid-song, so pick it up where it stopped.
      return void this.#start(this.index, { seekMs: position, attempt, retries: retries + 1 });
    }
    this.#advance();
  }
}
