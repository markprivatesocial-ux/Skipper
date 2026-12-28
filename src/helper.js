// A yt-dlp that stays running, so songs start in about a second instead of ten. If anything here
// fails, sources/index.js goes back to starting yt-dlp separately for that song.
import { spawn } from 'node:child_process';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { ROOT, ytdlpPath } from './config.js';
import { baseArgs } from './ytdlp.js';

const ADDON = path.join(ROOT, 'src', 'helper');
// Songs are looked up the complete, normal way. Skipping YouTube's video page makes it ask for proof of being human.
// Only the lists of extra video qualities are left out, because a music bot never uses them.
const LIGHT = ['youtube:skip=hls,dash,translated_subs', 'youtubetab:skip=webpage'];
const PART = 8 * 1024 * 1024; // YouTube slows down anyone who asks for a whole song at once
const HOLD = 64 * 1024 * 1024;

let helper = null;
let nextId = 1;
let stoppedAt = 0;

/** Starts the helper if it isn't running. Safe to call any time. */
export function startHelper() {
  if (helper || Date.now() - stoppedAt < 5000) return helper;
  const child = spawn(ytdlpPath(), [
    ...baseArgs(), '--quiet', '--socket-timeout', '6', '--extractor-retries', '1',
    ...LIGHT.flatMap((a) => ['--extractor-args', a]), '--plugin-dirs', ADDON, 'skipper:serve',
  ], { cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const mine = { child, waiting: new Map(), trouble: '' };
  helper = mine;
  const gone = () => {
    if (helper === mine) { helper = null; if (!mine.retired) stoppedAt = Date.now(); }
    for (const { reject } of mine.waiting.values()) reject(new Error(mine.trouble.trim() || 'The audio helper stopped.'));
    mine.waiting.clear();
  };
  child.on('error', gone);
  child.on('close', gone);
  child.stdin.on('error', () => {});
  child.stderr.on('data', (chunk) => { mine.trouble = (mine.trouble + chunk).slice(-500); });
  createInterface({ input: child.stdout }).on('line', (line) => {
    let answer;
    try { answer = JSON.parse(line); } catch { return; }
    const job = mine.waiting.get(answer.id);
    if (!job) return;
    mine.waiting.delete(answer.id);
    if (answer.error) job.reject(new Error(answer.error)); else job.resolve(answer.ok);
    if (mine.retired && !mine.waiting.size) child.stdin.end();
  });
  return mine;
}

/** After a yt-dlp update: the next song uses the new version, and the old one closes when it's done. */
export function replaceHelper() {
  const old = helper;
  if (old) {
    old.retired = true;
    helper = null;
    if (!old.waiting.size) old.child.stdin.end();
  }
  stoppedAt = 0;
  startHelper();
}

export function stopHelper() { helper?.child.kill(); }

function ask(what, details, { rank = 0, timeoutMs = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    const running = startHelper();
    if (!running) { reject(new Error('The audio helper isn\'t running.')); return; }
    const id = nextId++;
    const timer = setTimeout(() => { running.waiting.delete(id); reject(new Error('The audio helper took too long.')); }, timeoutMs);
    const end = (settle) => (value) => { clearTimeout(timer); settle(value); };
    running.waiting.set(id, { resolve: end(resolve), reject: end(reject) });
    running.child.stdin.write(`${JSON.stringify({ id, do: what, what: details, rank, detail: lookupSteps.on })}\n`);
  });
}

/** YouTube search results, as yt-dlp entries. `rank` 1 waits behind songs someone is waiting for. */
export const quickSearch = async (query, count, rank) => (await ask('search', `ytsearch${count}:${query}`, { rank })).entries;

/* ---- where a song's audio is ---- */

export const lookupSteps = { on: false }; // the speed test uses this to show each step
const known = new Map(); // page -> { until, details }
const KEEP_MS = 60 * 60_000;

/** One cache key for links to the same video, including links copied from a playlist. */
export function videoPage(page) {
  const url = new URL(page);
  let id;
  if (/(^|\.)youtu\.be$/.test(url.hostname)) id = url.pathname.split('/')[1];
  else if (/(^|\.)youtube\.com$/.test(url.hostname)) {
    if (url.pathname === '/watch') id = url.searchParams.get('v');
    else id = url.pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)/)?.[1];
  }
  return id && /^[\w-]+$/.test(id) ? 'https://www.youtube.com/watch?v=' + id : null;
}

export function cachedLookup(page) {
  const old = known.get(videoPage(page) ?? page);
  if (old && old.until > Date.now()) return old.details;
}

/** Looks up where a YouTube page's audio is. Remembered for a while, so songs can be looked up early. */
export function quickLookup(page, rank = 0) {
  const cached = cachedLookup(page);
  if (cached) return cached;
  page = videoPage(page) ?? page;
  const entry = { until: Date.now() + KEEP_MS };
  entry.details = ask('song', page, { rank }).then((info) => {
    if (!info.url || info.is_live) throw new Error('No simple audio address');
    const expires = Number(new URL(info.url).searchParams.get('expire')) * 1000;
    if (expires) entry.until = Math.min(entry.until, expires - 10 * 60_000);
    return info;
  });
  entry.details.catch(() => { if (known.get(page) === entry) known.delete(page); });
  known.delete(page);
  known.set(page, entry);
  if (known.size > 500) known.delete(known.keys().next().value);
  return entry.details;
}

/* ---- getting the audio ---- */

const agent = new https.Agent({ keepAlive: true, maxSockets: 8 });
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

function request(url, headers, from, to, signal) {
  // YouTube ties the address to the internet address that asked for it, so use the same kind (IPv4 or IPv6).
  const family = url.searchParams.get('ip')?.includes(':') ? 6 : url.searchParams.get('ip') ? 4 : 0;
  return new Promise((resolve, reject) => {
    const client = quickAudio.http ?? https; // tests use a plain local server
    const call = client.get(url, { headers: { ...headers, range: `bytes=${from}-${to}` }, family, signal, ...(client === https ? { agent } : {}) }, resolve);
    call.setTimeout(8000, () => call.destroy(new Error('The connection stalled')));
    call.on('error', reject);
  });
}

/**
 * Starts downloading a song. Resolves once the first part is really arriving, so a refused
 * download fails here, where another way can still be tried.
 */
export async function quickAudio(page, lookup = quickLookup(page)) {
  const info = await lookup;
  const early = (info.available_at ?? 0) * 1000 - Date.now();
  if (early > 0) await wait(Math.min(early, 20_000)); // YouTube sometimes asks for a pause first, like an ad would take

  const url = new URL(info.url);
  const stop = new AbortController();
  const stream = new PassThrough({ highWaterMark: HOLD }); // the whole song, so a long pause can't drop it
  stream.on('error', () => {});
  let problem = '';

  const open = async (from) => {
    const response = await request(url, info.http_headers, from, from + PART - 1, stop.signal);
    if (response.statusCode === 416 && from > 0) { response.resume(); return null; } // that was the end
    if (response.statusCode !== 206 && response.statusCode !== 200) {
      response.resume();
      known.delete(videoPage(page) ?? page);
      throw new Error(`YouTube refused the download (${response.statusCode})`);
    }
    return response;
  };
  let part;
  try { part = await open(0); } catch (error) { stream.destroy(); throw error; }

  (async () => {
    let at = 0;
    let slips = 0;
    let total = Infinity;
    while (part) {
      total = Number(part.headers['content-range']?.split('/')[1]) || (part.statusCode === 200 ? Number(part.headers['content-length']) : 0) || total;
      try {
        for await (const chunk of part) {
          at += chunk.length;
          slips = 0;
          if (!stream.write(chunk)) await new Promise((r) => { stream.once('drain', r); stream.once('close', r); });
          if (stream.destroyed) return;
        }
        if (at >= total) break;
        part = await open(at);
      } catch (error) {
        // The connection dropped, so carry on from the same place.
        if (stop.signal.aborted) return;
        if (++slips > 3) { problem = error.message; break; }
        await wait(300 * slips);
        part = await open(at).catch((e) => { problem = e.message; return null; });
      }
    }
    stream.end();
  })().catch((error) => { problem = error.message; stream.end(); });

  return {
    info, stream, problem: () => problem,
    stop: () => { stop.abort(); stream.destroy(); },
  };
}
