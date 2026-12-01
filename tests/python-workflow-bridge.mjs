import assert from 'node:assert/strict';
import { once } from 'node:events';
import * as fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

test('macOS AshBridge runs an approved project script with a fresh text-only saved role', { skip: process.platform !== 'darwin', timeout: 25000 }, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-python-bridge-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), cwd = path.join(root, 'project');
  fs.mkdirSync(home);
  fs.mkdirSync(cwd);
  fs.cpSync(new URL('../examples/extensions/project-management/', import.meta.url), path.join(home, 'extensions', 'project-management'), { recursive: true });
  const source = 'def main(input):\n    return {"answer": run("reader", input)["result"]}\n';
  fs.writeFileSync(path.join(cwd, 'check.py'), source);
  process.env.AGENT_SH_HOME = home;
  process.env.HISTFILE = path.join(home, 'shell-history');
  for (const key of Object.keys(process.env)) if (/(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN)$/.test(key)) delete process.env[key];
  process.env.SHELL = path.join(home, 'clean-bash');
  fs.writeFileSync(process.env.SHELL, '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n', { mode: 0o755 });

  const output = '计数：三\nLocal fixture only.';
  const requests = [];
  let onLocalRequest;
  const batchGate = Promise.withResolvers();
  const seenBatch = new Set();
  const server = http.createServer(async (request, response) => {
    try {
      let raw = '';
      for await (const part of request) raw += part;
      const body = JSON.parse(raw);
      requests.push(body);
      onLocalRequest?.();
      const batchPart = /BATCH_PART_[123]/.exec(JSON.stringify(body.messages))?.[0];
      if (batchPart) {
        seenBatch.add(batchPart);
        if (seenBatch.size === 3) batchGate.resolve();
        await batchGate.promise;
        if (batchPart === 'BATCH_PART_2') {
          response.writeHead(401, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: { message: 'PRIVATE_PROVIDER_ERROR' } }));
          return;
        }
      }
      const chunk = (delta, finish_reason) => `data: ${JSON.stringify({ id: 'python-fixture', object: 'chat.completion.chunk',
        created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end(chunk({ content: output }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n');
    } catch { response.writeHead(400).end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const fetchOriginal = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    assert.equal(new URL(typeof input === 'string' || input instanceof URL ? input : input.url).origin, origin);
    return fetchOriginal(input, init);
  };
  t.after(() => { globalThis.fetch = fetchOriginal; });
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ defaultProvider: 'fixture', startupBanner: false,
    providers: { fixture: { apiKey: 'fixture-secret', baseURL: `${origin}/v1`, defaultModel: 'fixture-main', models: ['fixture-main', 'fixture-reader'] } } }));

  const { AshBridge } = await import('../dist/bridges/ash.js');
  const role = { id: '00000000-0000-4000-8000-000000000001', name: '计数审阅员', systemPrompt: 'PRIVATE_SAVED_PROFILE',
    tools: ['read_file', 'edit_file'], budgetTokens: 1000, maxIterations: 4 };
  const live = { projectId: 'fixture-project', profiles: [role] };
  const sessionId = 'fixture-session';
  const member = 'fixture-member';
  let localScopeCheck;
  const bridge = new AshBridge({ cwd, sessionId, provider: 'fixture', model: 'fixture-main',
    customSubagents: () => live, customSubagentWriteAllowed: () => assert.fail('saved grant consulted'),
    conversationAccess: { waitTasks: async () => assert.fail('no peer task should run'), deliver: async () => assert.fail('no peer delivery') },
    hostAccess: { catalog: async () => ({ currentId: sessionId, currentProjectId: live.projectId,
      conversations: [{ id: member, projectId: live.projectId, cwd }],
      projects: [{ id: live.projectId, cwd, sessionIds: [sessionId, member] }] }),
      workflowScope: async signal => {
        await localScopeCheck?.(signal);
        return { currentId: sessionId, currentProjectId: live.projectId,
          projects: [{ id: live.projectId, cwd, sessionIds: [sessionId, member] }] };
      } } });
  t.after(() => bridge.close());
  await bridge.ready();
  const tools = bridge.extCtx.agent.getTools();
  const tool = tools.find(tool => tool.name === 'workflow_python');
  assert(tool);
  assert(tools.some(tool => tool.name === 'workflow_debug'));
  const approvals = [], starts = [];
  let decision = 'denied', mutate = false;
  t.after(bridge.onEvent(event => {
    if (event.name === 'subagent:started') starts.push(event.payload);
    if (event.name !== 'permission:request' || !event.payload.explicit) return;
    approvals.push(event.payload);
    queueMicrotask(() => {
      if (mutate) live.profiles = [{ ...role, systemPrompt: 'REPLACEMENT_PROFILE' }];
      bridge.decidePermission(event.payload.requestId, decision);
    });
  }));
  const args = { script: 'check.py', input: 'Count the synthetic fixture', roles: [{ role: role.name, alias: 'reader', model: 'fixture-reader' }] };
  const execute = () => tool.execute(args, undefined, { signal: new AbortController().signal });
  const denied = await execute();
  assert.deepEqual(JSON.parse(denied.content), { state: 'denied' });
  assert.equal(requests.length, 0);
  decision = 'approved';
  mutate = true;
  const stale = await execute();
  assert.match(JSON.parse(stale.content).error, /saved role or effective model changed/);
  assert.equal(requests.length, 0);
  mutate = false;
  live.profiles = [role];
  const result = await execute();
  assert.equal(result.isError, false, result.content);
  const { usage, ...receipt } = JSON.parse(result.content);
  assert.deepEqual(receipt, { state: 'completed', result: { answer: output } });
  assert.equal(usage.requests, 1);
  assert.equal(usage.estimatedRequests, 1);
  assert(usage.input > 0);
  assert.equal(approvals.length, 3);
  const preview = JSON.stringify(approvals.at(-1));
  assert.match(preview, /reader.*计数审阅员.*fixture-reader/);
  assert.match(preview, /child models receive task text supplied by the script/);
  assert.doesNotMatch(preview, /fingerprint|PRIVATE_SAVED_PROFILE|fixture-secret|127\.0\.0\.1/);
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.model, 'fixture-reader');
  assert.deepEqual(request.tools ?? [], []);
  assert.match(JSON.stringify(request.messages), /PRIVATE_SAVED_PROFILE/);
  assert.match(JSON.stringify(request.messages), /Count the synthetic fixture/);
  assert.equal(starts.length, 1);
  assert.match(await bridge.core.handlers.call('subagent:resume', { id: starts[0].subagentId, task: 'Continue' }), /no completed subagent/);

  fs.writeFileSync(path.join(cwd, 'check.py'), `def main(input):
    results = run_many([('reader', 'BATCH_PART_' + str(i)) for i in range(1, 4)])
    if results[1]['status'] == 'failed':
        results.append(run('reader', 'Summarise the remaining results'))
    return results
`);
  const parallel = await tool.execute(args, undefined, { signal: AbortSignal.timeout(7000) });
  assert.equal(parallel.isError, false, parallel.content);
  const batch = JSON.parse(parallel.content);
  assert.deepEqual(batch.result, [
    { status: 'completed', result: output }, { status: 'failed', error: 'child_failed' },
    { status: 'completed', result: output }, { status: 'completed', result: output },
  ]);
  assert.equal(batch.usage.requests, 4);
  assert.equal(seenBatch.size, 3);
  assert.equal(requests.length, 5);
  assert.equal(approvals.length, 4);
  assert.match(JSON.stringify(approvals.at(-1)), /3 in parallel per batch/);
  assert.doesNotMatch(parallel.content, /PRIVATE_PROVIDER_ERROR/);
  for (const request of requests.slice(1)) {
    assert.equal(request.model, 'fixture-reader');
    assert.deepEqual(request.tools ?? [], []);
  }
  for (const start of starts.slice(1)) {
    assert.match(await bridge.core.handlers.call('subagent:resume', { id: start.subagentId, task: 'Continue' }), /no completed subagent/);
  }

  fs.writeFileSync(path.join(cwd, 'check.py'), source);
  const invoke = async (name, args, signal = AbortSignal.timeout(7000)) => {
    const tool = tools.find(tool => tool.name === `project_work_${name}`);
    assert(tool, name);
    const result = await tool.execute(args, undefined, { signal });
    return { ...result, data: result.isError ? null : JSON.parse(result.content) };
  };
  await assert.rejects(bridge.core.handlers.call('ashub:work:run-local', { project: live.projectId,
    executor: { kind: 'subagent', task: 'unexpected' }, signal: AbortSignal.timeout(1000) }), /unavailable/);
  const work = 'mixed-plan';
  const steps = [
    { id: 'draft', executor: { kind: 'subagent', task: 'Summarise the synthetic paragraph' }, output: 'summary', criteria: ['includes count'] },
    { id: 'check', executor: { kind: 'python', ...args }, output: 'check', criteria: 'correct count', dependsOn: ['draft'] },
    { id: 'review', member, output: 'final review', criteria: 'check evidence', dependsOn: ['check'] },
  ];
  const planned = await invoke('plan', { work, goal: 'mixed fixture', steps });
  assert.equal(planned.isError, false, planned.content);
  assert.match((await invoke('run_local', { work, step: 'check' })).content, /前置步骤尚未验收/);
  assert.equal(requests.length, 5);
  const draft = await invoke('run_local', { work, step: 'draft' });
  assert.equal(draft.data?.state, 'completed', draft.content);
  const status = (await invoke('status', { work, step: 'draft' })).data;
  assert.equal(status.step.state, 'awaiting_review');
  assert.equal(status.history[0].localReceipt.result, output);
  assert.match((await invoke('run_local', { work, step: 'check' })).content, /前置步骤尚未验收/);
  const review = (step, attempt, checks) => invoke('review', { work, step, attempt, decision: 'accepted', reason: 'Verified fixture', ...(checks ? {checks} : {}) });
  assert.match((await review('draft', draft.data.attempt)).content, /逐项满足/);
  assert.equal((await review('draft', draft.data.attempt, [{ criterion: 1, outcome: 'met', evidence: 'Count is present' }])).isError, false);
  decision = 'denied';
  const declined = await invoke('run_local', { work, step: 'check' });
  assert.equal(declined.isError, true);
  const previousAttempt = JSON.parse(declined.content).attempt;
  const failed = (await invoke('status', { work, step: 'check' })).data;
  assert.equal(failed.step.state, 'local_not_started');
  assert.deepEqual(failed.history[0].localReceipt, {state:'not_started', reason:'denied'});
  assert.equal(requests.length, 6);
  assert.equal((await invoke('status', { work, step: 'draft' })).data.step.state, 'accepted');
  decision = 'approved';
  const checked = await invoke('run_local', { work, step: 'check', previousAttempt });
  assert.equal(checked.data?.state, 'completed', checked.content);
  assert.deepEqual((await invoke('status', { work, step: 'check' })).data.history.at(-1).localReceipt.result, { answer: output });
  assert.equal((await invoke('run_local', { work, step: 'check', previousAttempt })).data.attempt, checked.data.attempt);
  assert.equal((await invoke('status', { work, step: 'review' })).data.step.state, 'waiting');
  assert.equal((await review('check', checked.data.attempt)).isError, false);
  assert.equal((await invoke('status', { work, step: 'review' })).data.step.state, 'ready');
  assert.equal((await invoke('run_local', { work, step: 'check' })).data.attempt, checked.data.attempt);
  assert.equal(requests.length, 7);
  assert.equal(approvals.length, 7);
  for (const r of requests.slice(5)) assert.deepEqual(r.tools ?? [], []);

  const {modelAdmission} = await import('../dist/model-admission.js');
  const originalAcquire = modelAdmission.acquire;
  const waiting = Promise.withResolvers(), abort = new AbortController();
  const queued = 'queued-local';
  assert.equal((await invoke('plan', {work:queued,goal:'Test cancellation before dispatch',steps:[steps[0]]})).isError,false);
  modelAdmission.acquire = (key, owner, lane, signal) => {
    assert.equal(lane,'child');
    waiting.resolve();
    return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  };
  try {
    const pending = invoke('run_local',{work:queued,step:'draft'},abort.signal);
    await Promise.race([waiting.promise, pending.then(()=>assert.fail('no admission request'))]);
    abort.abort();
    const cancelled = await pending;
    assert.equal(cancelled.isError,true);
    assert.deepEqual((await invoke('status',{work:queued,step:'draft'})).data.history[0].localReceipt,
      {state:'not_started',reason:'cancelled'});
    assert.equal(requests.length,7);
  } finally { modelAdmission.acquire = originalAcquire; }

  // Observe the actual host boundary. Persistence of cancelled receipts needs
  // the consumer's separate live-scope check, not the cancelled run signal.
  const receipts = [];
  t.after(bridge.core.handlers.advise('ashub:work:run-local', async (next, ...params) => {
    const receipt = await next(...params);
    receipts.push(receipt);
    return receipt;
  }));
  const planLocal = async work => {
    const planned = await invoke('plan', { work, goal: 'Check host receipt', steps: [steps[0]] });
    assert.equal(planned.isError, false, planned.content);
  };
  const assertEarly = async (work, reason) => {
    const expected = { state: 'not_started', reason };
    assert.deepEqual(receipts.at(-1), expected);
    assert.deepEqual((await invoke('status', { work, step: 'draft' })).data.history[0].localReceipt, expected);
    assert.equal(requests.length, 7);
  };

  await planLocal('catalog-preflight');
  localScopeCheck = () => { throw Error('Fixture catalog failure'); };
  await invoke('run_local', { work: 'catalog-preflight', step: 'draft' });
  await assertEarly('catalog-preflight', 'preflight');

  await planLocal('catalog-cancel');
  const catalogAbort = new AbortController();
  localScopeCheck = signal => { catalogAbort.abort(); signal.throwIfAborted(); };
  await invoke('run_local', { work: 'catalog-cancel', step: 'draft' }, catalogAbort.signal);
  await assertEarly('catalog-cancel', 'cancelled');
  localScopeCheck = undefined;
  assert.equal(approvals.length, 8); // Neither initial catalog failure reached approval.

  await planLocal('slot-refusal');
  const { SubagentSlots } = await import('../dist/subagent-slots.js');
  const originalSlotAcquire = SubagentSlots.prototype.acquire;
  SubagentSlots.prototype.acquire = async () => undefined;
  try {
    await invoke('run_local', { work: 'slot-refusal', step: 'draft' });
    await assertEarly('slot-refusal', 'preflight');
  } finally { SubagentSlots.prototype.acquire = originalSlotAcquire; }

  await planLocal('dispatched-cancel');
  const dispatchedAbort = new AbortController();
  onLocalRequest = () => dispatchedAbort.abort();
  await invoke('run_local', { work: 'dispatched-cancel', step: 'draft' }, dispatchedAbort.signal);
  onLocalRequest = undefined;
  assert.equal(requests.length, 8);
  const { usage: cancelledUsage, ...cancelledReceipt } = receipts.at(-1);
  assert.deepEqual(cancelledReceipt, { state: 'cancelled' });
  assert.equal(cancelledUsage.requests, 1);

  await planLocal('dispatched-stale-scope');
  const receiptCount = receipts.length;
  onLocalRequest = () => {
    // Even a transient, non-abort scope failure must not become a confirmed
    // terminal receipt after another, successful catalog lookup.
    localScopeCheck = () => {
      localScopeCheck = undefined;
      throw Error('Fixture scope changed after dispatch');
    };
  };
  await invoke('run_local', { work: 'dispatched-stale-scope', step: 'draft' });
  onLocalRequest = undefined;
  assert.equal(requests.length, 9);
  assert.equal(receipts.length, receiptCount);
  assert.equal((await invoke('status', { work: 'dispatched-stale-scope', step: 'draft' })).data.step.state, 'local_unconfirmed');
});
