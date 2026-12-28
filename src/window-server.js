// The Skipper window inside Discord (a Discord "Activity"). This serves the page and answers its buttons.
import { createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { ApplicationFlags } from 'discord.js';
import { ensureArt } from './art.js';
import { DATA_DIR, UserError } from './config.js';
import { fetchPicture } from './render.js';
import { getSession, joinFor, requireSameChannel, voiceNotice } from './session.js';
import { findSongs, loadLink, parseLink, warm } from './sources/index.js';
import { sameSong, storeFor } from './store.js';
import { coverage, followedLink, readingNow, readWhole, syncMessage, syncPlaylist, syncReply } from './sync.js';
import { shuffled } from './tracks.js';

export const WINDOW_PORT = Number(process.env.WINDOW_PORT) || 8790;
const FOLDER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'window');
const FILES = { '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript'], '/sdk.js': ['sdk.js', 'text/javascript'], '/app.css': ['app.css', 'text/css'], '/icon.png': ['icon.png', 'image/png'] };

/** Discord keeps old copies of the page's files, so each address carries a code that changes with the file. */
export const stampFiles = (html) => html.replace(/(href|src)="([\w-]+\.(?:css|js))"/g, (all, attribute, name) => {
  const code = createHash('sha256').update(fs.readFileSync(path.join(FOLDER, name))).digest('hex').slice(0, 10);
  return `${attribute}="${name}?v=${code}"`;
});

let client = null;
let available = false;
/** True once Activities are switched on for the bot in the Developer Portal. */
export const windowAvailable = () => available;

const WORKED = path.join(DATA_DIR, 'window-works');
let owners = new Set();
/** Once the window has opened successfully, /playlist browse opens it by itself for the bot's owner. */
export const opensByItself = (userId) => available && owners.has(userId) && fs.existsSync(WORKED);

const wanted = new Map(); // person -> the playlist they just asked to browse
export function openAt(userId, playlist) { wanted.set(userId, { playlist, until: Date.now() + 60_000 }); }

/* ---- who's asking ---- */

// The page is public on the internet, so it only works for people inside a real Discord window.
// Each window has a secret ID; we ask Discord whether it exists, which server it's in and who has it open.
const visits = new Map(); // pass -> { instance, guildId, channelId, users, checked, userId }

// With "Proxy Authentication" on, Discord signs who is looking at the window. Playlists are private,
// so once that has been seen working, a window without the signature is never trusted again.
const SIGNED = path.join(DATA_DIR, 'window-signed');
let discordKey = null;

/** The ID of the person Discord says is looking, or null if Discord didn't say. */
export function signedPerson(headers, publicKey, appId, now = Date.now()) {
  const payload = headers['x-discord-proxy-payload'];
  const signature = headers['x-signature-ed25519'];
  if (!payload || !signature || !publicKey) return null;
  try {
    const bytes = Buffer.from(payload, 'base64');
    if (!verify(null, bytes, publicKey, Buffer.from(signature, 'base64'))) return null;
    const said = JSON.parse(bytes);
    if (String(said.created_at) !== headers['x-signature-timestamp'] || said.expires_at * 1000 < now) return null;
    return said.application_id === appId && said.user_id ? String(said.user_id) : null;
  } catch { return null; }
}
export const readPublicKey = (hex) => createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(hex, 'hex')]), format: 'der', type: 'spki' });

function identify(headers, users) {
  const person = signedPerson(headers, discordKey, client.application.id);
  if (person) {
    if (!fs.existsSync(SIGNED)) { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(SIGNED, 'yes'); }
    return users.includes(person) ? person : null;
  }
  // Without the signature, it's only certain when Discord says exactly one person has the window open.
  return !fs.existsSync(SIGNED) && users.length === 1 ? users[0] : null;
}

async function lookUp(instance) {
  if (!/^[\w-]{8,200}$/.test(instance ?? '')) return null;
  try {
    const found = await client.rest.get(`/applications/${client.application.id}/activity-instances/${instance}`);
    return found.location?.guild_id ? { guildId: found.location.guild_id, channelId: found.location.channel_id, users: found.users ?? [] } : null;
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

async function hello(instance, headers) {
  // Right after a window opens, Discord may not know about it yet, so ask a few times.
  let found = await lookUp(instance);
  for (let attempt = 0; !found && instance && attempt < 4; attempt++) {
    await new Promise((resolve) => { setTimeout(resolve, 800); });
    found = await lookUp(instance);
  }
  if (!found && instance) {
    console.error('Skipper window: Discord says this window isn\'t open.');
    throw Object.assign(new UserError('Discord lost track of this window. If this doesn\'t clear up, close it and open it again.'), { status: 409 });
  }
  if (!found || !client.guilds.cache.has(found.guildId)) throw new UserError('Open this window from a server that has Skipper in it.');
  const pass = randomBytes(24).toString('base64url');
  const userId = identify(headers, found.users);
  if (userId) await client.guilds.cache.get(found.guildId).members.fetch(userId).catch(() => {}); // for their name
  visits.set(pass, { instance, ...found, checked: Date.now(), userId });
  if (visits.size > 500) visits.delete(visits.keys().next().value);
  if (!fs.existsSync(WORKED)) { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(WORKED, 'yes'); }
  const ask = userId && wanted.get(userId);
  wanted.delete(userId);
  return { pass, open: ask && ask.until > Date.now() ? ask.playlist : null };
}

async function visitFor(pass) {
  const visit = visits.get(pass);
  if (!visit) return null;
  if (Date.now() - visit.checked > 20_000) {
    visit.checked = Date.now();
    const found = await lookUp(visit.instance).catch(() => visit); // Discord being slow isn't a reason to kick anyone out
    if (!found || (visit.userId && !found.users.includes(visit.userId))) { visits.delete(pass); return null; }
    Object.assign(visit, found);
  }
  return visit;
}

/* ---- pictures ---- */

// Discord blocks pictures from other sites, so they pass through here. The signature means
// this can't be used to fetch anything except pictures the bot itself pointed to.
const key = randomBytes(32);
const sign = (text) => createHmac('sha256', key).update(text).digest('base64url').slice(0, 22);
const picturePath = (address) => { if (!address) return address === '' ? '' : null; const code = Buffer.from(address).toString('base64url'); return `img/${sign(code)}/${code}`; };

const kept = new Map();
async function servePicture(response, signature, code) {
  const wanted = Buffer.from(sign(code));
  const given = Buffer.from(signature);
  if (wanted.length !== given.length || !timingSafeEqual(wanted, given)) return send(response, 403, 'text/plain', 'No');
  const address = Buffer.from(code, 'base64url').toString();
  const picture = kept.get(address) ?? await fetchPicture(address).catch(() => null);
  if (!picture) return send(response, 404, 'text/plain', 'No picture');
  kept.delete(address);
  kept.set(address, picture);
  if (kept.size > 400) kept.delete(kept.keys().next().value);
  return send(response, 200, picture.type, picture.data, { 'cache-control': 'private, max-age=86400' });
}

/* ---- what the window can see and do ---- */

export function describe(guild, visit) {
  const store = storeFor(guild.id);
  const shelf = store.for(visit.userId);
  const session = getSession(guild.id);
  const player = session?.player;
  const track = player?.current;
  const faces = shelf.list().filter((p) => !p.image).map((p) => p.tracks[0]).filter(Boolean);
  ensureArt([...faces, track].filter(Boolean)).then((changed) => { if (changed) store.saveSoon(); });
  return {
    server: guild.name,
    me: visit.userId ? guild.members.cache.get(visit.userId)?.displayName ?? '' : null,
    playlists: shelf.list().map((p) => ({
      id: p.id, name: p.name, count: p.tracks.length, version: p.version ?? 0, image: picturePath(p.image || p.tracks[0]?.image),
      linked: Boolean(followedLink(p) || p.url),
      lastCheck: readingNow(p) !== undefined ? { at: p.lastCheck?.at ?? Date.now(), message: `Reading the whole playlist, ${readingNow(p).toLocaleString('en-US')} songs so far.` }
        : p.lastCheck && { at: p.lastCheck.at, message: syncMessage(p.lastCheck) },
    })),
    channel: session ? guild.channels.cache.get(session.channelId)?.name ?? null : null,
    queue: player?.tracks.length ?? 0,
    recentVersion: shelf.recent().version,
    queueVersion: player?.version ?? 0,
    index: player?.index ?? 0,
    volume: player?.volume ?? store.settings.volume,
    voice: session?.voiceOn ?? false,
    loop: player?.loop ?? 'off',
    playing: track ? {
      entry: queueId(track), title: track.title, artist: track.artist, album: track.album ?? '', durationMs: track.durationMs,
      image: picturePath(track.image), positionMs: player.positionMs, paused: player.paused, loading: player.loading,
    } : null,
  };
}

// What's playing is shared by everyone in the call. Playlists belong to one person.
export function listOf(guild, visit, id) {
  if (id === 'queue') return getSession(guild.id)?.player ?? { tracks: [], version: 0 };
  const shelf = storeFor(guild.id).for(visit.userId);
  if (id === 'recent') return visit.userId ? shelf.recent() : null;
  return shelf.get(id);
}
const row = (t) => [t.title, t.artist, t.album ?? '', t.durationMs];
// Queue entries keep their identity across inserts and shuffles, even for two copies of one song.
const queueIds = new WeakMap();
let nextId = 0;
function queueId(track) {
  if (!queueIds.has(track)) queueIds.set(track, ++nextId);
  return queueIds.get(track);
}

const WHO = 'Skipper can\'t tell who you are. Whoever runs it needs to turn on Proxy Authentication in the Developer Portal, under Activities > Settings.';

/** Search results stay with the window that asked, and the last few are kept so a click never lands on a newer list. */
async function lookFor(visit, words) {
  words = String(words ?? '').trim().slice(0, 200);
  if (words.length < 2) return { search: 0, rows: [] };
  const link = parseLink(words);
  const loaded = link && await loadLink(link);
  if (loaded && !loaded.single) throw new UserError('That link is a whole playlist. Paste it under "Add a playlist" on the left.');
  const tracks = loaded ? loaded.tracks : await findSongs(words);
  visit.results ??= new Map();
  visit.searches = (visit.searches ?? 0) + 1;
  visit.results.set(visit.searches, tracks);
  if (visit.results.size > 6) visit.results.delete(visit.results.keys().next().value);
  return { search: visit.searches, rows: tracks.map((t) => [t.title, t.artist, t.album ?? (t.source === 'youtube' ? 'YouTube' : ''), t.durationMs, picturePath(t.image)]) };
}

export async function act(visit, guild, body) {
  const store = storeFor(guild.id);
  const existing = getSession(guild.id);
  if (!visit.userId) throw new UserError(WHO);
  const member = await guild.members.fetch(visit.userId).catch(() => null);
  if (!member) throw new UserError('You need to be in this server to use Skipper.');
  const shelf = store.for(visit.userId);
  const start = () => joinFor(member, guild.channels.cache.get(visit.channelId) ?? null);
  const control = () => {
    if (!existing) throw new UserError('Nothing is playing yet. Pick a song.');
    requireSameChannel(existing, member);
    return existing;
  };
  const playlist = () => {
    const found = shelf.get(body.playlist);
    if (!found) throw new UserError('That playlist was deleted.');
    return found;
  };

  // Resolve only references issued to this visit. Never accept track data or artwork URLs from the page.
  const selected = () => {
    const id = body.playlist;
    if (id === 'playing') {
      const track = existing?.player.current;
      if (!track || queueId(track) !== body.entry) throw new UserError('The playing song changed. Pick it again.');
      return track;
    }
    const list = id === 'find' ? { tracks: visit.results?.get(body.search) } : listOf(guild, visit, id);
    const track = Number.isInteger(body.index) && list?.tracks?.[body.index];
    if (!track) throw new UserError(id === 'find' ? 'Search for that song again.' : 'That song isn’t there anymore.');
    if ((body.version != null && body.version !== (list.version ?? 0)) || (id === 'queue' && (body.do !== 'play' || body.entry != null) && body.entry !== queueId(track))) {
      throw new UserError('The list changed. Pick that song again.');
    }
    return track;
  };

  switch (body.do) {
    case 'save':
    case 'create': {
      const { requested, requestedBy, ...track } = selected();
      track.byHand = true;
      if (body.do === 'create') {
        const name = typeof body.name === 'string' && body.name.trim();
        if (!name) throw new UserError('Give the playlist a name.');
        const made = shelf.add({ name, tracks: [track], source: 'custom' });
        return { say: `Added to ${made.name}` };
      }
      const target = shelf.get(body.target);
      if (!target || target.id !== body.target) throw new UserError('That playlist was deleted.');
      if (target.tracks.some((t) => sameSong(t, track))) return { say: `Already in ${target.name}` };
      target.tracks.push(track);
      target.version = (target.version ?? 0) + 1;
      shelf.save();
      return { say: `Added to ${target.name}` };
    }
    case 'play': {
      const track = selected();
      if (body.playlist === 'queue') { control().player.jumpTo(body.index); return {}; }
      const session = start();
      const idle = !session.player.current;
      const others = session.player.upcoming.findIndex((t) => !t.requested);
      const ahead = others < 0 ? session.player.upcoming.length : others;
      const where = ['now', 'next', 'end'].includes(body.where) ? body.where : 'now';
      session.player.add([{ ...track, requestedBy: member.id, requested: true }], where === 'end' ? 'soon' : where);
      await session.connected;
      if (idle || where === 'now') return { say: idle ? `Playing ${track.title}` : '' };
      return { say: where === 'next' || !ahead ? `${track.title} plays next` : `${track.title} plays after ${ahead} other request${ahead === 1 ? '' : 's'}` };
    }
    case 'from': { // play the playlist from this song onward
      const { tracks, version = 0 } = playlist();
      if (body.version != null && body.version !== version) throw new UserError('The list changed. Pick that song again.');
      const from = tracks.slice(Math.max(0, Number(body.index) || 0));
      if (!from.length) throw new UserError(tracks.length ? 'That song isn\'t there anymore.' : 'That playlist is empty.');
      const session = start();
      session.player.playList(from, member.id);
      await session.connected;
      return {};
    }
    case 'mix': {
      const { tracks } = playlist();
      if (!tracks.length) throw new UserError('That playlist is empty.');
      const session = start();
      session.player.playList(shuffled(tracks), member.id);
      await session.connected;
      return {};
    }
    case 'toggle': { const { player } = control(); if (player.paused) player.resume(); else player.pause(); return {}; }
    case 'skip': control().player.skip(); return {};
    case 'previous': control().player.previous(); return {};
    case 'shuffle': return control().player.shuffle() ? { say: 'Shuffled what\'s coming up' } : { say: 'Not enough songs to shuffle' };
    case 'loop': control().player.setLoop(); return {};
    case 'volume': control().setVolume(Number(body.value) || 0); return {};
    case 'stop': control().leave(); return {};
    case 'voice': {
      const session = control();
      const on = !session.voiceOn;
      if (!await session.setVoice(on)) return { say: 'Voice startup cancelled' };
      if (on) session.say(voiceNotice(!store.settings.nameOptional));
      return { say: on ? 'Listening for voice commands' : 'Voice commands are off' };
    }
    case 'sync': {
      const saved = playlist();
      const check = await syncPlaylist(shelf, saved, loadLink, { link: body.link });
      return { say: syncReply(shelf, saved, check) };
    }
    case 'add': {
      const link = parseLink(String(body.link ?? ''));
      if (!link) throw new UserError('Paste a playlist link, starting with https://');
      const loaded = await loadLink(link);
      if (loaded.single) throw new UserError('That\'s one song, not a playlist.');
      const added = shelf.add(loaded);
      const part = loaded.capped ? `. ${readWhole(shelf, added)}` : loaded.partial ? `. ${coverage(loaded)} Use /playlist import for a full export.` : '';
      return { say: `Saved ${added.name}${part}`, open: added.id };
    }
    default: throw new UserError('I don\'t know that button.');
  }
}

/* ---- the web server ---- */

function send(response, status, type, body, headers = {}) {
  response.writeHead(status, { 'content-type': type, 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', ...headers }).end(body);
}
function sendJson(request, response, status, data) {
  const text = JSON.stringify(data);
  const zip = text.length > 1500 && /\bgzip\b/.test(request.headers['accept-encoding'] ?? '');
  send(response, status, 'application/json', zip ? gzipSync(text) : text, zip ? { 'content-encoding': 'gzip' } : {});
}
async function readBody(request) {
  let text = '';
  request.setEncoding('utf8');
  for await (const chunk of request) {
    text += chunk;
    if (text.length > 10_000) throw new UserError('That\'s too long.');
  }
  try { return JSON.parse(text) ?? {}; } catch { return {}; }
}

async function handle(request, response) {
  const url = new URL(request.url, 'http://skipper');
  const route = url.pathname.replace(/^\/\.proxy(?=\/)/, '');
  if (request.method === 'GET' && Object.hasOwn(FILES, route)) {
    const [name, type] = FILES[route];
    let data = fs.readFileSync(path.join(FOLDER, name));
    if (route === '/') data = stampFiles(data.toString()).replace('{{APP_ID}}', client.application.id);
    return send(response, 200, type, data);
  }
  const picture = route.match(/^\/img\/([\w-]+)\/([\w-]+)$/);
  if (picture && request.method === 'GET') return servePicture(response, picture[1], picture[2]);
  if (!route.startsWith('/api/')) return send(response, 404, 'text/plain', 'Not found');

  try {
    if (route === '/api/hello' && request.method === 'POST') return sendJson(request, response, 200, await hello((await readBody(request)).instance, request.headers));
    const visit = await visitFor(request.headers['x-skipper-pass']);
    const guild = visit && client.guilds.cache.get(visit.guildId);
    if (!guild) return sendJson(request, response, 401, { error: 'This window has expired. Close it and open it again.' });

    if (route === '/api/state') return sendJson(request, response, 200, describe(guild, visit));
    if (route === '/api/list') {
      const id = url.searchParams.get('id');
      const list = listOf(guild, visit, id);
      return sendJson(request, response, list ? 200 : 404, list
        ? { tracks: list.tracks.map(id === 'queue' ? (t) => [...row(t), queueId(t)] : row), version: list.version ?? 0 }
        : { error: 'That playlist was deleted.' });
    }
    if (route === '/api/art') {
      const { tracks = [], version = 0 } = listOf(guild, visit, url.searchParams.get('id')) ?? {};
      const from = Math.max(0, Number(url.searchParams.get('from')) || 0);
      const part = tracks.slice(from, from + 60);
      if (await ensureArt(part, 4000)) storeFor(guild.id).saveSoon();
      return sendJson(request, response, 200, { from, version, rows: part.map((t) => [picturePath(t.image), t.album ?? '', t.durationMs]) });
    }
    if (route === '/api/warm' && request.method === 'POST') { // someone is pointing at a song, so they may be about to click it
      const { id, index, search } = await readBody(request);
      if (Date.now() - (visit.warmedAt ?? 0) > 80) {
        visit.warmedAt = Date.now();
        warm((id === 'find' ? visit.results?.get(Number(search)) : listOf(guild, visit, id)?.tracks)?.[Number(index)]).catch(() => {});
      }
      return sendJson(request, response, 200, {});
    }
    if (route === '/api/find' && request.method === 'POST') return sendJson(request, response, 200, await lookFor(visit, (await readBody(request)).words));
    if (route === '/api/do' && request.method === 'POST') {
      const result = await act(visit, guild, await readBody(request));
      return sendJson(request, response, 200, { ...result, state: describe(guild, visit) });
    }
    return sendJson(request, response, 404, { error: 'Not found' });
  } catch (error) {
    if (!(error instanceof UserError)) console.error('Skipper window:', error);
    return sendJson(request, response, error.status === 409 ? 409 : 400, { error: error instanceof UserError ? error.message.replace(/<#(\d+)>/g, (_, id) => client.channels.cache.get(id)?.name ?? 'another channel').replace(/[*`]/g, '') : 'That didn\'t work. Try again.' });
  }
}

export async function startWindow(discordClient) {
  client = discordClient;
  await client.application.fetch();
  const { verify_key: publicKey } = await client.rest.get('/applications/@me');
  discordKey = readPublicKey(publicKey);
  available = client.application.flags.has(ApplicationFlags.Embedded);
  const { owner } = client.application;
  owners = new Set(owner?.members ? owner.members.map((m) => m.id) : [owner?.id]);
  const server = http.createServer((request, response) => {
    handle(request, response).catch((error) => { console.error('Skipper window:', error); if (!response.headersSent) send(response, 500, 'text/plain', 'Error'); });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(WINDOW_PORT, '127.0.0.1', resolve); });
  return server;
}
