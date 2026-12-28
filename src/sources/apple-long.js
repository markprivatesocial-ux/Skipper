// Read the public Apple Music page in an empty browser profile. Only the page requests more rows.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { UserError } from '../config.js';
import { makeTrack } from '../tracks.js';
import { parseLink } from './index.js';

const IDLE = 15_000;
const LIMIT = 15 * 60_000;

// Shared by linking and reading so even a previously saved address is checked before navigation.
export function appleLink(text) {
  const url = parseLink(String(text));
  if (!url || url.hostname !== 'music.apple.com' || !/^\/(?:[a-z]{2}\/)?playlist\/(?:[^/]+\/)?pl\.[\w-]+\/?$/.test(url.pathname) || url.searchParams.has('i')) {
    throw new UserError('Paste an Apple Music playlist link. In Apple Music, turn on "Show on My Profile", then use Share > Copy Link.');
  }
  return url;
}

function browserPath() {
  const roots = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
  const names = ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe'];
  const files = roots.flatMap((root) => names.map((name) => path.join(root, name)));
  if (process.platform === 'darwin') files.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  if (process.platform === 'linux') files.push('/usr/bin/microsoft-edge', '/usr/bin/google-chrome');
  return files.find((file) => fs.existsSync(file));
}

// This function runs in the page. Read the current rows before scrolling, including rows
// that are about to disappear. Send only new positions back to Skipper.
function collect(from, id) {
  if (location.origin !== 'https://music.apple.com' || location.pathname.split('/').filter(Boolean).at(-1) !== id) return { rows: [] };
  const list = document.querySelector('[data-testid="tracklist"]');
  if (!list) return { rows: [] };
  const items = list.querySelectorAll('[data-testid="track-list-item"], .songs-list-row');
  const rows = [];
  for (let i = 0; i < items.length; i++) {
    const row = items[i];
    const index = Number(row.dataset.row ?? i);
    if (index < from) continue;
    const field = (name) => row.querySelector(`[data-testid="${name}"]`);
    const title = field('track-title');
    const artist = field('track-column-secondary') || field('track-title-by-line');
    const album = field('track-column-tertiary');
    const time = field('track-duration') || row.querySelector('time');
    const url = title?.closest('a')?.href || '';
    rows.push({ index, title: title?.textContent.trim(), artist: artist?.textContent.trim(),
      album: album?.textContent.trim(), time: time?.textContent.trim(), url });
  }
  const done = Boolean(document.querySelector('.tracklist-footer'));
  if (!done && items.length) {
    items[items.length - 1].scrollIntoView();
    const scroller = document.querySelector('#scrollable-page') ?? document.scrollingElement;
    scroller.scrollTop = scroller.scrollHeight;
  }
  return { rows, done };
}

function asTrack({ title, artist, album, time, url }) {
  const link = /^https:\/\/music\.apple\.com\//.test(url) ? url : '';
  const appleId = link.match(/[?&]i=(\d+)/)?.[1] ?? link.match(/\/(\d+)(?:[?#]|$)/)?.[1];
  const seconds = /^\d+(:\d\d){1,2}$/.test(time) ? time.split(':').reduce((n, part) => n * 60 + Number(part), 0) : 0;
  const track = makeTrack({ title, artist, album, durationMs: seconds * 1000, url: link, source: 'apple' });
  if (appleId) track.appleId = appleId;
  return track;
}

// The debugging port belongs to this temporary profile. Never attach to a normal browser.
function openBrowser() {
  const exe = browserPath();
  if (!exe) throw new Error('No Edge or Chrome');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'skipper-apple-'));
  let child, socket, exited;
  let next = 0;
  const replies = new Map();
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) return reject(new Error('Browser closed'));
    const id = ++next;
    replies.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  async function start(url, signal) {
    child = spawn(exe, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-sync',
      '--disable-background-networking', '--disable-extensions', '--disable-remote-fonts', '--blink-settings=imagesEnabled=false',
      '--mute-audio', '--autoplay-policy=user-gesture-required', '--window-size=1200,2000',
      '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
    ], { stdio: 'ignore', windowsHide: true });
    exited = new Promise((resolve) => { child.once('error', resolve); child.once('exit', resolve); });
    if (!child.pid) throw new Error('Could not start browser');
    process.once('exit', kill); // Skipper may stop before the reading does
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW); } catch { /* already closed */ }
    const file = path.join(profile, 'DevToolsActivePort');
    let page;
    while (!page) {
      signal.throwIfAborted();
      if (child.exitCode !== null) throw new Error('Browser exited');
      await wait(100, null, { signal });
      if (!fs.existsSync(file)) continue;
      const port = fs.readFileSync(file, 'utf8').split('\n')[0].trim();
      if (!/^\d+$/.test(port)) continue;
      const response = await fetch(`http://127.0.0.1:${port}/json`, { signal, redirect: 'error' });
      page = (await response.json()).find((t) => t.type === 'page' && t.url === 'about:blank');
      if (page && !page.webSocketDebuggerUrl.startsWith(`ws://127.0.0.1:${port}/devtools/page/`)) throw new Error('Unexpected browser endpoint');
    }
    signal.throwIfAborted();
    socket = new WebSocket(page.webSocketDebuggerUrl);
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      const reply = replies.get(message.id);
      if (!reply) return;
      replies.delete(message.id);
      if (message.error) reply.reject(new Error(message.error.message));
      else reply.resolve(message.result);
    };
    socket.onclose = () => {
      for (const reply of replies.values()) reply.reject(new Error('Browser closed'));
      replies.clear();
    };
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error('Browser failed to connect')); });
    await send('Network.setBlockedURLs', { urls: ['*.woff*', '*.ttf*', '*.otf*', '*.mp4*', '*.m4v*', '*.webm*', '*.m3u8*', '*.m4s*'] });
    const result = await send('Page.navigate', { url });
    if (result.errorText) throw new Error('Playlist unavailable');
  }
  async function read(from, id) {
    const expression = `(${collect})(${from}, ${JSON.stringify(id)})`;
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true });
    if (exceptionDetails || !result.value) throw new Error('Cannot read playlist');
    return result.value;
  }
  const kill = () => child.kill();
  async function close() {
    process.off('exit', kill);
    if (socket?.readyState === WebSocket.OPEN) send('Browser.close').catch(() => {});
    if (child?.pid) {
      await Promise.race([exited, wait(1200, null, { ref: false })]);
      if (child.exitCode === null && !child.signalCode) { child.kill(); await exited; }
    }
    socket?.close();
    await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  }
  return { start, read, close };
}

// A hung browser command must obey the same deadline as a page that stops growing.
export async function readApplePlaylist(link, { signal, progress = () => {}, open = openBrowser, now = Date.now, sleep = wait } = {}) {
  const address = appleLink(link);
  const parts = address.pathname.split('/').filter(Boolean);
  const id = parts.at(-1);
  const country = /^[a-z]{2}$/.test(parts[0]) ? parts[0] : 'us';
  const url = `https://music.apple.com/${country}/playlist/x/${id}`;
  const rows = new Map();
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal?.addEventListener('abort', stop, { once: true });
  const end = now() + LIMIT;
  let idle = now() + IDLE;
  let timer, browser, status = 'incomplete';
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(stop, Math.max(0, Math.min(end, idle) - now()));
  };
  const aborted = new Promise((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
  });
  try {
    signal?.throwIfAborted();
    browser = open();
    arm();
    await Promise.race([browser.start(url, controller.signal), aborted]);
    while (now() < Math.min(end, idle)) {
      const page = await Promise.race([browser.read(rows.size, id), aborted]);
      const before = rows.size;
      for (const row of page.rows) {
        if (Number.isSafeInteger(row.index) && row.index >= 0 && row.title && !rows.has(row.index)) rows.set(row.index, asTrack(row));
      }
      if (rows.size > before) {
        idle = now() + IDLE;
        arm();
        progress(rows.size);
      }
      if (page.done && rows.size) {
        if (rows.size === Math.max(...rows.keys()) + 1) status = 'footer';
        break;
      }
      await sleep(Math.min(700, Math.max(0, Math.min(end, idle) - now())), null, { signal: controller.signal });
    }
  } catch {
    // A closed window, timeout or connection failure still leaves useful rows.
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    try { await browser?.close(); } catch (error) { console.error('Apple playlist browser cleanup failed:', error.code); }
  }
  if (signal?.aborted) status = 'stopped';
  else if (!rows.size) status = 'unavailable';
  else if (status !== 'footer' && now() >= end) status = 'limit';
  return { tracks: [...rows].sort(([a], [b]) => a - b).map(([, track]) => track), status };
}
