import assert from 'node:assert/strict';
import test from 'node:test';
import type { AtlasWorld } from '../shared/protocol.js';
import { AtlasCache } from '../server/api/atlas_cache.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function atlas(id: string): AtlasWorld[] { return [{ id, name: id }]; }

test('coalesces a concurrent burst into one refresh', async () => {
  const pending = deferred<AtlasWorld[]>();
  let reads = 0;
  const cache = new AtlasCache(() => { reads++; return pending.promise; });
  const waiters = Array.from({ length: 30 }, () => cache.read());
  await Promise.resolve();
  assert.equal(reads, 1);
  pending.resolve(atlas('first'));
  const results = await Promise.all(waiters);
  assert.ok(results.every(result => result[0]?.id === 'first'));
  assert.deepEqual(await cache.read(), atlas('first'));
  assert.equal(reads, 1);
});

test('refreshes after the five second TTL measured from query completion', async () => {
  let now = 0;
  let reads = 0;
  const first = deferred<AtlasWorld[]>();
  const cache = new AtlasCache(() => ++reads === 1 ? first.promise : Promise.resolve(atlas(String(reads))), () => now);
  const pending = cache.read();
  await Promise.resolve();
  now = 1_000;
  first.resolve(atlas('1'));
  assert.deepEqual(await pending, atlas('1'));
  now = 5_999;
  assert.deepEqual(await cache.read(), atlas('1'));
  assert.equal(reads, 1);
  now = 6_000;
  assert.deepEqual(await cache.read(), atlas('2'));
  assert.equal(reads, 2);
});

test('does not serve or cache a result invalidated during an active refresh', async () => {
  const obsolete = deferred<AtlasWorld[]>();
  let reads = 0;
  const cache = new AtlasCache(async () => {
    reads++;
    if (reads === 1) return obsolete.promise;
    return atlas('fresh');
  });
  const firstWaiter = cache.read();
  const secondWaiter = cache.read();
  await Promise.resolve();
  cache.invalidate();
  const thirdWaiter = cache.read();
  obsolete.resolve(atlas('obsolete'));
  const results = await Promise.all([firstWaiter, secondWaiter, thirdWaiter]);
  assert.ok(results.every(result => result[0]?.id === 'fresh'));
  assert.equal(reads, 2);
  assert.deepEqual(await cache.read(), atlas('fresh'));
  assert.equal(reads, 2);
});

test('retries after a loader failure', async () => {
  let reads = 0;
  const cache = new AtlasCache(async () => {
    if (++reads === 1) throw new Error('temporary database failure');
    return atlas('recovered');
  });
  await assert.rejects(cache.read(), /temporary database failure/);
  assert.deepEqual(await cache.read(), atlas('recovered'));
  assert.equal(reads, 2);
});
