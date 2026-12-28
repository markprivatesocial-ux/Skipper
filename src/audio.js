import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { Transform } from 'node:stream';
import { createAudioResource, StreamType } from '@discordjs/voice';
import { ffmpegPath } from './config.js';

const { OpusEncoder } = createRequire(import.meta.url)('mediaplex');
const FRAME_BYTES = 960 * 2 * 2; // 20 ms of 48 kHz stereo, 16-bit

/** Sets the volume and packs raw sound into the Opus packets Discord expects. */
export class VolumeEncoder extends Transform {
  constructor(percent) {
    super({ readableObjectMode: true, readableHighWaterMark: 10 }); // keep little buffered so volume changes are quick
    this.codec = OpusEncoder.create(48000, 2);
    this.codec.setBitrate(128_000);
    this.rest = Buffer.alloc(0);
    this.setVolume(percent);
    this.gain = this.target;
  }

  // Ears hear loudness on a curve, so 50% should sound like half, not measure as half.
  setVolume(percent) { this.target = (percent / 100) ** 1.66; }

  _transform(chunk, _, done) {
    let data = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    try {
      while (data.length >= FRAME_BYTES) {
        this.#encode(data.subarray(0, FRAME_BYTES));
        data = data.subarray(FRAME_BYTES);
      }
    } catch (error) { return done(error); }
    this.rest = Buffer.from(data);
    done();
  }

  _flush(done) {
    try { if (this.rest.length) this.#encode(this.rest); } catch { /* the last few milliseconds don't matter */ }
    done();
  }

  #encode(part) {
    const frame = Buffer.alloc(FRAME_BYTES);
    part.copy(frame);
    const step = (this.target - this.gain) / 960; // glide to a new volume instead of clicking
    for (let i = 0; i < FRAME_BYTES; i += 4) {
      this.gain += step;
      frame.writeInt16LE(Math.round(frame.readInt16LE(i) * this.gain), i);
      frame.writeInt16LE(Math.round(frame.readInt16LE(i + 2) * this.gain), i + 2);
    }
    this.gain = this.target;
    this.push(this.codec.encode(frame));
  }
}

/** Runs ffmpeg once at startup, so Windows has already checked and loaded it when the first song plays. */
export function warmUpAudio() { spawn(ffmpegPath(), ['-version'], { stdio: 'ignore', windowsHide: true }).on('error', () => {}); }

/** Turns a resolved song into a stream of packets for Discord. */
export function openAudio(source, { seekMs = 0, volume = 50, metadata } = {}) {
  const { url, headers = {}, stream } = source;
  const headerText = Object.entries(headers).map(([k, v]) => `${k}: ${String(v).replace(/[\r\n]/g, '')}\r\n`).join('');
  const seek = seekMs ? ['-ss', (seekMs / 1000).toFixed(2)] : [];
  const input = stream ? ['-i', 'pipe:0', ...seek] : [
    '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5',
    ...(headerText ? ['-headers', headerText] : []), ...seek, '-i', url,
  ];
  const child = spawn(ffmpegPath(), [
    '-hide_banner', '-loglevel', 'error', ...(stream ? [] : ['-nostdin']),
    ...input, '-vn', '-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1',
  ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  child.stdin.on('error', () => {}); // ffmpeg closes this early when a song is skipped
  if (stream) stream.pipe(child.stdin); else child.stdin.end();

  let stderr = '';
  const encoder = new VolumeEncoder(volume);
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-1000); });
  child.on('error', (error) => { stderr = error.message; encoder.end(); });
  child.stdout.on('error', () => {}); // the pipe breaks whenever a song is skipped
  encoder.on('error', () => {});
  child.stdout.pipe(encoder);

  return {
    resource: createAudioResource(encoder, { inputType: StreamType.Opus, metadata }),
    setVolume: (percent) => encoder.setVolume(percent),
    stop: () => { source.stop?.(); child.kill('SIGKILL'); encoder.destroy(); },
    problem: () => source.problem?.() || stderr.trim(),
  };
}
