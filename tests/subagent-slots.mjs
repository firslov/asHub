import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SubagentSlots } from '../dist/subagent-slots.js';

test('slot transfer is FIFO, cancellable and cannot be stolen before a waiter resumes', async () => {
  const slots = new SubagentSlots(1);
  const release = slots.tryAcquire();
  const abort = new AbortController();
  const first = slots.acquire(abort.signal);
  const second = slots.acquire(new AbortController().signal);
  const third = slots.acquire(new AbortController().signal);
  abort.abort();
  release();
  release();
  assert.equal(slots.tryAcquire(), undefined);
  assert.equal(await first, undefined);
  const releaseSecond = await second;
  assert.equal(slots.tryAcquire(), undefined);
  releaseSecond();
  const releaseThird = await third;
  releaseThird();
  const finalRelease = slots.tryAcquire();
  assert.equal(typeof finalRelease, 'function');
  finalRelease();
});
