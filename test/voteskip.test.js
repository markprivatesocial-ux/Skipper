import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from './helpers/session.mjs';

test('skip votes require a human majority, expire on leave and reset per song', async (t) => {
  const { session, channel } = await join(t);
  for (const id of ['a', 'b', 'c', 'bot']) channel.members.set(id, { user: { bot: id === 'bot' } });
  assert.match(session.voteSkip('a'), /Nothing/);
  session.player.resolveAudio = () => new Promise(() => {});
  session.player.add([{ title: 'First' }, { title: 'Second' }]);
  assert.throws(() => session.voteSkip('bot'), /Join/);
  assert.match(session.voteSkip('a'), /1\/2/);
  assert.match(session.voteSkip('a'), /Already voted/);
  channel.members.delete('a');
  session.checkAlone();
  assert.match(session.voteSkip('b'), /1\/2/);
  assert.match(session.voteSkip('c'), /Skipped/);
  assert.equal(session.player.current.title, 'Second');
  assert.match(session.voteSkip('b'), /1\/2/);
  session.player.previous();
  assert.match(session.voteSkip('c'), /1\/2/);
});
