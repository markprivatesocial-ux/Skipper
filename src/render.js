// Draws a page of songs or playlists as one picture for Discord.
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { formatDuration } from './tracks.js';

// Discord shows a picture at most 550 x 350, so that's the layout size. It's drawn 3x larger to stay sharp.
const mark = loadImage(new URL('./window/icon.png', import.meta.url)).catch(() => null);
const W = 550;
const H = 350;
const SCALE = 3;
const PAD = 14;
const TOP = 58;
export const PER_PAGE = { covers: 10, list: 10, large: 5 };

const NAVY = '#0f2a43';
const THEMES = {
  dark: { back: '#0d3640', text: '#f2fbf9', soft: '#a3cccb', empty: '#1b4d58' },
  light: { back: '#e6f4f2', text: NAVY, soft: '#466a78', empty: '#c5dfdd' },
};
const ACCENTS = { gold: '#ffc845', teal: '#2dd4bf', orange: '#ff8f4d', pink: '#ff8fb8', purple: '#b9a2ff', blue: '#74b9ff' };

// Later fonts fill in letters the earlier ones don't have, like Japanese, Korean or emoji.
const REST = '"Segoe UI", "Helvetica Neue", "DejaVu Sans", "Yu Gothic UI", "Malgun Gothic", "Microsoft YaHei UI", "Noto Sans CJK JP", "Hiragino Sans", "Segoe UI Symbol", "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif';
const text = (size, weight = 400) => `${weight} ${size}px ${REST}`;
const heading = (size) => `700 ${size}px "Bahnschrift", "DIN Alternate", ${REST}`;

/* ---- pictures ---- */

const PICTURE_HOSTS = ['ytimg.com', 'ggpht.com', 'googleusercontent.com', 'scdn.co', 'spotifycdn.com', 'mzstatic.com', 'sndcdn.com', 'dzcdn.net'];
const pictures = new Map(); // address -> promise of a picture, oldest first
const KEEP = 150;

/** Downloads a picture from one of the music services. Anything else is refused. */
export async function fetchPicture(address) {
  const url = new URL(address);
  if (url.protocol !== 'https:' || !PICTURE_HOSTS.some((h) => url.hostname === h || url.hostname.endsWith(`.${h}`))) return null;
  const response = await fetch(url, { signal: AbortSignal.timeout(6000) });
  if (!response.ok || Number(response.headers.get('content-length')) > 5_000_000) return null;
  const type = response.headers.get('content-type')?.split(';')[0] ?? '';
  if (!/^image\/(jpeg|png|webp|gif|avif)$/.test(type)) return null;
  return { type, data: Buffer.from(await response.arrayBuffer()) };
}

async function download(address) {
  const found = await fetchPicture(address);
  return found && loadImage(found.data);
}

function picture(address) {
  if (!address) return null;
  let found = pictures.get(address);
  pictures.delete(address);
  if (!found) {
    found = download(address).catch(() => null);
    found.then((image) => { if (!image && pictures.get(address) === found) pictures.delete(address); });
  }
  pictures.set(address, found); // most recently used goes last
  if (pictures.size > KEEP) pictures.delete(pictures.keys().next().value);
  return found;
}

/** Waits for pictures, but never so long that Discord feels stuck. */
const within = (promise, ms) => Promise.race([promise, new Promise((r) => { setTimeout(() => r(null), ms).unref(); })]);

/* ---- colors ---- */

/** The strongest color among the covers. */
function mainColor(images) {
  const canvas = createCanvas(8, 8);
  const ctx = canvas.getContext('2d');
  let best = { score: -1, color: [13, 54, 64] };
  for (const image of images) {
    ctx.drawImage(image, 0, 0, 8, 8);
    const { data } = ctx.getImageData(0, 0, 8, 8);
    const sum = [0, 0, 0];
    let weight = 0;
    let score = 0;
    for (let i = 0; i < data.length; i += 4) {
      const vivid = Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2]);
      for (let c = 0; c < 3; c++) sum[c] += data[i + c] * (1 + vivid);
      weight += 1 + vivid;
      score += vivid;
    }
    if (score > best.score) best = { score, color: sum.map((v) => v / weight) };
  }
  return best.color;
}

function albumTheme(images) {
  const color = mainColor(images);
  const light = (0.299 * color[0] + 0.587 * color[1] + 0.114 * color[2]) || 1;
  const shade = (target, mix = 0) => `rgb(${color.map((v) => Math.round(Math.min(255, v * (target / light)) * (1 - mix) + 255 * mix)).join(',')})`;
  return { back: shade(42), text: '#ffffff', soft: shade(120, 0.55), empty: shade(75) }; // dark enough for white text
}

/* ---- drawing ---- */

function fit(ctx, string, width) {
  if (ctx.measureText(string).width <= width) return string;
  const letters = [...string];
  let low = 0;
  let high = letters.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (ctx.measureText(`${letters.slice(0, middle).join('').trimEnd()}…`).width <= width) low = middle; else high = middle - 1;
  }
  return `${letters.slice(0, low).join('').trimEnd()}…`;
}

/** Splits a title over two lines at a space, if it needs it. */
function wrap(ctx, string, width) {
  if (ctx.measureText(string).width <= width) return [string];
  const words = string.split(' ');
  let count = words.length - 1;
  while (count > 0 && ctx.measureText(words.slice(0, count).join(' ')).width > width) count--;
  return count ? [words.slice(0, count).join(' '), words.slice(count).join(' ')] : [string];
}

function write(ctx, string, x, y, width, font, color, align = 'left') {
  ctx.font = font;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.fillText(fit(ctx, string, width), x, y);
}

function cover(ctx, image, x, y, size, theme, radius = 5) {
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(x, y, size, size, radius);
  ctx.clip();
  ctx.fillStyle = theme.empty;
  ctx.fillRect(x, y, size, size);
  if (image) {
    const side = Math.min(image.width, image.height); // crop wide video pictures to a square
    ctx.drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, x, y, size, size);
  } else {
    // A music note where there's no picture.
    ctx.fillStyle = theme.soft;
    ctx.translate(x + size / 2, y + size / 2);
    ctx.scale(size / 100, size / 100);
    ctx.beginPath();
    ctx.ellipse(-9, 20, 13, 10, -0.35, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillRect(-1, -28, 5, 47);
    ctx.beginPath();
    ctx.moveTo(-1, -28);
    ctx.bezierCurveTo(12, -26, 26, -18, 22, 4);
    ctx.bezierCurveTo(18, -8, 10, -10, 4, -10);
    ctx.fill();
  }
  ctx.restore();
}

function ring(ctx, x, y, size, color, radius = 5) {
  ctx.strokeStyle = color;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.roundRect(x - 2.5, y - 2.5, size + 5, size + 5, radius + 2.5);
  ctx.stroke();
}

function badge(ctx, label, x, y, color) {
  ctx.font = heading(12);
  const width = Math.max(20, ctx.measureText(label).width + 11);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.roundRect(x, y, width, 19, 5);
  ctx.fill();
  ctx.fillStyle = NAVY;
  ctx.textAlign = 'center';
  ctx.fillText(label, x + width / 2, y + 14);
}

/**
 * items: [{ number, title, subtitle, extra?, durationMs?, image?, active? }]
 * Returns a JPEG.
 */
export async function drawPage({ title, note, image, items, look, empty = 'Nothing here yet.' }) {
  const [main, ...art] = await Promise.all([image, ...items.map((i) => i.image)].map((a) => within(Promise.resolve(picture(a)), 3500)));
  const canvas = createCanvas(W * SCALE, H * SCALE);
  const ctx = canvas.getContext('2d');
  ctx.scale(SCALE, SCALE);
  ctx.imageSmoothingQuality = 'high';
  const known = art.filter(Boolean);
  const theme = look.theme === 'album' ? albumTheme(known.length ? known : [main].filter(Boolean)) : THEMES[look.theme];
  const accent = ACCENTS[look.accent];
  ctx.fillStyle = theme.back;
  ctx.fillRect(0, 0, W, H);

  // Title row
  cover(ctx, main, PAD, 10, 38, theme, 5);
  ctx.font = text(12);
  const noteWidth = ctx.measureText(note).width;
  write(ctx, title, PAD + 48, 36, W - PAD * 2 - 48 - noteWidth - 16, heading(20), theme.text);
  write(ctx, note, W - PAD, 35, W, text(12), theme.soft, 'right');

  if (!items.length) write(ctx, empty, W / 2, H / 2 + 12, W - 60, text(15), theme.soft, 'center');

  if (look.view === 'covers') {
    const gap = 18;
    const size = (W - PAD * 2 - gap * 4) / 5;
    items.forEach((item, i) => {
      const x = PAD + (i % 5) * (size + gap);
      const y = TOP + 2 + Math.floor(i / 5) * (size + 49);
      cover(ctx, art[i], x, y, size, theme);
      if (item.active) ring(ctx, x, y, size, accent);
      badge(ctx, String(item.number), x + 5, y + 5, accent);
      ctx.font = text(12, 600);
      const lines = wrap(ctx, item.title, size + 10);
      lines.forEach((l, n) => write(ctx, l, x, y + size + 14 + n * 13, size + 10, text(12, 600), theme.text));
      write(ctx, item.subtitle, x, y + size + 14 + lines.length * 13, size + 10, text(11), theme.soft);
    });
  } else {
    const large = look.view === 'large';
    const columns = large ? 1 : 2;
    const gap = 16;
    const width = (W - PAD * 2 - gap * (columns - 1)) / columns;
    const height = (H - TOP - 17) / 5;
    const size = height - 9;
    items.forEach((item, i) => {
      // Numbers run down the first column, then the second.
      const x = PAD + Math.floor(i / 5) * (width + gap);
      const y = TOP + 2 + (i % 5) * height;
      cover(ctx, art[i], x, y, size, theme);
      if (item.active) ring(ctx, x, y, size, accent);
      badge(ctx, String(item.number), x + 3, y + 3, accent);
      const left = x + size + 11;
      const time = item.durationMs ? formatDuration(item.durationMs) : '';
      ctx.font = text(large ? 14 : 11);
      const timeWidth = time ? ctx.measureText(time).width + 8 : 0;
      const room = x + width - left - timeWidth;
      const second = large && item.extra ? `${item.subtitle}, ${item.extra}` : item.subtitle;
      write(ctx, item.title, left, y + size / 2 - (large ? 3 : 2), room, text(large ? 19 : 13.5, 600), theme.text);
      write(ctx, second, left, y + size / 2 + (large ? 18 : 14), room, text(large ? 15 : 12), theme.soft);
      if (time) write(ctx, time, x + width, y + size / 2 + (large ? 5 : 4), 80, text(large ? 14 : 11), theme.soft, 'right');
    });
  }
  const icon = await mark;
  ctx.globalAlpha = 0.54;
  if (icon) ctx.drawImage(icon, W - 61, H - 16, 13, 13);
  write(ctx, 'Skipper', W - 45, H - 6, 42, text(10, 600), theme.text);
  return canvas.encode('jpeg', 90);
}
