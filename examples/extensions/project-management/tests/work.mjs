import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import activate from "../index.mjs";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ashub-work-"));
  const c = {
    currentProjectId: "p",
    currentId: "lead",
    conversations: ["lead", "worker", "reviewer"].map((id) => ({
      id,
      projectId: "p",
    })),
  };
  const tasks = new Map(),
    disposals = [];
  const open = ({ verifyDispatch = true, local, python = false, catalog = () => c } = {}) => {
    const bus = new EventEmitter(),
      tools = new Map(),
      cleanups = [];
    activate({
      list: () => [
        "ashub:catalog",
        "ashub:execute",
        "ashub:collaboration:wait",
        "ashub:collaboration:deliver",
        ...(verifyDispatch ? ["ashub:collaboration:dispatch-receipt"] : []),
        ...(local ? ["ashub:work:run-local"] : []),
        ...(python ? ["ashub:work:python-local"] : []),
      ],
      bus,
      services: { dataDirectory: dir },
      agent: {
        registerTool: (t) => tools.set(t.name, t),
        registerInstruction() {},
      },
      onDispose: (fn) => cleanups.push(fn),
      call: async (name, p) => {
        if (name === "ashub:catalog") return catalog(p);
        if (name === "ashub:work:run-local" && local) return local(p);
        if (name === "ashub:work:python-local") return typeof python === 'function' ? python() : python;
        if (name === "ashub:collaboration:dispatch-receipt") {
          const [id, task] = p.taskId
            ? [p.taskId, tasks.get(p.taskId)]
            : [...tasks].find(([, task]) => task.requestKey === p.requestKey) ?? [];
          if (!task) return null;
          if (task.sourceId !== c.currentId) throw Error("回执与协调者不匹配");
          return { taskId: id, recipientId: task.recipientId, requestKey: task.requestKey,
            messageDigest: createHash("sha256").update(task.message ?? "").digest("hex") };
        }
        assert.equal(name, "ashub:collaboration:wait");
        const statuses = p.targets.map(({ id }) => {
          const { delivery, ...status } = tasks.get(id) ?? {};
          return { id, ...status };
        });
        return {
          statuses,
          results: statuses
            .filter((s) => s.terminal)
            .map((s) => ({
              ...s,
              delivery: tasks.get(s.id)?.delivery ?? {
                summary: "verified output",
                artifacts: [],
                unresolved: [],
              },
            })),
        };
      },
    });
    const close = () => {
      for (const fn of cleanups.splice(0)) fn();
      bus.removeAllListeners();
    };
    disposals.push(close);
    return {
      bus,
      close,
      tools,
      run: async (name, args = {}, signal) => {
        const r = await tools.get("project_work_" + name).execute(args, undefined, { signal });
        if (r.isError) throw Error(r.content);
        return JSON.parse(r.content);
      },
    };
  };
  t.after(() => {
    for (const close of disposals) close();
    fs.rmSync(dir, { force: true, recursive: true });
  });
  const spec = {
    work: "paper",
    goal: "审查表 2",
    steps: [
      { id: "a", member: "worker", output: "data.md", criteria: "核验原表" },
      {
        id: "b",
        member: "reviewer",
        output: "review.md",
        criteria: "核对已验收数据",
        dependsOn: ["a"],
      },
    ],
  };
  return { c, dir, tasks, open, spec, ...open() };
}

test('a local attempt with an unknown receipt is not replayed after reopening and cannot unlock successors', async t => {
  const f = fixture(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let calls = 0;
  const local = async ({ executor }) => {
    assert.deepEqual(executor, { kind:'subagent', task:'Check this synthetic text' });
    calls++; entered.resolve(); await release.promise;
    throw Error('lost host receipt');
  };
  const runtime = f.open({ local });
  const { work } = f.spec;
  const spec = { ...f.spec, steps:[{ ...f.spec.steps[0], member:undefined,
    executor:{ kind:'subagent', task:'Check this synthetic text' } }, f.spec.steps[1]] };
  delete spec.steps[0].member;
  await assert.rejects(f.run('plan',spec),/本地步骤/);
  await runtime.run('plan',spec);
  const args={ work,step:'a' }, signal=new AbortController().signal;
  const pending=runtime.run('run_local',args,signal);
  await entered.promise;
  assert.equal((await runtime.run('run_local',args,signal)).state,'running_local');
  release.resolve();
  const receipt=await pending;
  assert.equal(receipt.state,'local_unconfirmed');
  runtime.close();
  const restored=f.open({local});
  assert.equal((await restored.run('run_local',args,signal)).attempt,receipt.attempt);
  assert.equal(calls,1);
  await assert.rejects(restored.run('review',{...args,attempt:receipt.attempt,decision:'accepted',reason:'Not verified'}),/未确认/);
  await assert.rejects(restored.run('brief',{work,step:'b'}),/前置步骤尚未验收/);
});

test('known cancellation keeps usage and the host return time; another activation cannot review an active attempt', async t => {
  const f = fixture(t), entered = Promise.withResolvers(), release = Promise.withResolvers();
  const controller = new AbortController();
  let postReturn = false, clock = 1_000;
  t.mock.method(Date, 'now', () => clock);
  const local = async () => {
    entered.resolve(); await release.promise;
    clock = 1_100; postReturn = true;
    return {state:'cancelled', usage:{requests:1}, result:'must not be published'};
  };
  const runtime = f.open({local, catalog: ({signal}) => {
    if (postReturn) { assert.equal(signal.aborted, false); clock = 2_000; }
    return f.c;
  }});
  const other = f.open({local}), base = {work:'cancelled-local',step:'a'};
  const { member, ...spec } = f.spec.steps[0];
  await runtime.run('plan', {...f.spec, work:base.work, steps:[{...spec,executor:{kind:'subagent',task:'Fixture'}}]});
  const pending = assert.rejects(runtime.run('run_local',base,controller.signal), /"state":"cancelled"/);
  await entered.promise;
  const running = await other.run('status',base);
  assert.equal(running.step.state, 'running_local');
  await assert.rejects(other.run('review',{...base,attempt:running.step.attempt,decision:'blocked',reason:'premature'}), /未结束/);
  controller.abort(); release.resolve(); await pending;
  const status = await other.run('status',base);
  assert.deepEqual(status.history[0].localReceipt,{state:'cancelled',usage:{requests:1}});
  assert.equal(status.timing.hostCallMs,100);
  await assert.rejects(other.run('run_local',{...base,previousAttempt:status.step.attempt},new AbortController().signal), /已确认未开始/);
});

test('a status read overlapping cancellation keeps its ledger and active markers consistent', async t => {
  const f = fixture(t), entered = Promise.withResolvers(), settle = Promise.withResolvers();
  const reading = Promise.withResolvers(), finishRead = Promise.withResolvers();
  const controller = new AbortController(), base = {work:'status-overlap',step:'a'};
  const local = async () => { entered.resolve(); await settle.promise; return {state:'cancelled'}; };
  const runtime = f.open({local,python:true});
  const peer = f.open({local,python:async () => { reading.resolve(); await finishRead.promise; return true; }});
  const {member, ...spec} = f.spec.steps[0];
  await runtime.run('plan',{work:base.work,goal:'Check simultaneous status',steps:[{...spec,executor:{kind:'python',script:'check.py',roles:[]}}]});
  const pending = assert.rejects(runtime.run('run_local',base,controller.signal), /"state":"cancelled"/);
  await entered.promise;
  const readingStatus = peer.run('status',base);
  await reading.promise;
  controller.abort(); settle.resolve(); await pending;
  finishRead.resolve();
  assert.equal((await readingStatus).step.state,'running_local');
  assert.equal((await peer.run('status',base)).step.state,'local_cancelled');
});

test('local status keeps host-call timing and measured usage from a failed attempt', async t => {
  const f = fixture(t);
  const runtime = f.open({local: async () => ({state:'failed', usage:{requests:1, estimatedRequests:1}})});
  const work = 'local-timing', step = 'a';
  await runtime.run('plan', {work, goal:'Read a timing receipt', steps:[{id:step, executor:{kind:'subagent', task:'Check this text'}, output:'receipt', criteria:'verified'}]});
  await assert.rejects(runtime.run('run_local', {work,step}, new AbortController().signal), /"state":"failed"/);
  const read = () => runtime.run('status', {work,step});
  const before = await read();
  assert.deepEqual(before.history[0].localReceipt, {state:'failed', usage:{requests:1, estimatedRequests:1}});
  assert.equal(before.timing.hostCallMs, before.timing.returnedAt - before.timing.requestedAt);
  assert.equal(before.timing.reviewWaitMs, undefined);
  const review = {work,step,attempt:before.history[0].id,decision:'blocked',reason:'Host returned failure'};
  await runtime.run('review', review);
  const after = await read();
  assert.equal(after.timing.reviewWaitMs, after.timing.reviewedAt - after.timing.returnedAt);
  await runtime.run('review', review);
  assert.deepEqual((await read()).timing, after.timing);
});

test('status paginates long rework evidence without truncating the latest receipt or losing attempts', async t => {
  const f = fixture(t), base = { work:'many-reworks', step:'a' };
  const row = { goal:'Check review history', steps:[{id:'a', member:'worker', output:'evidence', criteria:'review evidence', dependsOn:[],
    attempts:Array.from({length:40}, (_, index) => ({id:`try-${index}`, taskId:`task-${index}`, review:{
      decision:'revise', reason:'please revise', checks:Array.from({length:8}, (_, i) => ({criterion:i+1,outcome:'unmet',evidence:'\\'.repeat(420)}))
    }})) }] };
  const db = new DatabaseSync(path.join(f.dir,'work.sqlite'));
  try {
    db.exec('CREATE TABLE work (project TEXT, owner TEXT, name TEXT, data TEXT NOT NULL, PRIMARY KEY(project,owner,name))');
    db.prepare('INSERT INTO work VALUES(?,?,?,?)').run('p','lead',base.work,JSON.stringify(row));
  } finally { db.close(); }
  f.tasks.set('task-39', {sourceId:'lead',recipientId:'worker',state:'completed',terminal:true});
  const ids = [];
  let historyOffset;
  do {
    const page = await f.run('status', {...base, historyOffset});
    assert.equal(page.totalAttempts, ids.length ? 41 : 40);
    assert.equal(page.host.result.delivery.summary,'verified output');
    assert(JSON.stringify(page).length < 100_000);
    assert(page.history.length > 0);
    ids.push(...[...page.history].reverse().map(a=>a.id));
    historyOffset = page.nextHistoryOffset;
    assert.equal(page.hasMoreHistory, historyOffset !== undefined);
    if (ids.length === page.history.length) {
      const appended = structuredClone(row);
      appended.steps[0].attempts.push({id:'added-between-pages',taskId:'task-39'});
      const db = new DatabaseSync(path.join(f.dir,'work.sqlite'));
      try { db.prepare('UPDATE work SET data=? WHERE name=?').run(JSON.stringify(appended),base.work); }
      finally { db.close(); }
    }
  } while (historyOffset !== undefined);
  assert.deepEqual(ids, row.steps[0].attempts.map(a=>a.id).reverse());
});

test('a maximally escaped review and its delivery fit the actual status tool cap', async t => {
  const f = fixture(t), base = { work:'escaped-review', step:'a' };
  const escaped = n => '\u0001'.repeat(n);
  const criteria = Array.from({length:8}, (_, i) => `criterion ${i+1}`);
  await f.run('plan', {work:base.work, goal:'Verify escaped review',steps:[{...f.spec.steps[0], criteria}]});
  const brief = await f.run('brief', base);
  receipt(f, brief);
  const artifacts = criteria.map(() => ({label:escaped(120),path:escaped(1000)}));
  f.tasks.set('task1', {sourceId:'lead',recipientId:'worker',state:'completed',terminal:true,revision:3,deliverySubmitted:true,
    delivery:{ summary:escaped(2000), artifacts, unresolved:criteria.map(() => escaped(300)) }});
  await f.run('review', {...base,attempt:brief.attempt,taskId:'task1',decision:'accepted',reason:escaped(420),
    checks:criteria.map((_,i)=>({criterion:i+1,outcome:'met',evidence:escaped(420)})),
    unresolved:criteria.map((_,i)=>({item:i+1,disposition:'resolved',reason:escaped(420)})),artifactIndexes:criteria.map((_,i)=>i+1)});
  const tool = f.tools.get('project_work_status');
  const result = await tool.execute(base);
  assert.equal(result.isError,false);
  assert(result.content.length > 100_000, 'fixture must exceed the default kernel cap');
  assert(result.content.length <= tool.maxResultBytes);
  assert.equal(JSON.parse(result.content).history[0].review.artifacts.length,8);
});

for (const changed of ['owner', 'disposed']) {
  test(`a cancelled receipt does not persist after live scope becomes ${changed}`, async t => {
    const f = fixture(t), controller = new AbortController();
    const base = {work:`cancel-${changed}`,step:'a'};
    const local = async () => {
      controller.abort();
      if (changed === 'owner') f.c.currentId = 'worker';
      else runtime.close();
      return {state:'cancelled', usage:{requests:1}};
    };
    const runtime = f.open({local});
    const {member, ...spec} = f.spec.steps[0];
    await runtime.run('plan',{work:base.work,goal:'Cancel across a scope change',steps:[{...spec,executor:{kind:'subagent',task:'Fixture'}}]});
    const outcome = await runtime.run('run_local',base,controller.signal);
    assert.equal(outcome.state,'local_unconfirmed');
    f.c.currentId = 'lead';
    const status = await f.open({local}).run('status',base);
    assert.equal(status.history[0].localReceipt,undefined);
    assert.equal(status.step.state,'local_unconfirmed');
  });
}

test('unsupported Python plans do not claim a step; existing plans remain readable', async t => {
  const f = fixture(t);
  const local = () => assert.fail('unsupported execution must not dispatch');
  const unsupported = f.open({local}), supported = f.open({local,python:true});
  const work = 'python-capability';
  const spec = {work,goal:'Check the capability',steps:[{id:'a',executor:{kind:'python',script:'check.py',roles:[]},output:'receipt',criteria:'valid receipt'}]};
  await assert.rejects(unsupported.run('plan',spec),/不支持 Python/);
  await supported.run('plan',spec);
  await assert.rejects(unsupported.run('run_local',{work,step:'a'},new AbortController().signal),/不支持此本地执行器/);
  const status = await unsupported.run('status',{work,step:'a'});
  assert.equal(status.step.executorUnavailable,true);
  assert.deepEqual(status.history,[]);
});

test('declared write work rejects a read-only or relocated member before recording a dispatch', async t => {
  const f = fixture(t), root = path.join(f.dir, 'project');
  const member = f.c.conversations.find(({ id }) => id === 'worker');
  f.c.projects = [{ id:'p', cwd:root }];
  member.cwd = root;
  member.projectAccess = 'read-only';
  const plan = { work:'write-check', goal:'Perform an isolated project edit', steps:[{ ...f.spec.steps[0], requiresWrite:true }] };
  await assert.rejects(f.run('plan', plan), /只读/);
  assert.deepEqual((await f.run('status')).works, []);
  delete member.projectAccess;
  await f.run('plan', plan);
  member.readOnlyContext = true;
  const step = { work:plan.work, step:'a' };
  await assert.rejects(f.run('brief', step), /只读/);
  delete member.readOnlyContext;
  member.cwd = path.join(root, 'other');
  await assert.rejects(f.run('brief', step), /根目录/);
  assert.deepEqual((await f.run('status', step)).history, []);
  member.cwd = root;
  assert.equal((await f.run('brief', step)).send.id, member.id);
});

test("registered write steps still require the registered project root when preparing a brief", async (t) => {
  const f = fixture(t);
  const root = path.join(f.dir, "project");
  const other = path.join(root, "other");
  const project = { id: "p", cwd: root };
  f.c.projects = [project];
  const member = f.c.conversations.find(({ id }) => id === "worker");
  member.cwd = root;
  const goal = "Legacy work with a write scope";
  const step = { id: "a", member: member.id, output: "Write only src/demo.js", criteria: "Verified", dependsOn: [], writePaths: ["src/demo.js"] };
  const legacy = { spec: { goal, writeRoot: root, steps: [step] }, goal, steps: [{ ...step, attempts: [] }] };
  const db = new DatabaseSync(path.join(f.dir, "work.sqlite"));
  try {
    db.exec("CREATE TABLE work (project TEXT, owner TEXT, name TEXT, data TEXT NOT NULL, PRIMARY KEY(project,owner,name))");
    db.prepare("INSERT INTO work VALUES(?,?,?,?)").run("p", "lead", "legacy", JSON.stringify(legacy));
  } finally {
    db.close();
  }

  const brief = () => f.run("brief", { work: "legacy", step: "a" });
  member.cwd = other;
  await assert.rejects(brief(), /根目录/);
  project.cwd = other;
  await assert.rejects(brief(), /根目录/);
  project.cwd = member.cwd = root;
  assert.match((await brief()).send.message, /Write only src\/demo\.js/);
});

function receipt(f, b, id = "task1", recipient = "worker") {
  f.bus.emit("agent:tool-started", {
    name: "conversation_send",
    toolCallId: "call",
    rawInput: b.send,
  });
  f.bus.emit("agent:tool-completed", {
    toolCallId: "call",
    exitCode: 0,
    rawOutput: JSON.stringify({ taskId: id, recipientId: recipient }),
  });
}
test("normal flow holds dependencies until reviewed and carries accepted evidence into downstream brief", async (t) => {
  const f = fixture(t),
    base = { work: "paper", step: "a" };
  const plan = await f.run("plan", f.spec);
  assert.deepEqual(
    plan.steps.map((s) => s.state),
    ["ready", "waiting"],
  );
  await assert.rejects(f.run("brief", { ...base, step: "b" }), /前置/);
  const b = await f.run("brief", base);
  receipt(f, b);
  f.tasks.set("task1", {
    sourceId: "lead",
    recipientId: "worker",
    state: "running",
    terminal: false,
  });
  const review = {
    ...base,
    attempt: b.attempt,
    taskId: "task1",
    decision: "accepted",
    reason: "见 data.md 第 2 行",
  };
  await assert.rejects(f.run("review", review), /结束/);
  f.tasks.get("task1").state = "completed";
  f.tasks.get("task1").terminal = true;
  const timing = { createdAt:10, startedAt:20, finishedAt:40, queueMs:10, runMs:20 };
  f.tasks.get("task1").timing = timing;
  assert.deepEqual((await f.run("status", base)).timing, timing);
  f.tasks.get("task1").receiptPersisted = false;
  await assert.rejects(f.run("review", review), /尚未持久确认/);
  await assert.rejects(f.run("brief", { ...base, step: "b" }), /前置/);
  delete f.tasks.get("task1").receiptPersisted;
  assert.equal(
    (await f.run("status", { work: "paper" })).steps[0].state,
    "awaiting_review",
  );
  assert.equal(
    (await f.run("status", base)).host.result.delivery.summary,
    "verified output",
  );
  await assert.rejects(f.run("brief", { ...base, step: "b" }), /前置/);
  await f.run("review", review);
  const reviewedTiming = (await f.run("status", base)).timing;
  assert.equal(reviewedTiming.reviewWaitMs, reviewedTiming.reviewedAt - timing.finishedAt);
  await f.run("review", review);
  assert.deepEqual((await f.run("status", base)).timing, reviewedTiming);
  assert.match(
    (await f.run("brief", { ...base, step: "b" })).send.message,
    /data.md 第 2 行/,
  );
});
test("inline review does not dispatch the plan, files or dependency evidence implicitly", async (t) => {
  const f = fixture(t);
  const [producer, review] = f.spec.steps;
  const member = f.c.conversations.find(s => s.id === review.member);
  member.projectTaskProfile = 'inline-review';
  await assert.rejects(f.run('plan', f.spec), /仅审阅提供的文字/);
  await assert.rejects(f.run('plan', { ...f.spec, steps: [{ ...producer, mode: 'inline-review' }] }), /未声明/);
  await f.run('plan', { ...f.spec, steps: [producer, { ...review, mode: 'inline-review' }] });
  const a = { work: 'paper', step: 'a' }, b = { work: 'paper', step: 'b' };
  const prepared = await f.run('brief', a);
  receipt(f, prepared);
  f.tasks.set('task1', { sourceId: 'lead', recipientId: 'worker', state: 'completed', terminal: true,
    delivery: { summary: 'done', unresolved: [], artifacts: [{ label: 'raw draft', path: '/fixture/private/draft.md' }] } });
  await f.run('review', { ...a, attempt: prepared.attempt, taskId: 'task1', decision: 'accepted',
    reason: 'Internal acceptance details', artifactIndexes: [1] });
  const status = (await f.run('status', b)).step;
  assert.equal(status.projectTaskProfile, 'inline-review');
  assert.equal(status.mode, 'inline-review');
  assert.equal((await f.run('brief', b)).state, 'review_material_required');
  assert.deepEqual((await f.run('status', b)).history, []);
  await assert.rejects(f.run('brief', { ...b, reviewMaterial: '\n' }), /reviewMaterial/);
  await assert.rejects(f.run('brief', { ...b, reviewMaterial: 'x'.repeat(8001) }), /reviewMaterial/);
  await assert.rejects(f.run('brief', { ...b, artifactSelection: [{ step: 'a', artifactIndexes: [1] }] }), /不接收产物引用/);
  delete member.projectTaskProfile;
  await assert.rejects(f.run('brief', { ...b, reviewMaterial: 'Text' }), /当前不可用/);
  member.projectTaskProfile = 'inline-review';
  const material = '请检查口径。\n摘录：样本 100，缺失 2。';
  const ready = await f.run('brief', { ...b, reviewMaterial: material });
  assert.deepEqual(ready.send, { id: review.member, requestKey: ready.attempt, message: material });
  assert.equal((await f.run('brief', { ...b, reviewMaterial: 'changed' })).state, 'receipt_pending');
  receipt(f, ready, 'review-task', review.member);
  assert.equal((await f.run('status', b)).step.taskId, 'review-task');
});

test("structured acceptance of inline reviews does not append local criteria or rework evidence", async t => {
  const f = fixture(t), base = { work: 'paper', step: 'a' };
  const [step] = f.spec.steps;
  f.c.conversations.find(s => s.id === step.member).projectTaskProfile = 'inline-review';
  const criteria = [
    { initialState: 'local draft', action: 'compare sample A', expected: 'A is explained' },
    { initialState: 'local draft', action: 'compare sample B', expected: 'B is explained' },
  ];
  await f.run('plan', { ...f.spec, steps: [{ ...step, mode: 'inline-review', criteria }] });
  assert.equal((await f.run('brief', base)).state, 'review_material_required');
  const material = 'Review only these approved excerpts; report checks 1 and 2 as JSON.';
  const first = await f.run('brief', { ...base, reviewMaterial: material });
  assert.equal(first.send.message, material);
  receipt(f, first);
  const checks = criteria.map((_, i) => ({ criterion: i + 1, outcome: 'met', evidence: `excerpt line ${i + 1}` }));
  const report = checks.map(check => ({ ...check, observation: 'Text confirmed' }));
  const host = { sourceId: 'lead', recipientId: step.member, state: 'completed', terminal: true, revision: 7, deliverySubmitted: true,
    delivery: { summary: JSON.stringify({ checks: [report[0]] }), artifacts: [], unresolved: [] } };
  f.tasks.set('task1', host);
  const review = { ...base, attempt: first.attempt, taskId: 'task1', taskRevision: 7, decision: 'accepted', checks, reason: 'Confirmed in local review' };
  const status = await f.run('status', base);
  assert.equal(status.report.state, 'incomplete');
  assert.equal(status.report.checks[1].outcome, 'unverified');
  await assert.rejects(f.run('review', review), /未验证/);
  host.delivery.summary = JSON.stringify({ checks: [report[0], report[0]] });
  assert.equal((await f.run('status', base)).report.state, 'invalid');
  await assert.rejects(f.run('review', review), /未验证/);
  await f.run('review', { ...review, decision: 'revise', reason: 'local-only finding' });
  const rework = 'Review the newly approved fixture text only; submit both numbered checks.';
  const second = await f.run('brief', { ...base, previousTaskId: 'task1', reviewMaterial: rework });
  assert.equal(second.send.message, rework);
  receipt(f, second, 'task2');
  f.tasks.set('task2', { ...host, revision: 8, delivery: { ...host.delivery, summary: JSON.stringify({ checks: report }) } });
  const nextReview = { ...review, attempt: second.attempt, taskId: 'task2' };
  await assert.rejects(f.run('review', nextReview), /taskRevision/);
  await f.run('review', { ...nextReview, taskRevision: 8 });
  const detail = await f.run('status', base);
  assert.equal(detail.step.state, 'accepted');
  assert.equal(detail.history[0].review.reason, 'local-only finding');
  assert.equal(detail.history[1].review.taskRevision, 8);
});

test("legacy plans acquire the current member profile and identical texts retain separate receipts", async (t) => {
  const f = fixture(t);
  const [one] = f.spec.steps;
  const member = f.c.conversations.find(s => s.id === one.member);
  await f.run('plan', { ...f.spec, steps: [one] });
  member.projectTaskProfile = 'inline-review';
  const another = { work: 'other', step: one.id };
  await f.run('plan', { ...f.spec, work: 'other', steps: [{ ...one, mode: 'inline-review' }] });
  const old = { work: 'paper', step: one.id };
  assert.equal((await f.run('brief', old)).state, 'review_material_required');
  const first = await f.run('brief', { ...old, reviewMaterial: 'same input' });
  const second = await f.run('brief', { ...another, reviewMaterial: 'same input' });
  assert.notEqual(first.send.requestKey, second.send.requestKey);
  receipt(f, { send: { ...first.send, message: 'changed input' } }, 'wrong');
  assert.equal((await f.run('status', old)).step.taskId, undefined);
  receipt(f, first, 'first');
  receipt(f, second, 'second');
  assert.equal((await f.run('status', old)).step.taskId, 'first');
  assert.equal((await f.run('status', another)).step.taskId, 'second');
});

test("multiple activations claim once; reopen lists plans and restores the exact unconfirmed brief", async (t) => {
  const f = fixture(t),
    peer = f.open(),
    base = { work: "paper", step: "a" };
  await f.run("plan", f.spec);
  const [x, y] = await Promise.all([
    f.run("brief", base),
    peer.run("brief", base),
  ]);
  assert.equal([x, y].filter((v) => v.send).length, 1);
  f.close();
  peer.close();
  const fresh = f.open(),
    original = x.send ? x : y;
  assert.deepEqual((await fresh.run("status")).works, ["paper"]);
  assert.equal((await fresh.run("brief", base)).state, "receipt_pending");
  assert.equal(
    (await fresh.run("status", base)).history[0].message,
    original.send.message,
  );
  receipt(fresh, original);
  assert.equal((await fresh.run("brief", base)).taskId, "task1");
});
test("rejects cycles, non-members and changes to a plan key; project and owner isolate ledgers", async (t) => {
  const f = fixture(t),
    changed = structuredClone(f.spec);
  changed.steps[0].dependsOn = ["b"];
  await assert.rejects(f.run("plan", changed), /成环/);
  changed.steps[0].member = "outsider";
  await assert.rejects(f.run("plan", changed), /负责人/);
  await f.run("plan", f.spec);
  await f.run("plan", f.spec);
  await assert.rejects(
    f.run("plan", { ...f.spec, goal: "different" }),
    /另一方案/,
  );
  f.c.currentId = "other";
  assert.deepEqual((await f.run("status")).works, []);
  f.c.currentId = "lead";
  f.c.currentProjectId = "another";
  assert.deepEqual((await f.run("status")).works, []);
});
test("recovery verifies exact dispatch, rejects same-member receipts and restores a keyed attempt after reopening", async (t) => {
  const f = fixture(t),
    spec = structuredClone(f.spec);
  spec.steps[1].member = "worker";
  spec.steps[1].dependsOn = [];
  await f.run("plan", spec);
  const a = await f.run("brief", { work: "paper", step: "a" }),
    b = await f.run("brief", { work: "paper", step: "b" });
  receipt(f, a, "task1", "wrong");
  const base = {
    work: "paper",
    step: "a",
    attempt: a.attempt,
    taskId: "task1",
  };
  f.tasks.set("task1", {
    sourceId: "else",
    recipientId: "worker",
    state: "running",
    terminal: false,
    message: "unrelated work",
  });
  await assert.rejects(f.run("link", base), /不匹配/);
  f.tasks.get("task1").sourceId = "lead";
  await assert.rejects(f.run("link", base), /本次派发不匹配/);
  f.tasks.get("task1").requestKey = a.send.requestKey;
  await assert.rejects(f.run("link", base), /本次派发不匹配/, "matching key without the exact brief is rejected");
  f.tasks.get("task1").message = a.send.message;
  const reopened = f.open();
  assert.deepEqual(await reopened.run("link", { work: "paper", step: "a", attempt: a.attempt }), { taskId: "task1" });
  assert.deepEqual(await reopened.run("link", base), { taskId: "task1" });
  await assert.rejects(reopened.run("link", { ...base, step: "b", attempt: b.attempt }), /本次派发不匹配/);
  assert.equal((await reopened.run("link", { work: "paper", step: "b", attempt: b.attempt })).state, "receipt_pending");
});
test("manually linked brief releases its in-memory send observer", async (t) => {
  const f = fixture(t), [step] = f.spec.steps;
  f.c.conversations.find(s => s.id === step.member).projectTaskProfile = 'inline-review';
  await f.run('plan', { ...f.spec, steps: [{ ...step, mode: 'inline-review' }] });
  const base = { work: f.spec.work, step: step.id };
  const brief = await f.run('brief', { ...base, reviewMaterial: 'Example excerpt for review' });
  f.tasks.set('confirmed-task', { sourceId: 'lead', recipientId: step.member, state: 'completed', terminal: true,
    requestKey: brief.send.requestKey, message: brief.send.message });
  assert.deepEqual(await f.run('link', { ...base, attempt: brief.attempt }), { taskId: 'confirmed-task' });
  assert.equal((await f.run('status', base)).history[0].message, undefined);
  // An exact idempotent retry is possible after receipt recovery, but the plugin
  // should no longer need its persisted brief text in the send observer.
  let observed = false;
  f.bus.emit('agent:tool-started', { name: 'conversation_send', toolCallId: 'retry', rawInput: brief.send });
  f.bus.emit('agent:tool-completed', { toolCallId: 'retry', exitCode: 0,
    get rawOutput() { observed = true; return JSON.stringify({ taskId: 'confirmed-task', recipientId: step.member }); } });
  assert.equal(observed, false, 'explicit link must release the observer for the resolved request key');
});

test("an old unbound attempt can only be recovered by proving its exact original brief on a supporting host", async (t) => {
  const f = fixture(t), old = f.open({ verifyDispatch: false });
  await old.run("plan", f.spec);
  const base = { work: "paper", step: "a" }, b = await old.run("brief", base);
  assert.equal(b.send.requestKey, undefined);
  f.tasks.set("legacy-task", { sourceId: "lead", recipientId: "worker", message: b.send.message });
  await assert.rejects(old.run("link", { ...base, attempt: b.attempt, taskId: "legacy-task" }), /升级/);
  await assert.rejects(f.run("link", { ...base, attempt: b.attempt }), /原始 taskId/);
  assert.deepEqual(await f.run("link", { ...base, attempt: b.attempt, taskId: "legacy-task" }), { taskId: "legacy-task" });
});
test("structured review requires evidence and issue disposition, and sends only selected, versioned inputs", async (t) => {
  const f = fixture(t), base = { work: "paper", step: "a" };
  f.spec.steps[0].criteria = ["核对原始数据", "复算结论"];
  await f.run("plan", f.spec);
  const a = await f.run("brief", base);
  assert.match(a.send.message, /1\. 核对原始数据\n2\. 复算结论/);
  receipt(f, a);
  f.tasks.set("task1", { sourceId: "lead", recipientId: "worker", state: "completed", terminal: true,
    revision: 7, deliverySubmitted: true, delivery: { summary: "verified", unresolved: ["附录未更新"],
      artifacts: [{ label: "已核对\n备注", path: "checked.md" }, { label: "草稿", path: "draft.md" }] } });
  const review = { ...base, attempt: a.attempt, taskId: "task1", decision: "accepted", reason: "两项结论均已核对" };
  await assert.rejects(f.run("review", review), /逐项满足/);
  const checks = [{ criterion: 2, outcome: "met", evidence: "复算通过" },
    { criterion: 1, outcome: "met", evidence: "核对原表" }];
  await assert.rejects(f.run("review", { ...review, checks }), /未决事项/);
  const unresolved = [{ item: 1, disposition: "accepted_exception", reason: "附录不在本轮范围" }];
  await assert.rejects(f.run("review", { ...review, checks, unresolved: [{ ...unresolved[0], disposition: "blocking" }] }), /阻塞/);
  await assert.rejects(f.run("review", { ...review, checks, unresolved, artifactIndexes: [3] }), /编号/);
  await assert.rejects(f.run("brief", { ...base, step: "b" }), /前置/);
  const selected = { ...review, checks, unresolved, artifactIndexes: [1] };
  await f.run("review", selected);
  await f.run("review", { ...selected, checks: [...checks].reverse() });
  const recorded = (await f.run("status", base)).history[0].review;
  assert.equal(recorded.taskRevision, 7);
  assert.deepEqual(recorded.checks.map(item => item.criterion), [1, 2]);
  const brief = (await f.run("brief", { ...base, step: "b" })).send.message;
  assert.match(brief, /来源任务：task1 · 任务版本 7/);
  assert.match(brief, /checked\.md/);
  assert.match(brief, /已接受的例外：.*附录未更新/);
  assert(!brief.includes("已核对\n备注"), "a worker-provided label cannot insert a line into the brief");
  assert.doesNotMatch(brief, /draft\.md/);
});
test("combined handoff overflow can be reselected before dispatch without rewriting accepted evidence", async (t) => {
  const f = fixture(t);
  f.spec.goal = "g".repeat(800);
  f.spec.steps[1].dependsOn = [];
  f.spec.steps.push({ id: "merge", member: "reviewer", dependsOn: ["a", "b"],
    output: "o".repeat(1200), criteria: "c".repeat(1200) });
  await f.run("plan", f.spec);
  const base = { work: "paper" };
  const plans = await Promise.all(["a", "b"].map(step => f.run("brief", { ...base, step })));
  const receipts = ["a", "b"].map((step, index) => ({
    ...base, step, taskId: ("task" + index).padEnd(36, "0"), attempt: plans[index].attempt,
    decision: "accepted", reason: "r".repeat(420),
  }));
  // The full artifact selection leaves one character for conclusions without a reserve.
  const longWindowsPath = "C:\\" + "d\\".repeat(318) + "report.txt";
  for (const [index, review] of receipts.entries()) {
    const member = index === 0 ? "worker" : "reviewer";
    receipt(f, plans[index], review.taskId, member);
    f.tasks.set(review.taskId, { sourceId: "lead", recipientId: member, state: "completed", terminal: true,
      revision: 4, delivery: { summary: "accepted", unresolved: [],
        artifacts: [1000, 1000, 1000, 540].map((length, i) => ({ label: String(i).repeat(120),
          path: index === 1 && i === 2 ? longWindowsPath : String(i).repeat(length) })) } });
  }
  await f.run("review", { ...receipts[0], artifactIndexes: [1, 2, 3] });
  await f.run("review", { ...receipts[1], artifactIndexes: [3] });
  const merge = { ...base, step: "merge" };
  const overflow = await f.run("brief", merge);
  assert.equal(overflow.state, "handoff_selection_required");
  assert(overflow.selectedCharacters > overflow.artifactBudget);
  assert.equal((await f.run("status", merge)).history.length, 0);
  await assert.rejects(f.run("brief", { ...merge, artifactSelection: [{ step: "b", artifactIndexes: [1] }] }), /已登记/);
  const merged = (await f.run("brief", { ...merge, artifactSelection: [{ step: "a", artifactIndexes: [1, 2] }] })).send.message;
  assert(merged.length <= 8000);
  for (const r of receipts) {
    assert(merged.includes("来源任务：" + r.taskId + " · 任务版本 4"));
    assert(merged.includes(r.step + " 验收结论：" + r.reason));
  }
  for (const i of [0, 1]) assert(merged.includes(String(i).repeat(1000)));
  assert(merged.includes(JSON.stringify(longWindowsPath)));
  assert(!merged.includes("2".repeat(1000)));
  assert.equal((await f.run("status", { ...base, step: "a" })).history[0].review.artifacts.length, 3);
  assert.deepEqual((await f.run("status", merge)).history[0].artifactSelection, [
    { step: "a", artifactIndexes: [1, 2] }, { step: "b", artifactIndexes: [3] },
  ]);
});
async function exceptionHandoff(t, exceptionsPerStep, detailLength = 900) {
  const f = fixture(t);
  f.spec.goal = "目标".padEnd(700, "目");
  f.spec.steps[1].dependsOn = [];
  f.spec.steps.push({
    id: "merge", member: "reviewer", dependsOn: ["a", "b"],
    output: "交付".padEnd(detailLength, "交"), criteria: "条件".padEnd(detailLength, "条"),
  });
  await f.run("plan", f.spec);

  const exceptions = [];
  for (const { id: step, member } of f.spec.steps.slice(0, 2)) {
    const base = { work: "paper", step };
    const attempt = await f.run("brief", base);
    const taskId = "task-" + step;
    receipt(f, attempt, taskId, member);
    const recorded = Array.from({ length: exceptionsPerStep }, (_, i) => ({
      issue: (`例外 ${step}-${i + 1}："尚未覆盖"\n样本📌`).padEnd(245, "界"),
      reason: (`例外 ${step}-${i + 1}："请注明" \\ 来源`).padEnd(335, "限"),
    }));
    const artifacts = [
      { label: "简明结果", path: "/reports/" + step + "/verified.md" },
      { label: "附录", path: "/reports/" + step.repeat(950) + ".md" },
    ];
    f.tasks.set(taskId, {
      sourceId: "lead", recipientId: member, state: "completed", terminal: true, revision: 1,
      delivery: { summary: "verified", unresolved: recorded.map((item) => item.issue), artifacts },
    });
    await f.run("review", {
      ...base, attempt: attempt.attempt, taskId, decision: "accepted", reason: "通过，须遵守已登记的例外",
      unresolved: recorded.map(({ reason }, index) => ({ item: index + 1, disposition: "accepted_exception", reason })),
      artifactIndexes: [1, 2],
    });
    exceptions.push(...recorded);
  }
  return { f, exceptions, merge: { work: "paper", step: "merge" } };
}

test("complete accepted exceptions take priority over selected artifacts from multiple dependencies", async (t) => {
  const { f, exceptions, merge } = await exceptionHandoff(t, 4);
  const overflow = await f.run("brief", merge);
  assert.equal(overflow.state, "handoff_selection_required");
  assert(overflow.selectedCharacters > overflow.artifactBudget);
  assert.equal(overflow.send, undefined);
  assert.equal((await f.run("status", merge)).history.length, 0);

  const { send } = await f.run("brief", {
    ...merge, artifactSelection: [{ step: "a", artifactIndexes: [1] }, { step: "b", artifactIndexes: [1] }],
  });
  assert(send.message.length <= 8000);
  for (const exception of exceptions) assert(send.message.includes(JSON.stringify(exception)));
  assert.match(send.message, /\/reports\/a\/verified\.md/);
  assert.match(send.message, /\/reports\/b\/verified\.md/);
  const review = (await f.run("status", { work: "paper", step: "a" })).history[0].review;
  assert.equal(review.artifacts.length, 2);
  assert.equal(review.unresolved.length, 4);
});

test("handoff can use the full capacity for mandatory text when no artifacts are selected", async (t) => {
  const { f, exceptions, merge } = await exceptionHandoff(t, 4, 1135);
  const { send } = await f.run("brief", {
    ...merge, artifactSelection: [{ step: "a", artifactIndexes: [] }, { step: "b", artifactIndexes: [] }],
  });
  assert.equal(send.message.length, 7999);
  for (const exception of exceptions) assert(send.message.includes(JSON.stringify(exception)));
});

test("handoff rejects an over-limit required brief even after removing every artifact", async (t) => {
  const { f, merge } = await exceptionHandoff(t, 8);
  const first = await f.run("brief", merge);
  const withoutArtifacts = await f.run("brief", {
    ...merge, artifactSelection: [{ step: "a", artifactIndexes: [] }, { step: "b", artifactIndexes: [] }],
  });
  assert.equal(first.state, "handoff_capacity_exceeded");
  assert.equal(first.characterLimit, 8000);
  assert(first.requiredCharacters > first.characterLimit);
  assert.equal(first.send, undefined);
  assert.deepEqual(withoutArtifacts, first);
  assert.equal((await f.run("status", merge)).history.length, 0);
});

test("failed tasks cannot pass; a single scoped rework attempt preserves findings and history", async (t) => {
  const f = fixture(t),
    base = { work: "paper", step: "a" };
  await f.run("plan", f.spec);
  const a = await f.run("brief", base);
  receipt(f, a);
  f.tasks.set("task1", {
    sourceId: "lead",
    recipientId: "worker",
    state: "interrupted",
    terminal: true,
  });
  const args = {
    ...base,
    attempt: a.attempt,
    taskId: "task1",
    reason: "只缺第 3 行",
  };
  await assert.rejects(
    f.run("review", { ...args, decision: "accepted" }),
    /不能验收/,
  );
  await f.run("review", { ...args, decision: "revise" });
  assert.equal((await f.run("brief", base)).send, undefined);
  const b = await f.run("brief", { ...base, previousTaskId: "task1" });
  assert.match(b.send.message, /只缺第 3 行/);
  assert.equal(
    (await f.run("brief", { ...base, previousTaskId: "task1" })).send,
    undefined,
  );
  assert.equal((await f.run("status", base)).history.length, 2);
  await assert.rejects(
    f.run("review", { ...args, decision: "blocked" }),
    /已变化/,
  );
});
test("unavailable host receipt does not hide the plan or release dependencies", async (t) => {
  const f = fixture(t),
    base = { work: "paper", step: "a" };
  await f.run("plan", f.spec);
  const a = await f.run("brief", base);
  receipt(f, a);
  f.c.conversations = f.c.conversations.filter((c) => c.id !== "worker");
  const detail = await f.run("status", base);
  assert.match(detail.hostUnavailable, /离开/);
  const plan = await f.run("status", { work: "paper" });
  assert.equal(plan.steps[1].state, "waiting");
  await assert.rejects(
    f.run("review", {
      ...base,
      attempt: a.attempt,
      taskId: "task1",
      decision: "accepted",
      reason: "wrong",
    }),
    /离开/,
  );
});
