// Runs the real command code against a stand-in for Discord.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'skipper-data-'));
process.env.SKIPPER_DATA_DIR = folder;
const { handleInteraction, definitions } = await import('../src/commands.js');
const { storeFor } = await import('../src/store.js');
const { playerPanel, queueView } = await import('../src/ui.js');
const { popup, popupId, readPopupId } = await import('../src/popup.js');
const { settingsFor } = await import('../src/people.js');
globalThis.fetch = async () => new Response('', { status: 404 }); // no real network in tests
const { Player } = await import('../src/player.js');
after(() => fs.rmSync(folder, { recursive: true, force: true }));

const songs = (n) => Array.from({ length: n }, (_, i) => ({ title: `Song ${i + 1} ${'long '.repeat(40)}`, artist: `[Artist]* ${i % 7}`, durationMs: 200_000, url: `https://open.spotify.com/track/${i}`, source: 'spotify', playable: false }));

/** Discord rejects messages that break these rules, so check them here. */
function checkMessage(view) {
  const json = JSON.parse(JSON.stringify(view));
  assert.ok((json.components ?? []).length <= 5);
  const ids = [];
  for (const { components } of json.components ?? []) {
    assert.ok(components.length >= 1 && components.length <= 5);
    for (const c of components) {
      assert.ok(c.custom_id.length <= 100, c.custom_id);
      ids.push(c.custom_id);
      assert.ok(c.options === undefined || (c.options.length >= 1 && c.options.length <= 25));
      for (const o of c.options ?? []) assert.ok(o.label.length <= 100 && (o.description ?? '').length <= 100);
      assert.ok(c.type !== 2 || c.label || c.emoji);
    }
  }
  assert.equal(new Set(ids).size, ids.length, 'button IDs must be unique');
  for (const e of json.embeds ?? []) assert.ok((e.description ?? '').length <= 4096);
  return json;
}

function interaction(kind, props = {}, options = {}) {
  const log = [];
  const record = (name) => async (value) => { log.push([name, value]); if (value?.embeds) checkMessage(value); };
  return {
    log, guildId: '123', user: { id: '42' }, member: { voice: { channel: null, channelId: null } }, memberPermissions: { has: () => false }, channel: null,
    inCachedGuild: () => true, isAutocomplete: () => kind === 'autocomplete', isChatInputCommand: () => kind === 'slash',
    isButton: () => kind === 'button', isStringSelectMenu: () => kind === 'menu', isModalSubmit: () => kind === 'modal',
    options: { getString: (k) => options[k] ?? null, getBoolean: (k) => options[k] ?? null, getAttachment: (k) => options[k] ?? null, getInteger: (k) => options[k] ?? null, getSubcommand: () => options.sub, getFocused: () => options.typed ?? '' },
    async deferReply(o) { this.deferred = true; this.quiet = Boolean(o?.flags); }, async deferUpdate() { this.deferred = true; },
    editReply: record('editReply'), reply: record('reply'), followUp: record('followUp'), update: record('update'), showModal: record('modal'), deleteReply: record('deleteReply'), respond: record('respond'),
    ...props,
  };
}
const run = async (...args) => { const i = interaction(...args); await handleInteraction(i); return i.log; };
const text = (log) => JSON.stringify(log);

test('commands are well formed', () => {
  assert.equal(new Set(definitions.map((d) => d.name)).size, definitions.length);
  for (const d of definitions) assert.ok(d.description.length <= 100);
});

test('every view fits Discord\'s limits, at every page', async () => {
  const store = storeFor('999').for('1');
  const { id } = store.add({ name: 'x'.repeat(80), url: 'https://open.spotify.com/playlist/1', source: 'spotify', tracks: songs(130) });
  const empty = store.add({ name: 'Empty', source: 'custom', tracks: [] });
  for (const page of [-1, 0, 5, 12, 99]) {
    for (const search of ['', 'song 1', 'ü|😀'.repeat(12), 'nothing matches']) {
      for (const settings of [false, true]) checkMessage(await popup({ store, userId: '1', state: { id, page, search }, settings }));
    }
  }
  checkMessage(await popup({ store, userId: '1', state: { id: empty.id, page: 0, search: '' } }));
  checkMessage(await popup({ store, userId: '1', state: { id: 'all', page: 0, search: '' } }));
  checkMessage(await popup({ store: storeFor('998').for('1'), userId: '1', state: { id: 'all', page: 0, search: '' } }));
  const player = new Player({ resolveAudio: () => new Promise(() => {}) });
  checkMessage(playerPanel(player, {}));
  player.add(songs(60));
  checkMessage(playerPanel(player, { voiceOn: true, heard: { name: 'Al', text: 'next song' } }));
  for (let page = 0; page < 4; page++) checkMessage(queueView(player, page));
  player.destroy();
});

test('the place in the pop-up survives the round trip through a button', () => {
  const state = { id: 'abcd1234', page: 12, search: 'a|b ü' };
  assert.deepEqual(readPopupId(popupId('next', state)), { what: 'next', state });
});

const press = async (view, match, extra = {}) => {
  const all = JSON.parse(JSON.stringify(view.components)).flatMap((r) => r.components);
  const found = all.find((c) => c.custom_id.startsWith(`m|${match}|`));
  assert.ok(found, `no ${match} button`);
  assert.ok(!found.disabled, `${match} is disabled`);
  return run(extra.values ? 'menu' : 'button', { customId: found.custom_id, ...extra });
};

test('scrolling, searching and changing settings in the pop-up', async () => {
  storeFor('123').for('42').add({ name: 'Gym', tracks: songs(60), source: 'spotify', url: 'https://open.spotify.com/playlist/1' });
  let [[, view]] = await run('slash', { commandName: 'playlist' }, { sub: 'browse' });
  assert.equal(view.files.length, 1);
  [[, view]] = await press(view, 'open0');
  assert.match(text(view), /pick9/);
  assert.match(view.files[0].description, /^1\. Song 1/);
  [[, view]] = await press(view, 'next');
  assert.match(view.files[0].description, /^11\. Song 11/);
  const [[kind, modal]] = await press(view, 'find');
  assert.equal(kind, 'modal');
  [[, view]] = await run('modal', { customId: modal.toJSON().custom_id, fields: { getTextInputValue: () => 'song 5' } });
  assert.match(view.files[0].description, /^5\. Song 5 .*50\. Song 50/);
  [[, view]] = await press(view, 'clear');
  const [[, page]] = await press(view, 'goto');
  [[, view]] = await run('modal', { customId: page.toJSON().custom_id, fields: { getTextInputValue: () => '6' } });
  assert.match(view.files[0].description, /^51\. Song 51/);
  [[, view]] = await press(view, 'settings');
  [[, view]] = await press(view, 'set-theme', { values: ['light'] });
  [[, view]] = await press(view, 'set-view', { values: ['large'] });
  assert.deepEqual([settingsFor('42').theme, settingsFor('42').view, settingsFor('7').theme], ['light', 'large', 'album']);
  [[, view]] = await press(view, 'set-theme', { values: ['__proto__'] });
  assert.equal(settingsFor('42').theme, 'light');
  [[, view]] = await press(view, 'done');
  assert.doesNotMatch(text(view), /pick5"|pick55\|/);
  assert.equal((await press(view, 'close'))[0][0], 'deleteReply');
  assert.match(text(await run('autocomplete', {}, { typed: 'gy' })), /Gym \(60 songs\)/);
});

test('importing a file has no song limit', async () => {
  const lines = Array.from({ length: 25_000 }, (_, i) => `Artist ${i} - Song ${i}`).join('\n');
  const offline = globalThis.fetch;
  globalThis.fetch = async () => new Response(lines);
  const log = await run('slash', { commandName: 'playlist' }, { sub: 'import', file: { url: 'https://cdn.discordapp.com/x', name: 'My_list.txt', size: lines.length } });
  globalThis.fetch = offline;
  assert.match(text(log), /My list\*\* with 25000 songs/);
  assert.equal(storeFor('123').for('42').get('My list').tracks.length, 25_000);
});

test('clear messages when something is not possible', async () => {
  assert.match(text(await run('slash', { commandName: 'play' }, { song: 'x' })), /Join a voice channel first/);
  assert.match(text(await run('slash', { commandName: 'skip' })), /not playing anything/);
  assert.match(text(await run('button', { customId: 'p|skip' })), /not playing anything/);

  // Any song can be typed, with no playlist and nothing playing.
  const [[kind, form]] = await run('button', { customId: 'p|song' });
  assert.equal(kind, 'modal');
  const answer = (value) => ({ customId: form.toJSON().custom_id, fields: { getTextInputValue: () => value } });
  assert.match(text(await run('modal', answer('Blinding Lights The Weeknd'))), /Join a voice channel first/);
  assert.match(text(await run('modal', answer('  '))), /Type a song name/);
  assert.ok(checkMessage(playerPanel({ current: null }, {})).components[0].components.some((c) => c.custom_id === 'p|song'));
  assert.match(text(await run('slash', { commandName: 'playlist' }, { sub: 'play', name: 'nope' })), /don't have a playlist called/);
  assert.match(text(await run('slash', { commandName: 'playlist' }, { sub: 'add', link: 'hello' })), /isn't a link/);
  const id = storeFor('123').for('42').get('Gym').id;
  assert.match(text(await run('button', { customId: popupId('all', { id, page: 0, search: '' }) })), /Join a voice channel first/);
  assert.match(text(await run('slash', { commandName: 'playlist', user: { id: '7' } }, { sub: 'delete', name: 'Gym' })), /don't have a playlist called/);
  assert.match(text(await run('slash', { commandName: 'playlist' }, { sub: 'delete', name: 'Gym' })), /Deleted/);
  assert.match(text(await run('slash', { commandName: 'help' })), /Skipper, pause/);
  assert.match(text(await run('button', { customId: 'b|next|x|0|n|' })), /older version/);
});

test('settings and playlists are saved to disk', async () => {
  await run('slash', { commandName: 'voice' }, { sub: 'name', required: false });
  await run('slash', { commandName: 'voice' }, { sub: 'ignoreme' });
  storeFor('123').for('42').add({ name: 'Kept', tracks: songs(2), source: 'custom' });
  const saved = JSON.parse(fs.readFileSync(path.join(folder, 'servers', '123.json'), 'utf8'));
  assert.equal(saved.settings.nameOptional, true);
  assert.deepEqual(saved.settings.ignored, ['42']);
  assert.ok(Object.values(saved.playlists).some((p) => p.name === 'Kept')); // IDs are random, so the order isn't fixed
});

test('buttons and views allow for the Discord window', async (t) => {
  // Without this, the result depends on whether this computer has Tailscale on, and the test would open it.
  const exists = fs.existsSync;
  t.mock.method(fs, 'existsSync', (file) => !String(file).includes('Tailscale') && exists(file));
  let opened = 0;
  const i = interaction('button', { customId: 'w|open', launchActivity: async () => { opened++; } });
  await handleInteraction(i);
  assert.equal(opened, 1);
  const player = new Player({ resolveAudio: () => new Promise(() => {}) });
  player.add(songs(2));
  assert.equal(checkMessage(playerPanel(player, { hasWindow: true })).components.length, 3);
  player.destroy();
});

test('playlists are private: a friend cannot see, open, play or change yours', async () => {
  const mine = storeFor('123').for('42').add({ name: 'Secret mix', tracks: songs(3), source: 'custom' });
  const friend = { user: { id: '77' }, member: { voice: { channel: null, channelId: null } } };
  const tries = [
    run('slash', { commandName: 'playlist', ...friend }, { sub: 'browse' }),
    run('slash', { commandName: 'playlist', ...friend }, { sub: 'browse', name: 'Secret mix' }),
    run('slash', { commandName: 'playlist', ...friend }, { sub: 'browse', name: mine.id }), // even knowing its ID
    run('slash', { commandName: 'playlist', ...friend }, { sub: 'play', name: mine.id }),
    run('slash', { commandName: 'playlist', ...friend }, { sub: 'refresh', name: mine.id }),
    run('slash', { commandName: 'playlist', ...friend }, { sub: 'delete', name: mine.id }),
    run('button', { customId: `o|${mine.id}`, ...friend }),
    run('button', { customId: popupId('all', { id: mine.id }), ...friend }),
    run('button', { customId: popupId('pick0', { id: mine.id }), ...friend }),
    run('modal', { customId: popupId('search', { id: mine.id }), fields: { getTextInputValue: () => 'song' }, ...friend }),
    run('autocomplete', friend, { typed: '' }),
  ];
  for (const log of await Promise.all(tries)) assert.doesNotMatch(text(log).replace(/called “[^”]*”/g, ''), /Secret mix|Song 1/);
  assert.equal(storeFor('123').for('42').get(mine.id).tracks.length, 3, 'still there');
  for (const nobody of [null, undefined, '']) assert.deepEqual(storeFor('123').for(nobody).list(), []);

  // Both can use the same name, and each gets their own.
  storeFor('123').for('77').add({ name: 'Secret mix', tracks: songs(1), source: 'custom' });
  assert.equal(storeFor('123').for('77').get('secret mix').tracks.length, 1);
  assert.equal(storeFor('123').for('42').get('secret mix').tracks.length, 3);
});

test('replies about playlists are only shown to the person who asked', async () => {
  const i = interaction('slash', { commandName: 'playlist' }, { sub: 'delete', name: 'Kept' });
  await handleInteraction(i);
  assert.equal(i.quiet, true);
});

test('only a real Discord signature proves who is looking at the window', async () => {
  const { signedPerson, readPublicKey } = await import('../src/window-server.js');
  const { generateKeyPairSync, sign } = await import('node:crypto');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const known = readPublicKey(publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('hex'));
  const now = Date.now();
  const at = Math.floor(now / 1000);
  const headersFor = (changes = {}, key = privateKey) => {
    const bytes = Buffer.from(JSON.stringify({ application_id: '9', user_id: '42', created_at: at, expires_at: at + 43_200, ...changes }));
    return { 'x-discord-proxy-payload': bytes.toString('base64'), 'x-signature-timestamp': String(changes.created_at ?? at), 'x-signature-ed25519': sign(null, bytes, key).toString('base64') };
  };
  assert.equal(signedPerson(headersFor(), known, '9', now), '42');
  const forged = { ...headersFor(), 'x-discord-proxy-payload': headersFor({ user_id: '77' })['x-discord-proxy-payload'] };
  assert.equal(signedPerson(forged, known, '9', now), null, 'changed payload');
  assert.equal(signedPerson(headersFor({}, generateKeyPairSync('ed25519').privateKey), known, '9', now), null, 'someone else\'s key');
  assert.equal(signedPerson(headersFor({ expires_at: at - 5 }), known, '9', now), null, 'expired');
  assert.equal(signedPerson(headersFor({ application_id: '8' }), known, '9', now), null, 'another app');
  assert.equal(signedPerson({ ...headersFor(), 'x-signature-timestamp': '1' }, known, '9', now), null, 'wrong time');
  assert.equal(signedPerson({}, known, '9', now), null, 'nothing');
});

test('the window\'s files get a new address whenever they change', async () => {
  const { stampFiles } = await import('../src/window-server.js');
  const page = stampFiles(fs.readFileSync(new URL('../src/window/index.html', import.meta.url), 'utf8'));
  for (const name of ['app.css', 'sdk.js', 'app.js']) assert.match(page, new RegExp(`"${name.replace('.', '\\.')}\\?v=[0-9a-f]{10}"`));
});

test('only the owner can see, connect or sync a playlist in the window', async (t) => {
  const { act, describe, listOf } = await import('../src/window-server.js');
  const guild = { id: '777', name: 'Test', members: { fetch: async (id) => ({ id }), cache: new Map() } };
  const owner = { userId: '42' };
  const friend = { userId: '77' };
  const shelf = storeFor(guild.id).for(owner.userId);
  const mine = shelf.add({ name: 'Private mix', source: 'custom', tracks: [{ ...songs(1)[0], image: '' }] });
  const link = 'https://music.apple.com/us/playlist/favorites/pl.abc';
  const body = { do: 'sync', playlist: mine.id };
  const page = [{ title: 'New', subtitleLinks: [{ title: 'Artist' }], duration: 10 }];
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(
    `<meta name="description" content="Mix · 3,077 songs"><script id="serialized-server-data">${JSON.stringify(page)}</script>`));
  assert.equal(describe(guild, owner).playlists[0].linked, false);
  await assert.rejects(act(friend, guild, { ...body, link }), /deleted/);
  await assert.rejects(act({}, guild, { ...body, link }), /tell who you are/);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(mine.follow, undefined);
  assert.match((await act(owner, guild, { ...body, link })).say, /Added 1 song/);
  assert.equal(mine.follow, link);
  const status = describe(guild, owner).playlists[0];
  assert.equal(status.linked, true);
  assert.match(status.lastCheck.message, /Apple showed 1 of 3,077 songs/);
  assert.equal(listOf(guild, friend, mine.id), null);
  assert.deepEqual(describe(guild, friend).playlists, []);
  await assert.rejects(act(friend, guild, body), /deleted/);
  assert.equal(fetch.mock.callCount(), 1);
  assert.match((await act(owner, guild, body)).say, /No changes/);
  assert.equal(mine.tracks.length, 2);
  const refresh = interaction('slash', { guildId: guild.id, commandName: 'playlist' }, { sub: 'refresh', name: mine.name });
  await handleInteraction(refresh);
  assert.equal(refresh.quiet, true);
  assert.match(text(refresh.log), /Apple showed 1 of 3,077 songs/);
});

// Exercise the actual window script with a small stand-in for the DOM. No browser or Discord launch.
test('the window retries failed loads, ignores late answers and keeps queue covers and selection', async () => {
  const { runInNewContext } = await import('node:vm');
  const elements = new Map();
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, {
      dataset: {}, style: {}, value: '', classList: { toggle() {}, remove() {} },
      addEventListener() {}, setAttribute() {}, replaceChildren() {},
    });
    return elements.get(id);
  };
  const script = fs.readFileSync(new URL('../src/window/app.js', import.meta.url), 'utf8');
  const app = runInNewContext(script.replace(/start\(\);\s*$/, `
    initial = 'mix'; // simulate an explicit /playlist browse instead of starting at Home
    draw = drawSide = () => {};
    ({
      use(fn) { call = fn; },
      apply, show, refresh,
      select() { picked = 1; art.set(1, ['cover']); },
      read() { return { displayed, title: songs[0]?.[0], picked, cover: art.get(shown[picked])?.[0] }; }
    })
  `), {
    document: { getElementById: get, body: get('body'), documentElement: get('html') },
    performance, clearTimeout, ResizeObserver: class { observe() {} },
  });
  const state = (version) => ({ playlists: [{ id: 'mix', name: 'Mix', count: 1, version }], queueVersion: 1, queue: 2, index: 0 });
  const list = (version, title) => ({ tracks: [[title, 'Artist']], version });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  app.use(async () => list(4, 'Old'));
  app.apply(state(4), 1);
  await settle();
  assert.equal(app.read().displayed, 4);
  app.use(async () => { throw new Error('offline'); });
  app.apply(state(5), 2);
  await settle();
  assert.equal(app.read().displayed, 4);
  const slow = Promise.withResolvers();
  let calls = 0;
  app.use(() => { calls++; return slow.promise; });
  app.apply(state(5), 3);
  app.apply(state(5), 4);
  assert.equal(calls, 1);
  slow.resolve(list(5, 'New'));
  await settle();
  assert.equal(app.read().title, 'New');
  const late = Promise.withResolvers();
  app.use(() => late.promise);
  const first = app.show('mix');
  app.use(async () => list(6, 'Newest'));
  await app.show('mix');
  late.resolve(list(5, 'Late'));
  await first;
  assert.equal(app.read().title, 'Newest');
  const rows = [1, 2].map((id) => ['Same', 'Band', '', 0, id]);
  app.use(async () => ({ tracks: rows, version: 1 }));
  await app.show('queue');
  assert.ok(get('playAll').hidden && get('mix').hidden && get('sync').hidden);
  app.select();
  app.use(async () => ({ tracks: [...rows].reverse(), version: 2 }));
  await app.show('queue', true);
  assert.equal(app.read().picked, 0);
  assert.equal(app.read().cover, 'cover');
  await app.show('none');
  assert.ok(get('playAll').hidden && get('mix').hidden && get('sync').hidden);
  const poll = Promise.withResolvers();
  calls = 0;
  app.use(() => { calls++; return poll.promise; });
  const refreshing = app.refresh();
  await app.refresh();
  assert.equal(calls, 1);
  poll.resolve({ ...state(6), me: null }); // keep the "Who's there?" screen open during this poll
  await refreshing;
});
