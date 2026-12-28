import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { writeFileSafely } from './store.js';

const FILE = path.join(DATA_DIR, 'people.json');

/** The choices on the settings screen. The first of each is the default. */
export const CHOICES = {
  theme: { album: 'Match the album colors', dark: 'Dark mode', light: 'Light mode' },
  view: { list: 'List (10 songs)', covers: 'Big covers (10 songs)', large: 'Large text (5 songs)' },
  accent: { pink: 'Pink', gold: 'Gold', teal: 'Teal', orange: 'Orange', purple: 'Purple', blue: 'Blue' },
  press: { now: 'Play it now', next: 'Play it next', end: 'Add it after other requests' },
};
const DEFAULTS = Object.fromEntries(Object.entries(CHOICES).map(([key, options]) => [key, Object.keys(options)[0]]));

let people = null;
function load() {
  try { people ??= JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { people = {}; }
  return people;
}

/** How one person likes their playlist pop-up to look. */
export const settingsFor = (userId) => ({ ...DEFAULTS, ...(Object.hasOwn(load(), userId) ? people[userId] : {}) });

export function changeSetting(userId, key, value) {
  if (!Object.hasOwn(CHOICES, key) || !Object.hasOwn(CHOICES[key], value)) return;
  load()[userId] = { ...people[userId], [key]: value };
  writeFileSafely(FILE, JSON.stringify(people));
}
