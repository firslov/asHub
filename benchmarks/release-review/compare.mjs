import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { darwinPythonWorkflowLauncher, PYTHON_INPUT_LIMIT, runPythonWorkflow } from '../../dist/workflows/python-runner.js';

const read = name => readFileSync(new URL(name, import.meta.url));
const source = read('review.py');
const cases = read('packets.json');
const expected = read('gold.json');
export const packets = JSON.parse(cases);
export const gold = JSON.parse(expected);
export const strategies = Object.freeze(['direct', 'strong', 'adaptive']);
export const maxAttempts = 16;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const snapshot = Object.freeze({ script: sha256(source), packets: sha256(cases), gold: sha256(expected) });

/** Only permit the predeclared role sequence. The benchmark supplies the child
 * callback; neither this module nor the Python script can contact a provider. */
export async function review(packet, strategy, complete, signal = AbortSignal.timeout(15_000)) {
  const aliases = { direct: ['reader'], strong: ['reviewer'], adaptive: ['reader', 'reviewer'] };
  assert(strategies.includes(strategy));
  const input = JSON.stringify({ strategy, packet });
  assert(Buffer.byteLength(input) <= PYTHON_INPUT_LIMIT);
  const calls = [];
  const started = performance.now();
  const report = await runPythonWorkflow(darwinPythonWorkflowLauncher, source, input, async (batch, parallel, abort) => {
    abort.throwIfAborted();
    assert(parallel && batch.length === 1);
    const { role, task } = batch[0];
    assert.equal(role, aliases[strategy][calls.length]);
    calls.push(role);
    return [await complete({ role, task, signal: abort })];
  }, signal);
  return { report, calls, elapsedMs: Math.round(performance.now() - started) };
}

export function score(id, report) {
  const fixture = packets.find(test => test.id === id);
  assert(fixture && Array.isArray(gold[id]));
  const wanted = gold[id], actual = report.items;
  assert.equal(report.candidate, fixture.packet.candidate);
  assert.deepEqual(wanted.map(row => row.id), fixture.packet.claims.map(row => row.id));
  assert.deepEqual(actual.map(row => row.id), wanted.map(row => row.id));
  const mismatches = actual.flatMap((row, i) => isDeepStrictEqual(row, wanted[i]) ? [] : [{ actual: row, expected: wanted[i] }]);
  return { matched: wanted.length - mismatches.length, total: wanted.length, exact: mismatches.length === 0,
    wrongEvidence: mismatches.filter(({ actual }) => Object.hasOwn(actual, 'check')).length,
    needsEvidence: actual.filter(row => row.status === 'blocked' || row.status === 'review').length,
    mismatches };
}

/** Rotate the ordering rather than always giving the final arm a warm route. */
export async function compare(complete, record, signal = AbortSignal.timeout(90_000)) {
  let trialCount = 0, attempts = 0;
  for (const [index, { id, packet }] of packets.entries()) {
    for (let offset = 0; offset < strategies.length; offset++) {
      signal.throwIfAborted();
      const strategy = strategies[(index + offset) % strategies.length];
      const start = performance.now();
      const result = await review(packet, strategy, async ({ role, task, signal }) => {
        assert(attempts < maxAttempts, 'comparison exhausted the frozen logical-request budget');
        return complete({ id, strategy, role, task, attempt: ++attempts, signal });
      }, AbortSignal.any([signal, AbortSignal.timeout(32_000)]));
      const quality = score(id, result.report);
      record({ type: 'report', id, strategy, ...result, quality, totalMs: Math.round(performance.now() - start) });
      trialCount++;
    }
  }
  return { trialCount, attempts };
}
