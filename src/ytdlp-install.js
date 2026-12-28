import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BIN_DIR, ytdlpPath, YTDLP_VERSION_FILE } from './config.js';

const RELEASES = 'https://github.com/yt-dlp/yt-dlp/releases';
// The Windows builds come as folders, because the single-file version unpacks itself on every start.
const FILES = {
  'win32-x64': 'yt-dlp_win.zip', 'win32-arm64': 'yt-dlp_win_arm64.zip',
  'darwin-x64': 'yt-dlp_macos', 'darwin-arm64': 'yt-dlp_macos',
  'linux-x64': 'yt-dlp_linux', 'linux-arm64': 'yt-dlp_linux_aarch64',
};
const windows = process.platform === 'win32';

async function latestVersion() {
  const response = await fetch(`${RELEASES}/latest/download/SHA2-256SUMS`, { redirect: 'manual' });
  const version = response.headers.get('location')?.match(/\/download\/([\d.]+)\//)?.[1];
  if (!version) throw new Error('Couldn\'t find the latest yt-dlp version.');
  return version;
}

const installedVersion = () => { try { return fs.readFileSync(YTDLP_VERSION_FILE, 'utf8').trim(); } catch { return null; } };

/** Installs the newest yt-dlp, checking that the download is exactly what its makers published. */
export async function installYtdlp() {
  const name = FILES[`${process.platform}-${process.arch}`];
  if (!name) throw new Error('There\'s no ready-made yt-dlp for this computer. Install it yourself and set YTDLP_PATH in .env.');
  const version = await latestVersion();
  const base = `${RELEASES}/download/${version}`;
  const sums = await (await fetch(`${base}/SHA2-256SUMS`)).text();
  const expected = sums.split('\n').map((l) => l.trim().split(/\s+/)).find(([, file]) => file === name)?.[0];
  const response = await fetch(`${base}/${name}`);
  if (!response.ok || !expected) throw new Error('Couldn\'t download yt-dlp.');
  const data = Buffer.from(await response.arrayBuffer());
  if (createHash('sha256').update(data).digest('hex') !== expected) throw new Error('The yt-dlp download was damaged. Try again.');

  fs.mkdirSync(BIN_DIR, { recursive: true });
  if (!windows) {
    const file = ytdlpPath();
    fs.writeFileSync(`${file}.part`, data, { mode: 0o755 });
    fs.renameSync(`${file}.part`, file);
    return version;
  }
  const folder = path.join(BIN_DIR, `yt-dlp-${version}`);
  const zip = `${folder}.zip`;
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(zip, data);
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  const run = spawnSync(tar, ['-xf', zip, '-C', folder], { encoding: 'utf8', windowsHide: true });
  fs.rmSync(zip, { force: true });
  if (run.status !== 0 || !fs.existsSync(path.join(folder, 'yt-dlp.exe'))) throw new Error(`Couldn't unpack yt-dlp. ${run.stderr ?? run.error?.message ?? ''}`);
  fs.writeFileSync(YTDLP_VERSION_FILE, version);
  // Clear out older versions. One that's playing a song right now stays until next time.
  for (const old of fs.readdirSync(BIN_DIR)) {
    if (old.startsWith('yt-dlp') && old !== path.basename(folder) && old !== path.basename(YTDLP_VERSION_FILE)) {
      // Windows won't rename a folder that's in use. Checking that first means a running yt-dlp never loses half its files.
      const doomed = path.join(BIN_DIR, 'yt-dlp-old');
      try {
        fs.rmSync(doomed, { recursive: true, force: true });
        fs.renameSync(path.join(BIN_DIR, old), doomed);
        fs.rmSync(doomed, { recursive: true, force: true });
      } catch { /* still in use */ }
    }
  }
  return version;
}

/** Music sites change often, so the bot calls this at every start and once a day. True if there's a new version to switch to. */
export async function updateYtdlp() {
  if (process.env.YTDLP_PATH) return false;
  if (windows) {
    if (await latestVersion() === installedVersion()) return false;
    await installYtdlp();
    return true;
  } else {
    spawn(ytdlpPath(), ['--ignore-config', '-U'], { stdio: 'ignore' }).on('error', () => {});
    return false;
  }
}
