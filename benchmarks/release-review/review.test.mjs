import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare, gold, packets, review, score } from './compare.mjs';

const sandbox = { skip: process.platform !== 'darwin' && 'The Python workflow sandbox is macOS-only', timeout: 20_000 };
const fixture = id => structuredClone(packets.find(p => p.id === id).packet);
const ok = answer => ({ status: 'completed', result: typeof answer === 'string' ? answer : JSON.stringify(answer) });
const childFailed = { status: 'failed', error: 'child_failed' };
const material = task => JSON.parse(task.slice(task.lastIndexOf('\n') + 1));

test('fixed reports, one baseline call per eligible packet, no calls for ledger-only work', sandbox, async () => {
  const rows = [];
  const totals = await compare(async ({ id, role, task, strategy }) => {
    assert.equal(role, strategy === 'strong' ? 'reviewer' : 'reader');
    assert(!['cited', 'no-evidence'].includes(id));
    const { claims, checks } = material(task);
    const candidate = fixture(id).candidate;
    assert(checks.length > 0 && checks.every(c => c.status === 'pass' && c.candidate === candidate));
    assert(checks.every(c => claims.some(claim => claim.scope === c.scope)));
    return ok(Object.fromEntries(claims.map(({ id: cid }) => {
      const result = gold[id].find(row => row.id === cid);
      assert(['candidate', 'review'].includes(result.status));
      return [cid, result.check ?? null];
    })));
  }, row => rows.push(row));
  assert.deepEqual(totals, { trialCount: 18, attempts: 12 });
  assert(rows.every(row => row.quality.exact));
  assert(rows.filter(row => ['no-evidence', 'cited'].includes(row.id)).every(row => row.calls.length === 0));
});

test('escalation only receives rejected claims and preserves valid rows', sandbox, async () => {
  const packet = fixture('archive');
  const first = ok({ 'draft-restored': 'composer', 'disk-loss': 'file-copy' }); // other channel; third claim omitted
  const direct = await review(packet, 'direct', async () => first);
  assert.deepEqual(direct.calls, ['reader']);
  assert.deepEqual(direct.report.items.map(row => row.reason ?? row.check), ['composer', 'ineligible_check', 'missing_claim']);
  const corrected = await review(packet, 'adaptive', async ({ role, task }) => {
    if (role === 'reader') return first;
    assert.deepEqual(material(task).claims.map(row => row.id), ['disk-loss', 'deleted-is-final']);
    assert.doesNotMatch(task, /file-copy|draft-restored/);
    assert.match(task, /"disk-loss":"ineligible_check"/);
    return ok({ 'disk-loss': null, 'deleted-is-final': 'tombstone' });
  });
  assert.deepEqual(corrected.calls, ['reader', 'reviewer']);
  assert.equal(score('archive', corrected.report).exact, true);
});

test('duplicate or invented keys never count as acceptance; escalation ends after one attempt', sandbox, async () => {
  const output = await review(fixture('remote'), 'adaptive', async ({ role }) => role === 'reader'
    ? ok('{"reconnect":"protocol","reconnect":"layout","older-desktop":null}')
    : ok({ reconnect: 'protocol', 'older-desktop': null, extra: null }));
  assert.deepEqual(output.calls, ['reader', 'reviewer']);
  assert.deepEqual(output.report.items, ['reconnect', 'older-desktop'].map(id => ({ id, status: 'review', reason: 'invalid_answer' })));
});

test('definitive child failure and ambiguous cancellation do not escalate', sandbox, async () => {
  const failed = await review(fixture('remote'), 'adaptive', async () => childFailed);
  assert.deepEqual(failed.calls, ['reader']);
  assert(failed.report.items.every(row => row.status === 'review' && row.reason === 'child_failed'));
  const ctl = new AbortController(), attempted = [];
  await assert.rejects(review(fixture('remote'), 'adaptive', async ({ role }) => {
    attempted.push(role);
    ctl.abort(new DOMException('Cancel the trial', 'AbortError'));
    return childFailed;
  }, ctl.signal), { name: 'AbortError' });
  assert.deepEqual(attempted, ['reader']);
});

test('duplicate conflicting ledger entries fail before model dispatch', sandbox, async () => {
  const packet = fixture('preview');
  packet.checks.push({ ...packet.checks[0], status: 'failed' });
  let calls = 0;
  await assert.rejects(review(packet, 'adaptive', async () => { calls++; return childFailed; }));
  assert.equal(calls, 0);
});

test('a valid-looking same-scope wrong match is scored as wrong, never verified by the workflow', sandbox, async () => {
  const output = await review(fixture('mirror'), 'adaptive', async () => ok({
    'download-identical': 'release-file', 'update-notice': 'mirror-sha',
  }));
  assert.deepEqual(output.calls, ['reader']);
  assert(output.report.items.every(row => row.status === 'candidate'));
  assert.equal(score('mirror', output.report).wrongEvidence, 2);
});
