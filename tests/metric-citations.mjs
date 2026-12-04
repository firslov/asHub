// node --test tests/metric-citations.mjs
// Compiles only the two needed modules into a fresh temp directory. The real
// macOS runner gets synthetic source text and in-process fake child receipts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = fileURLToPath(new URL('..', import.meta.url));
const output = mkdtempSync(path.join(tmpdir(), 'ashub-metric-citations-'));
after(() => rmSync(output, { recursive: true, force: true }));
const require = createRequire(import.meta.url);
execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '--ignoreConfig', '--outDir', output,
  '--module', 'ES2022', '--moduleResolution', 'bundler', '--target', 'ES2022', '--strict', '--skipLibCheck', '--types', 'node',
  'src/workflows/metric-citations.ts', 'src/workflows/python-runner.ts'], { cwd: repo, stdio: 'inherit' });
writeFileSync(path.join(output, 'package.json'), '{"type":"module"}');
for (const name of ['metric-citations.py', 'python-workflow.py']) {
  copyFileSync(path.join(repo, 'src', 'workflows', name), path.join(output, name));
}
const { METRIC_PRESET, metricWorkflowProperties, prepareMetricWorkflow, loadMetricWorkflow } = await import(pathToFileURL(path.join(output, 'metric-citations.js')));
const { darwinPythonWorkflowLauncher, PYTHON_INPUT_LIMIT, PYTHON_TASK_LIMIT, runPythonWorkflow } = await import(pathToFileURL(path.join(output, 'python-runner.js')));
const sandbox = { skip: process.platform !== 'darwin' && 'The real Python sandbox is macOS-only', timeout: 12000 };
const first = 'fixture/first';
const escalation = 'fixture/second';
const metric = '延迟 (p95)';
const quote = `\t${metric}： -12.50 ms  `;
const exact = { value: '-12.50', unit: 'ms', quote };
const item = (id = 'm', source = `其他: 100 ms\r\n${quote}\r\n单位说明`) => ({ id, metric, source });
const args = (items = [item()], models = { first, escalation }) => ({ preset: METRIC_PRESET, models, items });
const completed = answer => ({ status: 'completed', result: JSON.stringify(answer) });
const raw = result => ({ status: 'completed', result });
const childFailed = { status: 'failed', error: 'child_failed' };
const check = (id, status, attempts, answer) => ({ id, status, attempts, ...(answer === undefined ? {} : { answer }) });

async function fixture(input, replies) {
  const plan = prepareMetricWorkflow(input), calls = [];
  const result = await runPythonWorkflow(darwinPythonWorkflowLauncher, loadMetricWorkflow(), plan.input,
    async (batch, parallel, signal) => {
      signal.throwIfAborted();
      assert.equal(parallel, true);
      assert.equal(batch.length, 1);
      const { id, role, task } = batch[0];
      assert.equal(id, calls.length + 1);
      assert(Buffer.byteLength(task) <= PYTHON_TASK_LIMIT);
      const data = JSON.parse(task.slice(task.lastIndexOf('\n') + 1));
      assert.deepEqual(Object.keys(data), ['metric', 'source']);
      const next = replies[calls.length];
      assert.equal(task.includes('The earlier answer disagreed in: '), role === 'escalation');
      const fields = /The earlier answer disagreed in: ([a-z, ]+)\./u.exec(task.slice(0, task.lastIndexOf('\n')))?.[1];
      calls.push({ role, ...data, ...(fields ? { fields } : {}) });
      assert.notEqual(next, undefined, 'unexpected child dispatch');
      if (typeof next === 'function') return next(signal);
      return [next];
    }, AbortSignal.timeout(9000));
  assert.equal(calls.length, replies.length);
  return { result, calls };
}
const outcome = (outcome, ...items) => ({ outcome, items });
const call = (role, fields) => ({ role, metric, source: item().source, ...(fields ? { fields } : {}) });

test('TS schema, canonical UTF-8 input, and exact bundled source', () => {
  assert.deepEqual(Object.keys(metricWorkflowProperties), ['preset', 'models', 'items', 'instructions']);
  assert.equal(metricWorkflowProperties.preset.const, 'metric-citations-v1');
  for (const schema of [metricWorkflowProperties.models, metricWorkflowProperties.items.items]) assert.equal(schema.additionalProperties, false);
  const instructions = '文本指引\nNo summarization.';
  const plan = prepareMetricWorkflow({ ...args(), instructions });
  assert.equal(plan.input, JSON.stringify({ items: [item()], canEscalate: true }));
  assert.deepEqual(plan.models, { first, escalation });
  assert.equal(plan.instructions, instructions);
  assert(!plan.input.includes(instructions) && !plan.input.includes(first));
  const reordered = { source: item().source, id: item().id, metric };
  assert.equal(prepareMetricWorkflow(args([reordered])).input, plan.input);
  assert.deepEqual(prepareMetricWorkflow(args([item('a', '')], { first })), {
    input: JSON.stringify({ items: [item('a', '')], canEscalate: false }), models: { first },
  });
  assert.deepEqual(loadMetricWorkflow(), readFileSync(path.join(repo, 'src/workflows/metric-citations.py')));
});

test('TS rejects unsupported shapes and enforces the full canonical UTF-8 byte limit', () => {
  for (const bad of [null, [], { ...args(), preset: 'other' }, { ...args(), script: 'other.py' },
    { ...args(), instructions: undefined }, { ...args(), instructions: 'opaque\u0001' },
    args([], { first }), args([item(), item()]), args(Array.from({ length: 5 }, (_, i) => item(`${i}`))),
    args([item()], { escalation }), args([item()], { first, escalation: undefined }), args([item()], { first, extra: true }),
    args([item()], { first, escalation: first }),
    args([item()], { first: 'first\n' }), args([item()], { first: 'x'.repeat(257) }),
    args([{ ...item(), extra: true }]), args([{ ...item(), source: '/a\0b' }]), args([{ ...item(), source: '\ud800' }]),
    args([{ ...item(), metric: 'bad\nmetric' }]), args([{ ...item(), metric: 'test：' }]), args([{ ...item(), id: ' ' }]),
  ]) assert.throws(() => prepareMetricWorkflow(bad), /metric citation|metric citations/i);
  const blank = prepareMetricWorkflow(args([item('m', '')])).input;
  const room = PYTHON_INPUT_LIMIT - Buffer.byteLength(blank);
  const source = '字'.repeat(Math.floor(room / 3)) + 'x'.repeat(room % 3);
  assert.equal(Buffer.byteLength(prepareMetricWorkflow(args([item('m', source)])).input), PYTHON_INPUT_LIMIT);
  assert.throws(() => prepareMetricWorkflow(args([item('m', source + 'x')])), /2048-byte/);
  assert.throws(() => prepareMetricWorkflow(args([item('m', '\n'.repeat(room))])), /2048-byte/, 'JSON escapes count against the byte budget');
});

test('real Python verifies one exact cited line on the first call', sandbox, async () => {
  const { result, calls } = await fixture(args(), [completed(exact)]);
  assert.deepEqual(calls, [call('first')]);
  assert.deepEqual(result, outcome('verified', check('m', 'verified', 1, exact)));
});

test('missing or ambiguous exact lines have zero dispatches (including identical duplicates)', sandbox, async () => {
  const cases = [item('missing', `非${metric}： -12.50 ms\n${metric}: 1e3 ms\n${metric}: 01 ms\n${metric}: 1,2 ms\n${metric}: 1 ms per request`),
    item('ambiguous', `${quote}\n${metric}: 30 ms`), item('duplicate', `${quote}\r${quote}`), item('empty', '')];
  const { result, calls } = await fixture(args(cases), []);
  assert.deepEqual(calls, []);
  assert.deepEqual(result, outcome('unverified', check('missing', 'missing_evidence', 0), check('ambiguous', 'ambiguous_evidence', 0),
    check('duplicate', 'ambiguous_evidence', 0), check('empty', 'missing_evidence', 0)));
});

test('only mismatches escalate: value, unit, and exact whole-line quote are independently checked', sandbox, async () => {
  const cases = [item('value'), item('unit'), item('quote'), item('empty', 'irrelevant')];
  const { result, calls } = await fixture(args(cases), [
    completed({ ...exact, value: '-12.5' }), completed(exact),
    completed({ ...exact, unit: 's' }), completed(exact),
    completed({ ...exact, quote: quote.trim() }), completed({ ...exact, quote: `${metric}: -12.50 ms` }),
  ]);
  assert.deepEqual(calls, [
    call('first'), call('escalation', 'value'),
    call('first'), call('escalation', 'unit'),
    call('first'), call('escalation', 'quote'),
  ]);
  assert.deepEqual(result, outcome('partial', check('value', 'verified', 2, exact), check('unit', 'verified', 2, exact),
    check('quote', 'mismatch', 2), check('empty', 'missing_evidence', 0)));
});

test('format and ordinary child failure stop the item without escalation', sandbox, async () => {
  const { result, calls } = await fixture(args([item('json'), item('duplicate'), item('status'), item('provider')]), [
    raw('```json\n' + JSON.stringify(exact) + '\n```'), raw(JSON.stringify(exact).replace('{', '{"value":"0",')),
    completed({ ...exact, outcome: 'verified' }), childFailed,
  ]);
  assert.deepEqual(calls, Array(4).fill(call('first')));
  assert.deepEqual(result, outcome('unverified', check('json', 'invalid_format', 1), check('duplicate', 'invalid_format', 1),
    check('status', 'invalid_format', 1), check('provider', 'child_failed', 1)));
});

test('non-decimal or multiline answers are format failures, and unbound escalation is never called', sandbox, async () => {
  const cases = [item('exp'), item('numeric'), item('multiline'), item('mismatch')];
  const { result, calls } = await fixture(args(cases, { first }), [completed({ ...exact, value: '1e3' }),
    completed({ ...exact, value: -12.5 }), completed({ ...exact, quote: `${quote}\nother` }), completed({ ...exact, value: '12' })]);
  assert.deepEqual(calls, Array(4).fill(call('first')));
  assert.deepEqual(result, outcome('unverified', check('exp', 'invalid_format', 1), check('numeric', 'invalid_format', 1),
    check('multiline', 'invalid_format', 1), check('mismatch', 'mismatch', 1)));
});

test('terminal failures on the second model remain failures; never exceed eight dispatches', sandbox, async () => {
  const wrong = completed({ ...exact, unit: 's' });
  const { result, calls } = await fixture(args([item('a'), item('b'), item('c'), item('d')]),
    [wrong, childFailed, wrong, raw('no JSON'), wrong, wrong, wrong, completed(exact)]);
  assert.deepEqual(calls.map(c => c.role), ['first', 'escalation', 'first', 'escalation', 'first', 'escalation', 'first', 'escalation']);
  assert.deepEqual(result, outcome('partial', check('a', 'child_failed', 2), check('b', 'invalid_format', 2),
    check('c', 'mismatch', 2), check('d', 'verified', 2, exact)));
});

test('unknown receipt, host budget failure, and cancellation abort instead of escalating', sandbox, async () => {
  await assert.rejects(fixture(args(), [{ status: 'failed', error: 'unexpected' }]), /exited unsuccessfully/);
  const budget = new Error('fixture: request budget exhausted');
  await assert.rejects(fixture(args(), [() => { throw budget; }]), error => error === budget);
  const cancel = new AbortController(), cancelled = new DOMException('fixture: stopped', 'AbortError');
  const seen = [];
  await assert.rejects(runPythonWorkflow(darwinPythonWorkflowLauncher, loadMetricWorkflow(), prepareMetricWorkflow(args()).input,
    async ([dispatch]) => { seen.push(dispatch.role); cancel.abort(cancelled); return [completed({ ...exact, unit: 's' })]; },
    cancel.signal), error => error === cancelled);
  assert.deepEqual(seen, ['first']);
});
