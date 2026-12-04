import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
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
  let onLocalRequest, metricReply;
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
      const text = metricReply ? metricReply(body) : output;
      if (text === null) {
        response.writeHead(401, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'Synthetic first-tier provider failure' } }));
        return;
      }
      const chunk = (delta, finish_reason) => `data: ${JSON.stringify({ id: 'python-fixture', object: 'chat.completion.chunk',
        created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end(chunk({ content: text }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n');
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
    providers: { fixture: { apiKey: 'fixture-secret', baseURL: `${origin}/v1`, defaultModel: 'fixture-main', models: ['fixture-main', 'fixture-reader', 'fixture-escalation'] } } }));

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
  localScopeCheck = undefined;

  await t.test('bundled metric workflow uses only explicitly approved models and verified citations', async () => {
    // No saved role or project script is needed for the new mode.
    live.profiles = [];
    const cite = { value: '12.50', unit: 'kg', quote: '合计：12.50 kg' };
    const input = { preset: 'metric-citations-v1', models: { first: 'fixture-reader', escalation: 'fixture-escalation' },
      instructions: 'SYNTHETIC_METRIC_GUIDANCE', items: [{ id: 'total', metric: '合计', source: `仅用于测试\n${cite.quote}` }] };
    const run = async (proposal = input, signal = AbortSignal.timeout(7000)) => {
      const at = requests.length;
      const result = JSON.parse((await tool.execute(proposal, undefined, { signal })).content);
      const made = requests.slice(at);
      for (const request of made) {
        assert.deepEqual(request.tools ?? [], []);
        assert.doesNotMatch(JSON.stringify(request.messages), /PRIVATE_SAVED_PROFILE/);
      }
      return { result, models: made.map(r => r.model), requests: made };
    };
    const before = approvals.length;
    const startsBefore = starts.length;
    const mixed = await run({ ...input, ...args });
    assert.equal(mixed.result.state, 'failed');
    assert.deepEqual(mixed.models, []);
    const unknown = await run({ ...input, models: { first: 'fixture-reader', escalation: 'not-listed' } });
    assert.equal(unknown.result.state, 'failed');
    assert.deepEqual(unknown.models, []);
    assert.equal(approvals.length, before);
    decision = 'denied';
    const denied = await run();
    assert.equal(denied.result.state, 'denied');
    assert.deepEqual(denied.models, []);
    decision = 'approved';

    metricReply = () => JSON.stringify(cite);
    const first = await run();
    assert.equal(first.result.state, 'completed', JSON.stringify(first.result));
    assert.equal(first.result.result.outcome, 'verified');
    assert.deepEqual(first.result.result.items[0].answer, cite);
    assert.equal(first.result.result.items[0].attempts, 1);
    assert.deepEqual(first.models, ['fixture-reader']);
    assert.equal(first.result.usage.requests, 1);
    assert.match(JSON.stringify(first.requests[0].messages), /SYNTHETIC_METRIC_GUIDANCE/);
    assert.match(JSON.stringify(approvals.at(-1)), /metric-citations-v1/);
    assert.match(JSON.stringify(approvals.at(-1)), /fixture-escalation/);
    assert.match(JSON.stringify(approvals.at(-1)), /SYNTHETIC_METRIC_GUIDANCE/);

    metricReply = request => JSON.stringify(request.model === 'fixture-reader' ? { ...cite, unit: 'g' } : cite);
    const escalated = await run();
    assert.equal(escalated.result.result.outcome, 'verified');
    assert.equal(escalated.result.result.items[0].attempts, 2);
    assert.deepEqual(escalated.models, ['fixture-reader', 'fixture-escalation']);
    assert.equal(escalated.result.usage.requests, 2);
    assert.equal(approvals.length, before + 3); // one prompt per run, not per tier

    let lastTier = 0;
    metricReply = request => {
      if (request.model === 'fixture-reader') return JSON.stringify({ ...cite, unit: 'g' });
      return ++lastTier === 4 ? null : JSON.stringify(cite);
    };
    const atLimit = await run({ ...input, items: Array.from({ length: 4 }, (_, i) => ({ ...input.items[0], id: `item-${i}` })) });
    assert.equal(atLimit.result.state, 'completed', JSON.stringify(atLimit.result));
    assert.equal(atLimit.result.result.outcome, 'partial');
    assert.deepEqual(atLimit.result.result.items.map(item => [item.status, item.attempts]),
      [['verified', 2], ['verified', 2], ['verified', 2], ['child_failed', 2]]);
    assert.deepEqual(atLimit.models, Array.from({ length: 4 }, () => ['fixture-reader', 'fixture-escalation']).flat());
    assert.equal(atLimit.result.usage.requests, 8);
    assert.match(JSON.stringify(approvals.at(-1)), /8 model requests/);

    const missing = await run({ ...input, items: [{ id: 'missing', metric: '缺失项', source: cite.quote }] });
    assert.equal(missing.result.result.outcome, 'unverified');
    assert.equal(missing.result.result.items[0].attempts, 0);
    assert.deepEqual(missing.models, []);

    // A requested metric without an excerpt is still present in the result.
    metricReply = () => JSON.stringify(cite);
    const partial = await run({ ...input, items: [...input.items, { id: 'net', metric: '净重', source: '' }] });
    assert.equal(partial.result.result.outcome, 'partial');
    assert.deepEqual(partial.result.result.items, [
      { id: 'total', status: 'verified', attempts: 1, answer: cite },
      { id: 'net', status: 'missing_evidence', attempts: 0 },
    ]);
    assert.deepEqual(partial.models, ['fixture-reader']);
    assert.equal(partial.result.usage.requests, 1);
    assert.doesNotMatch(JSON.stringify(partial.requests[0].messages), /净重/);

    metricReply = () => null;
    const unavailable = await run();
    assert.notEqual(unavailable.result.result?.outcome, 'verified');
    assert.deepEqual(unavailable.models, ['fixture-reader']);
    assert.doesNotMatch(JSON.stringify(unavailable.result), /Synthetic first-tier provider failure/);

    metricReply = () => JSON.stringify({ ...cite, value: '13' });
    onLocalRequest = () => { localScopeCheck = () => { throw Error('Fixture project scope changed'); }; };
    try {
      const stale = await run();
      assert.equal(stale.result.state, 'failed');
      assert.equal(stale.result.execution, 'unknown');
      assert.deepEqual(stale.models, ['fixture-reader']);
    } finally { onLocalRequest = undefined; localScopeCheck = undefined; }

    const cancel = new AbortController();
    onLocalRequest = () => cancel.abort();
    try {
      const stopped = await run(input, cancel.signal);
      assert.equal(stopped.result.state, 'cancelled');
      assert.deepEqual(stopped.models, ['fixture-reader']);
      assert.equal(stopped.result.execution, 'unknown');
    } finally { onLocalRequest = undefined; }
    assert.deepEqual(live.profiles, []);
    for (const start of starts.slice(startsBefore)) {
      assert.match(await bridge.core.handlers.call('subagent:resume', { id: start.subagentId, task: 'Continue' }), /no completed subagent/);
    }
  });

  await t.test('pinned project computation and scoped judgment use zero then one loopback model call; completion does not accept either step', async () => {
    metricReply = undefined;
    const at = requests.length, work = 'pinned-handoff', goal = 'Synthetic: do not interpret a corrected field as a proven gain.';
    const fileText = JSON.stringify({ names:['MA20','MA60'], sample:[2,3,4], notes:'RAW_FIXTURE_ONLY'.repeat(230) });
    const pin = { path:'evidence.json', sha256:createHash('sha256').update(fileText).digest('hex') };
    fs.writeFileSync(path.join(cwd,pin.path),fileText);
    fs.writeFileSync(path.join(cwd,'count.py'), 'import json\ndef main(i,p):\n    v=json.loads(p)\n    return {"schemaMatch":v["names"][1]=="MA60", "sum":sum(v["sample"])}\n');
    bridge.core.handlers.call('conversation:replace-messages', [{role:'user',content:'UNRELATED_PARENT_HISTORY'.repeat(1200)}]);
    const criteria = 'Distinguish field match from strategy performance';
    const plan = await invoke('plan',{work,goal,steps:[
      { id:'sum', output:'Bounded aggregate', executor:{kind:'python',script:'count.py',roles:[],packet:pin}, criteria:'Independent reference sum is 9' },
      { id:'opinion', output:'Interpretation only', executor:{kind:'subagent',context:'step',task:'Use only the explicitly supplied synthetic MA60 mapping. Missing evidence is unknown.'}, criteria, dependsOn:['sum'] },
    ]});
    assert.equal(plan.isError,false,plan.content);
    const r = await invoke('run_local',{work,step:'sum'});
    assert.equal(r.data?.state,'completed',r.content);
    assert.deepEqual(r.data.evidence,{result:{schemaMatch:true,sum:9},modelCalls:0,packet:{...pin,bytes:Buffer.byteLength(fileText)}});
    const details = (await invoke('status',{work,step:'sum'})).data;
    assert.equal(details.step.state,'awaiting_review');
    assert.deepEqual(details.history[0].localReceipt,{state:'completed',result:{schemaMatch:true,sum:9},modelCalls:0,packet:{...pin,bytes:Buffer.byteLength(fileText)}});
    assert.equal((await invoke('run_local',{work,step:'opinion'})).isError,true);
    assert.equal(requests.length,at);
    assert.equal((await invoke('review',{work,step:'sum',attempt:r.data.attempt,decision:'accepted',reason:'Checked 2+3+4 and the pinned field name'})).isError,false);
    const reviewed = await invoke('run_local',{work,step:'opinion'});
    assert.equal(reviewed.data?.state,'completed',reviewed.content);
    assert.equal(requests.length,at+1);
    const messages = requests[at].messages;
    assert.ok(JSON.stringify(messages).includes(goal) && JSON.stringify(messages).includes(criteria));
    assert.doesNotMatch(JSON.stringify(messages),/UNRELATED_PARENT_HISTORY|RAW_FIXTURE_ONLY|Bounded aggregate|PRIVATE_SAVED_PROFILE/);
    assert.deepEqual(requests[at].tools ?? [],[]);
    assert.equal((await invoke('status',{work,step:'opinion'})).data.step.state,'awaiting_review');
    assert.ok(JSON.stringify(bridge.core.handlers.call('conversation:get-messages')).includes('UNRELATED_PARENT_HISTORY'));
  });

  // Compare one batched legacy delegation (not a call per field) with one fixed
  // workflow. A deterministic loopback respondent is an ideal first-pass baseline,
  // not evidence of live model quality, pricing or provider latency.
  await t.test('same arithmetic, evidence and independent review with a model-assisted vs pure local step', async sub => {
    const data = { names:['MA20','MA60'], selected:1, outcomes:[5,null,-1], denominator:'non_missing' };
    const file = JSON.stringify(data), pin = {path:'sample.json',sha256:createHash('sha256').update(file).digest('hex')};
    fs.writeFileSync(path.join(cwd,pin.path),file);
    fs.writeFileSync(path.join(cwd,'recompute.py'),'import json\ndef main(i,p):\n    d=json.loads(p); values=[n for n in d["outcomes"] if n is not None]\n    return {"field":d["names"][d["selected"]], "count":len(values), "sum":sum(values), "basis":d["denominator"]}\n');
    const criteria='Recompute selected field, eligible count, sum and basis.';
    const gold={field:'MA60',count:2,sum:4,basis:'non_missing'};
    for (const route of ['model-assisted','pinned']) {
      const work=`compare-${route}`, at=requests.length, start=performance.now();
      const executor=route==='pinned'?{kind:'python',script:'recompute.py',packet:pin,roles:[]}:
        {kind:'subagent',task:criteria+'\nRAW_FIXTURE='+file+'\nEND_FIXTURE'};
      metricReply=body=>{ const text=body.messages.flatMap(m=>typeof m.content==='string'?[m.content]:(m.content ?? []).map(p=>p.text ?? '')).join('\n');
        const d=JSON.parse(/RAW_FIXTURE=([^\n]+)\nEND_FIXTURE/u.exec(text)[1]), observed=d.outcomes.filter(n=>n!==null);
        return JSON.stringify({field:d.names[d.selected],count:observed.length,sum:observed.reduce((a,b)=>a+b,0),basis:d.denominator}); };
      const p=await invoke('plan',{work,goal:'Synthetic recalculation',steps:[{id:'compute',output:'Four facts',criteria,executor}]});
      assert.equal(p.isError,false,p.content);
      const r=await invoke('run_local',{work,step:'compute'}); assert.equal(r.data?.state,'completed',r.content);
      const proof=r.data.evidence ?? (await invoke('status',{work,step:'compute'})).data.history.at(-1).localReceipt;
      assert.deepEqual(typeof proof.result==='string'?JSON.parse(proof.result):proof.result,gold);
      const review=await invoke('review',{work,step:'compute',attempt:r.data.attempt,decision:'accepted',reason:'Verified MA60, 2 nonmissing values, 5+(-1)=4 and basis against independent key'});
      assert.equal(review.data?.decision,'accepted',review.content);
      const calls=requests.length-at; assert.equal(calls,route==='pinned'?0:1);
      sub.diagnostic(JSON.stringify({fixtureOnly:true,route,acceptedSteps:1,modelHttpRequests:calls,revisions:0,planThroughReviewMs:+(performance.now()-start).toFixed(1)}));
    }
    metricReply=undefined;
  });
});
