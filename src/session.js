import {
  entersState, joinVoiceChannel, VoiceConnectionStatus,
} from '@discordjs/voice';
import { ensureArt } from './art.js';
import { config, UserError } from './config.js';
import { Player } from './player.js';
import { find } from './sources/index.js';
import { storeFor } from './store.js';
import { shuffled, trackLabel } from './tracks.js';
import { notice, playerPanel, link } from './ui.js';
import { distance, parseCommand } from './voice/intents.js';
import { Listener } from './voice/listener.js';
import { windowAvailable } from './window-server.js';

const sessions = new Map();
const joining = new Map();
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
    this.lastVoice = {};
    this.named = new Map(); // person -> when they said just "Skipper"
    this.listener = null;
    this.connection = joinVoiceChannel({
      channelId: channel.id, guildId: this.guild.id, adapterCreator: this.guild.voiceAdapterCreator,
      selfDeaf: !this.store.settings.voice, selfMute: false,
    });
    this.connection.subscribe(this.player.audio);
    this.connection.on('error', (error) => console.error('Voice connection:', error.message));
    this.connection.on(VoiceConnectionStatus.Disconnected, () => this.#reconnectOrLeave());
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
      const reason = error instanceof UserError ? error.message : 'The audio wouldn\'t load.';
      this.say(`Couldn't play **${link(track)}**. ${reason}`);
    });
    this.player.on('finished', () => this.startIdleTimer());
  }

  get channelId() { return this.connection.joinConfig.channelId; }
  get needsName() { return !this.store.settings.nameOptional; }
  get voiceOn() { return Boolean(this.listener); }

  say(text) {
    this.textChannel?.send({ ...notice(text), allowedMentions: { parse: [] } }).catch(() => {});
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
    } else if (!this.listener) {
      const listener = new Listener({
        connection: this.connection,
        isIgnored: (id) => this.store.settings.ignored.includes(id) || this.guild.members.cache.get(id)?.user.bot === true,
        onHeard: (id, text, askAgain) => this.#onSpeech(id, text, askAgain),
      });
      this.listener = listener;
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
    if (this.connection.state.status !== VoiceConnectionStatus.Destroyed && this.connection.joinConfig.selfDeaf === on) {
      this.connection.rejoin({ ...this.connection.joinConfig, selfDeaf: !on });
    }
    this.#refreshPanel();
  }

  async #onSpeech(userId, first, askAgain) {
    const options = { needsName: this.needsName, named: Date.now() - (this.named.get(userId) ?? 0) < 6000 };
    let text = first;
    let command = first ? parseCommand(first, options) : null;
    if ((!command || command.type === 'unknown') && askAgain) {
      const second = await askAgain();
      const better = second ? parseCommand(second, options) : null;
      if (better) { command = better; text = second; }
    }
    this.named.delete(userId);
    if (!command || this.closed) return;
    // "Skipper..." and then a pause to think: the next thing they say counts too.
    if (command.type === 'name') { this.named.set(userId, Date.now()); return; }

    const member = this.guild.members.cache.get(userId) ?? await this.guild.members.fetch(userId).catch(() => null);
    this.heard = { name: member?.displayName ?? 'Someone', text, unknown: command.type === 'unknown' };
    if (command.type === 'unknown') { this.#refreshPanel(); return; }
    // Two friends saying "Skipper, next song" together should skip once.
    const now = Date.now();
    if (now - (this.lastVoice[command.type] ?? 0) < 1500) return;
    this.lastVoice[command.type] = now;

    try { await this.#runVoice(command, member); } catch (error) {
      if (!(error instanceof UserError)) console.error('Voice command:', error);
      this.say(error instanceof UserError ? error.message : 'That didn\'t work. Try again.');
    }
  }

  async #runVoice({ type, value, query }, member) {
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
      case 'play': return this.#playSpoken(query, member);
    }
  }

  async #playSpoken(query, member) {
    const named = query.match(/^(?:the |my )?playlist (.+)$/)?.[1] ?? query.match(/^(?:the |my )?(.+?) playlist$/)?.[1];
    if (named) {
      const clean = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
      const want = clean(named);
      const [best] = this.store.for(member?.id).list().map((p) => ({ p, off: distance(clean(p.name), want) })).sort((a, b) => a.off - b.off);
      if (!best || best.off > Math.max(1, want.length * 0.35)) throw new UserError(`I heard “${named}”, but you don't have a playlist like that.`);
      this.player.playList(shuffled(best.p.tracks));
      return this.say(`🔀 Shuffling a playlist for ${member.displayName}.`); // its name stays private
    }
    const { tracks: [track] } = await find(query);
    this.player.add([{ ...track, requestedBy: member?.id, requested: true }], 'now');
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
      if (this.panel && !repost) { await this.panel.edit(content); return; }
      const old = this.panel;
      this.panel = await this.textChannel.send(content);
      this.heard = null;
      await old?.delete();
    }).catch((error) => {
      if (error.code === 10008) this.panel = null; // someone deleted the message
    });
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

  #cleanUp() {
    if (this.closed) return;
    this.closed = true;
    if (sessions.get(this.guild.id) === this) sessions.delete(this.guild.id);
    clearTimeout(this.idleTimer);
    clearTimeout(this.aloneTimer);
    this.listener?.stop();
    this.listener = null;
    this.player.destroy();
    this.panelWork.then(() => this.panel?.delete()).catch(() => {});
  }
}

/** Joins the member's channel, or returns the session already there. */
export async function joinFor(member, textChannel) {
  const channel = member.voice.channel;
  if (!channel) throw new UserError('Join a voice channel first, then try again.');
  const guildId = channel.guild.id;
  await joining.get(guildId)?.catch(() => {});
  const existing = sessions.get(guildId);
  if (existing) {
    requireSameChannel(existing, member);
    existing.textChannel = textChannel ?? existing.textChannel;
    return existing;
  }
  if (!channel.joinable) throw new UserError(`I can't join ${channel}. Check that I'm allowed to connect, and that it isn't full.`);
  if (!channel.speakable) throw new UserError(`I'm not allowed to speak in ${channel}.`);

  const work = (async () => {
    const session = new Session(channel, textChannel);
    try { await entersState(session.connection, VoiceConnectionStatus.Ready, 20_000); } catch {
      session.leave();
      throw new UserError('I couldn\'t connect to the voice channel. Try again in a moment.');
    }
    sessions.set(guildId, session);
    session.checkAlone();
    session.startIdleTimer(); // in case nothing ends up playing
    if (session.store.settings.voice) {
      session.setVoice(true).then((started) => {
        if (started && session.voiceOn) session.say(voiceNotice(session.needsName));
      }).catch((error) => {
        if (!session.closed) session.say(error instanceof UserError ? error.message : "Voice commands couldn't start.");
      });
    }
    return session;
  })();
  joining.set(guildId, work);
  try { return await work; } finally { joining.delete(guildId); }
}

export function requireSameChannel(session, member) {
  if (member.voice.channelId !== session.channelId) throw new UserError(`I'm playing in <#${session.channelId}>. Join me there first.`);
}

export const voiceNotice = (needsName) => `🎙️ **Voice commands are on.** ${needsName ? 'Say “Skipper” first: “Skipper, pause”, “Skipper, next song”, “Skipper, play” and any song.' : 'Say “next song”, “pause”, “volume up” and so on.'}\nI only listen for commands. Nothing is recorded or sent anywhere. Use \`/voice ignoreme\` to opt out or \`/voice off\` to turn it off.`;
