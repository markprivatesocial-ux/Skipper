// The playlist pop-up: a private message with a picture of the songs and numbered buttons under it.
import { AttachmentBuilder, ButtonStyle, ModalBuilder, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle } from 'discord.js';
import { ensureArt } from './art.js';
import { CHOICES, settingsFor } from './people.js';
import { drawPage, PER_PAGE } from './render.js';
import { button, cut, row, SOURCE_NAMES } from './ui.js';
import { windowAvailable } from './window-server.js';

/*
 * Where someone is in the pop-up is kept in the button IDs, so it keeps working after a restart:
 * m | what the button does | playlist ("all" = the list of playlists) | page | search words
 */
const pack = (search) => {
  const letters = [...search.toWellFormed()]; // whole characters, so an emoji is never cut in half
  while (encodeURIComponent(letters.join('')).length > 50) letters.pop();
  return encodeURIComponent(letters.join(''));
};
export const popupId = (what, { id, page = 0, search = '' }) => ['m', what, id, page, pack(search)].join('|');
export function readPopupId(customId) {
  const [, what, id, page, search] = customId.split('|');
  return { what, state: { id, page: Number(page), search: decodeURIComponent(search ?? '') } };
}

const songs = (n) => `${n.toLocaleString('en-US')} song${n === 1 ? '' : 's'}`;
const sameSong = (a, b) => Boolean(a && b && a.title === b.title && a.artist === b.artist);

/** The rows this page shows: songs in a playlist, or the playlists themselves. */
function rowsFor(store, state) {
  const needle = state.search.toLowerCase();
  if (state.id === 'all') {
    return store.list().map((playlist, index) => ({ playlist, index })).filter(({ playlist }) => playlist.name.toLowerCase().includes(needle));
  }
  return store.get(state.id).tracks.map((track, index) => ({ track, index }))
    .filter(({ track }) => !needle || `${track.title} ${track.artist} ${track.album ?? ''}`.toLowerCase().includes(needle));
}

/** Builds the whole pop-up. `status` is a line above the picture, like "Playing …". */
export async function popup({ store, userId, state, playing, status = '', settings = false }) {
  const look = settingsFor(userId);
  const all = state.id === 'all';
  const playlist = all ? null : store.get(state.id);
  const rows = rowsFor(store, state);
  const perPage = PER_PAGE[look.view];
  const pages = Math.max(1, Math.ceil(rows.length / perPage));
  const page = Math.min(Math.max(0, state.page), pages - 1);
  const here = { ...state, page };
  const slice = rows.slice(page * perPage, (page + 1) * perPage);

  // A playlist without its own picture borrows its first song's.
  const faces = all ? slice.map((r) => r.playlist).filter((p) => !p.image).map((p) => p.tracks[0]) : [];
  if (await ensureArt([...slice.map((r) => r.track), ...faces, playlist?.tracks[0]].filter(Boolean))) store.saveSoon();
  // Get the next page's pictures ready too, so turning the page is quick.
  if (!all) ensureArt(rows.slice((page + 1) * perPage, (page + 3) * perPage).map((r) => r.track)).then((changed) => changed && store.saveSoon());

  const items = slice.map(({ track, playlist: p, index }) => (track
    ? { number: index + 1, title: track.title, subtitle: track.artist, extra: track.album, durationMs: track.durationMs, image: track.image, active: sameSong(track, playing) }
    : { number: index + 1, title: p.name, subtitle: songs(p.tracks.length), extra: SOURCE_NAMES[p.source], image: p.image || p.tracks[0]?.image }));
  const count = state.search ? `${rows.length.toLocaleString('en-US')} found` : all ? `${rows.length} playlist${rows.length === 1 ? '' : 's'}` : songs(rows.length);
  const picture = await drawPage({
    title: state.search ? `“${state.search}”` : all ? 'Playlists' : playlist.name,
    note: pages > 1 ? `Page ${page + 1} of ${pages}, ${count}` : count,
    image: all ? null : playlist.image || playlist.tracks[0]?.image,
    items,
    look,
    empty: state.search ? 'No matches. Try a shorter search.' : all ? 'No playlists yet. Add one with /playlist add' : 'This playlist is empty.',
  });
  const description = cut(items.map((i) => `${i.number}. ${i.title}${i.subtitle ? `, ${i.subtitle}` : ''}`).join('; ') || 'No songs', 1000);
  const file = new AttachmentBuilder(picture, { name: `skipper-${Date.now()}.jpg`, description });

  return {
    content: status, files: [file], attachments: [], embeds: [], allowedMentions: { parse: [] },
    components: settings ? settingsRows(look, here) : browseRows({ all, look, here, slice, pages }),
  };
}

function browseRows({ all, look, here, slice, pages }) {
  const numbers = slice.map(({ track, index }) => button(popupId(track ? `pick${index}` : `open${index}`, here), null, String(index + 1)));
  const rows = [];
  for (let i = 0; i < numbers.length; i += 5) rows.push(row(...numbers.slice(i, i + 5)));
  rows.push(row(
    button(popupId('prev', here), '◀️').setDisabled(here.page === 0),
    button(popupId('next', here), '▶️').setDisabled(here.page >= pages - 1),
    button(popupId('goto', here), '🔢', 'Go to page').setDisabled(pages < 2),
    here.search ? button(popupId('clear', here), '✖️', 'Clear search') : button(popupId('find', here), '🔎', 'Search'),
    button(popupId('settings', here), '⚙️', 'Settings'),
  ));
  rows.push(all
    ? row(button(popupId('close', here), null, 'Close'))
    : row(
      button(popupId('all', here), null, 'Play all', ButtonStyle.Success),
      button(popupId('mix', here), '🔀', 'Shuffle all', ButtonStyle.Success),
      button(popupId('library', here), null, 'All playlists'),
      button(popupId('close', here), null, 'Close'),
    ));
  if (windowAvailable()) rows.at(-1).addComponents(button('w|open', '🪟', 'Open window'));
  return rows;
}

const QUESTIONS = { theme: 'Theme', view: 'Layout', accent: 'Highlight color', press: 'When I press a number' };

function settingsRows(look, here) {
  const menus = Object.entries(CHOICES).map(([key, options]) => row(
    new StringSelectMenuBuilder().setCustomId(popupId(`set-${key}`, here)).addOptions(Object.entries(options).map(([value, label]) => ({
      label: `${QUESTIONS[key]}: ${label}`, value, default: look[key] === value,
    }))),
  ));
  return [...menus, row(button(popupId('done', here), null, 'Done', ButtonStyle.Success))];
}

const question = (what, here, title, label, max) => new ModalBuilder().setCustomId(popupId(what, here)).setTitle(title)
  .addComponents(row(new TextInputBuilder().setCustomId('text').setLabel(label).setStyle(TextInputStyle.Short).setMaxLength(max)));
export const searchQuestion = (here) => question('search', { ...here, search: '' }, 'Search', here.id === 'all' ? 'Playlist name' : 'Song, artist or album', 50);
export const songQuestion = () => question('song', { id: '', page: 0, search: '' }, 'Play a song', 'Song and artist, or a link', 500);
export const pageQuestion = (here) => question('page', here, 'Go to page', 'Page number', 7);
