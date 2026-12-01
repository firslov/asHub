import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../src/workflows/debug-workflow.py', import.meta.url));
const finding = { path: 'src/status.js', summary: 'Displayed count is incorrect', evidence: 'Fixture expects one item' };
const input = { goal: 'Check a synthetic display module', scopes: ['src', 'tests'], maxRounds: 2 };

async function run(t, provide, overrides = {}) {
  const child = spawn('python3', ['-I', '-u', script], { stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => {});
  const status = once(child, 'close');
  try { await once(child, 'spawn'); }
  catch (error) {
    await status.catch(() => {});
    if (error.code === 'ENOENT') { t.skip('Python 3 is optional'); return; }
    throw error;
  }
  t.after(() => child.kill());
  const timeout = setTimeout(() => child.kill(), 4000);
  const stages = [];
  const send = (data) => child.stdin.write(JSON.stringify(data) + '\n');
  let outcome;
  const lines = createInterface({ input: child.stdout });
  const reply = (step, value) => send({ kind: 'result', id: step.id, value });
  try {
    send({ kind: 'start', input: { ...input, ...overrides } });
    for await (const line of lines) {
      const msg = JSON.parse(line);
      if (msg.kind === 'done') {
        assert.equal(outcome, undefined);
        outcome = msg.result;
      } else {
        assert.equal(msg.kind, 'stage');
        assert.equal(outcome, undefined);
        stages.push(msg);
        provide(msg, reply, send);
      }
    }
    const [exitCode, signal] = await status;
    assert.equal(signal, null, 'fixture process must finish without intervention');
    return { exitCode, stages, outcome };
  } finally { clearTimeout(timeout); }
}

const verified = { confirmed: true, evidence: 'Independently reproduced with fixture data' };
const verification = (stage, verdict) => ({ verdicts: stage.input.findings.map(({ id }) => ({ id, ...verdict })) });
const fixResult = { fixed: true, summary: 'Corrected the displayed count' };
const testResult = { passed: true, summary: 'Fixture command passed' };

const phases = ({ stages }) => stages.map(({ phase }) => phase);

test('Python workflow correlates out-of-order scans, deduplicates, fixes, tests, and rescans', async t => {
  let held;
  const r = await run(t, (s, reply) => {
    if (s.phase === 'scan') {
      const v = { findings: s.round === 1 ? [finding] : [] };
      if (s.round === 2) { assert.equal(s.input.scope, finding.path); return reply(s, v); }
      if (s.id.endsWith(':0')) { held = [s, v]; return; }
      reply(s, v);
      reply(...held);
    } else if (s.phase === 'verify') {
      assert(s.input.findings[0].evidence.includes('Fixture'));
      reply(s, verification(s, verified));
    } else if (s.phase === 'fix') {
      assert.equal(s.input.finding.evidence, verified.evidence);
      reply(s, fixResult);
    } else reply(s, testResult);
  });
  if (!r) return;
  assert.equal(r.exitCode, 0);
  assert.deepEqual(r.outcome, { status: 'clean', rounds: 2 });
  assert.deepEqual(phases(r), ['scan', 'scan', 'verify', 'fix', 'test', 'scan', 'test']);
});

test('Python workflow refills verification while the first slot is held and preserves finding order', async t => {
  const findings = Array.from({ length: 5 }, (_, i) => ({ ...finding, path: `src/status-${i}.js` }));
  const evidence = i => `Fixture verdict for finding ${i}`;
  const pending = new Map();
  let nextVerify = 0;
  let nextFix = 0;
  const complete = (i, reply) => {
    const stage = pending.get(i);
    assert(stage);
    pending.delete(i);
    reply(stage, verification(stage, { confirmed: true, evidence: evidence(i) }));
  };
  const r = await run(t, (s, reply) => {
    if (s.phase === 'scan') {
      reply(s, { findings: s.input.scope === 'src' ? findings.slice(0, 4) : findings.slice(4) });
    } else if (s.phase === 'verify') {
      const i = nextVerify++;
      assert.equal(s.id, `1:verify:${100 + i}`);
      assert.deepEqual(s.input.findings, [{ id: `f${i}`, ...findings[i] }]);
      pending.set(i, s);
      assert(pending.size <= 4);
      // Release only a later slot once the initial window is full. Slot 0
      // cannot complete until the workflow refills with slot 4 (the fifth).
      if (i === 3) complete(1, reply);
      if (i === 4) {
        assert.deepEqual([...pending.keys()], [0, 2, 3, 4]);
        for (const j of [4, 3, 2, 0]) complete(j, reply);
      }
    } else if (s.phase === 'fix') {
      assert.equal(nextVerify, 5);
      assert.equal(pending.size, 0);
      const i = nextFix++;
      assert.equal(s.id, `1:fix:${i}`);
      assert.deepEqual(s.input.finding, { ...findings[i], evidence: evidence(i) });
      reply(s, fixResult);
    } else {
      assert.equal(s.phase, 'test');
      assert.equal(nextFix, 5);
      reply(s, testResult);
    }
  }, { maxRounds: 1 });
  if (!r) return;
  assert.equal(r.exitCode, 0);
  assert.deepEqual(r.outcome, {
    status: 'unresolved', rounds: 1, reason: 'round limit reached before an independent recheck',
  });
  assert.deepEqual(phases(r), ['scan', 'scan', ...Array(5).fill('verify'), ...Array(5).fill('fix'), 'test']);
  assert.equal(new Set(r.stages.map(({ id }) => id)).size, r.stages.length);
});

test('Python workflow does not modify unconfirmed findings and does not treat failed tests as clean', async t => {
  const r = await run(t, (s, reply) => {
    if (s.phase === 'scan') reply(s, { findings: [finding] });
    else if (s.phase === 'verify') reply(s, verification(s, { confirmed: false, evidence: 'Not reproducible with the fixture' }));
    else if (s.phase === 'test') reply(s, { passed: false, summary: 'Fixture command failed' });
    else assert.fail('No fix should be dispatched');
  });
  if (!r) return;
  assert.equal(r.exitCode, 0);
  assert.deepEqual(r.outcome, { status: 'unresolved', rounds: 1, reason: 'regression tests failed' });
});

test('Python workflow stops at round limit after one repair and a green test', async t => {
  const r = await run(t, (s, reply) => reply(s, s.phase === 'verify' ? verification(s, verified) : {
    scan: { findings: [finding] }, fix: fixResult, test: testResult }[s.phase]), { maxRounds: 1 });
  if (!r) return;
  assert.equal(r.exitCode, 0);
  assert.match(r.outcome.reason, /round limit/);
  assert.equal(r.outcome.status, 'unresolved');
});

for (const [label, invalid] of [
  ['missing', verdicts => verdicts.slice(1)],
  ['duplicate', verdicts => [verdicts[0], verdicts[0]]],
  ['unknown', verdicts => [verdicts[0], { ...verdicts[1], id: 'f99' }]],
  ['malformed', verdicts => [verdicts[0], { ...verdicts[1], confirmed: 'false' }]],
]) test(`Python workflow rejects ${label} per-finding verdicts before fixes or tests`, async t => {
  const r = await run(t, (s, reply) => {
    if (s.phase === 'scan') return reply(s, { findings: [finding, { ...finding, summary: 'Another issue' }] });
    assert.equal(s.phase, 'verify');
    reply(s, { verdicts: invalid(verification(s, verified).verdicts) });
  });
  if (!r) return;
  assert.equal(r.exitCode, 1);
  assert.equal(r.outcome, undefined);
  assert.deepEqual(phases(r), ['scan', 'scan', 'verify']);
});

test('Python workflow rejects malformed stage data without running later stages', async t => {
  const r = await run(t, (s, reply) => reply(s, { findings: [{ ...finding, path: false }] }));
  if (!r) return;
  assert.equal(r.exitCode, 1);
  assert.equal(r.outcome, undefined);
  assert.deepEqual(phases(r), ['scan', 'scan']);
});

test('Python workflow rejects a response that names no pending stage', async t => {
  const r = await run(t, (_s, _reply, send) => send({ kind: 'result', id: 'other', value: { findings: [] } }));
  if (!r) return;
  assert.equal(r.exitCode, 1);
  assert.equal(r.outcome, undefined);
  assert.deepEqual(phases(r), ['scan', 'scan']);
});
