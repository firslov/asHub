const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { CollaborationTasks } = require('../dist/collaboration.js');
const { ExplicitApprovals } = require('../dist/host-operations.js');
const { approvalOrigin, listWorkflowRequests, markLocalApproval } = require('../dist/services/workflow-requests.js');

test('only the concrete pending request from the captured active dispatch or broker attempt is visible', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-requests-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const collaboration = new CollaborationTasks(dir);
  const member = { id: 'member', collaboration, pendingPermissions: new Map() };
  const members = ['owner', 'member', 'other'];
  const sessions = new Map(members.map(id => [id, id === member.id ? member : { id }]));
  const list = (owner, project = 'p', ids = members) => listWorkflowRequests(sessions, ids, project, owner);
  let events = 0, latest;
  const approvals = new ExplicitApprovals((name, payload) => {
    events++;
    if (name === 'permission:request') {
      latest = payload.requestId;
      member.pendingPermissions.set(latest, { ...approvalOrigin(member, payload), expiresAt: payload.expiresAt });
    } else member.pendingPermissions.delete(payload.requestId);
  });
  t.after(() => approvals.cancel());
  const attempt = randomUUID(), preview = { title: 'workflow_python', items: [] };
  const task = randomUUID();
  collaboration.create('owner', 'member', 'message', 'query', task, { projectId: 'p', requestKey: 'fixture_dispatch' });
  approvals.request(preview); // Raised before the queued task starts; must never migrate to it.
  collaboration.start(task);
  const result = approvals.request(markLocalApproval(preview, 'member', 'p', attempt));
  const id = latest, pending = member.pendingPermissions.get(id), { expiresAt } = pending;
  const base = { conversationId: 'member', requestId: id, expiresAt };
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(list('owner'), [{ ...base, taskId: task }]);
    assert.deepEqual(list('member'), [{ ...base, attemptId: attempt }]);
    assert.deepEqual(list('other'), []);
    assert.deepEqual(list('member', 'different'), []);
    assert.deepEqual(list('owner', 'different'), []);
    assert.deepEqual(list('owner', 'p', ['member']), []);
    assert.deepEqual(list('owner', 'p', ['owner']), []);
  }
  assert.equal(events, 2);
  for (const change of [{ deciding: true }, { outcome: 'approved' }, { expiresAt: Date.now() - 1 }]) {
    member.pendingPermissions.set(id, { ...pending, ...change });
    assert.deepEqual(list('owner'), []);
    assert.deepEqual(list('member'), []);
  }
  member.pendingPermissions.set(id, pending);
  collaboration.finish(task, 'completed');
  const next = randomUUID();
  collaboration.create('owner', 'member', 'later', 'later', next, { projectId: 'p', requestKey: 'later_dispatch' });
  collaboration.start(next);
  assert.deepEqual(list('owner'), []);
  assert.deepEqual(list('member'), [{ ...base, attemptId: attempt }]);
  assert.equal(approvals.decide(id, 'denied'), true);
  assert.equal(await result, false);
  assert.deepEqual(list('member'), []);
  collaboration.finish(next, 'completed');
  for (const ordinary of [preview, { ...preview, attemptId: attempt, local: { projectId: 'p', owner: 'member', attemptId: attempt } },
    JSON.parse(JSON.stringify(markLocalApproval(preview, 'member', 'p', attempt))), markLocalApproval(preview, 'member', 'p', undefined)]) {
    approvals.request(ordinary);
    assert.deepEqual(list('member'), []);
  }
});
