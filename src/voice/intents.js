/**
 * Turns what someone said into a command.
 *
 * People usually say the name first: "Skipper, pause". Everything after the name has
 * to be the command, so "Skipper is a good bot" does nothing.
 *
 * To add your own phrases, add them to PHRASES. If someone turns the name off with
 * /voice name, only the phrases under `open` work, because people say the ones under
 * `wake` in normal conversation.
 */
export const PHRASES = {
  skip: { open: ['next song', 'next track', 'skip', 'skip song', 'skip this', 'skip this song', 'skip the song', 'skip track', 'skip it', 'play the next song', 'go to the next song', 'next one', 'play something else', 'change the song', 'change song'], wake: ['next', 'play next'] },
  previous: { open: ['previous song', 'previous track', 'last song', 'go back a song', 'go back one song', 'play the last song', 'play the previous song'], wake: ['go back', 'previous', 'back'] },
  pause: { open: ['pause', 'pause song', 'pause music', 'pause the music', 'pause the song', 'stop playing', 'stop the music', 'stop music', 'stop the song'], wake: ['stop', 'pause it', 'stop it', 'hold on'] },
  resume: { open: ['resume', 'unpause', 'resume song', 'resume music', 'resume the music', 'resume the song', 'continue the music', 'play the music', 'play music',
    'play', 'un pause', 'unpause it', 'unpause song', 'unpause music', 'unpause the music', 'unpause the song', 'continue', 'keep playing', 'start the music', 'play it', 'play the song', 'press play', 'hit play',
    'and pause', 'on pause', 'and pause it', 'and pause the music', 'on pause the music', 'and pause the song', 'and pause music'], // how "unpause" is often heard
    wake: ['start', 'keep going', 'go'] },
  restart: { open: ['restart', 'restart song', 'restart the song', 'restart this song', 'start over', 'play it again', 'played again', 'play that again', 'play this again', 'start the song over', 'replay', 'replay this song'], wake: ['again', 'from the top'] },
  mute: { open: ['mute the music', 'new the music', 'knew the music', 'meet the music', 'mute music', 'mute the song', 'mute the bot'], wake: ['mute', 'quiet', 'silence', 'shush'] },
  unmute: { open: ['unmute the music', 'unmute music', 'unmute the song', 'unmute the bot'], wake: ['unmute', 'on mute', 'un mute', 'and mute', 'end mute', 'a mute'] },
  volumeUp: { open: ['volume up', 'turn it up', 'turn this up', 'turn the volume up', 'turn up the volume', 'turn up the music', 'turn the music up', 'louder', 'make it louder', 'raise the volume', 'crank it up'], wake: ['up'] },
  volumeDown: { open: ['volume down', 'turn it down', 'turn the volume down', 'turn down the volume', 'turn down the music', 'turn the music down', 'quieter', 'make it quieter', 'lower the volume'], wake: ['down', 'softer', 'lower'] },
  shuffle: { open: ['shuffle', 'shuffle songs', 'shuffle the songs', 'shuffle the queue', 'shuffle the playlist', 'shuffle playlist', 'shuffle my playlist'], wake: ['mix it up'] },
  loopSong: { open: ['loop this song', 'loop the song', 'loop song', 'repeat this song', 'repeat the song', 'repeat song'], wake: ['loop', 'repeat', 'loop it', 'repeat it'] },
  loopQueue: { open: ['loop the queue', 'repeat the queue', 'loop the playlist', 'repeat the playlist'], wake: [] },
  loopOff: { open: ['stop looping', 'stop repeating', 'loop off', 'repeat off', 'turn off loop', 'turn off repeat'], wake: [] },
  nowPlaying: { open: ['what song is this', 'what is this song', "what's this song", "what's playing", 'what is playing', 'name this song'], wake: ['what is this', "what's this"] },
  clear: { open: ['clear the queue', 'clear queue', 'empty the queue'], wake: [] },
  leave: { open: ['leave the call', 'leave the channel', 'leave the voice channel', 'disconnect the bot'], wake: ['leave', 'disconnect', 'go away', 'get out', 'goodbye'] },
};

// Like "play", these need both the name and a song title.
const PLAY_PREFIXES = ['play', 'put on', 'queue', 'cue', 'add', 'throw on'];

// Things the speech models tend to write when someone says the word on the right.
const MISHEARD = {
  paws: 'pause', pauls: 'pause', paulus: 'pause', paulas: 'pause', hause: 'pause', haas: 'pause', paused: 'pause', "paul's": 'pause', pose: 'pause', poles: 'pause',
  juffle: 'shuffle', chuffle: 'shuffle', shuffled: 'shuffle', showful: 'shuffle', presume: 'resume', resumed: 'resume', zoom: 'resume',
  skipped: 'skip', skit: 'skip', hip: 'skip', cue: 'queue', q: 'queue', cube: 'queue', cleared: 'clear',
  nick: 'next', "nick's": 'next', nix: 'next', nicks: 'next', turned: 'turn', stark: 'start', stopped: 'stop',
  lup: 'loop', loot: 'loop', looped: 'loop', look: 'loop', looked: 'loop', whooped: 'loop',
  sum: 'song', saw: 'song', sun: 'song', son: 'song', sung: 'song', psalm: 'song', sol: 'song', solve: 'song', songs: 'song',
  leaf: 'leave', weave: 'leave', relief: 'leave', ladder: 'louder', lauder: 'louder', newt: 'mute', played: 'play', flay: 'play', blake: 'play', plays: 'play',
};
const POLITE = new Set(['please', 'now', 'um', 'uh', 'yo', 'can', 'you', 'could', 'just', 'okay', 'ok', 'thanks', 'dude', 'bro', 'will', 'would', "let's", 'lets']);
const NUMBERS = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100, half: 50, max: 100, maximum: 100, full: 100 };

export function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length];
}

const tokenize = (text) => text.toLowerCase().replace(/[’]/g, "'").replace(/%/g, ' percent ')
  .replace(/[^\p{L}\p{N}' ]+/gu, ' ').split(/\s+/).filter(Boolean);

// Said before the name without changing anything: "yo Skipper", "okay wait, Skipper".
const LEAD_INS = new Set(['hey', 'hay', 'he', 'yo', 'hi', 'ok', 'okay', 'oh', 'uh', 'um', 'so', 'and', 'alright', 'wait', 'now', 'please', 'guys', 'a', 'his', "let's", 'lets', "it's", 'its', 'see']);

/** The consonants of a word, with similar-sounding ones treated as the same. */
const sounds = (text) => text.replace(/ck|qu|[cgkqx]/g, 'k').replace(/z/g, 's').replace(/[bfv]|ph/g, 'p').replace(/d/g, 't').replace(/[aeiouyhw']/g, '').replace(/(.)\1+/g, '$1');
// How "Skipper" comes out: also "Skibber", "Scooper", "skip or", "skip her", "Super", "Kipper", "Stipper"...
const NAME_SOUNDS = new Set(['skpr', 'skprs', 'skp', 'spr', 'sprs', 'kpr', 'krpr', 'stpr', 'stprs', 'stkr', 'tpr', 'skrpr', 'sktr', 'ktr']);
// These ordinary words share a consonant pattern but aren't calls for Skipper.
const NOT_NAMES = new Set(['whatever', 'cover', 'escape', 'guitar', 'cooper', 'creeper']);
const NAME_TAILS = new Set(['or', 'her', 'our', 'a', 'are', 'of', 'per', 'for', 'or']);

/** How many words, starting at `i`, sound like the bot's name. Likeliest reading first. */
function nameLengths(words, i) {
  const lengths = [];
  const [one, two] = [words[i], words[i + 1]];
  if (NOT_NAMES.has(one)) return lengths;
  if (one === 'hipper' || one.length >= 5 && NAME_SOUNDS.has(sounds(one))) lengths.push(1);
  if (two && NAME_TAILS.has(two) && one.length <= 7 && NAME_SOUNDS.has(sounds(one + (two === 'a' || two === 'of' ? '' : 'r')))) lengths.push(2);
  if (one.length >= 9 && distance(one, 'heyskipper') <= 3) lengths.push(1);
  return lengths;
}

/** Every way to read the sentence as "Skipper, <something>", most likely first. */
function readings(words) {
  const found = [];
  let lead = true;
  for (let i = 0; i < words.length; i++) {
    if (lead) {
      for (const length of nameLengths(words, i)) {
        const name = words.slice(i, i + length).join('').replace(/^(hey|hay|yo|okay|ok|hi)(?=sk)/, '');
        found.push({ rest: words.slice(i + length), close: distance(name, 'skipper') <= 2 });
      }
    } else if (words[i] === 'skipper') {
      const rest = i === words.length - 1 ? words.slice(0, i) : words.slice(i + 1);
      found.push({ rest, close: true, exact: true });
    }
    lead &&= LEAD_INS.has(words[i]);
  }
  return found;
}

export function spokenTitle(text) {
  return tokenize(text).join(' ');
}

function parseVolume(words) {
  const text = words.join(' ');
  const said = text.match(/^(?:set |turn |change |put )?(?:the )?(?:volume|music)(?: up| down)?(?: to| at)? ([a-z0-9 ]+?)(?: percent)?$/)?.[1];
  if (!said) return null;
  if (/^\d{1,3}$/.test(said)) return Number(said) <= 100 ? Number(said) : null;
  let total = 0;
  for (const word of said.split(' ')) {
    if (word === 'a' || word === 'one' && said.includes('hundred')) continue;
    if (!(word in NUMBERS)) return null;
    total += NUMBERS[word];
  }
  return total <= 100 ? total : null;
}

const INDEX = Object.entries(PHRASES).flatMap(([type, { open, wake }]) => [
  ...open.map((phrase) => ({ type, phrase, wakeOnly: false })),
  ...wake.map((phrase) => ({ type, phrase, wakeOnly: true })),
]);

/** Matches what was said against the phrases. `fix` also accepts common mishearings and small slips. */
function match(rest, { named, fix, close = true, exact = false, waitForTitle }) {
  // "playblinding lights" is "play blinding lights"
  const glued = named && fix && rest[0]?.match(/^play(?!s$|er|ed$|ing|list|ful)([a-z]{3,})$/);
  if (glued) rest = ['play', glued[1], ...rest.slice(1)];

  const words = rest.map((w) => (fix && Object.hasOwn(MISHEARD, w) ? MISHEARD[w] : w));
  let start = 0;
  while (!exact && words.length > 1 && POLITE.has(words[0])) { words.shift(); start++; }
  const request = words.join(' ');
  // Mid-sentence, "tell Skipper add me on Discord" is about the bot, not a song request.
  const prefix = named && (exact ? ['play', 'put on'] : PLAY_PREFIXES).find((p) => request.startsWith(p + ' '));
  const prefixLength = prefix ? prefix.split(' ').length : 0;
  while (!exact && words.length > 1 && POLITE.has(words.at(-1))) {
    if (prefix && words.length === prefixLength + 1 && !['please', 'now'].includes(words.at(-1))) break;
    words.pop();
  }
  if (!words.length) return null;

  // "next song next song" is still one command.
  const half = words.length / 2;
  const said = !exact && words.length % 2 === 0 && words.slice(0, half).join(' ') === words.slice(half).join(' ')
    ? words.slice(0, half).join(' ') : words.join(' ');

  let best = null;
  if (words.length <= 7) {
    const volume = parseVolume(words);
    if (volume !== null) return { type: 'volume', value: volume };
    for (const { type, phrase, wakeOnly } of INDEX) {
      if (wakeOnly && !(named && close)) continue;
      // Longer phrases can absorb a slip or two; short words must be exact.
      const slack = !fix ? 0 : phrase.length >= (named ? 9 : 12) ? 2 : phrase.length >= (named ? 5 : 8) ? 1 : 0;
      const off = distance(said, phrase);
      if (off <= slack && (!best || off < best.off)) best = { type, off };
      if (best?.off === 0) break;
    }
  }
  if (named && close && waitForTitle && said === 'play') return { type: 'awaitTitle' };
  if (best?.off === 0) return { type: best.type };

  // "Skipper, play <anything>" asks for a song. The words are kept as they were heard.
  if (prefix && words.length > prefixLength) {
    const query = rest.slice(start + prefixLength).join(' ').replace(/ (please|now)$/, '');
    if (!(best && best.type !== 'resume' && best.off <= 1)) return { type: 'play', query };
  }
  return best && { type: best.type };
}

/**
 * @param {string} text what someone said
 * @param {{needsName?:boolean, named?:boolean, waitForTitle?:boolean}} options `named`: they already said "Skipper" just before
 * @returns {{type:string, value?:number, query?:string}|null} type "name" means they only said the name,
 *   and "unknown" that they said the name and something the bot doesn't understand
 */
export function parseCommand(text, { needsName = true, named = false, waitForTitle = false } = {}) {
  const words = tokenize(text);
  if (!words.length) return null;
  const options = readings(words);
  // First as it was heard, then allowing for mishearings.
  for (const fix of [false, true]) {
    for (const { rest, close, exact } of options) {
      if (exact && fix) continue;
      const found = rest.length ? match(rest, { named: true, fix, close, exact, waitForTitle }) : null;
      if (found) return found;
    }
    const plain = named ? match(words, { named: true, fix, waitForTitle }) : needsName ? null : match(words, { named: false, fix });
    if (plain) return plain;
  }
  if (options.some((o) => o.close && !o.rest.length)) return { type: 'name' };
  // Clearly talking to the bot, but it didn't make sense.
  const start = words.findIndex((w) => !LEAD_INS.has(w));
  return start >= 0 && distance(words[start], 'skipper') <= 1 ? { type: 'unknown' } : null;
}

// What could still follow after a short pause and change the meaning: "loop" / "loop the queue", "play" / "play <song>".
const COULD_FOLLOW = ['the queue', 'back', 'xyzzy'];

/** Whether this can be carried out right away, without waiting to hear if more is coming. */
export function isComplete(text, options) {
  const command = parseCommand(text, options);
  if (!command || ['name', 'unknown', 'awaitTitle', 'play', 'volume'].includes(command.type)) return false;
  return COULD_FOLLOW.every((more) => {
    const longer = parseCommand(`${text} ${more}`, options);
    return !longer || longer.type === 'unknown' || longer.type === command.type;
  });
}
