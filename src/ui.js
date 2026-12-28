import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, escapeMarkdown, StringSelectMenuBuilder,
} from 'discord.js';
import { formatDuration } from './tracks.js';

const COLOR = 0x2dd4bf;
const PAGE = 25; // Discord's limit for one menu
export const SOURCE_NAMES = { spotify: 'Spotify', apple: 'Apple Music', youtube: 'YouTube', soundcloud: 'SoundCloud', deezer: 'Deezer', custom: 'made here' };

export const cut = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const safe = (text, max = 100) => escapeMarkdown(cut(text, max)).replace(/[[\]]/g, '\\$&');
export const row = (...items) => new ActionRowBuilder().addComponents(items);
export const button = (id, emoji, label, style = ButtonStyle.Secondary) => {
  const b = new ButtonBuilder().setCustomId(id).setStyle(style);
  if (emoji) b.setEmoji(emoji);
  if (label) b.setLabel(label);
  return b;
};
export const link = (t, max = 80) => (/^https:\/\/[^\s)]+$/.test(t.url) ? `[${safe(t.title, max)}](${t.url})` : safe(t.title, max));
const line = (t) => `${link(t, 60)}${t.artist ? ` · ${safe(t.artist, 40)}` : ''} \`${formatDuration(t.durationMs)}\``;

export const notice = (text) => ({ embeds: [new EmbedBuilder().setColor(COLOR).setDescription(text)] });

/** The "now playing" message with its buttons. */
export function playerPanel(player, { voiceOn, voiceStarting, needsName, heard, hasWindow }) {
  const track = player.current;
  const voiceLine = heard ? `\n🎙️ ${safe(heard.name, 40)}, I didn't understand${heard.text ? ` “${safe(heard.text, 80)}”` : ' that'}. Try “Skipper, next song”.` : '';
  const extras = [row(button('p|song', '🔎', 'Play a song'), ...(hasWindow ? [button('w|open', '🪟', 'Open Skipper window')] : []))];
  if (!track) return { ...notice('Nothing is playing. Type any song with `/play`, or use `/playlist browse`.' + voiceLine), components: extras };

  const loops = { off: 'Loop off', queue: 'Looping queue', song: 'Looping song' };
  const status = player.paused ? '⏸️ Paused' : player.loading ? '⏳ Loading' : '▶️ Now playing';
  const next = player.tracks[player.index + 1];
  const embed = new EmbedBuilder().setColor(COLOR).setAuthor({ name: status })
    .setDescription([
      `### ${link(track, 120)}`,
      `${track.artist ? `${safe(track.artist)} · ` : ''}${formatDuration(track.durationMs)}`,
      track.requested && track.requestedBy ? `Requested by <@${track.requestedBy}>` : '',
      next ? `\nUp next: ${safe(next.title, 80)}` : '',
      voiceLine,
    ].filter(Boolean).join('\n'))
    .setFooter({ text: [
      `${player.upcoming.length} in queue`, `Volume ${player.volume}%`, loops[player.loop],
      voiceStarting ? 'Voice starting…' : voiceOn ? (needsName ? 'Voice: say "Skipper"' : 'Voice on') : 'Voice off',
    ].join('  •  ') });
  if (track.image) embed.setThumbnail(track.image);
  return {
    embeds: [embed],
    components: [
      row(
        button('p|previous', '⏮️'),
        button('p|toggle', player.paused ? '▶️' : '⏸️', null, ButtonStyle.Primary),
        button('p|skip', '⏭️'),
        button('p|shuffle', '🔀'),
        button('p|loop', player.loop === 'song' ? '🔂' : '🔁', null, player.loop === 'off' ? ButtonStyle.Secondary : ButtonStyle.Success),
      ),
      row(
        button('p|quieter', '🔉'),
        button('p|louder', '🔊'),
        button('p|queue', '📜'),
        button('p|voice', '🎙️', null, voiceOn ? ButtonStyle.Success : ButtonStyle.Secondary),
        button('p|stop', '⏹️', null, ButtonStyle.Danger),
      ),
      ...extras,
    ],
  };
}

export function queueView(player, page = null) {
  const total = player.tracks.length;
  if (!player.current) return { ...notice('The queue is empty.'), components: [] };
  const pages = Math.ceil(total / PAGE);
  page = Math.min(Math.max(0, page ?? Math.floor(player.index / PAGE)), pages - 1);
  const from = page * PAGE;
  const slice = player.tracks.slice(from, from + PAGE);
  const lines = slice.map((t, i) => {
    const n = from + i;
    return n === player.index ? `**${n + 1}. ${safe(t.title, 45)}** ◀ playing` : `${n + 1}. ${safe(t.title, 45)}${t.artist ? ` · ${safe(t.artist, 25)}` : ''}`;
  });
  const menu = new StringSelectMenuBuilder().setCustomId(`q|jump|${page}`).setPlaceholder('Jump to a song')
    .addOptions(slice.map((t, i) => option(t, from + i)));
  return {
    embeds: [new EmbedBuilder().setColor(COLOR).setTitle('Queue').setDescription(cut(lines.join('\n'), 4000))
      .setFooter({ text: `Page ${page + 1} of ${pages}  •  ${total} songs` })],
    components: [row(menu), row(
      button(`q|prev|${page}`, '◀️').setDisabled(page === 0),
      button(`q|next|${page}`, '▶️').setDisabled(page >= pages - 1),
      button('q|clear|0', '🧹', 'Clear upcoming'),
    )],
  };
}

const option = (t, index) => ({
  label: cut(`${index + 1}. ${t.title}`, 100),
  description: cut([t.artist, formatDuration(t.durationMs)].filter(Boolean).join(' · '), 100),
  value: String(index),
});

export const HELP = {
  embeds: [new EmbedBuilder().setColor(COLOR).setTitle('Skipper')
    .setDescription('Join a voice channel, then play something.')
    .addFields(
      { name: 'Play music', value: '`/play` and type any song and artist, or paste a link. You don\'t need a playlist. You can also press 🔎 **Play a song** under the player. It plays next, before the rest of a playlist. Links work from Spotify, Apple Music, YouTube, SoundCloud or Deezer\n`/queue` `/nowplaying` `/skip` `/previous` `/pause` `/resume` `/stop`\n`/volume` `/shuffle` `/loop` `/stats`' },
      { name: 'Playlists (only you can see yours)', value: '`/playlist add` save a playlist from a link\n`/playlist import` save one from a CSV or text file\n`/playlist browse` open the pop-up with album covers. Use ⚙️ for light mode and other settings\n`/playlist play` play all of it\n`/playlist sync` add new songs by itself from an Apple Music link\n`/playlist addsong` `/playlist refresh` `/playlist delete`' },
      { name: 'Voice commands', value: 'Turn them on with `/voice on`, then say **Skipper** first:\n“Skipper, play” · “Skipper, pause” · “Skipper, next song” · “Skipper, go back”\n“Skipper, volume up” · “Skipper, volume fifty” · “Skipper, mute”\n“Skipper, shuffle” · “Skipper, loop this song” · “Skipper, start over”\n“Skipper, what song is this” · “Skipper, leave”\n“Skipper, play” *any song* · “Skipper, play playlist” *name*' },
      { name: 'Vote to skip', value: 'Use `/voteskip` for a majority vote. `/skip` still skips immediately.' },
      { name: 'Voice privacy', value: 'Speech is turned into text on the computer running the bot, then dropped. Nothing is recorded or sent anywhere. `/voice ignoreme` makes the bot skip your voice.' },
    )],
};
