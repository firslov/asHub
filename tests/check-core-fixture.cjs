const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { run } = require('../scripts/check-core.cjs');
const { scripts } = require('../package.json');

const npmCli = '/fixture path/npm-cli.js';
const stages = Array.from(scripts['check:core'].matchAll(/"([^"]+)"/g), match => match[1]);

function fixture(failAt) {
  const calls = [];
  const status = run(stages, npmCli, (node, args, options) => {
    assert.equal(node, process.execPath);
    assert.deepEqual(options, { stdio: 'inherit' });
    const stage = args[0] === npmCli ? args.slice(1) : args;
    calls.push(stage);
    return { status: failAt?.(stage) ? 23 : 0 };
  });
  return { calls, status };
}

test('core starts with one fresh build, then preserves the test stage order', () => {
  const { calls, status } = fixture();
  assert.equal(status, 0);
  assert.deepEqual(calls.map(([kind, first]) => [kind, first]), [
    ['run', 'build'],
    ['run', 'typecheck:web'],
    ['run', 'test:main'],
    ['run', 'test:architecture:built'],
    ['run', 'test:http'],
    ['run', 'test:scheduled-tasks:built'],
    ['run', 'test:project-continuation:built'],
    ['run', 'test:network:built'],
    ['--test', 'tests/release-workflows.cjs'],
    ['--test', 'examples/extensions/personal-assistant/tests/*.mjs'],
    ['run', 'test:multi-machine:built'],
    ['run', 'test:desktop-control'],
    ['--test', 'tests/plugins.mjs'],
  ]);
  assert.equal(scripts.test, 'npm run test:main && npm run test:architecture');
  for (const [, name] of calls.filter(([, name]) => name.endsWith(':built'))) {
    assert.equal(scripts[name.slice(0, -6)], `npm run build && npm run ${name}`);
    assert.doesNotMatch(scripts[name], /npm run build/);
  }
});

test('a failed build or test stops the gate immediately', () => {
  const full = fixture().calls;
  for (const name of ['build', 'test:main', 'test:network:built', 'tests/release-workflows.cjs']) {
    const result = fixture(([, target]) => target === name);
    assert.equal(result.status, 23);
    assert.deepEqual(result.calls, full.slice(0, full.findIndex(([, target]) => target === name) + 1));
  }
});

function destination(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'result.json');
  return { file, argv: [...stages, `--receipt=${file}`] };
}

for (const fail of [false, true]) {
  test(`receipt reports exact stage outcomes (middle failure: ${fail})`, t => {
    const { file, argv } = destination(t);
    const log = t.mock.method(console, 'log', () => {});
    let count = 0;
    const code = run(argv, npmCli, () => {
      assert.equal(fs.existsSync(file), false);
      return { status: ++count === 5 && fail ? 23 : 0 };
    });
    assert.equal(code, fail ? 23 : 0);
    const bytes = fs.readFileSync(file);
    const r = JSON.parse(bytes);
    assert.equal(r.schema, 'ashub.core-gate.v1');
    assert.equal(r.runId.length, 36);
    assert.equal(r.status, fail ? 'failed' : 'passed');
    assert.deepEqual(r.stages.map(s => s.id), ['build', 'typecheck:web', 'test:main', 'test:architecture:built',
      'test:http', 'test:scheduled-tasks:built', 'test:project-continuation:built', 'test:network:built',
      'replay', 'assistant', 'test:multi-machine:built', 'test:desktop-control', 'tests/plugins.mjs']);
    assert.equal(count, fail ? 5 : r.stages.length);
    r.stages.forEach((s, i) => {
      if (i >= count) return assert.deepEqual(s, { id: s.id, status: 'not_run' });
      assert.equal(s.status, fail && i === 4 ? 'failed' : 'passed');
      assert.equal(s.exitCode, fail && i === 4 ? 23 : 0);
      assert.ok(Number.isSafeInteger(s.durationMs) && s.durationMs >= 0);
    });
    assert.deepEqual(log.mock.calls.map(c => c.arguments), [[`Core receipt: ${JSON.stringify(file)} sha256=${createHash('sha256').update(bytes).digest('hex')}`]]);
  });
}

test('rejects an existing destination or unapproved test group before spawning', t => {
  const { file, argv } = destination(t);
  fs.writeFileSync(file, 'untouched');
  assert.throws(() => run(argv, npmCli, assert.fail), /already exists/);
  assert.throws(() => run([...stages, `--receipt=${file}.missing/result.json`], npmCli, assert.fail), { code: 'ENOENT' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'untouched');
  assert.throws(() => run(stages.map(s => s.startsWith('node ') ? 'node --test other.js' : s), npmCli, assert.fail), /stage list/);
});

test('signal and spawn errors fail the attempted stage only', t => {
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'log', () => {});
  const error = new Error('synthetic spawn failure');
  for (const result of [{ status: null, signal: 'SIGTERM' }, { error }]) {
    const { file, argv } = destination(t);
    const invoke = () => run(argv, npmCli, () => result);
    if (result.error) assert.throws(invoke, e => e === error);
    else assert.equal(invoke(), 1);
    const receipt = JSON.parse(fs.readFileSync(file));
    assert.equal(receipt.status, 'failed');
    assert.equal(receipt.stages[0].status, 'failed');
    assert.equal(receipt.stages[0].signal, result.signal);
    assert.ok(receipt.stages.slice(1).every(s => s.status === 'not_run'));
  }
});

test('publication race never overwrites or masks a failed stage', t => {
  const err = t.mock.method(console, 'error', () => {});
  for (const code of [0, 23]) {
    const { file, argv } = destination(t);
    const invoke = () => run(argv, npmCli, () => {
      if (!fs.existsSync(file)) fs.writeFileSync(file, 'racer');
      return { status: code };
    });
    if (code) assert.equal(invoke(), code);
    else assert.throws(invoke, { code: 'EEXIST' });
    assert.equal(fs.readFileSync(file, 'utf8'), 'racer');
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['result.json']);
  }
  assert.match(err.mock.calls[0].arguments[0], /Cannot publish/);
});
