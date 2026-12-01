import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const modules = process.env.PYTHON_WORKFLOW_TEST_DIST
  ? pathToFileURL(path.resolve(process.env.PYTHON_WORKFLOW_TEST_DIST) + path.sep)
  : new URL('../dist/workflows/', import.meta.url);
const { createPythonWorkflowTool } = await import(new URL('python-tool.js', modules));

const source = `def main(input):
    total = sum(n * n for n in range(4))
    receipt = run("editor", f"{input.upper()}: {total}")
    return {"total": total, "text": receipt["result"]}
`;
const args = { script: 'hello.py', input: 'hello', roles: [{ role: 'editor', model: 'provider/explicit' }] };
const line = value => JSON.stringify(value) + '\n';
const unpack = r => JSON.parse(r.content);
const call = (id = 1, role = 'editor') => line({ kind: 'call', id, role, task: 'HELLO: 14' });
const batch = (...items) => line({ kind: 'batch', calls: items.map(([id, task, role = 'editor']) => ({ id, task, role })) });

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'python-workflow-test-')));
  const script = path.join(root, args.script);
  fs.writeFileSync(script, source);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = { parentModel: 'parent/model', allowed: true, fingerprint: 'revision-1', effectiveModel: args.roles[0].model,
    previews: [], launched: 0, sent: [], children: [], closed: 0, frames: [call(), line({ kind: 'done', result: { total: 14, text: 'edited' } }), null] };
  const host = {
    session: 'session', cwd: () => root, model: () => state.parentModel, mayInvoke: () => state.allowed,
    async catalog() { return { currentId: 'session', currentProjectId: 'project', projects: [{ id: 'project', cwd: root, sessionIds: ['session'] }] }; },
    async approve(preview) { state.previews.push(preview); return state.approval === undefined ? true : state.approval(); },
    resolve(role, model) {
      assert.equal(role, 'editor');
      assert.equal(model, 'provider/explicit');
      return { id: 'saved-editor', name: 'Editor', model: state.effectiveModel, fingerprint: state.fingerprint };
    },
    async runChild(role, task, signal, validate, budget, validateDispatch) {
      assert.ok(!signal.aborted);
      state.children.push({ role, task });
      if (state.child) return state.child(signal, validate, task, budget, validateDispatch);
      return { status: 'completed', result: 'edited', id: 'not-forwarded', history: ['not-forwarded'] };
    },
  };
  const launcher = {
    async preflight() {},
    async launch() {
      ++state.launched;
      return { async send(value) { state.sent.push(JSON.parse(value)); },
        async receive() { return state.receive ? state.receive() : state.frames.shift(); }, async close() { ++state.closed; } };
    },
  };
  return { host, launcher, state, script, root, workflow: createPythonWorkflowTool(host, launcher) };
}

test('approved bytes and serial text-only role RPC (fake transport)', async t => {
  const { workflow, state, root } = fixture(t);
  assert.equal(workflow.tool.name, 'workflow_python');
  const result = await workflow.tool.execute(args);
  assert.deepEqual(unpack(result), { state: 'completed', result: { total: 14, text: 'edited' } });
  assert.equal(state.previews.length, 1);
  const [preview] = state.previews;
  assert.equal(preview.manualOnly, true);
  assert.equal(preview.scope, 'once');
  const fields = Object.fromEntries(preview.items[0].fields.map(({ label, value }) => [label, value]));
  assert.equal(fields.Directory, root);
  assert.equal(fields['Source (UTF-8)'], source);
  assert.equal(fields['SHA-256'], createHash('sha256').update(source).digest('hex'));
  assert.equal(fields['Input (JSON string)'], '"hello"');
  const role = { id: 'saved-editor', name: 'Editor', model: 'provider/explicit', fingerprint: 'revision-1' };
  assert.deepEqual(JSON.parse(preview.items[1].fields[0].value), { requestedRole: 'editor', requestedModel: 'provider/explicit',
    id: role.id, name: role.name, model: role.model });
  assert.deepEqual(state.sent, [{ kind: 'start', source: Buffer.from(source).toString('base64'), input: 'hello' },
    { kind: 'result', id: 1, result: { status: 'completed', result: 'edited' } }]);
  assert.deepEqual(state.children, [{ role, task: 'HELLO: 14' }]);
  assert.equal(state.closed, 1);
});

test('default launcher fails closed on non-Darwin without approval or dispatch', { skip: process.platform === 'darwin' }, async t => {
  const { host, state } = fixture(t);
  const result = await createPythonWorkflowTool(host).tool.execute(args);
  assert.equal(result.isError, true);
  assert.match(unpack(result).error, /only available on macOS/);
  assert.equal(state.previews.length, 0);
  assert.equal(state.children.length, 0);
});

test('Stop releases a run stalled on a shared catalog refresh', { timeout: 2000 }, async t => {
  const { host, workflow } = fixture(t);
  const entered = Promise.withResolvers();
  const refresh = Promise.withResolvers();
  const catalog = host.catalog;
  host.catalog = () => { entered.resolve(); return refresh.promise; };
  const pending = workflow.tool.execute(args);
  await entered.promise;
  workflow.cancel();
  assert.deepEqual(unpack(await pending), { state: 'cancelled' });
  host.catalog = catalog;
  assert.equal(unpack(await workflow.tool.execute(args)).state, 'completed');
  refresh.resolve(await catalog());
});

test('mixed-plan callbacks distinguish early failures from dispatch and later failures', async t => {
  const { host, launcher, workflow, state } = fixture(t);
  const events = [];
  const context = { onDispatch: () => events.push('dispatch'), reportNotStarted: code => events.push(code) };
  const run = () => workflow.tool.execute(args, undefined, context);
  launcher.preflight = async () => { throw Error('preflight failed'); };
  assert.equal(unpack(await run()).state, 'failed');
  launcher.preflight = async () => {};
  state.approval = () => false;
  assert.equal(unpack(await run()).state, 'denied');
  state.approval = () => { state.parentModel = 'changed/model'; return true; };
  assert.equal(unpack(await run()).state, 'failed');
  assert.equal(state.launched, 0);
  assert.deepEqual(events, ['failed', 'denied', 'failed']);

  state.approval = () => true;
  launcher.launch = async () => {
    assert.deepEqual(events, ['failed', 'denied', 'failed', 'dispatch']);
    throw Error('launch failed');
  };
  assert.deepEqual(unpack(await createPythonWorkflowTool(host, launcher).tool.execute(args, undefined, context)),
    { state: 'failed', error: 'launch failed' });
  assert.deepEqual(events, ['failed', 'denied', 'failed', 'dispatch']);
});

test('a known project-root mismatch reports project_root before approval or dispatch', async t => {
  const { host, workflow, state } = fixture(t);
  host.catalog = async () => ({ currentId: host.session, currentProjectId: 'project', projects: [] });
  const events = [];
  const result = await workflow.tool.execute(args, undefined, {
    onDispatch: () => events.push('dispatch'), reportNotStarted: code => events.push(code),
  });
  assert.deepEqual(unpack(result), { state: 'failed', error: 'Current session must be at its active project root.' });
  assert.deepEqual(events, ['project_root']);
  assert.equal(state.previews.length, 0);
  assert.equal(state.launched, 0);
});

test('a deadline before dispatch is not a cancellation', { timeout: 2000 }, async t => {
  const { host, workflow, state } = fixture(t);
  const entered = Promise.withResolvers();
  host.catalog = () => { entered.resolve(); return new Promise(() => {}); };
  const deadline = new AbortController();
  const events = [];
  const pending = workflow.tool.execute(args, undefined, { signal: deadline.signal,
    onDispatch: () => events.push('dispatch'), reportNotStarted: code => events.push(code) });
  // Deliver the deadline during the catalog wait, without depending on an unref'ed timer.
  await entered.promise;
  deadline.abort(new DOMException('Pre-dispatch deadline', 'TimeoutError'));
  const result = await pending;
  assert.equal(result.isError, true);
  assert.deepEqual(unpack(result), { state: 'timed_out', error: 'Python workflow timed out.' });
  assert.deepEqual(events, ['timed_out']);
  assert.equal(state.launched, 0);
});

test('a worker deadline stops in-flight work without reporting it as not started', { timeout: 2000 }, async t => {
  const { host, launcher, state } = fixture(t);
  const launch = launcher.launch;
  const worker = new AbortController();
  launcher.launch = async () => ({ ...await launch(), signal: worker.signal });
  state.child = signal => {
    worker.abort(new DOMException('Worker deadline', 'TimeoutError'));
    assert.ok(signal.aborted);
    throw Error('Child stopped');
  };
  const events = [];
  const result = await createPythonWorkflowTool(host, launcher).tool.execute(args, undefined, {
    onDispatch: () => events.push('dispatch'), reportNotStarted: code => events.push(code),
  });
  assert.deepEqual(unpack(result), { state: 'timed_out', error: 'Python workflow timed out.' });
  assert.deepEqual(events, ['dispatch']);
  assert.equal(state.closed, 1);
  assert.equal(state.sent.length, 1);
});

test('setup diagnostics accept only exact bounded terminal frames followed by clean EOF', async t => {
  const { workflow, state } = fixture(t);
  for (const [fields, trailing, error] of [
    [{ code: 'missing_main' }, null, 'Define main(input).'],
    [{ code: 'syntax_error', line: 3 }, null, 'Python syntax error on line 3.'],
    [{ code: 'syntax_error' }, null, 'Python syntax error.'],
    [{ code: 'syntax_error', line: 100_000 }, null],
    [{ code: 'syntax_error', line: 3, stderr: 'do not echo' }, null],
    [{ code: 'missing_main' }, line({ kind: 'done', result: null })],
  ]) {
    state.frames = [line({ kind: 'setup_error', ...fields }), trailing];
    assert.deepEqual(unpack(await workflow.tool.execute(args)), { state: 'failed',
      error: error ?? 'Invalid or oversized Python workflow frame.', ...(error ? {diagnostic:fields} : {}) });
  }
  assert.equal(state.children.length, 0);
  assert.equal(state.closed, 6);
});

test('delayed dispatch can revalidate the full approved script binding', async t => {
  const { workflow, state, script } = fixture(t);
  state.child = async (signal, validate) => {
    fs.appendFileSync(script, '\n# changed while waiting for a slot\n');
    await assert.rejects(validate(signal), /Approved Python script changed/);
    throw Error('Dispatch blocked');
  };
  assert.equal(unpack(await workflow.tool.execute(args)).state, 'failed');
  assert.equal(state.children.length, 1);
  assert.equal(state.sent.length, 1);
});

const changes = {
  'source edit': ({ script }) => fs.writeFileSync(script, source.replace('range(4)', 'range(5)')),
  'saved role edit': ({ state }) => { state.fingerprint = 'revision-2'; },
  'effective model change': ({ state }) => { state.effectiveModel = 'other/effective'; },
  'session model change': ({ state }) => { state.parentModel = 'other/parent'; },
  'capability loss': ({ state }) => { state.allowed = false; },
};
for (const [name, change] of Object.entries(changes)) {
  test(`approval becomes stale on ${name}`, async t => {
    const f = fixture(t);
    f.state.approval = () => { change(f); return true; };
    assert.equal(unpack(await f.workflow.tool.execute(args)).state, 'failed');
    assert.equal(f.state.launched, 0);
    assert.equal(f.state.children.length, 0);
  });
}

test('manual denial never launches', async t => {
  const { workflow, state } = fixture(t);
  state.approval = () => false;
  assert.equal(unpack(await workflow.tool.execute(args)).state, 'denied');
  assert.equal(state.launched, 0);
  assert.equal(state.children.length, 0);
});

test('requires project root, rejects a symlink, and rejects duplicate aliases', async t => {
  const { host, state, script, root, workflow } = fixture(t);
  const cwd = host.cwd;
  host.cwd = () => path.join(root, 'nested');
  fs.mkdirSync(host.cwd());
  assert.match(unpack(await workflow.tool.execute(args)).error, /active project root/);
  host.cwd = cwd;
  fs.symlinkSync(script, path.join(root, 'link.py'));
  assert.match(unpack(await workflow.tool.execute({ ...args, script: 'link.py' })).error, /without links/);
  assert.match(unpack(await workflow.tool.execute({ ...args, roles: [args.roles[0], args.roles[0]] })).error, /duplicate/);
  assert.equal(state.previews.length, 0);
  assert.equal(state.launched, 0);
});

test('rechecks effective model before dispatch', async t => {
  const { state, workflow } = fixture(t);
  state.receive = () => { state.effectiveModel = 'other/effective'; return call(); };
  assert.match(unpack(await workflow.tool.execute(args)).error, /effective model changed/);
  assert.equal(state.children.length, 0);
  assert.equal(state.closed, 1);
});

for (const [name, frames, requests] of [
  ['undeclared role', [call(1, 'other')], 0],
  ['sequence mismatch', [call(2)], 0],
  ['oversized frame', [line({ kind: 'done', result: 'x'.repeat(32 * 1024) })], 0],
  ['extra data after done', [line({ kind: 'done', result: 1 }), call()], 0],
  ['call budget', Array.from({ length: 9 }, (_, i) => call(i + 1)), 8],
]) {
  test(`protocol rejects ${name}`, async t => {
    const { state, workflow } = fixture(t);
    state.frames = frames;
    assert.equal(unpack(await workflow.tool.execute(args)).state, 'failed');
    assert.equal(state.children.length, requests);
    assert.equal(state.closed, 1);
  });
}

test('cancel closes transport during pipe read and close disables the instance', async t => {
  const { state, workflow } = fixture(t);
  let reading;
  const read = new Promise(resolve => { reading = resolve; });
  state.receive = () => { reading(); return new Promise(() => {}); };
  const running = workflow.tool.execute(args);
  await read;
  assert.match(unpack(await workflow.tool.execute(args)).error, /already active/);
  workflow.cancel();
  assert.equal(unpack(await running).state, 'cancelled');
  assert.equal(state.closed, 1);
  workflow.close();
  assert.match(unpack(await workflow.tool.execute(args)).error, /unavailable/);
  assert.equal(state.launched, 1);
});

test('a non-clean child receipt cannot produce a clean workflow (fake transport)', async t => {
  const { state, workflow } = fixture(t);
  state.child = async () => ({ status: 'failed', result: 'not a success' });
  assert.match(unpack(await workflow.tool.execute(args)).error, /did not complete successfully/);
  assert.equal(state.sent.length, 1);
  assert.equal(state.closed, 1);
});

test('external cancellation propagates to an active child without replay', async t => {
  const { state, workflow } = fixture(t);
  let started;
  const childStarted = new Promise(resolve => { started = resolve; });
  state.child = (signal, _validate, _task, budget) => new Promise(resolve => {
    budget.reserve(12);
    signal.addEventListener('abort', () => resolve({ status: 'cancelled', result: null }), { once: true });
    started();
  });
  const controller = new AbortController();
  const running = workflow.tool.execute(args, undefined, { signal: controller.signal });
  await childStarted;
  controller.abort();
  const receipt = unpack(await running);
  assert.equal(receipt.state, 'cancelled');
  assert.equal(receipt.usage.requests, 1);
  assert.equal(receipt.usage.estimatedRequests, 1);
  assert.equal(state.children.length, 1);
  assert.equal(state.sent.length, 1);
  assert.equal(state.closed, 1);
});

test('batch runs in parallel with one budget, yields ordered public receipts and does not retry a failed child', { timeout: 3000 }, async t => {
  const { state, workflow } = fixture(t);
  state.frames = [batch([1, 'first'], [2, 'second'], [3, 'third']), call(4), line({ kind: 'done', result: 'continued' }), null];
  const started = Promise.withResolvers(), second = Promise.withResolvers(), first = Promise.withResolvers();
  const budgets = new Set();
  state.child = async (_signal, _validate, task, budget) => {
    budgets.add(budget);
    if (task === 'first') return first.promise;
    if (task === 'second') return second.promise;
    if (task === 'third') started.resolve();
    return { status: 'completed', result: task, id: 'private-handle' };
  };
  const running = workflow.tool.execute(args);
  await started.promise;
  assert.deepEqual(state.children.map(c => c.task), ['first', 'second', 'third']);
  second.resolve({ status: 'failed', error: 'private provider diagnostic' });
  first.resolve({ status: 'completed', result: 'first' });
  assert.deepEqual(unpack(await running), { state: 'completed', result: 'continued' });
  assert.equal(budgets.size, 1);
  assert.deepEqual(state.sent.slice(1), [
    { kind: 'result', id: 1, result: { status: 'completed', result: 'first' } },
    { kind: 'result', id: 2, result: { status: 'failed', error: 'child_failed' } },
    { kind: 'result', id: 3, result: { status: 'completed', result: 'third' } },
    { kind: 'result', id: 4, result: { status: 'completed', result: 'HELLO: 14' } },
  ]);
});

for (const [name, frames, count] of [
  ['undeclared alias in the final entry', [batch([1, 'valid'], [2, 'invalid', 'other'])], 0],
  ['duplicate ID', [batch([1, 'valid'], [1, 'duplicate'])], 0],
  ['oversized task', [batch([1, 'valid'], [2, '字'.repeat(1366)])], 0],
  ['oversized batch', [batch([1, 'a'], [2, 'b'], [3, 'c'], [4, 'd'])], 0],
  ['total limit shared with serial calls', [...Array.from({ length: 7 }, (_, i) => call(i + 1)), batch([8, 'valid'], [9, 'excess'])], 7],
]) {
  test(`validates the entire batch before dispatch: ${name}`, async t => {
    const { state, workflow } = fixture(t);
    state.frames = frames;
    assert.equal(unpack(await workflow.tool.execute(args)).state, 'failed');
    assert.equal(state.children.length, count);
    assert.equal(state.sent.length, count + 1);
  });
}

for (const cause of ['cancel', 'budget', 'stale script']) {
  test(`batch ${cause} settles siblings and returns no partial receipts`, { timeout: 3000 }, async t => {
    const { state, workflow, script } = fixture(t);
    state.frames = [batch([1, 'first'], [2, 'second']), call(3)];
    const entered = Promise.withResolvers(), finish = Promise.withResolvers();
    let aborted = 0;
    state.child = async (signal, _validate, task, budget, validateDispatch) => {
      if (task === 'second') {
        entered.resolve();
        await finish.promise;
        if (cause === 'stale script') validateDispatch(signal);
        if (cause === 'budget') budget.reserve(2_000_001);
      }
      return new Promise(resolve => signal.addEventListener('abort', () => {
        ++aborted; resolve({ status: 'failed' });
      }, { once: true }));
    };
    const pending = workflow.tool.execute(args);
    await entered.promise;
    if (cause === 'cancel') {
      // Allow the second child to attach its cancellation listener as well.
      finish.resolve(); await Promise.resolve(); workflow.cancel();
    } else {
      if (cause === 'stale script') fs.appendFileSync(script, '\n# changed');
      finish.resolve();
    }
    const result = unpack(await pending);
    assert.equal(result.state, cause === 'cancel' ? 'cancelled' : 'failed');
    if (cause !== 'cancel') assert.match(result.error, cause === 'budget' ? /Shared subagent budget reached/ : /Approved Python script changed/);
    assert.equal(aborted, cause === 'cancel' ? 2 : 1);
    assert.equal(state.children.length, 2);
    assert.equal(state.sent.length, 1);
    assert.equal(state.closed, 1);
  });
}

const onDarwin = { skip: process.platform !== 'darwin', timeout: 15_000 };

test('macOS Python runs approved math, calls a Chinese saved role via alias, and cannot open sentinel files', onDarwin, async t => {
  const { host, state, root, script } = fixture(t);
  const sentinel = path.join(root, 'read-sentinel.txt'), output = path.join(root, 'write-sentinel.txt');
  fs.writeFileSync(sentinel, 'synthetic sentinel');
  fs.writeFileSync(script, `import math

def main(input):
    def denied(name, mode):
        try:
            with open(name, mode):
                return False
        except PermissionError:
            return True
    read_denied = denied(${JSON.stringify(sentinel)}, 'r')
    write_denied = denied(${JSON.stringify(output)}, 'w')
    total = int(math.fsum(n * n for n in range(4)))
    receipt = run('editor', f'{input.upper()}: {total}')
    return {'total': total, 'text': receipt['result'], 'read_denied': read_denied, 'write_denied': write_denied}
`);
  host.resolve = (role, model) => {
    assert.equal(role, '中文编辑');
    assert.equal(model, args.roles[0].model);
    return { id: 'saved-editor', name: role, model, fingerprint: 'fixed' };
  };
  const workflow = createPythonWorkflowTool(host);
  const result = await workflow.tool.execute({ ...args, roles: [{ ...args.roles[0], role: '中文编辑', alias: 'editor' }] });
  assert.equal(result.exitCode, 0, result.content);
  assert.deepEqual(unpack(result), { state: 'completed', result: { total: 14, text: 'edited', read_denied: true, write_denied: true } });
  assert.equal(state.children[0].task, 'HELLO: 14');
  assert.equal(state.previews[0].items[1].fields[0].label, 'editor');
  assert.equal(JSON.parse(state.previews[0].items[1].fields[0].value).requestedRole, '中文编辑');
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'synthetic sentinel');
  assert.equal(fs.existsSync(output), false);
});

test('macOS cancellation stops Python while waiting for the child and returns only after cleanup', onDarwin, async t => {
  const { host, state, script } = fixture(t);
  fs.writeFileSync(script, "import os\ndef main(input):\n    return run('editor', str(os.getpid()))\n");
  const workflow = createPythonWorkflowTool(host);
  t.after(workflow.close);
  let started, childAborted = false;
  const childStarted = new Promise(resolve => { started = resolve; });
  state.child = signal => new Promise(resolve => {
    signal.addEventListener('abort', () => {
      childAborted = true;
      resolve({ status: 'cancelled', result: null });
    }, { once: true });
    started('started');
  });
  const running = workflow.tool.execute(args);
  assert.equal(await Promise.race([childStarted, running.then(result => result.content)]), 'started');
  workflow.cancel();
  assert.deepEqual(unpack(await running), { state: 'cancelled' });
  assert.equal(childAborted, true);
  assert.equal(state.children.length, 1);
  const pid = Number(state.children[0].task);
  assert.ok(Number.isSafeInteger(pid) && pid > 1);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('macOS bootstrap reports missing main and syntax line without exposing source or stderr', onDarwin, async t => {
  const { host, script } = fixture(t);
  const workflow = createPythonWorkflowTool(host);
  for (const [text, error, diagnostic] of [
    ["print('private diagnostic')\n", 'Define main(input).', {code:'missing_main'}],
    ['# private source\ndef main(input)\n    pass\n', 'Python syntax error on line 2.', {code:'syntax_error',line:2}],
  ]) {
    fs.writeFileSync(script, text);
    const result = await workflow.tool.execute({ ...args, roles: [] });
    assert.equal(result.isError, true);
    assert.deepEqual(unpack(result), { state: 'failed', error, diagnostic });
  }
});

test('macOS worker failure cannot produce a clean workflow', onDarwin, async t => {
  const { host, script } = fixture(t);
  fs.writeFileSync(script, 'def main(input):\n    raise SystemExit(0)\n');
  const workflow = createPythonWorkflowTool(host);
  const result = await workflow.tool.execute({ ...args, roles: [] });
  assert.equal(result.exitCode, 1);
  assert.match(unpack(result).error, /exited unsuccessfully/);
});
