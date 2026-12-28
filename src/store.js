import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { config, DATA_DIR } from './config.js';

const FOLDER = path.join(DATA_DIR, 'servers');
const cache = new Map();

/**
 * Replaces a file in one step, so a crash never leaves half of one behind. Virus scanners and
 * cloud folders on Windows sometimes hold a file for a moment, so it tries a few times.
 */
export function writeFileSafely(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, text);
  for (let attempt = 1; ; attempt++) {
    try { fs.renameSync(temp, file); return; } catch (error) {
      if (attempt === 6 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 20);
    }
  }
}

/** Saved playlists and settings for one server, kept in data/servers/<id>.json. */
class ServerStore {
  constructor(guildId) {
    if (!/^\d+$/.test(guildId)) throw new Error('Bad server ID');
    this.file = path.join(FOLDER, `${guildId}.json`);
    let saved = {};
    if (fs.existsSync(this.file)) {
      try { saved = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch {
        fs.renameSync(this.file, `${this.file}.broken-${Date.now()}`); // keep it, in case it can be repaired
      }
    }
    this.settings = { volume: config.defaultVolume, voice: false, nameOptional: false, ignored: [], ...saved.settings };
    this.playlists = saved.playlists ?? {};
    this.history = new Map(Object.entries(saved.history ?? {}));
  }

  save() {
    writeFileSafely(this.file, JSON.stringify({ settings: this.settings, playlists: this.playlists, history: Object.fromEntries(this.history) }));
  }

  /** For changes that come in bursts, like album pictures. */
  saveSoon() { this.timer ??= setTimeout(() => {
    this.timer = null;
    try { this.save(); } catch (error) { console.error('Couldn\'t save playlists:', error.message); }
  }, 2000); }

  set(changes) { Object.assign(this.settings, changes); this.save(); }

  /**
   * One person's playlists. This is the only way to reach playlists, so nobody can
   * see, play or change someone else's, even with its ID.
   */
  for(userId) { return new Shelf(this, userId); }
}

const normalized = (value) => String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

export function sameSong(a, b) {
  return (a.appleId && a.appleId === b.appleId) || (a.url && a.url === b.url)
    || (normalized(a.title) === normalized(b.title) && normalized(a.artist) === normalized(b.artist));
}

class Shelf {
  #store;
  #userId;
  constructor(store, userId) { this.#store = store; this.#userId = userId; }

  #mine(playlist) { return Boolean(playlist && this.#userId && playlist.addedBy === this.#userId); }

  recent() {
    return (this.#userId && this.#store.history.get(this.#userId)) || { tracks: [], version: 0 };
  }

  record({ requestedBy, requested, byHand, ...song }) {
    if (!this.#userId || requestedBy !== this.#userId) return;
    const { tracks, version } = this.recent();
    const latest = [song, ...tracks.filter((t) => !sameSong(t, song))].slice(0, 50);
    this.#store.history.set(this.#userId, { tracks: latest, version: version + 1 });
    this.saveSoon();
  }

  list() {
    return Object.values(this.#store.playlists).filter((p) => this.#mine(p)).sort((a, b) => a.name.localeCompare(b.name));
  }

  get(idOrName) {
    if (!idOrName) return null;
    const byId = Object.hasOwn(this.#store.playlists, idOrName) ? this.#store.playlists[idOrName] : null;
    if (this.#mine(byId)) return byId;
    const wanted = idOrName.trim().toLowerCase();
    return this.list().find((p) => p.name.toLowerCase() === wanted) ?? null;
  }

  add({ name, tracks, source, url, image }) {
    if (!this.#userId) throw new Error('A playlist needs an owner');
    const base = (name || 'Playlist').trim().slice(0, 80) || 'Playlist';
    let unique = base;
    for (let n = 2; this.get(unique); n++) unique = `${base} (${n})`;
    const id = randomBytes(4).toString('hex');
    this.#store.playlists[id] = { id, name: unique, source, url, image, addedBy: this.#userId, tracks };
    this.#store.save();
    return this.#store.playlists[id];
  }

  remove(id) {
    if (!this.#mine(this.#store.playlists[id])) return;
    delete this.#store.playlists[id];
    this.#store.save();
  }

  save() { this.#store.save(); }
  saveSoon() { this.#store.saveSoon(); }
}

export function storeFor(guildId) {
  if (!cache.has(guildId)) cache.set(guildId, new ServerStore(guildId));
  return cache.get(guildId);
}
