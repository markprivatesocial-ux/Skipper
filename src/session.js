import {
  entersState, joinVoiceChannel, VoiceConnectionStatus,
} from '@discordjs/voice';
import { ensureArt } from './art.js';
import { config, UserError } from './config.js';
import { Player } from './player.js';
import { find, NoMatch } from './sources/index.js';
import { storeFor } from './store.js';
import { shuffled, trackLabel } from './tracks.js';
import { notice, playerPanel, link } from './ui.js';
import { distance, isComplete, parseCommand, spokenTitle } from './voice/intents.js';
import { Listener } from './voice/listener.js';
import { windowAvailable } from './window-server.js';

const clean = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const sessions = new Map();
export const getSession = (guildId) => sessions.get(guildId) ?? null;
export const allSessions = () => [...sessions.values()];

/** Everything about the bot being in one server's voice channel. */
class Session {
  constructor(channel, textChannel) {
    this.guild = channel.guild;
    this.textChannel = textChannel;
    this.store = storeFor(this.guild.id);
    this.player = new Player({ volume: this.store.settings.volume });
    this.panel = null;
    this.panelWork = Promise.resolve();
    this.heard = null;
    this.lastVoice = new Map();
    this.voiceStats = { unmatched: 0, accepted: 0 };
    this.named = new Map(); // person -> waiting for a command or song title
    this.listener = null;
    this.connection = joinVoiceChannel({
      channelId: channel.id, guildId: this.guild.id, adapterCreator: this.guild.voiceAdapterCreator,
      selfDeaf: !this.store.settings.voice, selfMute: false,
    });
    this.connection.subscribe(this.player.audio);
    this.connected = this.#connect();
    this.connected.catch(() => {}); // whoever asked the bot to join is told
    this.connection.on('error', (error) => console.error('Voice connection:', error.message));
    this.connection.on(VoiceConnectionStatus.Disconnected, () => this.#reconnectOrLeave());
    this.connection.on(VoiceConnectionStatus.Connecting, () => this.#watchReconnect());
    this.connection.on(VoiceConnectionStatus.Destroyed, () => this.#cleanUp());

    this.skipVotes = new Set();
    this.player.on('track', () => {
      this.skipVotes.clear();
      clearTimeout(this.idleTimer);
      this.#refreshPanel({ fresh: true });
    });
    this.player.on('update', () => this.#refreshPanel());
    this.player.on('trackError', (track, error) => {
      console.error(`Couldn't play "${trackLabel(track)}":`, error.message);
      if (error instanceof NoMatch) return this.say(error.message);
      const reason = error instanceof UserError ? error.message : 'The audio wouldn\'t load.';
      this.say(`Couldn't play **${link(track)}**. ${reason}`);
    });
    this.player.on('sound', (ms) => this.connected.then(() => {
      const waited = Math.max(ms, this.readyAt - this.player.startedAt);
      if (waited < 120_000) console.log(`Song started in ${(waited / 1000).toFixed(1)}s`);
    }, () => {}));
    this.player.on('sound', () => {
      const track = this.player.current;
      if (!track?.requestedBy) return;
      const { resource } = this.player.stream;
      // Playing can fire while still joining or paused. Wait for an actual frame.
      const check = () => {
        if (resource.playbackDuration > 0) this.store.for(track.requestedBy).record(track);
        else if (this.player.stream?.resource === resource) setTimeout(check, 250).unref();
      };
      this.connected.then(check, () => {});
    });
    this.player.on('finished', () => this.startIdleTimer());
  }

  get channelId() { return this.connection.joinConfig.channelId; }
  get needsName() { return !this.store.settings.nameOptional; }
  get voiceOn() { return Boolean(this.listener); }

  say(text) {
    this.textChannel?.send({ ...notice(text), allowedMentions: { parse: [] } }).catch(() => {});
  }

  /** Joins the call. Songs can start loading before this is done, so nobody waits for one and then the other. */
  async #connect() {
    try { await entersState(this.connection, VoiceConnectionStatus.Ready, 20_000); } catch {
      const wasClosed = this.closed;
      this.leave();
      throw new UserError(wasClosed ? 'I left before I finished joining.' : 'I couldn\'t connect to the voice channel. Try again in a moment.');
    }
    this.readyAt = Date.now();
    this.checkAlone();
    if (!this.player.current) this.startIdleTimer(); // in case nothing ends up playing
    // The speech model takes a few seconds to load, so the music doesn't wait for it.
    if (this.store.settings.voice && !this.listener) {
      this.setVoice(true).then((started) => started && this.voiceOn && this.say(voiceNotice(this.needsName)))
        .catch((error) => !this.closed && this.say(error instanceof UserError ? error.message : 'Voice commands couldn\'t start.'));
    }
  }

  leave() {
    if (this.connection.state.status !== VoiceConnectionStatus.Destroyed) this.connection.destroy();
  }

  // ---- voice commands ----

  setVoice(on) {
    if (on && this.listener) return this.voiceReady;
    const work = this.#changeVoice(on);
    if (on) this.voiceReady = work;
    return work;
  }

  async #changeVoice(on) {
    this.store.set({ voice: on });
    if (!on) {
      this.listener?.stop();
      this.listener = null;
      this.named.clear();
      this.lastVoice.clear();
      this.lastSongAt = undefined;
      this.heard = null;
      clearTimeout(this.heardTimer);
    } else if (!this.listener) {
      const listener = new Listener({
        connection: this.connection,
        isIgnored: (id) => this.store.settings.ignored.includes(id) || this.guild.members.cache.get(id)?.user.bot === true,
        onHeard: (...args) => this.#onSpeech(...args),
        onEarly: (...args) => this.#onPause(...args),
        onForget: (id) => {
          this.named.delete(id);
          if (this.heard?.id === id) { this.heard = null; this.#refreshPanel(); }
        },
      });
      this.listener = listener;
      this.#refreshPanel();
      try { await listener.start(); } catch (error) {
        if (this.listener !== listener) return false;
        listener.stop();
        this.listener = null;
        this.store.set({ voice: false });
        this.#updateVoice(false);
        throw error;
      }
      if (this.listener !== listener) return false; // turned off again while loading
    }
    this.#updateVoice(on);
    return true;
  }

  #updateVoice(on) {
    // Showing as deafened tells everyone at a glance that the bot isn't listening.
    this.#deafen(!on);
    this.#refreshPanel();
  }

  #deafen(selfDeaf) {
    if (this.connection.state.status === VoiceConnectionStatus.Destroyed || this.connection.joinConfig.selfDeaf === selfDeaf) return;
    this.connection.rejoin({ ...this.connection.joinConfig, selfDeaf });
  }

  /** Carries out a finished command at the first short pause. Returns whether it did. */
  async #onPause(userId, text, at, active) {
    const waiting = this.named.get(userId);
    const named = Boolean(waiting && at < waiting.until);
    if (named && waiting.title || !isComplete(text, { needsName: this.needsName, named, waitForTitle: !this.player.paused })) return false;
    await this.#onSpeech(userId, text, null, at, active);
    return true;
  }

  async #onSpeech(userId, first, askAgain, at, active) {
    const channelId = this.channelId;
    let waiting = this.named.get(userId);
    if (waiting && at >= waiting.until) {
      this.named.delete(userId);
      waiting = null;
    }
    const options = { needsName: this.needsName, named: Boolean(waiting), waitForTitle: !this.player.paused };
    const read = (text) => {
      if (!waiting?.title) return parseCommand(text, options);
      const query = spokenTitle(text);
      return parseCommand(text, { waitForTitle: options.waitForTitle }) ?? (query ? { type: 'play', query } : null);
    };
    let text = first;
    let command = read(first);
    if ((!command || command.type === 'unknown') && askAgain) {
      const second = await askAgain() ?? '';
      const better = read(second);
      if (better) { command = better; text = second; }
    }
    if (this.closed || !active() || this.channelId !== channelId) return;
    if (!command && waiting && first.trim()) command = { type: 'unknown' };
    if (!command) {
      if (first.trim()) this.voiceStats.unmatched++;
      return;
    }
    if (command.type === 'name' || command.type === 'awaitTitle') {
      const title = command.type === 'awaitTitle';
      this.named.set(userId, { title, until: at + (title ? 5000 : 6000) });
      return;
    }
    if (command.type !== 'unknown') this.named.delete(userId);

    const member = this.guild.members.cache.get(userId) ?? await this.guild.members.fetch(userId).catch(() => null);
    if (!member || member.user.bot) return;
    const valid = () => active() && !this.closed && member.voice.channelId === channelId && this.channelId === channelId;
    if (!valid()) return;
    if (command.type === 'unknown') {
      this.voiceStats.unmatched++;
      return this.#misheard(member, text);
    }
    if (this.heard) { this.heard = null; this.#refreshPanel(); }

    // Simultaneous skips count once. Song titles, volume values and playlist owners matter.
    const { type, value, query } = command;
    const owner = /\bplay ?list\b/.test(query) ? userId : '';
    const key = JSON.stringify([type, value, query, owner]);
    if (Math.abs(at - this.lastVoice.get(key)) < 1500) return;
    this.lastVoice.set(key, at);
    if (query) setTimeout(() => {
      if (this.lastVoice.get(key) === at) this.lastVoice.delete(key);
    }, 1500).unref();
    this.voiceStats.accepted++;
    console.log(`Voice command: ${type}`); // never the words

    // A slow song search must not hold up the next command from this speaker.
    this.#runVoice(command, member, valid, at).catch((error) => {
      if (!valid()) return;
      if (type === 'play') return this.say(owner ? "I couldn't play that playlist." : "I couldn't play that song.");
      this.say(error instanceof UserError ? error.message : 'That didn\'t work. Try again.');
    });
  }

  #misheard(member, text) {
    // Never echo a playlist request or the speaker's saved list names on the shared panel.
    const words = clean(text);
    const privateList = words.includes('playlist') || this.store.for(member.id).list().some((p) => words.includes(clean(p.name)));
    this.heard = { id: member.id, name: member.displayName, text: privateList ? '' : text.slice(0, 80) };
    this.#refreshPanel();
    clearTimeout(this.heardTimer);
    this.heardTimer = setTimeout(() => {
      if (this.heard) { this.heard = null; this.#refreshPanel(); }
    }, 10000).unref();
  }

  async #runVoice({ type, value, query }, member, valid, at) {
    const { player } = this;
    switch (type) {
      case 'skip': return player.skip();
      case 'previous': return player.previous();
      case 'pause': return player.pause();
      case 'resume': return player.resume();
      case 'restart': return player.jumpTo(player.index);
      case 'mute': return this.mute();
      case 'unmute': return this.unmute();
      case 'volumeUp': return this.setVolume(player.volume + 15);
      case 'volumeDown': return this.setVolume(player.volume - 15);
      case 'volume': return this.setVolume(value);
      case 'shuffle': return player.shuffle();
      case 'loopSong': return player.setLoop('song');
      case 'loopQueue': return player.setLoop('queue');
      case 'loopOff': return player.setLoop('off');
      case 'clear': return player.clearUpcoming();
      case 'nowPlaying': return this.#refreshPanel({ fresh: true });
      case 'leave': this.say('👋 See you next time.'); return this.leave();
      case 'play': return this.#playSpoken(query, member, valid, at);
    }
  }

  async #playSpoken(query, member, valid, at) {
    const named = query.match(/^(?:the |my )?play ?list (.+)$/)?.[1] ?? query.match(/^(?:the |my )?(.+?) play ?list$/)?.[1];
    if (named) {
      const mine = this.store.for(member?.id).list();
      if (['my', 'the', 'a'].includes(named)) {
        if (mine.length !== 1) throw new UserError(mine.length ? 'You have a few playlists. Say “Skipper, play playlist” and its name.' : 'You don\'t have any playlists here yet.');
        this.player.playList(shuffled(mine[0].tracks), member.id);
        return this.say(`🔀 Shuffling a playlist for ${member.displayName}.`);
      }
      const want = clean(named);
      const [best] = mine.map((p) => ({ p, off: distance(clean(p.name), want) })).sort((a, b) => a.off - b.off);
      if (!best || best.off > Math.max(1, want.length * 0.35)) throw new UserError("I couldn't find that playlist.");
      this.player.playList(shuffled(best.p.tracks), member.id);
      return this.say(`🔀 Shuffling a playlist for ${member.displayName}.`); // its name stays private
    }
    if (/\bplay ?list\b/.test(query)) throw new UserError("I couldn't find that playlist.");
    const { tracks: [track] } = await find(query);
    if (!valid()) return;
    const where = Math.abs(at - this.lastSongAt) < 1500 ? 'soon' : 'now';
    this.lastSongAt = at;
    this.player.add([{ ...track, requestedBy: member.id, requested: true }], where);
  }

  mute() {
    if (this.player.volume === 0) return;
    this.volumeBeforeMute = this.player.volume;
    this.player.setVolume(0); // not saved, so the bot never starts out silent
  }

  unmute() {
    if (this.player.volume === 0) this.setVolume(this.volumeBeforeMute || 50);
  }

  setVolume(percent) {
    const volume = this.player.setVolume(percent);
    this.store.set({ volume });
    return volume;
  }

  // ---- the "now playing" message ----

  panelContent() {
    return playerPanel(this.player, { voiceOn: this.voiceOn, voiceStarting: this.listener?.running === false, needsName: this.needsName, heard: this.heard, hasWindow: windowAvailable() });
  }

  /** Edits the panel in place, or reposts it at the bottom of the chat for a new song. */
  #refreshPanel({ fresh = false } = {}) {
    this.panelFresh ||= fresh;
    if (this.panelQueued || this.closed) return;
    this.panelQueued = true;
    this.panelWork = this.panelWork.then(async () => {
      await new Promise((r) => { setTimeout(r, 250); }); // group quick changes together
      this.panelQueued = false;
      const repost = this.panelFresh;
      this.panelFresh = false;
      if (this.closed || !this.textChannel) return;
      // Only the current cover is visible. Never hold the controls up for artwork.
      const track = this.player.current;
      if (track && track.image === undefined && this.loadingArt !== track) {
        this.loadingArt = track;
        ensureArt([track], Infinity).then(() => {
          if (this.loadingArt !== track) return;
          this.loadingArt = null;
          if (track === this.player.current && track.image) this.#refreshPanel();
        }).catch(() => { if (this.loadingArt === track) this.loadingArt = null; });
      }
      const { tracks, index } = this.player;
      ensureArt(tracks.slice(index + 1, index + 3), Infinity).catch(() => {});
      const content = this.panelContent();
      if (this.panel && !repost) {
        try { await this.panel.edit(content); return; } catch (error) {
          if (error.code !== 10008) throw error; // 10008: someone deleted the message, so post a new one
        }
      }
      const old = this.panel;
      this.panel = await this.textChannel.send(content);
      await old?.delete().catch(() => {}); // it may already be gone
      if (this.closed) await this.panel.delete(); // the bot left while this was being sent
    }).catch(() => {});
  }

  // ---- coming and going ----

  startIdleTimer() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => { if (!this.player.current) this.leave(); }, config.leaveWhenIdleMs);
  }

  voteSkip(userId) {
    if (!this.player.current) return 'Nothing is playing.';
    const people = this.guild.channels.cache.get(this.channelId)?.members.filter((m) => !m.user.bot);
    if (!people?.has(userId)) throw new UserError('Join my voice channel to vote.');
    const needed = Math.floor(people.size / 2) + 1;
    const duplicate = this.skipVotes.has(userId);
    this.skipVotes.add(userId);
    const count = this.skipVotes.size;
    if (count >= needed) {
      this.skipVotes.clear();
      this.player.skip();
      return `⏭️ Skipped with ${count} of ${people.size} votes.`;
    }
    return `${duplicate ? 'Already voted.' : 'Vote recorded.'} ${count}/${needed} votes needed to skip. Use \`/voteskip\` to vote.`;
  }

  /** Called whenever people join, leave or move. */
  checkAlone() {
    const members = this.guild.channels.cache.get(this.channelId)?.members;
    if (this.listener) for (const id of this.listener.speakers.keys()) {
      if (!members?.has(id)) this.listener.forget(id);
    }
    for (const id of this.skipVotes) if (!members?.has(id)) this.skipVotes.delete(id);
    const people = members?.filter((m) => !m.user.bot).size ?? 0;
    clearTimeout(this.aloneTimer);
    if (people === 0) this.aloneTimer = setTimeout(() => this.leave(), config.leaveWhenAloneMs);
  }

  async #reconnectOrLeave() {
    try {
      // Being moved to another channel also looks like a disconnect for a moment.
      await Promise.race([
        entersState(this.connection, VoiceConnectionStatus.Signalling, 5_000),
        entersState(this.connection, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch { this.leave(); }
  }

  /** Discord sometimes moves a call to another server. If that gets stuck, leave instead of sitting there silent. */
  async #watchReconnect() {
    if (!this.readyAt || this.watching) return;
    this.watching = true;
    try { await entersState(this.connection, VoiceConnectionStatus.Ready, 20_000); } catch {
      if (!this.closed) { this.say('I lost the connection to the voice channel. Play something to bring me back.'); this.leave(); }
    } finally { this.watching = false; }
  }

  #cleanUp() {
    if (this.closed) return;
    this.closed = true;
    if (sessions.get(this.guild.id) === this) sessions.delete(this.guild.id);
    clearTimeout(this.idleTimer);
    clearTimeout(this.aloneTimer);
    this.listener?.stop();
    this.listener = null;
    clearTimeout(this.heardTimer);
    this.heard = null;
    this.player.destroy();
    this.cleaned = this.panelWork.then(() => this.panel?.delete()).catch(() => {});
  }
}

/**
 * Joins the member's channel, or returns the session already there. Comes back before the call is
 * connected so a song can load meanwhile; `await session.connected` before saying it worked.
 */
export function joinFor(member, textChannel) {
  const channel = member.voice.channel;
  if (!channel) throw new UserError('Join a voice channel first, then try again.');
  const guildId = channel.guild.id;
  const existing = sessions.get(guildId);
  if (existing) {
    requireSameChannel(existing, member);
    existing.textChannel = textChannel ?? existing.textChannel;
    return existing;
  }
  if (!channel.joinable) throw new UserError(`I can't join ${channel}. Check that I'm allowed to connect, and that it isn't full.`);
  if (!channel.speakable) throw new UserError(`I'm not allowed to speak in ${channel}.`);

  const session = new Session(channel, textChannel);
  sessions.set(guildId, session);
  return session;
}

export function requireSameChannel(session, member) {
  if (member.voice.channelId !== session.channelId) throw new UserError(`I'm playing in <#${session.channelId}>. Join me there first.`);
}

export const voiceNotice = (needsName) => `🎙️ **Voice commands are on.** ${needsName ? 'Say “Skipper” with a command like “Skipper, pause”, “Skipper, next song”, “Skipper, play” and any song.' : 'Say “next song”, “pause”, “volume up” and so on.'}\nAudio stays on this computer. If I miss a command, the player may briefly show the words I heard. Use \`/voice ignoreme\` to opt out or \`/voice off\` to turn it off.`;
