// Discord reaches the Skipper window through Tailscale. When Tailscale is off, the window opens blank.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';

const FOLDER = 'C:\\Program Files\\Tailscale';
const installed = () => process.platform === 'win32' && fs.existsSync(`${FOLDER}\\tailscale.exe`);

/** True, false, or null when it can't tell (another system, or another way of sharing the window). */
export function tailscaleOn() {
  if (!installed()) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(`${FOLDER}\\tailscale.exe`, ['status', '--json'], { timeout: 1500, windowsHide: true, maxBuffer: 10_000_000 }, (error, out) => {
      try { resolve(JSON.parse(out).BackendState === 'Running'); } catch { resolve(null); }
    });
  });
}

let startedAt = 0;
/** Opens Tailscale if it's installed but off. It signs in by itself with the account it already has. */
export async function startTailscale() {
  if (await tailscaleOn() !== false || Date.now() - startedAt < 60_000) return;
  startedAt = Date.now();
  console.log('Tailscale was off, so Skipper is opening it.');
  spawn(`${FOLDER}\\tailscale-ipn.exe`, [], { detached: true, stdio: 'ignore' }).on('error', (error) => console.error('Couldn\'t open Tailscale:', error.message)).unref();
}
