// Measures how long songs take to start on this computer. Run: node scripts/speed-test.js
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { openAudio, warmUpAudio } from '../src/audio.js';
import { DATA_DIR } from '../src/config.js';
import { quickAudio, quickLookup, quickSearch, lookupSteps, startHelper, stopHelper } from '../src/helper.js';
import { ytdlpFetch } from '../src/ytdlp.js';

fs.mkdirSync(DATA_DIR, { recursive: true });
const LOG = path.join(DATA_DIR, 'speed-test.txt');
fs.writeFileSync(LOG, '');
const say = (text) => { console.log(text); fs.appendFileSync(LOG, `${text}\r\n`); };
const tidy = (error) => String(error?.message ?? error).replace(/https?:\/\/\S+/g, '(address)').slice(0, 300);
async function time(label, work) {
  const from = performance.now();
  try {
    const result = await work();
    say(`${label}: ${((performance.now() - from) / 1000).toFixed(2)}s`);
    return result;
  } catch (error) { say(`${label}: FAILED after ${((performance.now() - from) / 1000).toFixed(2)}s, ${tidy(error)}`); return null; }
}
/** Until the first packet that could be sent to Discord. */
async function firstSound(source) {
  const opened = openAudio(source, { volume: 50 });
  const stream = opened.resource.playStream;
  await Promise.race([once(stream, 'readable'), new Promise((_, no) => { setTimeout(() => no(new Error(`no sound, ${opened.problem()}`)), 20_000); })]);
  if (!stream.read()) throw new Error(`no sound, ${opened.problem()}`);
  return opened;
}

say(`Skipper speed test, ${new Date().toLocaleString()}`);
warmUpAudio();
startHelper();
await time('Getting the helper ready (only when Skipper starts)', () => quickSearch('test', 1));
let good = 0;
for (const name of ['Daft Punk Get Lucky', 'Adele Hello', 'Queen Bohemian Rhapsody', 'The Weeknd Blinding Lights']) {
  say(`\r\n${name}`);
  const from = performance.now();
  const entries = await time('  search', () => quickSearch(name, 5));
  const page = entries?.[0]?.url;
  if (!page) continue;
  lookupSteps.on = true;
  const info = await time('  look up', () => quickLookup(page));
  if (!info) continue;
  for (const [at, step] of info.steps ?? []) say(`      ${at.toFixed(2)}s ${tidy(step)}`);
  const pause = (info.available_at ?? 0) - Date.now() / 1000;
  if (pause > 0) say(`      YouTube asks for a ${pause.toFixed(1)}s pause`);
  const source = await time('  first audio', () => quickAudio(page));
  if (!source) continue;
  const opened = await time('  first sound', () => firstSound(source));
  if (opened) { good++; say(`  all together: ${((performance.now() - from) / 1000).toFixed(2)}s`); }
  if (opened) await time('  whole song downloaded', async () => {
    for (let i = 0; i < 300 && !source.stream.writableEnded; i++) await new Promise((r) => { setTimeout(r, 100); });
    if (!source.stream.writableEnded || source.problem()) throw new Error(source.problem() || 'still going after 30 seconds');
  });
  opened?.stop();
}
say('\r\nThe old way, for comparison');
const old = await time('  one song', async () => firstSound(await ytdlpFetch('https://www.youtube.com/watch?v=dQw4w9WgXcQ')));
old?.stop();
say(`\r\nThe quick way worked for ${good} of 4 songs. Done.`);
stopHelper();
setTimeout(() => process.exit(0), 500);
