import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCommand, PHRASES } from '../src/voice/intents.js';

const type = (text, options) => parseCommand(text, options)?.type ?? null;

test('every phrase works after "Skipper", and none works without it', () => {
  for (const [name, { open, wake }] of Object.entries(PHRASES)) {
    for (const phrase of [...open, ...wake]) {
      assert.equal(type(`Skipper, ${phrase}.`), name, `skipper ${phrase}`);
      assert.equal(type(`Hey Skipper, ${phrase}`), name, `hey skipper ${phrase}`);
      assert.equal(type(phrase), null, `${phrase} without the name`);
    }
  }
});

test('understands how the speech models mishear the name and the commands', () => {
  const cases = {
    'Skibber next song': 'skip', 'Skip or play.': 'resume', 'Skip her turn it down.': 'volumeDown', 'Super pause.': 'pause', "Let's keep her start over.": 'restart',
    'Skipper Paulas.': 'pause', 'Skipper and pause.': 'resume', 'Skipper on potholes': null, 'Skippers shuffle.': 'shuffle', 'Skip a resume': 'resume', 'Skipper ladder': 'volumeUp',
    'Skipper Next Psalm': 'skip', 'Skipper cleared the queue.': 'clear', 'Skipper looped the song': 'loopSong', 'Hey Skipper, can you pause the music, please?': 'pause',
    'okay wait skipper pause': 'pause', 'Skipper next song. Next song.': 'skip', 'Skipper, un-pause': 'resume',
  };
  for (const [text, want] of Object.entries(cases)) assert.equal(type(text) === 'unknown' ? null : type(text), want, text);
});

test('ignores ordinary conversation', () => {
  for (const text of [
    'pause', 'play', 'next song', 'skip', 'stop', 'Can we pause for a second?', 'So the next song he wrote was really bad', 'I told Skipper to pause the music.',
    'I think we should pause it.', 'Skip her and go next', 'We should skip or play later.', 'Play Fortnite later', 'super', 'super cool', 'keep going', 'the captain said stop right there',
    "don't pause", 'yeah', '', '...', 'I think Skipper paused', 'let us get her a gift', 'cooper is here',
  ]) assert.equal(type(text), null, text);
});

test('talking about Skipper does nothing', () => {
  for (const text of ['Skipper is a really good bot.', 'Skipper is a good bot', 'Skipper can you believe what he just did to me today']) assert.ok([null, 'unknown'].includes(type(text)), text);
  assert.equal(type('Skipper flibber the jib'), 'unknown');
});

test('"Skipper", a pause, then the command', () => {
  assert.equal(type('Skipper.'), 'name');
  assert.equal(type('Hey Skipper'), 'name');
  assert.equal(type('pause', { named: true }), 'pause');
  assert.deepEqual(parseCommand('play Blinding Lights', { named: true }), { type: 'play', query: 'blinding lights' });
  assert.equal(type('I need some water', { named: true }), null);
});

test('songs and playlists by name', () => {
  const cases = {
    'Skipper, play Mr. Brightside.': 'mr brightside', 'Skipper played blinding lights.': 'blinding lights', 'Skip or playblinding lights': 'blinding lights',
    'Skipper, play playlist gym': 'playlist gym', 'Skipper play my gym playlist please': 'my gym playlist', 'Skipper, play Next to Me': 'next to me', 'Skipper can you play Stay': 'stay',
  };
  for (const [text, query] of Object.entries(cases)) assert.deepEqual(parseCommand(text), { type: 'play', query }, text);
  assert.equal(type('Skipper play the next song'), 'skip');
  assert.equal(type('Skipper play the music'), 'resume');
});

test('volume numbers', () => {
  const cases = { 'Skipper volume 50': 50, 'Skip or volume thirty?': 30, 'Skipper, set the volume to twenty five percent': 25, 'Skipper volume one hundred': 100, 'Skipper turn the volume down to 10': 10 };
  for (const [text, want] of Object.entries(cases)) assert.deepEqual(parseCommand(text), { type: 'volume', value: want }, text);
  assert.notEqual(type('Skipper volume 400'), 'volume');
});

test('with the name turned off, clear phrases work alone and everyday words don\'t', () => {
  const off = { needsName: false };
  for (const [name, { open, wake }] of Object.entries(PHRASES)) {
    for (const phrase of open) assert.equal(type(phrase, off), name, phrase);
    for (const phrase of wake) assert.equal(type(phrase, off), null, phrase);
  }
  assert.equal(type('play Mr. Brightside', off), null);
});

test('an exact command can follow a late name or come just before it', () => {
  assert.equal(type('this song is so bad, Skipper, next song'), 'skip');
  assert.equal(type('we have been waiting for a while, Skipper, next song'), 'skip');
  assert.equal(type('next song, Skipper'), 'skip');
  assert.equal(type('I think Kipper next song'), null);
  assert.equal(type('I think Skipper next sun'), null);
  assert.equal(type('we should go back, Skipper'), null);
  assert.equal(type('Hipper, next song'), 'skip');
  assert.equal(type('Hipper, up'), 'volumeUp');
});

test('ordinary chat and distant name matches do nothing', () => {
  assert.equal(type("it's super quiet"), null);
  assert.equal(type('chop her down'), null);
  assert.equal(type('creeper, go back'), null);
  assert.equal(type('whatever'), null);
  assert.equal(type('cover'), null);
  assert.equal(type('escape'), null);
  assert.equal(type('guitar'), null);
  assert.equal(type('cooper'), null);
  for (const word of ['whatever', 'cover', 'escape', 'guitar', 'cooper', 'creeper']) {
    assert.equal(type(word + ' pause'), null, word);
  }
  assert.equal(type('super go'), null);
  assert.equal(type('super up'), null);
  assert.equal(type('super down'), null);
});

test('everyday requests keep the original song words', () => {
  const play = { type: 'play', query: 'here comes the sun' };
  assert.deepEqual(parseCommand('Skipper, put on Here Comes the Sun'), play);
  assert.deepEqual(parseCommand('Skipper, queue Here Comes the Sun'), play);
  assert.deepEqual(parseCommand('Skipper, cue Here Comes the Sun'), play);
  assert.deepEqual(parseCommand('Skipper, add Here Comes the Sun'), play);
  assert.deepEqual(parseCommand('Skipper, throw on Here Comes the Sun'), play);
  assert.equal(type('Skipper, stop playing'), 'pause');
  assert.equal(type('Skipper, stop the music'), 'pause');
  assert.equal(type('Skipper, turn this up'), 'volumeUp');
  assert.equal(type('Skipper, turn it down'), 'volumeDown');
  assert.equal(type('Skipper, louder'), 'volumeUp');
  assert.equal(type('Skipper, quieter'), 'volumeDown');
  assert.equal(type('Skipper, skip this'), 'skip');
  assert.equal(type('Skipper, next one'), 'skip');
  assert.equal(type('put on Here Comes the Sun', { needsName: false }), null);
  assert.deepEqual(parseCommand('Skipper play You', { waitForTitle: true }), { type: 'play', query: 'you' });
  assert.deepEqual(parseCommand('Skipper put on You'), { type: 'play', query: 'you' });
});

test('talking about Skipper does not queue a song', () => {
  for (const text of ['tell skipper add me on discord', 'the bot skipper queue is long']) assert.equal(parseCommand(text), null, text);
  assert.deepEqual(parseCommand('dude skipper play blinding lights'), { type: 'play', query: 'blinding lights' });
  assert.equal(parseCommand('skipper play next').type, 'skip');
});
