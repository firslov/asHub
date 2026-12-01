import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ModelAdmission, modelCapacityKey, withModelSlot } from '../dist/model-admission.js';

const turn = () => new Promise(resolve => setImmediate(resolve));

test('child saturation reserves foreground capacity, rotates conversations, and skips cancelled waiters', async () => {
  const queue = new ModelAdmission(3, 2), seen = [];
  const a = await queue.acquire('same', 'a', 'child');
  const b = await queue.acquire('same', 'a', 'child');
  const add = (key, owner, name, signal) => queue.acquire(key, owner, 'child', signal).then(release => { seen.push(name); return release; });
  const a1 = add('same', 'a', 'a1');
  const a2 = add('same', 'a', 'a2');
  const b1 = add('same', 'b', 'b1');
  const stop = new AbortController();
  const cancelled = add('same', 'c', 'cancelled', stop.signal);
  stop.abort(new Error('stop queued child'));
  await assert.rejects(cancelled, /stop queued child/);
  const user = await queue.acquire('same', 'user', 'foreground');
  const independent = await add('other', 'a', 'other');
  assert.deepEqual(seen, ['other']);
  a(); a();
  const first = await a1;
  await turn();
  assert.deepEqual(seen, ['other', 'a1']);
  b();
  const second = await b1;
  first();
  const third = await a2;
  assert.deepEqual(seen, ['other', 'a1', 'b1', 'a2']);
  second(); third(); user(); independent();
});

test('children are not starved when both lanes have eligible demand', async () => {
  const queue = new ModelAdmission(1, 1), seen = [];
  const start = await queue.acquire('same', 'holding', 'foreground');
  const add = (lane, name) => queue.acquire('same', name, lane).then(release => { seen.push(name); release(); });
  const promises = [add('child', 'child'), ...Array.from({ length: 5 }, (_, i) => add('foreground', `f${i}`))];
  start(); await Promise.all(promises);
  assert.deepEqual(seen, ['f0', 'f1', 'f2', 'child', 'f3', 'f4']);
});

test('capacity aliases share an endpoint/account, without exposing credentials', () => {
  const key = (baseURL, apiKey, codex) => modelCapacityKey({ baseURL, apiKey }, codex);
  assert.equal(key('https://api.example/v1', 'fixture'), key('https://api.example/v2/', 'fixture'));
  assert.notEqual(key('https://api.example', 'fixture'), key('https://api.example', 'other'));
  assert.equal(key('http://127.0.0.1:1234', 'one', { account: 'a' }), key('http://127.0.0.1:7777', 'two', { account: 'a' }));
  assert.notEqual(key('', '', { account: 'a' }), key('', '', { account: 'b' }));
  assert.match(key('https://api.example', 'fixture'), /^[0-9a-f]{64}$/);
});

test('transport slot is returned after iterator return or failed open', async () => {
  const key = 'unit-stream-lifecycle';
  const streams = Array.from({ length: 10 }, (_, i) => withModelSlot(key, `owner-${i}`, 'child', undefined, async () => (async function* () { yield i; })()));
  await Promise.all(streams.map(stream => stream.next()));
  const error = withModelSlot(key, 'other', 'child', undefined, async () => { throw Error('failed open'); });
  let finished = false;
  const wait = assert.rejects(error.next(), /failed open/).then(() => { finished = true; });
  await turn(); assert.equal(finished, false);
  await streams[0].return();
  await wait;
  const last = withModelSlot(key, 'other', 'child', undefined, async () => (async function* () { yield 'reused'; })());
  assert.deepEqual(await last.next(), { value: 'reused', done: false });
  await last.return();
  await Promise.all(streams.slice(1).map(stream => stream.return()));
});
