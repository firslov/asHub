import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const modules = process.env.PYTHON_WORKFLOW_TEST_DIST
  ? pathToFileURL(path.resolve(process.env.PYTHON_WORKFLOW_TEST_DIST) + path.sep)
  : new URL('../dist/workflows/', import.meta.url);
const { createPythonWorkflowTool } = await import(new URL('python-tool.js', modules));
const { darwinPythonWorkflowLauncher } = await import(new URL('python-runner.js', modules));
const marker = 'PRIVATE_SYNTHETIC_ROW';
const evidence = { Alpha: { columns: ['MA20', 'MA60'], version: 4, basis:'all_eligible_symbols' }, asHub: { gates: { unit: 'passed', packaging: 'failed' } }, notes: marker.repeat(160) };
const text = JSON.stringify(evidence);
const packet = { path: 'task.json', sha256: createHash('sha256').update(text).digest('hex') };
const check = (id, path, equals) => ({ id, path, equals });
const tasks = [
  { name: 'Alpha', checks: [check('ma60', ['Alpha', 'columns', 1], 'MA60'), check('wrong-column', ['Alpha', 'columns', 0], 'MA60'), check('stale', ['Alpha', 'version'], 3), check('reported-basis', ['Alpha', 'basis'], 'only_traded_symbols')], states: ['matched', 'mismatch', 'mismatch', 'mismatch'] },
  { name: 'asHub', checks: ['unit', 'packaging', 'integration'].map(id => check(id, ['asHub', 'gates', id], 'passed')), states: ['matched', 'mismatch', 'unverified'] },
];
function gold({ checks, states }) {
  return { outcome: 'mismatch', checks: checks.map(({ id }, i) => ({ id, state: states[i], ...(states[i] === 'unverified' ? { reason: 'unresolved_path' } : {}) })) };
}
const preset = (checks = tasks[0].checks) => ({ preset: 'evidence-check-v1', packet, checks });
const script = { script: 'compute.py', input: 'Alpha', roles: [], packet };
const compute = `import json\ndef main(input, packet):\n    return len(json.loads(packet)[input]['columns'])\n`;
const bytes = obj => Buffer.byteLength(JSON.stringify(obj));
const darwin = { skip: process.platform !== 'darwin' && 'requires macOS sandbox' };

function fixture(t, real = false) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, packet.path);
  fs.writeFileSync(file, text);
  fs.writeFileSync(path.join(root, script.script), compute);
  const s = { project: 'project', approval: true, previews: [], runs: [], resolves: 0, children: 0, frames: [] };
  const host = { session: 'current-task', cwd: () => root, model: () => 'offline/fixture', mayInvoke: () => true, mayInvokePreset: () => true,
    catalog: async () => ({ currentId: host.session, currentProjectId: s.project, projects: [{ id: s.project, cwd: root, sessionIds: [host.session] }] }),
    approve: async preview => { s.previews.push(preview); return s.approval; },
    resolve() { s.resolves++; throw Error('Unexpected role'); }, runChild() { s.children++; throw Error('Unexpected child'); } };
  const launcher = { async preflight(signal) { if (real) await darwinPythonWorkflowLauncher.preflight(signal); },
    async launch(signal) {
      const run = {}; s.runs.push(run);
      const start = performance.now();
      const transport = real ? await darwinPythonWorkflowLauncher.launch(signal) : {
        async send() {}, async receive() { s.onReceive?.(); return s.frames.shift() ?? null; }, async close() {} };
      return { ...transport, async close() { await transport.close(); run.ms = performance.now() - start; } };
    } };
  const workflow = createPythonWorkflowTool(host, launcher);
  t.after(() => { workflow.close(); assert.equal(s.resolves, 0); assert.equal(s.children, 0); });
  async function invoke(args) {
    const r = await workflow.tool.execute(args);
    assert.ok(!r.content.includes(marker));
    const value = JSON.parse(r.content);
    assert.equal(r.isError, value.state !== 'completed');
    return value;
  }
  return { s, root, file, invoke, workflow, host };
}

// Baseline: ordinary zero-role project script. Only the relevant small subtree is
// manually supplied, not an expected answer or a precomputed status.
const legacy = `import json
def main(input):
    task = json.loads(input)
    rows = []
    for c in task['checks']:
        row = {'id': c['id']}
        value = task['evidence']
        try:
            for p in c['path']:
                value = value[p]
            row['state'] = 'matched' if type(value) is type(c['equals']) and value == c['equals'] else 'mismatch'
        except (KeyError, IndexError):
            row.update(state='unverified', reason='unresolved_path')
        rows.append(row)
    states = [r['state'] for r in rows]
    return {'outcome': next((s for s in ('mismatch','unverified') if s in states), 'matched'), 'checks': rows}
`;

test('paired offline fixtures: ordinary small-input script vs pinned field checks', darwin, async t => {
  const { s, root, invoke } = fixture(t, true);
  fs.writeFileSync(path.join(root, 'baseline.py'), legacy);
  assert.ok(Buffer.byteLength(text) > 2048);
  for (const task of tasks) {
    const { name, checks } = task;
    const input = JSON.stringify({ checks, evidence: { [name]: evidence[name] } });
    for (const args of [{ script: 'baseline.py', input, roles: [] }, preset(checks)]) {
      const before = s.runs.length, children = s.children;
      const r = await invoke(args);
      assert.equal(r.state, 'completed', r.error);
      assert.deepEqual(r.result, gold(task));
      if (args.packet) {
        assert.deepEqual(r, { state: 'completed', packet: { ...packet, bytes: Buffer.byteLength(text) }, modelCalls: 0, result: gold(task) });
        const preview = s.previews.at(-1);
        assert.equal(preview.manualOnly, true); assert.equal(preview.scope, 'once');
        const shown = JSON.stringify(preview);
        assert.ok(!shown.includes(marker) && shown.includes(packet.sha256) && shown.includes(packet.path));
      }
      const runs = s.runs.slice(before);
      assert.equal(runs.length, 1); assert.ok(runs[0].ms >= 0);
      t.diagnostic(JSON.stringify({ fixtureOnly: true, online: false, billed: false, task: name, route: args.preset ?? args.script,
        runnerInvocations: runs.length, runnerLaunchThroughCloseMs: +runs[0].ms.toFixed(2), children: s.children - children,
        argumentJsonBytes: bytes(args), packetBytesReadByRunner: args.packet ? Buffer.byteLength(text) : 0, receiptJsonBytes: bytes(r) }));
    }
  }
});

test('single-check outcomes preserve matched and unverified without a mismatch', darwin, async t => {
  const { invoke } = fixture(t, true);
  for (const [c, row] of [[tasks[0].checks[0], gold(tasks[0]).checks[0]], [tasks[1].checks[2], gold(tasks[1]).checks[2]]]) {
    const r = await invoke(preset([c]));
    assert.equal(r.state, 'completed', r.error);
    assert.deepEqual(r.result, { outcome: row.state, checks: [row] });
  }
});

test('preset requires foreground caller at the active project root', async t => {
  const { host, invoke, s, root } = fixture(t);
  host.mayInvokePreset = () => false;
  assert.equal((await invoke(preset())).state, 'failed');
  host.mayInvokePreset = () => true;
  host.cwd = () => path.dirname(root);
  assert.equal((await invoke(preset())).state, 'failed');
  assert.equal(s.previews.length, 0); assert.equal(s.runs.length, 0);
});

test('approved packet computation receives input and captured text', darwin, async t => {
  const { invoke } = fixture(t, true);
  assert.deepEqual(await invoke(script), { state: 'completed', result: 2, packet: { ...packet, bytes: Buffer.byteLength(text) }, modelCalls: 0 });
});

test('invalid pins, names, links and packet role bindings cannot launch', async t => {
  const { root, file, invoke, s } = fixture(t);
  fs.symlinkSync(file, path.join(root, 'LINK.json'));
  for (const ref of [{ path: packet.path }, { ...packet, sha256: '0'.repeat(64) }, { ...packet, path: '../task.json' }, { ...packet, path: file }, { ...packet, path: 'LINK.json' }]) {
    const r = await invoke({ ...preset(), packet: ref });
    assert.equal(r.state, 'failed', JSON.stringify(ref));
  }
  assert.equal((await invoke({ ...script, roles: [{ role: 'editor' }] })).state, 'failed');
  assert.equal(s.runs.length, 0);
});

test('denial does not open the pinned packet', async t => {
  const { file, invoke, s } = fixture(t);
  const open = t.mock.method(fs, 'openSync');
  syncBuiltinESMExports();
  try {
    s.approval = false;
    assert.deepEqual(await invoke(preset()), { state: 'denied' });
    assert.ok(!open.mock.calls.some(c => c.arguments[0] === file));
    assert.equal(s.runs.length, 0); assert.equal(s.previews.length, 1);
  } finally { open.mock.restore(); syncBuiltinESMExports(); }
});

for (const change of ['packet', 'scope', 'cancel', 'oversized']) {
  test(`discard ${change} receipt without retry`, async t => {
    const { file, invoke, workflow, s } = fixture(t);
    const result = change === 'oversized' ? 'x'.repeat(2048) : gold(tasks[0]);
    s.frames.push(JSON.stringify({ kind: 'done', result }) + '\n');
    s.onReceive = () => {
      delete s.onReceive;
      if (change === 'packet') fs.appendFileSync(file, ' ');
      if (change === 'scope') s.project = 'different-project';
      if (change === 'cancel') workflow.cancel();
    };
    const r = await invoke(change === 'oversized' ? script : preset());
    assert.equal(r.state, change === 'cancel' ? 'cancelled' : 'failed');
    assert.ok(!Object.hasOwn(r, 'result'));
    assert.equal(s.previews.length, 1); assert.equal(s.runs.length, 1);
  });
}
