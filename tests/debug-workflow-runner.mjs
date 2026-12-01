import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

// Compile into a unique temporary bundle. Bad-peer fixtures replace only its
// adjacent Python file, not the production command or process implementation.
const runner = ts.transpileModule(await readFile(new URL('../src/workflows/debug-runner.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
}).outputText;
const template = new URL('../src/workflows/debug-workflow.py', import.meta.url);
const supported = ['darwin', 'linux'].includes(process.platform);
const input = { goal: '整理 UI 回归 🧭', scopes: ['components', 'layout', 'state', 'tests'], maxRounds: 2 };
const noStage = async () => { assert.fail('unexpected stage'); };
const testOptions = { timeout: 10_000, skip: !supported };
const deferred = () => Promise.withResolvers();
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function fixture(t, body) {
  const dir = await mkdtemp(join(tmpdir(), 'ashub-debug-runner-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'debug-runner.mjs');
  await writeFile(file, runner);
  const script = join(dir, 'debug-workflow.py');
  if (body === undefined) await copyFile(template, script);
  else if (body !== null) await writeFile(script, `import os, sys, time, json\nstart = json.loads(sys.stdin.readline())\ndef emit(v):\n    print(json.dumps(v))\ndef stage(phase='scan', index=0):\n    emit(dict(kind='stage', round=1, phase=phase, id=f'1:{phase}:{index}', input=None))\n${body}\n`);
  return (await import(pathToFileURL(file))).runDebugWorkflow;
}

test('fixed QA template: parallel scans and verifies, serial fixes and tests, Unicode and two clean rounds', testOptions, async t => {
  const run = await fixture(t), recorded = new Map(), progress = [], active = new Map(), started = new Set();
  const controller = new AbortController(); t.after(() => controller.abort());
  const batches = new Map();
  let scanPeak = 0, verifyPeak = 0;
  const result = await run(input, {
    onProgress: text => progress.push(text),
    async stage(s) {
      assert.equal(s.input.goal, input.goal);
      assert(!started.has(s.id)); started.add(s.id);
      const parallel = s.phase === 'scan' || s.phase === 'verify';
      assert([...active.values()].every(other => parallel && other === s.phase), `${s.phase} overlapped another phase`);
      active.set(s.id, s.phase);
      // Hold callbacks together until the full read batch is scheduled.
      if (parallel) {
        const key = `${s.round}:${s.phase}`;
        if (!batches.has(key)) batches.set(key, deferred());
        const gate = batches.get(key);
        if (s.phase === 'scan') scanPeak = Math.max(scanPeak, active.size);
        else verifyPeak = Math.max(verifyPeak, active.size);
        if (active.size === 4) gate.resolve();
        await gate.promise;
        if (s.id.endsWith(':0') || s.id.endsWith(':100')) await wait(15); // reply out of dispatch order
      }
      active.delete(s.id);
      if (s.phase === 'scan') return { findings: s.round === 1 ? [{ path: `${s.input.scope}/fixture.js`, summary: '布局回归', evidence: '合成布局夹具' }] : [] };
      if (s.phase === 'verify') return { verdicts: s.input.findings.map(({ id, evidence }) => ({ id, confirmed: true, evidence })) };
      if (s.phase === 'fix') return { fixed: true, summary: '调整合成夹具' };
      assert(recorded.has(s.round === 1 ? '1:fix:3' : '2:scan:3'));
      return { passed: true, summary: '合成回归通过' };
    },
  }, { signal: controller.signal, onCheckpoint: (id, value) => recorded.set(id, value) });
  assert.deepEqual(result, { status: 'clean', rounds: 2 });
  assert.equal(scanPeak, 4); assert.equal(verifyPeak, 4);
  assert.equal(recorded.size, started.size);
  assert(progress.every(line => /^Round [12]: (scan|verify|fix|test)$/.test(line)));
});

test('cached exact id skips host callback; checkpoint finishes before Python receives a live receipt', testOptions, async t => {
  const run = await fixture(t), arrived = deferred(), saved = deferred(), calls = [], checkpoints = [];
  const controller = new AbortController(); t.after(() => controller.abort());
  const pending = run({ ...input, scopes: ['one', 'two'] }, {
    async stage(s) {
      calls.push(s.id);
      if (s.phase === 'scan') return { findings: [] };
      assert.equal(s.phase, 'test');
      return { passed: false, summary: 'fixture result' };
    },
  }, {
    signal: controller.signal, completed: { '1:scan:0': { findings: [] }, '2:scan:0': { findings: [] } },
    async onCheckpoint(id) {
      checkpoints.push(id);
      if (id === '1:scan:1') { arrived.resolve(); await saved.promise; }
    },
  });
  try {
    await arrived.promise;
    await wait(50);
    assert.deepEqual(calls, ['1:scan:1']);
    saved.resolve();
    assert.deepEqual(await pending, { status: 'unresolved', rounds: 1, reason: 'regression tests failed' });
    assert.deepEqual(checkpoints, ['1:scan:1', '1:test:0']);
  } finally { saved.resolve(); controller.abort(); await pending.catch(() => {}); }
});

test('legacy verification checkpoints keep the single-finding schedule on resume', testOptions, async t => {
  const run = await fixture(t), calls = [];
  const findings = ['first', 'second', 'third'].map(summary => ({ path: 'components/demo.js', summary, evidence: 'Fixture evidence' }));
  const completed = {
    '1:scan:0': { findings },
    '1:verify:0': { confirmed: true, evidence: 'Cached confirmation' },
    '1:verify:1': { confirmed: false, evidence: 'Cached rejection' },
  };
  const result = await run({ ...input, scopes: ['components'], maxRounds: 1 }, { async stage(s) {
    calls.push(s.id);
    if (s.phase === 'verify') {
      assert.deepEqual(s.input.finding, findings[2]);
      return { confirmed: false, evidence: 'Live rejection' };
    }
    if (s.phase === 'fix') {
      assert.deepEqual(s.input.finding, { ...findings[0], evidence: 'Cached confirmation' });
      return { fixed: true, summary: 'Synthetic fix' };
    }
    return { passed: true, summary: 'Synthetic test' };
  } }, { completed, signal: new AbortController().signal });
  assert.deepEqual(calls, ['1:verify:2', '1:fix:0', '1:test:0']);
  assert.match(result.reason, /round limit/);
  await assert.rejects(run(input, { stage: noStage }, {
    completed: { ...completed, '1:verify:100': { verdicts: [] } }, signal: new AbortController().signal,
  }), /checkpoint/);
});

test('batch checkpoints replay by stage ID but malformed verdicts still fail closed', testOptions, async t => {
  const run = await fixture(t);
  const findings = ['first', 'second'].map(summary => ({ path: 'components/demo.js', summary, evidence: 'Fixture evidence' }));
  const verdicts = ['f1', 'f0'].map(id => ({ id, confirmed: false, evidence: 'Synthetic rejection' }));
  const completed = { '1:scan:0': { findings }, '1:verify:100': { verdicts } };
  const cfg = { ...input, scopes: ['components'], maxRounds: 1 };
  assert.deepEqual(await run(cfg, { async stage(s) {
    assert.equal(s.id, '1:test:0');
    return { passed: true, summary: 'Synthetic test' };
  } }, { completed, signal: new AbortController().signal }), { status: 'clean', rounds: 1 });
  await assert.rejects(run(cfg, { stage: noStage }, {
    completed: { ...completed, '1:verify:100': { verdicts: [verdicts[0], verdicts[0]] } }, signal: new AbortController().signal,
  }), /exited unsuccessfully/);
});

test('Python runs with fixed cwd, isolation flags and no ambient credential or import path', testOptions, async t => {
  const run = await fixture(t, `emit(dict(kind='stage', round=1, phase='scan', id='1:scan:0', input=dict(
    isolated=sys.flags.isolated, site=sys.flags.no_site, credential='FIXTURE_TOKEN' in os.environ,
    pythonpath='PYTHONPATH' in os.environ, cwd=os.getcwd(), script=os.path.dirname(__file__))))
json.loads(sys.stdin.readline())
emit(dict(kind='done',result=dict(status='unresolved',rounds=1)))`);
  t.mock.method(process, 'cwd', () => '/fixture/caller');
  const vars = { FIXTURE_TOKEN: 'not-a-secret', PYTHONPATH: '/fixture/imports', PATH: '/fixture/executables' };
  const before = Object.fromEntries(Object.keys(vars).map(key => [key, process.env[key]]));
  Object.assign(process.env, vars);
  try {
    await run(input, { async stage(s) {
      const { isolated, site, credential, pythonpath, cwd, script } = s.input;
      assert.equal(isolated, 1); assert.equal(site, 1);
      assert.equal(credential, false); assert.equal(pythonpath, false);
      assert.equal(cwd, script); assert.notEqual(cwd, process.cwd());
      return {};
    } }, { signal: new AbortController().signal });
  } finally { for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value; }
});

const hold = 'stage()\nsys.stdin.readline()\ntime.sleep(60)';
const finished = `stage('test')\njson.loads(sys.stdin.readline())\nemit(dict(kind='done',result=dict(status='clean',rounds=1)))`;
for (const [label, suffix, expected] of [
  ['a terminal frame followed by extra output', `print('extra')`, /protocol/],
  ['a terminal frame followed by nonzero exit', 'sys.exit(7)', /exited unsuccessfully/],
]) test(label, testOptions, async t => {
  const run = await fixture(t, `${finished}\n${suffix}`);
  await assert.rejects(run(input, { stage: async () => ({ passed: true }) }, { signal: new AbortController().signal }), expected);
});

for (const [label, body, expected] of [
  ['malformed frame', `print('not JSON')`, /protocol/],
  ['invalid UTF-8', `sys.stdout.buffer.write(b'\\xff\\n'); sys.stdout.buffer.flush()`, /protocol/],
  ['duplicate id', 'stage(); stage()', /protocol/],
  ['id disagrees with phase', `emit(dict(kind='stage',round=1,phase='fix',id='1:scan:0',input=None))`, /protocol/],
  ['fifth concurrent scan', 'for i in range(5): stage(index=i)', /protocol/],
  ['overlapping mutating stages', "stage('fix'); stage('test')", /protocol/],
  ['done before acknowledging stages', `stage(); emit(dict(kind='done',result=dict(status='clean',rounds=1)))`, /protocol/],
  ['oversized stdout line without newline', `sys.stdout.write('x'*131072); sys.stdout.flush()`, /protocol/],
  ['stderr budget without returning raw data', `sys.stderr.write('fixture-sensitive-text'*4000); sys.stderr.flush()`, /diagnostic output/],
  ['missing terminal frame', 'pass', /did not finish/],
  ['nonzero exit', 'sys.exit(7)', /exited unsuccessfully/],
]) test(label, testOptions, async t => {
  const run = await fixture(t, body);
  await assert.rejects(run(input, { stage: () => new Promise(() => {}) }, { signal: new AbortController().signal }), e => {
    assert.match(e.message, expected); assert(!e.message.includes('fixture-sensitive-text')); return true;
  });
});

for (const [label, stage, save, expected] of [
  ['stage rejection', async () => { throw Error('private-stage-detail'); }, undefined, /scan stage failed/],
  ['missing stage receipt', async () => undefined, undefined, /scan stage failed/],
  ['oversized receipt', async () => ({ data: '文'.repeat(50_000) }), undefined, /scan stage failed/],
  ['checkpoint failure', async () => ({}), async () => { throw Error('private-stage-detail'); }, /scan checkpoint failed/],
]) test(label, testOptions, async t => {
  const run = await fixture(t, hold);
  await assert.rejects(run(input, { stage }, { signal: new AbortController().signal, onCheckpoint: save }), e => {
    assert.match(e.message, expected); assert(!e.message.includes('private-stage-detail')); return true;
  });
});

test('cancellation reaps Python and ignores a late receipt; global slots become reusable', testOptions, async t => {
  const run = await fixture(t, `emit(dict(kind='stage', phase='scan', round=1, id='1:scan:0', input=os.getpid()))\nsys.stdin.readline()\ntime.sleep(60)`);
  const controllers = [new AbortController(), new AbortController()], lateCheckpoints = [];
  t.after(() => controllers.forEach(c => c.abort()));
  const pending = controllers.map(c => {
    const entered = deferred(), late = deferred();
    const result = run(input, { async stage(s, signal) { entered.resolve({ pid: s.input, signal }); return late.promise; } }, {
      signal: c.signal, onCheckpoint: id => lateCheckpoints.push(id),
    });
    return { entered, late, result };
  });
  try {
    const children = await Promise.all(pending.map(p => p.entered.promise));
    await assert.rejects(run(input, { stage: noStage }, { signal: new AbortController().signal }), /Too many active/);
    const cancelled = Promise.all(pending.map(p => assert.rejects(p.result, { name: 'AbortError' })));
    controllers.forEach(c => c.abort());
    await cancelled;
    for (let i = 0; i < children.length; i++) {
      assert(children[i].signal.aborted);
      assert.throws(() => process.kill(children[i].pid, 0), { code: 'ESRCH' });
      pending[i].late.resolve({});
    }
    await Promise.resolve();
    assert.deepEqual(lateCheckpoints, []);
    const next = new AbortController(); next.abort();
    await assert.rejects(run(input, { stage: noStage }, { signal: next.signal }), { name: 'AbortError' });
    await assert.rejects(run(input, { stage: async () => undefined }, { signal: new AbortController().signal }), /scan stage failed/);
  } finally { controllers.forEach(c => c.abort()); await Promise.allSettled(pending.map(p => p.result)); }
});

test('stage timeout aborts the stage and reaps the real interpreter', testOptions, async t => {
  const run = await fixture(t, `emit(dict(kind='stage', phase='scan', round=1, id='1:scan:0', input=os.getpid()))\ntime.sleep(60)`), entered = deferred();
  const controller = new AbortController(); t.after(() => controller.abort());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const response = run(input, { async stage(req, signal) { entered.resolve({ signal, pid: req.input }); return new Promise(() => {}); } }, { signal: controller.signal });
  const { signal, pid } = await entered.promise;
  t.mock.timers.tick(5 * 60_000);
  await assert.rejects(response, /scan stage timed out/);
  assert(signal.aborted);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('workflow deadline applies before the first stage', testOptions, async t => {
  const run = await fixture(t, 'time.sleep(60)');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const response = run(input, { stage: noStage }, { signal: new AbortController().signal });
  t.mock.timers.tick(30 * 60_000);
  await assert.rejects(response, /workflow timed out/);
});

test('requires the adjacent packaged template; input cannot provide a replacement path', testOptions, async t => {
  const run = await fixture(t, null);
  await assert.rejects(run({ ...input, script: '/fixture/replacement.py' }, { stage: noStage }, { signal: new AbortController().signal }), /Bundled debug workflow script is missing/);
  await assert.rejects(run({ ...input, scopes: ['same', ' same '] }, { stage: noStage }, { signal: new AbortController().signal }), /Invalid debug workflow input/);
});
