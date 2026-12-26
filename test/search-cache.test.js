import assert from 'node:assert/strict';
import test from 'node:test';
import { cachedSearch } from '../src/sources/search-cache.js';

test('search shares work, isolates metadata and respects provider, count, capacity and expiry', async () => {
  let calls = 0;
  let time = 0;
  const search = cachedSearch(async () => [{ title: String(++calls) }], { now: () => time, ttl: 10, limit: 2 });
  const song = () => search('song', 'youtube', 5);
  const [a, b] = await Promise.all([song(), search(' Song ', 'youtube', 5)]);
  a[0].title = 'changed';
  assert.equal(b[0].title, '1');
  assert.equal((await song())[0].title, '1');
  await search('song', 'soundcloud', 5);
  await search('song', 'youtube', 2);
  assert.equal((await song())[0].title, '4');
  time = 11;
  assert.equal((await song())[0].title, '5');
});

test('errors and empty results can be retried', async () => {
  let calls = 0;
  const search = cachedSearch(async () => {
    if (++calls === 1) throw new Error('offline');
    return calls === 2 ? [] : [{ title: 'found' }];
  });
  await assert.rejects(search('x'), /offline/);
  assert.deepEqual(await search('x'), []);
  assert.equal((await search('x'))[0].title, 'found');
});
