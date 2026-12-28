const $ = (id) => document.getElementById(id);
const ROW = 56;
const PLAY = '<svg viewBox="0 0 24 24"><path d="M7 4.5v15l12-7.5z"/></svg>';
const NEXT = '<svg viewBox="0 0 24 24"><path d="M3 5h12v2.4H3zM3 10.8h12v2.4H3zM3 16.6h7V19H3zM14 14.5l7 4-7 4z"/></svg>';
const ADD = '<svg viewBox="0 0 24 24"><path d="M10.7 4h2.6v6.7H20v2.6h-6.7V20h-2.6v-6.7H4v-2.6h6.7z"/></svg>';

let initial = null;
let recent = null;
let pass = null;
let root = './';
let state = null;
let stateAt = 0;
let open = null; // a playlist ID, home, recent, queue, find or none
let songs = []; // [title, artist, album, durationMs, queue entry ID or search picture]
let art = new Map(); // song index -> [picture, album, durationMs]
let asked = new Set();
let shown = []; // indexes that match the search
let picked = -1; // where the arrow keys are, as a position in `shown`
let volumeHeld = 0;
let search = 0; // which search the results on screen came from
let order = 0; // answers can arrive out of order, so older ones are ignored
let applied = 0;
let displayed = null; // version of the rows actually loaded
let listRequest = 0;
let loadingList = false;
let refreshing = false;

/* ---- talking to the bot ---- */

async function call(path, body) {
  const sent = pass;
  const response = await fetch(`${root}api/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', ...(pass ? { 'x-skipper-pass': pass } : {}) },
    body: body && JSON.stringify(body),
    // Let polling retry if a state or list request stalls.
    signal: path === 'state' || path.startsWith('list?') ? AbortSignal.timeout(30_000) : undefined,
  });
  const data = await response.json().catch(() => ({ error: 'Skipper isn\'t answering. Check that it\'s turned on.' }));
  if (sent !== pass) throw new Error('Skipper reconnected. Try again.');
  if (!response.ok) throw Object.assign(new Error(data.error || 'That didn\'t work. Try again.'), { status: response.status });
  return data;
}

async function act(body) {
  try {
    const result = await call('do', body);
    if (result.say) toast(result.say);
    apply(result.state, ++order); // newer than any refresh already on its way
    if (result.open) show(result.open);
    return true;
  } catch (error) {
    if ($('popup').open) {
      $('problem').hidden = false;
      $('problem').textContent = error.message;
    } else toast(error.message);
    return false;
  }
}

let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), 3500);
}

/* ---- small helpers ---- */

function remember(name, value) { try { localStorage.setItem(name, value); } catch { /* not allowed here, so it starts fresh next time */ } }
function recall(name) { try { return localStorage.getItem(name); } catch { return null; } }

const clock = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s >= 3600 ? `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const countText = (n) => `${n.toLocaleString()} song${n === 1 ? '' : 's'}`;
function setArt(element, path) {
  const value = path ? `url("${root}${path}")` : '';
  if (element.dataset.art !== value) { element.dataset.art = value; element.style.backgroundImage = value; }
}
function make(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

/* ---- the list ---- */

function syncStatus(list) {
  const check = list?.lastCheck;
  $('report').hidden = $('syncStatus').hidden = !check;
  const text = check ? `Checked ${new Date(check.at).toLocaleString()}. ${check.message}` : '';
  if ($('syncStatus').textContent !== text) $('syncStatus').textContent = text;
}


function label(button, text) {
  button.title = text;
  button.setAttribute('aria-label', text);
}

function buttonFor(title, icon, click) {
  const button = make('button');
  button.type = 'button';
  label(button, title);
  if (icon) button.innerHTML = icon;
  button.addEventListener('click', (event) => { event.stopPropagation(); click(); });
  return button;
}

const currentList = () => state.playlists.find((p) => p.id === open);
const sourceId = () => open === 'home' ? 'recent' : open;
const versionOf = (id) => id === 'queue' ? state.queueVersion : id === 'recent' ? state.recentVersion : currentList()?.version;

function reference(i) {
  const ref = { playlist: sourceId(), index: i };
  if (open === 'queue') ref.entry = songs[i][4];
  if (open === 'find') ref.search = search;
  else ref.version = displayed;
  return ref;
}

/** Keep covers and the keyboard selection attached to the same queue entries. */
function updateQueue(tracks) {
  const selected = songs[shown[picked]]?.[4];
  const covers = new Map();
  for (const [i, extra] of art) if (songs[i] && extra[0] !== null) covers.set(songs[i][4], extra);
  const kept = new Map();
  tracks.forEach((t, i) => { if (covers.has(t[4])) kept.set(i, covers.get(t[4])); });
  art = kept;
  asked = new Set(kept.keys());
  return selected;
}

/** Quiet reloads preserve the filter and scroll position. Only a successful load advances displayed. */
async function show(id, quiet = false) {
  if (!state) return;
  if (state.me === null) id = 'none';
  if (quiet && loadingList) return;
  const request = ++listRequest;
  if (!quiet) {
    leaveFinder();
    if ($('drawer').open) $('drawer').close();
    open = id;
    displayed = null;
    loadingList = false;
    songs = []; art = new Map(); asked = new Set(); picked = -1;
    $('home').hidden = id !== 'home';
    $('collection').hidden = id === 'home';
    $('search').value = '';
    $('list').scrollTop = 0;
    $('rows').replaceChildren();
    drawSide();
    filter();
    if (id === 'none') return;
  }
  const source = sourceId();
  const expected = versionOf(source);
  loadingList = true;
  try {
    const cached = source === 'recent' && recent?.version === expected && recent;
    const { tracks, version } = cached || await call(`list?id=${encodeURIComponent(source)}`);
    if (request !== listRequest || open !== id || version < versionOf(source)) return;
    let selected;
    if (quiet && id === 'queue') selected = updateQueue(tracks);
    else { art = cached ? cached.art : new Map(); asked = new Set([...art.keys()].filter((i) => art.get(i)[0] !== null)); }
    if (source === 'recent') recent = { tracks, version, art };
    songs = tracks;
    displayed = version;
    $('rows').replaceChildren();
    filter(selected);
    if (!quiet && id === 'queue') $('list').scrollTop = Math.max(0, state.index - 1) * ROW;
  } catch (error) {
    if (!quiet && request === listRequest && open === id) toast(error.message);
  } finally {
    if (request === listRequest) loadingList = false;
  }
}

function filter(selected) {
  const words = $('search').value.toLowerCase().split(/\s+/).filter(Boolean);
  shown = [];
  songs.forEach((song, i) => {
    if (!words.length) return shown.push(i);
    const text = `${song[0]} ${song[1]} ${song[2] || art.get(i)?.[1] || ''}`.toLowerCase();
    if (words.every((w) => text.includes(w))) shown.push(i);
  });
  picked = selected === undefined ? -1 : shown.findIndex((i) => songs[i][4] === selected);
  $('rows').style.height = `${shown.length * ROW}px`;
  const list = currentList();
  $('playAll').hidden = $('mix').hidden = $('sync').hidden = $('cover').hidden = !list;
  $('columns').hidden = open === 'none' || open === 'home';
  $('actions').hidden = $('columns').hidden || open === 'find';
  syncStatus(list);
  if (open === 'home') { drawHistory(); return; }
  if (open === 'find') { draw(); return; }
  $('name').textContent = list?.name ?? (open === 'queue' ? 'Up next' : 'Recently played');
  $('search').placeholder = list ? 'Search this playlist' : 'Search this list';
  $('search').setAttribute('aria-label', `${$('search').placeholder} by song, artist or album`);
  $('count').textContent = words.length ? `${shown.length.toLocaleString()} of ${countText(songs.length)}` : countText(displayed === null ? list?.count ?? 0 : songs.length);
  $('empty').hidden = displayed === null || shown.length > 0;
  $('empty').textContent = words.length ? 'No songs match. Try fewer words.' : open === 'queue' ? 'The queue is empty. Pick a playlist and press Play.' : open === 'recent' ? 'You haven’t played any songs yet.' : 'This playlist is empty.';
  if (open === 'none') {
    $('name').textContent = "Who's there?";
    $('count').textContent = '';
    $('empty').hidden = false;
    $('empty').textContent = "Skipper can't tell who you are, so it’s keeping everyone’s playlists private. Whoever runs it needs to turn on Proxy Authentication in the Developer Portal, under Activities > Settings.";
  }
  draw();
}

const isPlaying = (i) => {
  const now = state?.playing;
  if (!now) return false;
  return open === 'queue' ? i === state.index : songs[i][0] === now.title && songs[i][1] === now.artist;
};

/** Only the rows on screen exist, so thousands of songs scroll smoothly. */
function draw() {
  if (!open || open === 'none' || open === 'home') return;
  const list = $('list');
  const first = Math.max(0, Math.floor(list.scrollTop / ROW) - 6);
  const last = Math.min(shown.length, Math.ceil((list.scrollTop + list.clientHeight) / ROW) + 6);
  const old = new Map([...$('rows').children].map((r) => [Number(r.dataset.at), r]));
  for (let at = first; at < last; at++) {
    const i = shown[at];
    let row = old.get(at);
    old.delete(at);
    if (!row || row.dataset.song !== `${open}/${i}/${songs[i][0]}`) {
      row?.remove();
      row = buildRow(i, at);
      $('rows').append(row);
    }
    const extra = art.get(i);
    setArt(row.firstChild, extra?.[0]);
    row.children[2].textContent = songs[i][2] || extra?.[1] || '';
    row.children[3].textContent = songs[i][3] || extra?.[2] ? clock(songs[i][3] || extra[2]) : '';
    row.classList.toggle('playing', isPlaying(i));
    row.classList.toggle('picked', at === picked);
    for (const button of row.querySelectorAll('button')) button.tabIndex = at === Math.max(0, picked) ? 0 : -1;
  }
  for (const row of old.values()) row.remove();
  clearTimeout(draw.timer);
  draw.timer = setTimeout(() => wantArt(first, last), 90); // wait until the scrolling slows down
}

function saveButton(i) {
  const button = buttonFor('Add to playlist', $('savePlaying').innerHTML, () => choose(reference(i), songs[i][0]));
  button.className = 'save';
  button.setAttribute('aria-label', `Add to playlist: ${songs[i][0]}`);
  return button;
}

function buildRow(i, at) {
  const row = make('div', 'song');
  row.dataset.at = at;
  row.dataset.song = `${open}/${i}/${songs[i][0]}`;
  row.style.top = `${at * ROW}px`;
  const picture = make('div', 'art');
  picture.innerHTML = open === 'find' ? ADD : PLAY;
  const words = buttonFor(`${open === 'find' ? 'Add up next' : 'Play'}: ${songs[i][0]}, ${songs[i][1]}`, null, () => playSong(i));
  words.className = 'words';
  words.append(make('span', 'title', songs[i][0]), make('span', '', songs[i][1]));
  const more = make('div', 'more');
  if (open !== 'queue') {
    const choices = open === 'find' ? [[NEXT, 'end', 'Add up next'], [PLAY, 'now', 'Play now']] : [[NEXT, 'next', 'Play next'], [ADD, 'end', 'Add to queue']];
    for (const [icon, where, title] of choices) {
      more.append(buttonFor(title, icon, () => act({ do: 'play', ...reference(i), where })));
    }
  }
  more.append(saveButton(i));
  row.append(picture, words, make('span', 'album'), make('span', 'time'), more);
  row.title = `${songs[i][0]}, ${songs[i][1]}`;
  row.addEventListener('click', () => playSong(i));
  let timer;
  row.addEventListener('pointerenter', () => { timer = setTimeout(() => row.isConnected && getReady(i), 90); });
  row.addEventListener('pointerleave', () => clearTimeout(timer));
  row.addEventListener('pointerdown', () => { clearTimeout(timer); getReady(i); });
  return row;
}

const ready = new Map(); // song -> when it was last made ready
function getReady(i) {
  if (open === 'find' && i !== 0) return;
  const key = `${open}/${songs[i]?.[0]}/${songs[i]?.[1]}`;
  if (!songs[i] || performance.now() - (ready.get(key) ?? -Infinity) < 20 * 60_000) return;
  ready.set(key, performance.now());
  call('warm', { id: sourceId(), search, index: i }).catch(() => ready.delete(key));
}

function playSong(i) {
  toast(`${open === 'find' ? 'Adding' : 'Loading'} ${songs[i][0]}`);
  act({ do: currentList() ? 'from' : 'play', ...reference(i), where: open === 'find' ? 'end' : 'now' });
}

async function wantArt(first, last) {
  if (open === 'find' || displayed === null) return; // search results come with their pictures
  const id = open;
  const cache = asked;
  const missing = shown.slice(first, last).filter((i) => !asked.has(i));
  if (!missing.length) return;
  // Ask in runs of neighbours, because the bot answers a stretch of songs at a time.
  const runs = [];
  for (const i of [...missing].sort((a, b) => a - b)) {
    if (!runs.length || i >= runs.at(-1) + 60) runs.push(i);
  }
  for (const from of runs) for (let i = from; i < from + 60; i++) asked.add(i);
  await Promise.all(runs.map(async (from) => {
    try {
      const { rows, version } = await call(`art?id=${encodeURIComponent(sourceId())}&from=${from}`);
      if (open !== id || cache !== asked || version !== displayed) return;
      let waiting = false;
      rows.forEach((r, n) => {
        art.set(from + n, r);
        if (r[0] === null) { asked.delete(from + n); waiting = true; } // still being looked up
      });
      if (waiting) setTimeout(() => {
        if (open === id && cache === asked) wantArt(first, last);
      }, 2500);
    } catch { for (let i = from; i < from + 60; i++) cache.delete(i); }
  }));
  if (open === id && cache === asked) {
    if (id === 'home') paintHistory();
    else draw();
  }
}

/* ---- finding any song ---- */

let before = null; // the list to go back to when the search is cleared
let findTimer;
let asking = 0;
function leaveFinder() {
  clearTimeout(findTimer);
  asking++;
  $('findText').value = '';
  quickSearch(false);
}
function closeFinder() {
  if (open !== 'find') return leaveFinder();
  const back = ['queue', 'recent'].includes(before) || state.playlists.some((p) => p.id === before) ? before : 'home';
  return show(back);
}
async function lookFor() {
  clearTimeout(findTimer);
  const words = $('findText').value.trim();
  if (words.length < 2) return;
  if (!pass || !state) { toast('Not connected to Skipper yet'); return; }
  if (state.me === null) { toast("Skipper can't tell who you are."); return; }
  if (lookFor.last === words && open === 'find' && songs.length) return;
  const number = ++asking;
  if (open !== 'find') before = open;
  listRequest++;
  loadingList = false;
  open = 'find';
  displayed = null;
  songs = [];
  $('home').hidden = true;
  $('collection').hidden = false;
  $('search').value = '';
  drawSide();
  $('name').textContent = 'Search results';
  $('count').textContent = 'Searching…';
  $('empty').hidden = true;
  if (!songs.length) { $('rows').replaceChildren(); filter(); }
  try {
    const found = await call('find', { words });
    if (number !== asking) return; // something newer was typed
    lookFor.last = words;
    search = found.search;
    songs = found.rows;
    getReady(0);
    art = new Map(found.rows.map((r, i) => [i, [r[4], r[2], r[3]]]));
    $('rows').replaceChildren();
    $('list').scrollTop = 0;
    $('count').textContent = songs.length ? 'Click a song to add it up next' : '';
    $('empty').hidden = songs.length > 0;
    $('empty').textContent = 'No songs found. Check the spelling, or add the artist\'s name.';
    filter();
  } catch (error) {
    if (number !== asking) return;
    lookFor.last = null;
    songs = [];
    filter();
    $('count').textContent = '';
    $('empty').hidden = false;
    $('empty').textContent = error.message;
  }
}
$('findText').addEventListener('input', () => {
  clearTimeout(findTimer);
  asking++;
  const { length } = $('findText').value.trim();
  if (!length) closeFinder(); else if (length > 1) findTimer = setTimeout(lookFor, 450); // wait for a pause in the typing
});
$('findText').addEventListener('keydown', (event) => {
  if (event.key === 'Escape') { event.preventDefault(); closeFinder(); }
  if (event.key === 'ArrowDown' && open === 'find' && songs.length) { event.preventDefault(); $('list').scrollTop = 0; picked = 0; $('list').focus(); draw(); }
});
$('finder').addEventListener('submit', (event) => { event.preventDefault(); lookFor(); });

/* ---- Home and navigation ---- */

function cover(path) {
  const picture = make('span', 'art');
  setArt(picture, path);
  return picture;
}

function playlistButton(p, click) {
  const button = buttonFor(p.name, null, click);
  button.append(cover(p.image), make('span', 'truncate', p.name));
  return button;
}

function importList() {
  if ($('drawer').open) $('drawer').close();
  popup('add', 'Add a playlist');
}

function drawCards() {
  const strip = $('cards');
  const key = JSON.stringify(state.playlists.map(({ id, name, count, image }) => [id, name, count, image]));
  if (drawCards.key === key) return;
  drawCards.key = key;
  strip.replaceChildren(...state.playlists.map((p, i) => {
    const card = make('div', 'card');
    card.style.setProperty('--hue', (176 + i * 63) % 360);
    const view = buttonFor(p.name, null, () => show(p.id));
    view.className = 'view';
    view.append(cover(p.image), make('strong', 'truncate', p.name), make('span', 'sub', countText(p.count)));
    const play = buttonFor(`Play ${p.name}`, PLAY, () => act({ do: 'from', playlist: p.id, index: 0 }));
    play.className = 'cardPlay';
    card.append(view, play);
    return card;
  }));
  if (!strip.children.length) {
    const add = buttonFor('Add a playlist', ADD, importList);
    add.className = 'firstCard';
    add.append(make('strong', '', 'Add a playlist'), make('span', '', 'Paste a link here. Or skip this and search for any song.'));
    strip.append(add);
  }
  updateArrows('cards');
}

function paintHistory() {
  [...$('history').children].forEach((card, i) => {
    const picture = card.querySelector('.art');
    if (picture) setArt(picture, art.get(i)?.[0]);
  });
}

function drawHistory() {
  const strip = $('history');
  strip.replaceChildren(...songs.map(([title, artist], i) => {
    const card = make('div', 'record');
    const play = buttonFor(`Play ${title}, ${artist}`, null, () => playSong(i));
    play.append(cover(art.get(i)?.[0]), make('strong', 'truncate', title), make('span', 'sub truncate', artist));
    play.addEventListener('pointerdown', () => getReady(i));
    card.append(play, saveButton(i));
    return card;
  }));
  if (!songs.length) strip.append(make('p', '', displayed === null ? 'Loading…' : 'You haven’t played any songs yet.'));
  updateArrows('history');
  wantArt(0, songs.length);
}

function updateArrows(id) {
  const strip = $(id);
  const end = strip.scrollWidth - strip.clientWidth;
  $(id + 'Arrows').hidden = end < 2;
  $(id + 'Left').disabled = strip.scrollLeft < 1;
  $(id + 'Right').disabled = strip.scrollLeft >= end - 1;
}

function setupStrip(id) {
  const strip = $(id);
  const move = (direction) => strip.scrollBy({ left: direction * strip.clientWidth * .9 });
  $(id + 'Left').onclick = () => move(-1);
  $(id + 'Right').onclick = () => move(1);
  strip.addEventListener('scroll', () => updateArrows(id), { passive: true });
  new ResizeObserver(() => updateArrows(id)).observe(strip);
  strip.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    const step = event.key === 'ArrowLeft' ? -1 : 1;
    if (event.target === strip) return move(step);
    const item = event.target.closest('.card, .record');
    const next = step > 0 ? item?.nextElementSibling : item?.previousElementSibling;
    next?.querySelector('button').focus();
  });
  strip.addEventListener('wheel', (event) => {
    if (event.ctrlKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
    const start = strip.scrollLeft;
    strip.scrollLeft += event.deltaY * (event.deltaMode ? 32 : 1);
    if (strip.scrollLeft !== start) event.preventDefault();
  }, { passive: false });
}

function drawSide() {
  if (!state) return;
  for (const id of ['home', 'queue', 'recent']) $(id + 'Button').setAttribute('aria-current', String(id === open));
  $('upNext').classList.toggle('lit', open === 'queue');
  const key = JSON.stringify(state.playlists.map(({ id, name, image }) => [id, name, image]));
  if (drawSide.key !== key) {
    drawSide.key = key;
    $('playlists').replaceChildren(...state.playlists.map((p) => playlistButton(p, () => show(p.id))));
  }
  state.playlists.forEach((p, i) => $('playlists').children[i].setAttribute('aria-current', String(p.id === open)));
  setArt($('cover'), currentList()?.image);
  if (open === 'home') drawCards();
}

function quickSearch(on) {
  $('mobileSearch').hidden = !on;
  $('quick').setAttribute('aria-expanded', String(on));
  if (on) $('findText').focus();
}

function navigation() {
  for (const id of ['library', 'playlists']) {
    const button = $(id + 'Button');
    const expand = (yes) => {
      button.setAttribute('aria-expanded', String(yes));
      $(id).hidden = !yes;
    };
    expand(recall(id) !== 'closed');
    button.onclick = () => {
      expand($(id).hidden);
      remember(id, $(id).hidden ? 'closed' : 'open');
    };
  }
  for (const id of ['home', 'queue', 'recent']) $(id + 'Button').onclick = () => show(id);
  $('upNext').onclick = () => show(open === 'queue' ? 'home' : 'queue');
  $('importList').onclick = importList;
  $('menu').onclick = () => {
    $('drawer').showModal();
    $('menu').setAttribute('aria-expanded', 'true');
  };
  $('closeMenu').onclick = () => $('drawer').close();
  $('drawer').onclose = () => $('menu').setAttribute('aria-expanded', 'false');
  $('drawer').onclick = (event) => { if (event.target === $('drawer')) $('drawer').close(); };
  $('quick').onclick = () => {
    if (open === 'find' && !$('mobileSearch').hidden) closeFinder();
    else quickSearch($('mobileSearch').hidden);
  };
  const small = matchMedia('(width < 860px)');
  const layout = () => {
    if (small.matches) $('drawer').append($('sidebar'));
    else {
      $('drawer').close();
      document.body.prepend($('sidebar'));
    }
    $(small.matches ? 'mobileSearch' : 'desktopSearch').append($('finder'));
    quickSearch(small.matches && open === 'find');
  };
  small.addEventListener('change', layout);
  layout();
  setupStrip('cards');
  setupStrip('history');
}

/* ---- player and polling ---- */

function apply(next, number) {
  if (number < applied) return;
  applied = number;
  state = next;
  stateAt = performance.now();
  const now = state.playing;
  $('nowTitle').textContent = now?.title ?? 'Nothing playing';
  $('nowArtist').textContent = now ? now.artist : 'Join a voice channel and pick a song';
  $('savePlaying').hidden = !now || state.me === null;
  setArt($('nowArt'), now?.image);
  document.body.classList.toggle('on', Boolean(now && !now.paused));
  label($('toggle'), now && !now.paused ? 'Pause' : 'Play');
  $('loop').classList.toggle('lit', state.loop !== 'off');
  $('loop').classList.toggle('one', state.loop === 'song');
  label($('loop'), { off: 'Repeat is off', queue: 'Repeating the queue', song: 'Repeating this song' }[state.loop]);
  $('voice').classList.toggle('lit', state.voice);
  $('voice').setAttribute('aria-pressed', String(state.voice));
  if (performance.now() > volumeHeld) $('volume').value = state.volume;
  tick();

  if (state.me === null) {
    if (open !== 'none') show('none');
    return;
  }
  const list = currentList();
  if (!open || (!list && !['home', 'recent', 'queue', 'find'].includes(open))) {
    show(state.playlists.some((p) => p.id === initial) ? initial : 'home');
    initial = null;
    return;
  }
  drawSide();
  syncStatus(list);
  if (list) $('name').textContent = list.name;
  if (open !== 'find' && (displayed !== versionOf(sourceId()) || (open === 'queue' && songs.length !== state.queue) || (list && songs.length !== list.count))) show(open, true);
  else if (open !== 'home') draw();
}

function tick() {
  const now = state?.playing;
  const running = now && !now.paused && !now.loading;
  const at = now ? Math.min(now.positionMs + (running ? performance.now() - stateAt : 0), now.durationMs || Infinity) : 0;
  $('at').textContent = now?.loading ? 'Loading' : clock(at);
  $('length').textContent = now?.durationMs ? clock(now.durationMs) : '';
  $('fill').style.width = now?.durationMs ? `${at / now.durationMs * 100}%` : '0';
}

/* ---- buttons ---- */

for (const id of ['toggle', 'skip', 'previous', 'shuffle', 'loop', 'voice']) $(id).addEventListener('click', () => act({ do: id }));
$('playAll').addEventListener('click', () => act({ do: 'from', playlist: open, index: 0 }));
/* ---- playlist dialogs ---- */

let saving;
function popup(form, title, subject = '') {
  for (const id of ['create', 'destinations', 'add', 'connectList']) $(id).hidden = form !== id;
  $('problem').hidden = true;
  $('dialogTitle').textContent = title;
  $('subject').hidden = !subject;
  $('subject').textContent = subject;
  if (!$('popup').open) $('popup').showModal();
  if (form === 'report') $('dismiss').focus();
  else $(form).querySelector('input, button')?.focus();
}

function choose(ref, title) {
  saving = ref;
  const create = buttonFor('New playlist', ADD, () => popup('create', 'New playlist', title));
  create.append('New playlist');
  $('destinations').replaceChildren(create, ...state.playlists.map((p) => playlistButton(p, () => submit({ do: 'save', ...ref, target: p.id }))));
  popup('destinations', 'Add to playlist', title);
}

async function submit(body) {
  const dialog = $('popup');
  if (dialog.getAttribute('aria-busy') === 'true') return;
  dialog.setAttribute('aria-busy', 'true');
  $('problem').hidden = true;
  try {
    if (await act(body)) dialog.close();
  } finally {
    dialog.removeAttribute('aria-busy');
  }
}

$('dismiss').onclick = () => $('popup').close();
$('popup').onclose = () => {
  for (const id of ['add', 'connectList', 'create']) $(id).reset();
  $('destinations').replaceChildren();
  saving = null;
};
$('savePlaying').onclick = () => choose({ playlist: 'playing', entry: state.playing.entry }, state.playing.title);
$('create').onsubmit = (event) => {
  event.preventDefault();
  submit({ do: 'create', ...saving, name: $('newName').value });
};
$('add').onsubmit = (event) => {
  event.preventDefault();
  submit({ do: 'add', link: $('link').value });
};

async function syncOpen(link) {
  const playlist = open;
  $('sync').disabled = true;
  $('sync').textContent = 'Syncing…';
  try {
    if (link === undefined) await act({ do: 'sync', playlist });
    else await submit({ do: 'sync', playlist, link });
  } finally {
    $('sync').disabled = false;
    $('sync').textContent = 'Sync';
  }
}
$('report').onclick = () => popup('report', 'Last sync', $('syncStatus').textContent);
$('sync').onclick = () => {
  const list = currentList();
  if (list?.linked) syncOpen();
  else if (list) popup('connectList', 'Sync playlist', list.name);
};
$('connectList').onsubmit = (event) => {
  event.preventDefault();
  syncOpen($('syncLink').value.trim());
};
$('mix').addEventListener('click', () => act({ do: 'mix', playlist: open }));
$('search').addEventListener('input', () => { $('list').scrollTop = 0; filter(); });
$('list').addEventListener('scroll', draw, { passive: true });
new ResizeObserver(() => {
  document.body.style.setProperty('--bar', `${$('list').offsetWidth - $('list').clientWidth}px`); // keeps the headings over their columns
  draw();
}).observe($('list'));

let volumeTimer;
$('volume').addEventListener('input', () => {
  volumeHeld = performance.now() + 2500;
  clearTimeout(volumeTimer);
  volumeTimer = setTimeout(() => act({ do: 'volume', value: Number($('volume').value) }), 150);
});

$('list').addEventListener('keydown', (event) => {
  const moves = { ArrowDown: 1, ArrowUp: -1, PageDown: 8, PageUp: -8 };
  if (event.key in moves) {
    event.preventDefault();
    picked = Math.min(shown.length - 1, Math.max(0, picked + moves[event.key]));
    const top = picked * ROW;
    if (top < $('list').scrollTop) $('list').scrollTop = top;
    if (top + ROW > $('list').scrollTop + $('list').clientHeight) $('list').scrollTop = top + ROW - $('list').clientHeight;
    draw();
    if (event.target !== $('list')) $('rows').querySelector(`[data-at="${picked}"] button`)?.focus();
  } else if (event.key === 'Enter' && shown[picked] !== undefined && event.target === $('list')) playSong(shown[picked]);
});

function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  label($('theme'), theme === 'dark' ? 'Light mode' : 'Dark mode');
  $('theme').setAttribute('aria-pressed', String(theme === 'light'));
  remember('theme', theme);
}
$('theme').onclick = () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
setTheme(document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');

/* ---- starting up ---- */

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  const number = ++order;
  try { apply(await call('state'), number); } catch (error) {
    if (number < applied) return;
    if (error.status === 401) {
      if ($('popup').open) $('popup').close();
      recent = null;
      listRequest++;
      leaveFinder();
      $('home').hidden = true;
      $('collection').hidden = false;
      $('playlists').replaceChildren();
      $('savePlaying').hidden = true;
      drawSide.key = null;
      $('rows').replaceChildren();
      $('name').textContent = 'Reconnecting…';
      $('empty').hidden = $('actions').hidden = $('columns').hidden = $('cover').hidden = $('report').hidden = $('syncStatus').hidden = true;
      $('count').textContent = '';
      state = null;
      open = null;
      await connect().then(async () => apply(await call('state'), ++order)).catch(() => {});
    } else if (state?.playing) state.playing.paused = true;
  } finally { refreshing = false; }
}

async function connect() {
  const instance = new URLSearchParams(location.search).get('instance_id');
  pass = null;
  // Older Discord apps only let the window reach the bot through "/.proxy/".
  let failure;
  for (const base of ['./', './.proxy/']) {
    root = base;
    try {
      const answer = await call('hello', { instance });
      pass = answer.pass;
      initial = answer.open;
      recent = null;
      open = null;
      return;
    } catch (error) { failure = error; if (error.status === 409) break; } // it got through, so the other way won't help
  }
  throw failure;
}

async function start() {
  navigation();
  try {
    const sdk = new window.DiscordSDK(document.body.dataset.app);
    await Promise.race([sdk.ready(), new Promise((r) => { setTimeout(r, 5000); })]);
  } catch { /* opened outside Discord, where connect() explains what to do */ }
  join();
}

async function join() {
  try {
    await connect();
    await refresh();
  } catch (error) {
    $('name').textContent = 'Can\'t connect';
    $('empty').hidden = false;
    const refused = error.status === 400; // trying again won't change the answer
    $('empty').textContent = refused ? error.message : `${error.message} Trying again on its own.`;
    if (!refused) setTimeout(join, 5000);
    return;
  }
  setInterval(tick, 250);
  setInterval(() => { if (!document.hidden) refresh(); }, 1500);
}
start();
