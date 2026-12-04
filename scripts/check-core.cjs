const { spawnSync } = require('node:child_process');

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');

// The stage names in package.json describe the standalone commands. Only this
// gate substitutes their build-free bodies, after its own build succeeds.
const npmStages = {
  'npm run typecheck:web': ['typecheck:web'],
  'npm test': ['test:main', 'test:architecture:built'],
  'npm run test:http': ['test:http'],
  'npm run test:scheduled-tasks': ['test:scheduled-tasks:built'],
  'npm run test:project-continuation': ['test:project-continuation:built'],
  'npm run test:network': ['test:network:built'],
  'npm run test:multi-machine': ['test:multi-machine:built'],
  'npm run test:desktop-control': ['test:desktop-control'],
};

function publish(target, receipt) {
  const bytes = Buffer.from(JSON.stringify(receipt) + '\n');
  const dir = fs.mkdtempSync(path.join(path.dirname(target), '.core-receipt-'));
  try {
    const temp = path.join(dir, 'receipt');
    fs.writeFileSync(temp, bytes);
    // Publish complete bytes atomically; unlike rename this cannot replace a racer.
    fs.linkSync(temp, target);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`Core receipt: ${JSON.stringify(target)} sha256=${createHash('sha256').update(bytes).digest('hex')}`);
}

function run(argv, npmCli, spawn = spawnSync) {
  if (!npmCli) throw new Error('Run the core gate with npm run check:core');
  const stages = argv.slice();
  let target;
  if (stages.at(-1)?.startsWith('--receipt=')) {
    const file = stages.pop().slice('--receipt='.length);
    if (!file.endsWith('.json')) throw new Error('Expected --receipt=<new-path.json>');
    target = path.resolve(file);
    const parent = path.dirname(target);
    if (!fs.statSync(parent).isDirectory()) throw new Error('Receipt parent must be an existing directory');
    fs.accessSync(parent, fs.constants.W_OK | fs.constants.X_OK);
    if (fs.lstatSync(target, { throwIfNoEntry: false })) throw new Error(`Receipt already exists: ${target}`);
  }
  // package.json owns the test selection; never mint a whole-gate receipt for
  // a substituted or partial invocation. Do not duplicate its test file lists.
  const expected = Array.from(require('../package.json').scripts['check:core'].matchAll(/"([^"]+)"/g), match => match[1]);
  if (!expected.length || expected.length !== stages.length || expected.some((name, i) => name !== stages[i])) {
    throw new Error('Expected the complete ordered check:core stage list');
  }
  const npm = name => ({ id: name, args: [npmCli, 'run', name] });
  const commands = [npm('build'), ...expected.flatMap(stage => {
    if (Object.hasOwn(npmStages, stage)) return npmStages[stage].map(npm);
    const args = stage.split(' ');
    if (args[0] === 'node' && args[1] === '--test' && args.slice(2).every(p => /^(?:tests|examples)\/[\w./*-]+\.(?:cjs|mjs|js)$/u.test(p))) {
      const id = args[2] === 'tests/release-workflows.cjs' ? 'replay' : args[2] === 'examples/extensions/personal-assistant/tests/*.mjs' ? 'assistant' : args[2];
      if (id) return [{ id, args: args.slice(1) }];
    }
    throw new Error(`Unknown core stage: ${stage}`);
  })];
  // Stage outcomes describe subprocesses, never individual tests (which may skip).
  const receipt = target && { schema: 'ashub.core-gate.v1', runId: randomUUID(), status: 'failed',
    stages: commands.map(({ id }) => ({ id, status: 'not_run' })) };
  let code = 0;
  try {
    for (const [i, { args }] of commands.entries()) {
      const stage = receipt?.stages[i];
      const start = stage && performance.now();
      if (stage) stage.status = 'failed';
      try {
        const result = spawn(process.execPath, args, { stdio: 'inherit' });
        if (result.error) throw result.error;
        if (stage) Object.assign(stage, { exitCode: result.status ?? null, signal: result.signal ?? null });
        if (result.signal) console.error(`Core stage stopped by ${result.signal}: ${args.join(' ')}`);
        code = result.signal ? 1 : result.status ?? 1;
        if (code !== 0) break;
        if (stage) stage.status = 'passed';
      } finally {
        if (stage) stage.durationMs = Math.round(performance.now() - start);
      }
    }
    if (receipt && code === 0) receipt.status = 'passed';
  } finally {
    if (receipt) {
      try { publish(target, receipt); } catch (error) {
        if (receipt.status === 'passed') throw error;
        console.error(`Cannot publish core receipt: ${error.message}`);
      }
    }
  }
  return code;
}

if (require.main === module) {
  try {
    process.exitCode = run(process.argv.slice(2), process.env.npm_execpath);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { run };
