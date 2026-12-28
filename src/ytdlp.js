import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { config, ffmpegPath, ROOT, UserError, ytdlpPath } from './config.js';

const FOUND = 'SKIPPER_FOUND:';
const MISSING = 'The audio helper (yt-dlp) is missing. Run setup again on the computer hosting the bot.';

export const baseArgs = () => [
  '--ignore-config', '--no-warnings', '--no-progress',
  '--js-runtimes', `node:${process.execPath}`,
  '--ffmpeg-location', ffmpegPath(),
  ...(process.env.YOUTUBE_CLIENT ? ['--extractor-args', `youtube:player_client=${process.env.YOUTUBE_CLIENT}`] : []),
  ...(config.cookies ? ['--cookies', path.resolve(ROOT, config.cookies)] : []),
];

/**
 * Looks a song up and downloads it in one go. Resolves as soon as the song is found, while
 * the sound is still arriving in `stream`. Sites block other programs from using their
 * audio addresses, so yt-dlp has to fetch the sound itself.
 */
export function ytdlpFetch(page, { timeoutMs = 60_000 } = {}) {
  // Some songs arrive in pieces that yt-dlp keeps in its working folder, so each download gets its own.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'skipper-'));
  const child = spawn(ytdlpPath(), [
    ...baseArgs(), '--no-playlist', '--fixup', 'never', '-f', 'bestaudio[acodec=opus]/bestaudio/best', '-o', '-',
    // With "-o -" the sound goes to stdout, so this line comes out on stderr.
    '--no-simulate', '--print', `before_dl:${FOUND}%(.{url,duration,is_live,http_headers})j`, '--', page,
  ], { cwd: scratch, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  child.once('close', () => fs.rm(scratch, { recursive: true, force: true, maxRetries: 3 }, () => {}));
  // Holds the whole song in memory, so pausing for an hour can't drop the connection.
  const stream = new PassThrough({ highWaterMark: 64 * 1024 * 1024 });
  const stop = () => { child.kill('SIGKILL'); stream.destroy(); };
  child.stdout.on('error', () => {});
  stream.on('error', () => {});
  child.stdout.pipe(stream);

  return new Promise((resolve, reject) => {
    let text = '';
    let found = false;
    const fail = (error) => { clearTimeout(timer); if (!found) { stop(); reject(error); } };
    const timer = setTimeout(() => fail(new UserError('That took too long to load. Try again in a moment.')), timeoutMs);
    child.on('error', (error) => { fs.rm(scratch, { recursive: true, force: true }, () => {}); fail(error.code === 'ENOENT' ? new UserError(MISSING) : error); });
    child.stderr.on('data', (chunk) => {
      text += chunk;
      const line = !found && text.match(new RegExp(`${FOUND}(.+)\\r?\\n`));
      if (line) {
        found = true;
        clearTimeout(timer);
        text = text.replace(line[0], '');
        resolve({ info: JSON.parse(line[1]), stream, stop, problem: () => text.trim().slice(-1000) });
      }
    });
    child.on('close', (code) => fail(new UserError(explain(text) || `Could not load that song (code ${code}).`)));
  });
}

/** Runs yt-dlp and returns its parsed JSON. Nothing goes through a shell. */
export function ytdlpJson(target, args = [], { timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(ytdlpPath(), [...baseArgs(), ...args, '-J', '--', target], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

    const out = [];
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => { err = (err + chunk).slice(-4000); });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error.code === 'ENOENT'
        ? new UserError(MISSING)
        : error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (signal) return reject(new UserError('That took too long to load. Try again in a moment.'));
      // Playlists with a few unavailable songs exit non-zero but still print JSON.
      try {
        const json = JSON.parse(Buffer.concat(out).toString('utf8'));
        if (code !== 0 && json?.entries && args.includes('--yes-playlist')) json.partial = true;
        if (json) return resolve(json);
      } catch { /* report the real reason below */ }
      reject(new UserError(explain(err) || `Could not load that link (code ${code}).`));
    });
  });
}

function explain(stderr) {
  if (/confirm you.?re not a bot/i.test(stderr)) return 'YouTube is asking the bot to prove it\'s human. See "YouTube blocks the bot" in the README.';
  if (/private/i.test(stderr)) return 'That one is private, so I can\'t open it.';
  if (/unavailable|removed|not available|404/i.test(stderr)) return 'That one is unavailable or was removed.';
  if (/drm/i.test(stderr)) return 'That song is copy-protected, so I can\'t play it from there.';
  return stderr.match(/ERROR: (.{1,200})/)?.[1];
}
