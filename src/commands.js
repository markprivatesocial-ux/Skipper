import { escapeMarkdown, InteractionContextType, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { UserError } from './config.js';
import { getSession, joinFor, requireSameChannel, voiceNotice } from './session.js';
import { find, loadLink, parseLink, search, warm } from './sources/index.js';
import { storeFor } from './store.js';
import { shuffled, trackLabel } from './tracks.js';
import { parseList } from './import-list.js';
import { coverage, readWhole, syncPlaylist, syncReply } from './sync.js';
import { startTailscale, tailscaleOn } from './tailscale.js';
import { changeSetting, settingsFor } from './people.js';
import { pageQuestion, popup, readPopupId, searchQuestion, songQuestion } from './popup.js';
import { openAt, opensByItself } from './window-server.js';
import { button, HELP, link, notice, queueView, row, SOURCE_NAMES } from './ui.js';

const slash = (name, description) => new SlashCommandBuilder().setName(name).setDescription(description).setContexts(InteractionContextType.Guild);
const nameOption = (required) => (o) => o.setName('name').setDescription('Which playlist').setRequired(required).setAutocomplete(true);

export const definitions = [
  slash('play', 'Play any song. Type its name and artist, no playlist needed')
    .addStringOption((o) => o.setName('song').setDescription('Song and artist, or a link').setRequired(true).setMaxLength(500).setAutocomplete(true))
    .addStringOption((o) => o.setName('when').setDescription('When to play it (default: up next, before the playlist)')
      .addChoices({ name: 'Up next, before the playlist', value: 'soon' }, { name: 'Right now', value: 'now' }, { name: 'After everything else', value: 'end' })),
  slash('playlist', 'Save, browse and play your own private playlists')
    .addSubcommand((s) => s.setName('add').setDescription('Save a playlist or album from a link')
      .addStringOption((o) => o.setName('link').setDescription('Spotify, Apple Music, YouTube, SoundCloud or Deezer link').setRequired(true).setMaxLength(500))
      .addStringOption((o) => o.setName('name').setDescription('What to call it here').setMaxLength(80)))
    .addSubcommand((s) => s.setName('import').setDescription('Save a playlist from a file. Any number of songs')
      .addAttachmentOption((o) => o.setName('file').setDescription('A CSV or text file, one song per line').setRequired(true))
      .addStringOption((o) => o.setName('name').setDescription('What to call it here').setMaxLength(80)))
    .addSubcommand((s) => s.setName('browse').setDescription('Open the playlist pop-up with album covers').addStringOption(nameOption(false)))
    .addSubcommand((s) => s.setName('play').setDescription('Play a whole playlist').addStringOption(nameOption(true))
      .addBooleanOption((o) => o.setName('shuffle').setDescription('Mix up the order')))
    .addSubcommand((s) => s.setName('addsong').setDescription('Add a song to a playlist, or start a new one')
      .addStringOption(nameOption(true))
      .addStringOption((o) => o.setName('song').setDescription('A song name or link (default: what\'s playing now)').setMaxLength(500)))
    .addSubcommand((s) => s.setName('sync').setDescription('Add new songs by itself from a shared Apple Music playlist')
      .addStringOption(nameOption(true))
      .addStringOption((o) => o.setName('link').setDescription('The Apple Music playlist\'s share link').setRequired(true).setMaxLength(500)))
    .addSubcommand((s) => s.setName('refresh').setDescription('Load the latest songs from the original link').addStringOption(nameOption(true)))
    .addSubcommand((s) => s.setName('delete').setDescription('Remove a saved playlist').addStringOption(nameOption(true))),
  slash('voice', 'Control the music by talking')
    .addSubcommand((s) => s.setName('on').setDescription('Listen for commands like "Skipper, pause"'))
    .addSubcommand((s) => s.setName('off').setDescription('Stop listening'))
    .addSubcommand((s) => s.setName('name').setDescription('Choose whether commands must start with "Skipper"')
      .addBooleanOption((o) => o.setName('required').setDescription('Only react after "Skipper" (recommended)').setRequired(true)))
    .addSubcommand((s) => s.setName('ignoreme').setDescription('Make the bot ignore your voice, or undo that')),
  slash('nowplaying', 'Show the player'),
  slash('queue', 'See what\'s coming up'),
  slash('voteskip', 'Vote to skip the song with a majority of people in voice'),
  slash('skip', 'Go to the next song'),
  slash('previous', 'Go back a song'),
  slash('pause', 'Pause the music'),
  slash('resume', 'Carry on playing'),
  slash('stop', 'Stop, empty the queue and leave the channel'),
  slash('shuffle', 'Mix up the queue'),
  slash('loop', 'Repeat the song or the queue')
    .addStringOption((o) => o.setName('mode').setDescription('What to repeat').setRequired(true)
      .addChoices({ name: 'Off', value: 'off' }, { name: 'This song', value: 'song' }, { name: 'The whole queue', value: 'queue' })),
  slash('volume', 'Set the volume')
    .addIntegerOption((o) => o.setName('percent').setDescription('0 to 100').setRequired(true).setMinValue(0).setMaxValue(100)),
  slash('stats', 'Show playback timing for this voice session'),
  slash('help', 'What Skipper can do'),
].map((c) => c.toJSON());

const count = (n) => `${n} song${n === 1 ? '' : 's'}`;
const say = (interaction, content) => interaction.editReply({ allowedMentions: { parse: [] }, ...(typeof content === 'string' ? notice(content) : content) });

/** The current session, after checking the person is in the same channel. */
function control(interaction) {
  const session = getSession(interaction.guildId);
  if (!session) throw new UserError('I\'m not playing anything. Start with `/play`.');
  requireSameChannel(session, interaction.member);
  return session;
}

/** The playlists of whoever is using the command. Nobody can reach anyone else's. */
const shelfOf = (interaction) => storeFor(interaction.guildId).for(interaction.user.id);

function findPlaylist(interaction, value = interaction.options.getString('name')) {
  const playlist = shelfOf(interaction).get(value);
  if (!playlist) throw new UserError(`You don't have a playlist called “${value}”. See yours with \`/playlist browse\`.`);
  return playlist;
}

const bare = ({ requestedBy, requested, ...t }) => t;
const saved = (playlist, extra = '') => ({
  ...notice(`Saved **${escapeMarkdown(playlist.name)}** with ${count(playlist.tracks.length)}.${extra}`),
  components: [row(button(`o|${playlist.id}`, '🎶', 'Browse it'))],
});

/** The playlist pop-up as this person likes it. */
const draw = (interaction, state, more = {}) => popup({
  store: shelfOf(interaction), userId: interaction.user.id, state, playing: getSession(interaction.guildId)?.player.current, ...more,
});

const tag = (tracks, interaction) => tracks.map((t) => ({ ...t, requestedBy: interaction.user.id }));

const playlistCommands = {
  async add(interaction) {
    const url = parseLink(interaction.options.getString('link'));
    if (!url) throw new UserError('That isn\'t a link. Copy the playlist\'s share link and paste it here.');
    const loaded = await loadLink(url);
    if (loaded.single) throw new UserError('That\'s a single song. Use `/play` for it, or `/playlist addsong` to save it to a playlist.');
    const playlist = shelfOf(interaction).add({
      ...loaded, name: interaction.options.getString('name') ?? loaded.name,
    });
    const missing = loaded.capped ? `\n${readWhole(shelfOf(interaction), playlist)}` : loaded.partial ? `\n${coverage(loaded)} To load a full export, use \`/playlist import\`.` : '';
    await say(interaction, saved(playlist, missing));
  },
  async import(interaction) {
    const file = interaction.options.getAttachment('file');
    if (file.size > 20_000_000) throw new UserError('That file is too big. A list of songs should be under 20 MB.');
    const response = await fetch(file.url, { signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (!response?.ok) throw new UserError('I couldn\'t download that file from Discord. Try again.');
    const tracks = parseList(Buffer.from(await response.arrayBuffer()));
    if (!tracks.length) throw new UserError('I couldn\'t find any songs in that file.');
    const name = interaction.options.getString('name') ?? file.name.replace(/\.[^.]+$/, '').replace(/_/g, ' ');
    const playlist = shelfOf(interaction).add({ name, tracks, source: 'custom' });
    await say(interaction, saved(playlist));
  },
  async browse(interaction) {
    const name = interaction.options.getString('name');
    const id = name ? findPlaylist(interaction).id : 'all';
    await interaction.editReply(await draw(interaction, { id, page: 0, search: '' }));
  },
  async play(interaction) {
    const playlist = findPlaylist(interaction);
    const mix = interaction.options.getBoolean('shuffle') ?? false;
    await say(interaction, await playAll(interaction, playlist, mix));
  },
  async addsong(interaction) {
    const store = shelfOf(interaction);
    const name = interaction.options.getString('name');
    const query = interaction.options.getString('song');
    const playing = getSession(interaction.guildId)?.player.current;
    if (!query && !playing) throw new UserError('Nothing is playing, so tell me which song to add.');
    const tracks = query ? (await find(query)).tracks : [playing];
    const clean = tracks.map((t) => ({ ...bare(t), byHand: true }));
    let playlist = store.get(name);
    if (playlist) {
      playlist.tracks.push(...clean);
      playlist.version = (playlist.version ?? 0) + 1;
      store.save();
    } else playlist = store.add({ name, tracks: clean, source: 'custom' });
    await say(interaction, `Added ${clean.length === 1 ? `**${link(clean[0])}**` : count(clean.length)} to **${playlist.name}**.`);
  },
  async sync(interaction) {
    const playlist = findPlaylist(interaction);
    const result = await syncPlaylist(shelfOf(interaction), playlist, loadLink, { link: interaction.options.getString('link') });
    await say(interaction, `**${escapeMarkdown(playlist.name)}** now updates by itself. ${syncReply(shelfOf(interaction), playlist, result)} I'll check every 5 minutes while I'm on.`);
  },
  async refresh(interaction) {
    const playlist = findPlaylist(interaction);
    const result = await syncPlaylist(shelfOf(interaction), playlist);
    await say(interaction, `**${escapeMarkdown(playlist.name)}** · ${syncReply(shelfOf(interaction), playlist, result)} It has ${count(playlist.tracks.length)} now.`);
  },
  async delete(interaction) {
    const playlist = findPlaylist(interaction);
    shelfOf(interaction).remove(playlist.id);
    await say(interaction, `Deleted **${playlist.name}**.`);
  },
};

async function playAll(interaction, playlist, mix) {
  if (!playlist.tracks.length) throw new UserError('That playlist is empty.');
  const session = joinFor(interaction.member, interaction.channel);
  session.player.playList(tag(mix ? shuffled(playlist.tracks) : playlist.tracks, interaction));
  await session.connected;
  return `${mix ? '🔀 Shuffling' : '▶️ Playing'} **${escapeMarkdown(playlist.name)}** (${count(playlist.tracks.length)}).`;
}

const voiceCommands = {
  async on(interaction) {
    const session = joinFor(interaction.member, interaction.channel);
    await session.connected;
    if (!await session.setVoice(true)) return say(interaction, 'Voice startup cancelled.');
    await say(interaction, voiceNotice(session.needsName));
  },
  async off(interaction) {
    const session = getSession(interaction.guildId);
    if (session) { requireSameChannel(session, interaction.member); await session.setVoice(false); } else storeFor(interaction.guildId).set({ voice: false });
    await say(interaction, 'Voice commands are off. I\'m not listening.');
  },
  async name(interaction) {
    const required = interaction.options.getBoolean('required');
    storeFor(interaction.guildId).set({ nameOptional: !required });
    await say(interaction, required
      ? 'I\'ll only react when you say “Skipper” first, like “Skipper, pause”.'
      : 'You can say commands on their own, like “pause”. Asking for a song still needs “Skipper, play …”.');
  },
  async ignoreme(interaction) {
    const store = storeFor(interaction.guildId);
    const { id } = interaction.user;
    const ignored = store.settings.ignored.includes(id);
    store.set({ ignored: ignored ? store.settings.ignored.filter((x) => x !== id) : [...store.settings.ignored, id] });
    if (!ignored) getSession(interaction.guildId)?.listener?.forget(id);
    await say(interaction, ignored ? 'I\'ll listen for your commands again.' : 'I\'ll ignore your voice from now on. Run this again to undo it.');
  },
};

async function playSong(interaction, song, when = 'soon') {
  const requestedAt = performance.now();
  if (!interaction.member.voice.channel) throw new UserError('Join a voice channel first, then try again.');
  const session = joinFor(interaction.member, interaction.channel); // joins while the song is being found
  const found = await find(song);
  if (session.closed) await session.connected.then(() => { throw new UserError('I was asked to leave before that song was ready.'); });
  // Only single songs count as requests. A whole playlist would make everyone else's songs wait behind it.
  const single = found.tracks.length === 1;
  const idle = !session.player.current;
  const { upcoming } = session.player;
  const firstOther = upcoming.findIndex((t) => !t.requested);
  const ahead = firstOther < 0 ? upcoming.length : firstOther;
  session.player.add(tag(found.tracks, interaction).map((t) => (single ? { ...t, requested: true } : t)), when, requestedAt);
  await session.connected;
  const what = found.tracks.length === 1 ? `**${link(found.tracks[0])}**` : `**${escapeMarkdown(found.name ?? 'that list')}** (${count(found.tracks.length)})`;
  return idle || when === 'now' ? `▶️ Playing ${what}.` : when === 'end' ? `Added ${what} to the end of the queue.`
    : ahead > 0 ? `${what} is coming up after ${ahead} other request${ahead === 1 ? '' : 's'}.` : `${what} plays next.`;
}

const commands = {
  play: (interaction) => playSong(interaction, interaction.options.getString('song'), interaction.options.getString('when') ?? undefined),
  playlist: (interaction) => playlistCommands[interaction.options.getSubcommand()](interaction),
  voice: (interaction) => voiceCommands[interaction.options.getSubcommand()](interaction),
  async nowplaying(interaction) {
    const session = getSession(interaction.guildId);
    if (!session) throw new UserError('I\'m not playing anything. Start with `/play`.');
    await say(interaction, session.panelContent());
  },
  async queue(interaction) {
    const session = getSession(interaction.guildId);
    if (!session) throw new UserError('The queue is empty.');
    await say(interaction, queueView(session.player));
  },
  async stats(i) {
    const { starts, transitions, ready, lastMs, totalMs } = control(i).player.stats;
    if (!starts) return say(i, 'No songs have started yet.');
    return say(i, [
      '**Playback this session**',
      `Time to local playback • Last ${Math.round(lastMs)} ms • Average ${Math.round(totalMs / starts)} ms`,
      'Timing starts at /play (including search and queue wait) or when another track is selected.',
      transitions ? `Next source ready • ${ready} of ${transitions} transitions` : 'No next-song transitions yet.',
    ].join('\n'));
  },
  skip: async (i) => say(i, control(i).player.skip() ? '⏭️ Skipped.' : 'Nothing is playing.'),
  voteskip: async (i) => say(i, control(i).voteSkip(i.user.id)),
  previous: async (i) => say(i, control(i).player.previous() ? '⏮️ Going back.' : 'There\'s nothing to go back to.'),
  pause: async (i) => say(i, control(i).player.pause() ? '⏸️ Paused.' : 'Nothing is playing right now.'),
  resume: async (i) => say(i, control(i).player.resume() ? '▶️ Resumed.' : 'Nothing is paused.'),
  async stop(interaction) { control(interaction).leave(); await say(interaction, '⏹️ Stopped.'); },
  shuffle: async (i) => say(i, control(i).player.shuffle() ? '🔀 Shuffled the queue.' : 'There aren\'t enough songs to shuffle.'),
  async loop(interaction) {
    const mode = control(interaction).player.setLoop(interaction.options.getString('mode'));
    await say(interaction, { off: 'Looping is off.', song: '🔂 Looping this song.', queue: '🔁 Looping the queue.' }[mode]);
  },
  volume: async (i) => say(i, `Volume is ${control(i).setVolume(i.options.getInteger('percent'))}%.`),
  help: async (i) => say(i, HELP),
};

// The work starts first. Wait for Discord before sending either a result or an error.
async function afterAck(work, acknowledgement) {
  const [result, ack] = await Promise.allSettled([work, acknowledgement]);
  if (ack.status === 'rejected') throw ack.reason;
  if (result.status === 'rejected') throw result.reason;
  return result.value;
}

async function onButton(interaction) {
  const [area, op, arg] = interaction.customId.split('|');
  if (area === 'w') {
    if (await tailscaleOn() === false) { startTailscale().catch(() => {}); throw new UserError(WINDOW_WAKING); }
    return interaction.launchActivity();
  }

  if (area === 'p') {
    if (op === 'song') return interaction.showModal(songQuestion());
    if (op === 'queue') {
      const session = getSession(interaction.guildId);
      const view = session ? queueView(session.player) : notice('The queue is empty.');
      return interaction.reply({ ...view, flags: MessageFlags.Ephemeral });
    }
    return afterAck(press(), interaction.deferUpdate()); // the panel redraws itself
  }

  async function press() {
    const session = control(interaction);
    const { player } = session;
    const actions = {
      previous: () => player.previous(), skip: () => player.skip(), shuffle: () => player.shuffle(), loop: () => player.setLoop(),
      toggle: () => (player.paused ? player.resume() : player.pause()),
      quieter: () => session.setVolume(player.volume - 10), louder: () => session.setVolume(player.volume + 10),
      voice: async () => {
        const on = !session.voiceOn;
        if (!await session.setVoice(on)) return;
        if (on) session.say(voiceNotice(session.needsName));
      },
      stop: () => session.leave(),
    };
    await actions[op]?.();
  }

  if (area === 'q') {
    const page = Number(arg);
    await interaction.deferUpdate();
    if (op === 'prev' || op === 'next') {
      const session = getSession(interaction.guildId);
      return interaction.editReply(session ? queueView(session.player, page + (op === 'next' ? 1 : -1)) : { ...notice('The queue is empty.'), components: [] });
    }
    const { player } = control(interaction);
    if (op === 'clear') player.clearUpcoming();
    if (op === 'jump') player.jumpTo(Number(interaction.values[0]));
    return interaction.editReply(queueView(player));
  }

  if (area === 'o') { // the "Browse it" button under a newly saved playlist
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (!shelfOf(interaction).get(op)) throw new UserError('That playlist was deleted.');
    return interaction.editReply(await draw(interaction, { id: op, page: 0, search: '' }));
  }
  if (area === 'm') return onPopup(interaction);
  throw new UserError('That message is from an older version. Open your playlists again with `/playlist browse`.');
}

async function onPopup(interaction) {
  const { what, state } = readPopupId(interaction.customId);
  const store = shelfOf(interaction);
  if (what === 'find') return interaction.showModal(searchQuestion(state));
  if (what === 'goto') return interaction.showModal(pageQuestion(state));

  await interaction.deferUpdate();
  if (what === 'close') return interaction.deleteReply();
  const playlist = state.id === 'all' ? null : store.get(state.id);
  if (state.id !== 'all' && !playlist) return interaction.editReply(await draw(interaction, { id: 'all', page: 0, search: '' }, { status: 'That playlist was deleted.' }));
  const show = async (changes = {}, more = {}) => interaction.editReply(await draw(interaction, { ...state, ...changes }, more));

  if (what.startsWith('set-')) {
    changeSetting(interaction.user.id, what.slice(4), interaction.values[0]);
    return show({}, { settings: true });
  }
  if (what.startsWith('open')) {
    const chosen = store.list()[Number(what.slice(4))];
    return show(chosen ? { id: chosen.id, page: 0, search: '' } : {});
  }
  if (what.startsWith('pick')) {
    const track = playlist.tracks[Number(what.slice(4))];
    if (!track) return show({}, { status: 'That playlist has changed. Pick again.' });
    const session = joinFor(interaction.member, interaction.channel);
    const where = session.player.current ? settingsFor(interaction.user.id).press : 'now';
    session.player.add(tag([track], interaction).map((t) => ({ ...t, requested: true })), where === 'end' ? 'soon' : where);
    await session.connected;
    const done = { now: `▶️ Playing **${link(track)}**.`, next: `**${link(track)}** plays next.`, end: `**${link(track)}** plays after the other requests.` };
    return show({}, { status: done[where] });
  }
  switch (what) {
    case 'prev': return show({ page: state.page - 1 });
    case 'next': return show({ page: state.page + 1 });
    case 'clear': return show({ page: 0, search: '' });
    case 'settings': return show({}, { settings: true });
    case 'library': return show({ id: 'all', page: 0, search: '' });
    case 'all': case 'mix': return show({}, { status: await playAll(interaction, playlist, what === 'mix') });
    default: return show();
  }
}

async function onModal(interaction) {
  const { what, state } = readPopupId(interaction.customId);
  const answer = interaction.fields.getTextInputValue('text').trim();
  if (what === 'song') {
    if (!answer) throw new UserError('Type a song name first.');
    return say(interaction, await afterAck(playSong(interaction, answer), interaction.deferReply({ flags: MessageFlags.Ephemeral })));
  }
  await interaction.deferUpdate();
  if (state.id !== 'all' && !shelfOf(interaction).get(state.id)) throw new UserError('That playlist was deleted.');
  if (what === 'search') Object.assign(state, { search: answer, page: 0 });
  if (what === 'page') state.page = (Number.parseInt(answer, 10) || 1) - 1;
  await interaction.editReply(await draw(interaction, state));
}

// Superseded questions still need a timely response, even during a slow search.
const typing = new Map();
async function suggestSongs(interaction) {
  const key = `${interaction.guildId}/${interaction.user.id}`;
  typing.get(key)?.();
  const words = interaction.options.getFocused().trim();
  if (!words || parseLink(words) || /^<?(?:https?:|spotify:)/i.test(words)) return interaction.respond([]);
  const choices = await new Promise((resolve) => {
    const finish = (results = []) => {
      if (typing.get(key) !== finish) return;
      typing.delete(key);
      clearTimeout(timer);
      clearTimeout(deadline);
      resolve(results);
    };
    typing.set(key, finish);
    const deadline = setTimeout(finish, 2400);
    const timer = setTimeout(async () => {
      try {
        const results = await search(words, undefined, 5, 1);
        if (typing.get(key) !== finish) return;
        const songs = results.filter((t) => t.url && t.url.length <= 100).slice(0, 5);
        if (songs.length) warm(songs[0]).catch(() => {});
        finish(songs.map((t) => ({ name: trackLabel(t).slice(0, 100), value: t.url })));
      } catch { finish(); }
    }, 300);
  });
  await interaction.respond(choices);
}

const WINDOW_WAKING = 'Tailscale was off, so the window can\'t open yet. I\'m starting it now. Try again in about 15 seconds.';
const PRIVATE = new Set(['stats', 'nowplaying', 'queue', 'help', 'playlist']); // only the person who typed it sees the reply

/** /playlist browse opens the real window where that's set up. Everyone else gets the message version. */
async function openedWindow(interaction) {
  if (interaction.commandName !== 'playlist' || interaction.options.getSubcommand() !== 'browse' || !opensByItself(interaction.user.id)) return false;
  const name = interaction.options.getString('name');
  const playlist = name && shelfOf(interaction).get(name);
  if (name && !playlist) return false; // the normal reply explains what's wrong
  if (await tailscaleOn() === false) { startTailscale().catch(() => {}); return false; } // it would open blank
  if (playlist) openAt(interaction.user.id, playlist.id);
  try { await interaction.launchActivity(); return true; } catch (error) {
    console.error('Couldn\'t open the Skipper window:', error.message);
    return false;
  }
}

export async function handleInteraction(interaction) {
  try {
    if (!interaction.inCachedGuild()) return;
    if (interaction.isAutocomplete()) {
      if (interaction.commandName === 'play') return await suggestSongs(interaction);
      const typed = interaction.options.getFocused().toLowerCase();
      const matches = shelfOf(interaction).list().filter((p) => p.name.toLowerCase().includes(typed)).slice(0, 25);
      await interaction.respond(matches.map((p) => ({ name: `${p.name} (${count(p.tracks.length)})`.slice(0, 100), value: p.name })));
    } else if (interaction.isChatInputCommand()) {
      if (interaction.commandName === 'play') {
        typing.get(`${interaction.guildId}/${interaction.user.id}`)?.();
        const reply = await afterAck(commands.play(interaction), interaction.deferReply({}));
        return await say(interaction, reply);
      }
      if (await openedWindow(interaction)) return;
      const quiet = PRIVATE.has(interaction.commandName);
      await interaction.deferReply(quiet ? { flags: MessageFlags.Ephemeral } : {});
      await commands[interaction.commandName]?.(interaction);
    } else if (interaction.isButton() || interaction.isStringSelectMenu()) await onButton(interaction);
    else if (interaction.isModalSubmit()) await onModal(interaction);
  } catch (error) {
    const known = error instanceof UserError;
    if (!known) console.error('Something went wrong:', error);
    if (interaction.isAutocomplete()) return;
    const message = { ...notice(known ? error.message : 'Something went wrong on my side. Try again, and check the bot\'s window if it keeps happening.'), allowedMentions: { parse: [] } };
    const slashReply = interaction.isChatInputCommand() && interaction.deferred && !interaction.replied;
    await (slashReply ? interaction.editReply(message)
      : interaction.replied || interaction.deferred ? interaction.followUp({ ...message, flags: MessageFlags.Ephemeral })
        : interaction.reply({ ...message, flags: MessageFlags.Ephemeral })).catch(() => {});
  }
}
