const assert = require('node:assert/strict');
const test = require('node:test');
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
