import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SubagentBudget, SubagentBudgetError, SubagentUsage } from '../dist/subagent-usage.js';
import { runSubagentModelAttempt } from '../dist/subagent-request.js';

const prompt = [{ role: 'user', content: 'a fixture request' }];

test('independent runs share request and reported input budgets without resetting on continuation', () => {
  const group = new SubagentBudget(2, 500);
  const first = new SubagentUsage(group);
  first.begin(prompt);
  first.recordClientAttempt();
  first.recordClientAttempt(); // e.g. a retry inside the managed Codex transport
  first.report({ prompt_tokens: 100, cached_tokens: 75, completion_tokens: 9 });
  first.finish();
  const second = new SubagentUsage(group);
  second.begin(prompt);
  second.recordClientAttempt();
  second.report({ prompt_tokens: 160, completion_tokens: 15 });
  second.finish();
  const denied = new SubagentUsage(group);
  assert.throws(() => denied.begin(prompt), /model requests/);
  denied.finish();
  const { elapsedMs, ...totals } = group.snapshot();
  assert.equal(first.snapshot().clientAttempts, 2);
  assert.equal(denied.snapshot().clientAttempts, 0);
  assert.deepEqual(totals, { requests: 2, clientAttempts: 3, input: 260, cached: 75, output: 24, estimatedRequests: 0,
    outputCharged: 0, outputReserved: 0, unreportedOutputAttempts: 0, outputLimit: 640_000 });
  assert(elapsedMs >= 0);
});

test('missing usage retains input estimates; a blocked request is not added to totals', () => {
  const group = new SubagentBudget(100, 120);
  const first = new SubagentUsage(group);
  first.begin(prompt);
  first.report({ prompt_tokens: 0, completion_tokens: 0 });
  const estimate = first.snapshot().input;
  assert(estimate > 0);
  assert.equal(first.snapshot().estimatedRequests, 1);
  first.finish();
  const second = new SubagentUsage(group);
  assert.throws(() => second.begin([{ content: 'large'.repeat(200) }]), SubagentBudgetError);
  assert.equal(second.snapshot().requests, 0);
  assert.equal(group.snapshot().input, estimate);
  second.finish();
});

test('parallel attempts reserve a common output allowance, settle actuals and keep missing usage charged', async () => {
  const group = new SubagentBudget(100, 10000, 60000, 100);
  const first = new SubagentUsage(group), second = new SubagentUsage(group);
  let opened = 0, stopped;
  const attempt = (usage, limit, report, signal) => runSubagentModelAttempt(usage, limit, signal, async () => {
    opened++;
    return (async function* () {
      yield { choices: [] };
      if (report !== undefined) yield { usage: { completion_tokens: report } };
    })();
  }, error => { stopped = error; });
  const drain = async stream => { for await (const _ of stream) {} };
  const active = attempt(first, 65, 10);
  await active.next();
  assert.equal(group.snapshot().outputReserved, 65);
  await assert.rejects(drain(attempt(second, 40, 1)), /cumulative output including/);
  assert(stopped instanceof SubagentBudgetError);
  assert.equal(opened, 1);
  await drain(active);
  assert.equal(group.snapshot().outputCharged, 10);
  await drain(attempt(second, 60));
  assert.equal(group.snapshot().outputCharged, 70);
  await drain(attempt(second, 30, 0));
  assert.equal(group.snapshot().outputCharged, 70);
  assert.equal(group.snapshot().unreportedOutputAttempts, 1);
  const cancelled = new AbortController();
  const partial = attempt(first, 30, 0, cancelled.signal);
  await partial.next();
  cancelled.abort(); await partial.return();
  assert.equal(group.snapshot().outputReserved, 0);
  assert.equal(group.snapshot().outputCharged, 100);
  assert.equal(group.snapshot().unreportedOutputAttempts, 2);
  assert.equal(group.reason(), 'cumulative output');
  assert.equal(group.snapshot().clientAttempts, 4);
  first.finish(); second.finish();
});

const ignoreBudgetStop = error => { throw error; };
const drain = async stream => { for await (const _ of stream) {} };
const streamChunks = (usage, ...chunks) => runSubagentModelAttempt(usage, 50, undefined, async () => (async function* () {
  yield* chunks;
})(), ignoreBudgetStop);

test('abort releases the reservation while iterator.return is queued behind next', async () => {
  const group = new SubagentBudget();
  const usage = new SubagentUsage(group);
  usage.begin(prompt);
  const controller = new AbortController();
  let unblock, entered;
  const blocked = new Promise(resolve => { unblock = resolve; });
  const waiting = new Promise(resolve => { entered = resolve; });
  const stream = runSubagentModelAttempt(usage, 50, controller.signal, async () => (async function* () {
    entered();
    await blocked;
    yield { usage: { prompt_tokens: 100, completion_tokens: 1 } }; // too late
  })(), ignoreBudgetStop);
  const next = stream.next();
  // Attach the rejection handler before unblocking the source.
  const aborted = assert.rejects(next, { name: 'AbortError' });
  await waiting;
  const closing = stream.return();
  try {
    assert.equal(group.snapshot().outputReserved, 50);
    controller.abort();
    assert.equal(group.snapshot().outputReserved, 0);
    usage.finish();
    assert.equal(group.snapshot().outputCharged, 50);
    assert.equal(group.snapshot().unreportedOutputAttempts, 1);
    assert.equal(group.snapshot().estimatedRequests, 1);
  } finally {
    unblock();
    await closing;
  }
  await aborted;
  assert.equal(group.snapshot().outputCharged, 50);
  assert.equal(group.snapshot().output, 0);
});

test('terminal finish settles an abandoned stream with already observed usage', async () => {
  const group = new SubagentBudget();
  const usage = new SubagentUsage(group);
  usage.begin(prompt);
  const stream = streamChunks(usage, { usage: { prompt_tokens: 100, completion_tokens: 7,
    prompt_tokens_details: { cached_tokens: 25 } } });
  await stream.next();
  usage.finish();
  const terminal = group.snapshot();
  assert.equal(terminal.outputReserved, 0);
  assert.equal(terminal.outputCharged, 7);
  assert.equal(terminal.unreportedOutputAttempts, 0);
  assert.equal(terminal.input, 100);
  assert.equal(terminal.cached, 25);
  assert.equal(terminal.output, 7);
  await stream.return();
  usage.finish();
  assert.deepEqual(group.snapshot(), terminal);
});

test('a kernel retry accounts for rejected raw usage separately from transport retries', async () => {
  const group = new SubagentBudget();
  const usage = new SubagentUsage(group);
  usage.begin(prompt);
  await assert.rejects(drain(runSubagentModelAttempt(usage, 50, undefined, async () => {
    throw Error('transport failed before emitting chunks');
  }, ignoreBudgetStop)), /transport failed/);
  const rejected = { choices: [{ delta: { tool_calls: [{ index: 0, id: 'fixture' }] } }],
    usage: { prompt_tokens: 100, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 25 } } };
  await drain(streamChunks(usage, rejected));
  // The kernel rejects the incomplete tool call after EOF, without onUsage.
  usage.begin(prompt);
  assert.equal(group.snapshot().output, 8);
  assert.equal(group.snapshot().cached, 25);
  await drain(streamChunks(usage, { usage: { prompt_tokens: 150, completion_tokens: 9,
    prompt_tokens_details: { cached_tokens: 24 } } }));
  usage.report({ prompt_tokens: 150, completion_tokens: 9, cached_tokens: 20 });
  usage.finish();
  const { elapsedMs, ...totals } = group.snapshot();
  assert.deepEqual(totals, { requests: 2, clientAttempts: 3, input: 250, cached: 45, output: 17,
    estimatedRequests: 0, outputCharged: 67, outputReserved: 0, unreportedOutputAttempts: 1, outputLimit: 640_000 });
});

test('failed attempts reconcile shared input before retry and block over-cap dispatch', async () => {
  const group = new SubagentBudget(100, 500);
  const usage = new SubagentUsage(group);
  const admitted = new SubagentUsage(group);
  const sibling = new SubagentUsage(group);
  usage.begin(prompt);
  admitted.begin(prompt);
  const admittedInput = admitted.snapshot().input;
  await assert.rejects(drain(runSubagentModelAttempt(usage, 50, undefined, async () => (async function* () {
    yield { usage: { prompt_tokens: 500 } };
    throw Error('failed after usage');
  })(), ignoreBudgetStop)), /failed after usage/);

  // Neither the retry nor onUsage has run yet.
  assert.equal(usage.snapshot().input, 500);
  assert.equal(group.snapshot().input, 500 + admittedInput);
  assert.equal(group.snapshot().estimatedRequests, 1);
  assert.throws(() => sibling.begin(prompt), /cumulative input/);
  let opened = false, stopped;
  await assert.rejects(drain(runSubagentModelAttempt(admitted, 50, undefined, async () => {
    opened = true;
    return [];
  }, error => { stopped = error; })), /cumulative input/);
  assert(stopped instanceof SubagentBudgetError);
  assert.equal(opened, false);
  assert.equal(group.snapshot().clientAttempts, 1);
  assert.equal(group.snapshot().outputReserved, 0);
  usage.finish(); admitted.finish(); sibling.finish();
  assert.equal(group.snapshot().input, 500 + admittedInput);
  assert.equal(group.snapshot().estimatedRequests, 1);
});

test('a request that reserves exactly the input cap can dispatch', async () => {
  const probe = new SubagentUsage(new SubagentBudget());
  probe.begin(prompt);
  const exact = probe.snapshot().input;
  probe.finish();
  const group = new SubagentBudget(100, exact);
  const usage = new SubagentUsage(group);
  usage.begin(prompt);
  await drain(streamChunks(usage, { usage: { prompt_tokens: exact, completion_tokens: 1 } }));
  usage.finish();
  assert.equal(group.snapshot().input, exact);
  assert.equal(group.snapshot().clientAttempts, 1);
  assert.equal(group.snapshot().estimatedRequests, 0);
});

test('attempts and the kernel replace the prompt count for one logical request', async () => {
  const group = new SubagentBudget();
  const usage = new SubagentUsage(group);
  usage.begin(prompt);
  await drain(streamChunks(usage, { usage: { prompt_tokens: 100, completion_tokens: 3 } }));
  assert.equal(group.snapshot().input, 100);
  await drain(streamChunks(usage, { usage: { prompt_tokens: 90, completion_tokens: 4 } }));
  assert.equal(group.snapshot().input, 90);
  usage.report({ prompt_tokens: 95, completion_tokens: 4 });
  usage.finish();
  assert.equal(usage.snapshot().input, 95);
  assert.equal(usage.snapshot().estimatedRequests, 0);
  const { requests, clientAttempts, input, estimatedRequests, output, outputCharged } = group.snapshot();
  assert.deepEqual({ requests, clientAttempts, input, estimatedRequests, output, outputCharged },
    { requests: 1, clientAttempts: 2, input: 95, estimatedRequests: 0, output: 4, outputCharged: 7 });
});

test('trailing absent cache does not clear a raw cache count, but explicit zero does', async () => {
  for (const [later, expected] of [[{}, 25], [{ prompt_tokens_details: { cached_tokens: 0 } }, 0]]) {
    const group = new SubagentBudget();
    const usage = new SubagentUsage(group);
    usage.begin(prompt);
    await drain(streamChunks(usage, { usage: { prompt_tokens: 100, completion_tokens: 1,
      prompt_tokens_details: { cached_tokens: 25 } } }, { usage: later }, { usage: {} }));
    usage.report({ prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0 });
    usage.finish();
    assert.equal(group.snapshot().cached, expected);
    assert.equal(usage.snapshot().cached, expected);
  }
});

test('fallback input is applied before admitting the next logical request', async () => {
  const group = new SubagentBudget(100, 500);
  const usage = new SubagentUsage(group);
  usage.begin(prompt);
  await drain(streamChunks(usage, { usage: { prompt_tokens: 500 } }));
  assert.throws(() => usage.begin(prompt), /cumulative input/);
  usage.finish();
  assert.equal(group.snapshot().requests, 1);
  assert.equal(group.snapshot().input, 500);
  assert.equal(group.snapshot().estimatedRequests, 0);
  assert.equal(group.snapshot().outputCharged, 50);
});

test('kernel placeholder zeros do not erase previously observed counts', async () => {
  const group = new SubagentBudget();
  const usage = new SubagentUsage(group);
  usage.begin(prompt);
  await drain(streamChunks(usage, { usage: { prompt_tokens: 100, completion_tokens: 3 } }, { usage: {} }));
  usage.report({ prompt_tokens: 0, completion_tokens: 0 });
  usage.finish();
  assert.equal(group.snapshot().estimatedRequests, 0);
  assert.equal(group.snapshot().input, 100);
  assert.equal(group.snapshot().output, 3);
  assert.equal(group.snapshot().outputCharged, 3);
});

test('missing completion remains conservatively charged; a real reported zero does not', async () => {
  const group = new SubagentBudget();
  const usage = new SubagentUsage(group);
  usage.begin(prompt);
  await drain(streamChunks(usage, { usage: { prompt_tokens: 100, completion_tokens: '0', prompt_cache_hit_tokens: 90 } }));
  usage.report({ prompt_tokens: 100, completion_tokens: 0 });
  assert.equal(group.snapshot().unreportedOutputAttempts, 1);
  assert.equal(group.snapshot().outputCharged, 50);
  usage.begin(prompt);
  await drain(streamChunks(usage, { usage: { completion_tokens: 0 } }));
  usage.finish();
  assert.equal(group.snapshot().unreportedOutputAttempts, 1);
  assert.equal(group.snapshot().outputCharged, 50);
  assert.equal(group.snapshot().estimatedRequests, 1);
  assert.equal(group.snapshot().cached, 0);
});
