import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter, once } from "node:events";
import { Worker } from 'node:worker_threads';
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import activate from "../index.mjs";
import { isUnguardedWorkDispatching, isWorkDispatching } from "../work.mjs";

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
  const tasks = new Map(), guardedSends = new Map(),
    disposals = [];
  const open = ({ verifyDispatch = true, local, python = false, packet = false, catalog = () => c, guarded = true, beforeGuard, afterGuard, assignment = true } = {}) => {
    const bus = new EventEmitter(),
      tools = new Map(), advisors = new Map(),
      cleanups = [];
    activate({
      list: () => [
        "ashub:catalog",
        "ashub:execute",
        "ashub:collaboration:wait",
        "ashub:collaboration:deliver",
        ...(verifyDispatch ? ["ashub:collaboration:dispatch-receipt"] : []),
        ...(assignment ? ['ashub:collaboration:assignment'] : []),
        ...(guarded && verifyDispatch ? ['ashub:work:guard-dispatch','tool:execute','tool:conversation_send'] : []),
        ...(local ? ["ashub:work:run-local"] : []),
        ...(python ? ["ashub:work:python-local"] : []),
        ...(packet ? ['ashub:work:python-packet'] : []),
      ],
      bus,
      services: { dataDirectory: dir },
      agent: {
        registerTool: (t) => tools.set(t.name, t),
        adviseTool: (name,cb) => advisors.set(name,cb),
        registerInstruction() {},
        getTools: () => [{name:'conversation_send'}],
      },
      onDispose: (fn) => cleanups.push(fn),
      call: async (name, p) => {
        if (name === "ashub:catalog") return catalog(p);
        if (name === "ashub:work:run-local" && local) return local(p);
        if (name === "ashub:work:python-local") return typeof python === 'function' ? python() : python;
        if (name === 'ashub:work:guard-dispatch') {
          const taskId=`guarded-${guardedSends.size+1}`;
          const scope=()=>{const m=c.conversations.find(m=>m.id===p.id);return {taskId,projectId:c.currentProjectId,
            projectRoot:c.projects?.find(p=>p.id===c.currentProjectId)?.cwd,memberCwd:m?.cwd,memberProfile:m?.projectTaskProfile,readOnly:m?.projectAccess==='read-only'};};
          await beforeGuard?.(p); p.before(scope(),false);
          guardedSends.set(taskId,p);
          tasks.set(taskId,{sourceId:c.currentId,recipientId:p.id,requestKey:p.requestKey,message:p.message,state:'running'});
          await afterGuard?.(taskId);
          return {exitCode:0,content:JSON.stringify({taskId})};
        }
        if (name === 'ashub:collaboration:assignment') {
          const task=tasks.get(p.taskId), current=await catalog(p);
          if (!task || task.recipientId!==current.currentId || task.state!=='running') throw Error('no active assignment');
          return {taskId:p.taskId,projectId:current.currentProjectId,state:task.state,sourceId:task.sourceId,
            recipientId:task.recipientId,requestKey:task.requestKey,messageDigest:createHash('sha256').update(task.message??'').digest('hex')};
        }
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
      directSend: (args, next) => advisors.get('conversation_send')?.(next,args),
      deliver: async (taskId,summary) => {
        const next = args => { const t = tasks.get(args.id); assert(t && t.state === 'running');
          t.delivery = {summary:args.summary,artifacts:[],unresolved:[]}; t.revision=(t.revision??0)+1; return {exitCode:0}; };
        const args={id:taskId,summary};
        return advisors.has('conversation_deliver') ? advisors.get('conversation_deliver')(next,args) : next(args);
      },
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
  return { c, dir, tasks, guardedSends, open, spec, ...open() };
}

function iterativeSpec(f, overrides) {
  return { ...f.spec, goal:'固定目标：独立检查两次', iteration:{reviewStep:'check',maxRounds:4,confirmations:2,...overrides},
    steps:[{ id:'check',member:'reviewer',output:'本轮实际检查证据',criteria:[{initialState:'固定测试范围',action:'执行检查',expected:'提交证据与结论'}]}] };
}

async function iterativeDelivery(f, runtime, plan, round, roundResult) {
  const {work}=plan,step='check';
  const {attempt,taskId}=await runtime.run('dispatch',{work,step,round});
  const sent=f.guardedSends.get(taskId);
  assert.match(sent.message,new RegExp(`轮次：${round}`));
  assert.match(sent.message,/roundResult/);
  const checks=[{criterion:1,outcome:'met',evidence:`round-${round} log`}];
  Object.assign(f.tasks.get(taskId),{state:'completed',terminal:true,revision:3,receiptPersisted:true,deliverySubmitted:true,
    delivery:{summary:JSON.stringify({checks:checks.map(check=>({...check,observation:'observed'})),roundResult}),artifacts:[],unresolved:[]}});
  return {work,step,round,attempt,taskId,decision:'accepted',reason:'对照原始回执核对本轮证据',taskRevision:3,checks,roundResult};
}

// Commit fixtures name project-level facts without teaching the plugin either domain.
async function resultAttempt(f, work, result, reason='核对了报告中规定的区间与口径') {
  const base={work,step:'a'};
  await f.run('plan',{...f.spec,work,steps:[f.spec.steps[0]]});
  const {attempt,taskId}=await f.run('dispatch',base);
  Object.assign(f.tasks.get(taskId),{state:'completed',terminal:true,revision:3,receiptPersisted:true,deliverySubmitted:true,
    delivery:{summary:'self-report, not the conclusion',artifacts:[],unresolved:[]}});
  return {...base,attempt,taskId,decision:'accepted',reason,taskRevision:3,result};
}

test('reviewed result: strategy versions, explicit current, restart and exact retry do not promote an older decision',async t=>{
  const f=fixture(t), key='best-strategy', a={key,version:'rules-A@data-Q3',evidence:'decisions/A.json#interval',replaces:null};
  const r=await resultAttempt(f,'alpha-A',a,'按同一留出区间 A 仍是当前结论');
  assert.equal((await f.run('result',{key})).state,'not_found','mere task completion is not review');
  await f.run('review',r);
  const first=await f.run('result',{key});
  assert.equal(first.conclusion,r.reason); assert.equal(first.evidence,a.evidence); assert.equal(first.current,true);
  assert.deepEqual(first.source,{work:r.work,step:'a',attempt:r.attempt,taskId:r.taskId,taskRevision:3});
  const b={key,version:'rules-B@data-Q3',evidence:'decisions/B.json#interval'};
  await f.run('review',await resultAttempt(f,'alpha-B',b,'新候选未超过 A'));
  assert.deepEqual(await f.open().run('result',{key}),first);
  assert.equal((await f.run('result',{key,version:b.version})).current,false);
  assert.deepEqual(await f.run('result',{key,version:'different-input'}),{state:'not_found',key,version:'different-input'});
  const c={key,version:'rules-C@data-Q3',evidence:'decisions/C.json#interval',replaces:a.version};
  await f.run('review',await resultAttempt(f,'alpha-C',c));
  await f.run('review',r); // A delayed receipt must not reinstate A.
  assert.equal((await f.run('result',{key})).version,c.version);
  const stale=await resultAttempt(f,'alpha-D',{...c,version:'rules-D'});
  await assert.rejects(f.run('review',stale),/版本已变化/);
  assert.equal((await f.run('status',{work:stale.work,step:'a'})).history[0].review,undefined);
  await assert.rejects(f.run('review',{...stale,result:b}),/不能覆盖/);
  assert.equal((await f.run('result',{key})).version,c.version);
  await f.run('review',{...stale,result:undefined});
  await assert.rejects(f.run('review',{...stale,result:{key,version:'late',evidence:'late.json'}}),/勿覆盖/);
});

test('reviewed result: no drafts or stale receipt versions, qualifications stay visible and queries respect the coordinator and project',async t=>{
  const f=fixture(t),key='core-tests',result={key,version:'git-d00d123',evidence:'receipts/core.json#checks',replaces:null};
  const input=await resultAttempt(f,'release',result,'限定平台的核心测试通过');
  const task=f.tasks.get(input.taskId);
  for(const decision of ['revise','blocked']) await assert.rejects(f.run('review',{...input,decision}),/只有通过/);
  for(const taskRevision of [undefined,2]) await assert.rejects(f.run('review',{...input,taskRevision}),/taskRevision/);
  task.receiptPersisted=false; await assert.rejects(f.run('review',input),/未持久确认/);task.receiptPersisted=true;
  for(const bad of [{...result,evidence:' '},{...result,key:'bad key'},{...result,version:'a\n'},{...result,replaces:result.version},{...result,owner:'lead'}])
    await assert.rejects(f.run('review',{...input,result:bad}));
  task.delivery.unresolved=['only macOS checked'];
  await assert.rejects(f.run('review',input),/未决/);
  await f.run('review',{...input,unresolved:[{item:1,disposition:'accepted_exception',reason:'accept macOS scope only'}]});
  const q={key,version:result.version}; const read=await f.run('result',q);
  assert.deepEqual(read.exceptions,[{issue:'only macOS checked',reason:'accept macOS scope only'}]);
  assert.doesNotMatch(JSON.stringify(read),/self-report/);
  for(const bad of [{owner:'lead',key},{version:'only'},{before:0},{key,before:1},{key,version:null}]) await assert.rejects(f.run('result',bad));
  for(const overrides of [{currentId:'worker'},{currentProjectId:'another'}]){
    const r=f.open({catalog:()=>({...f.c,...overrides})});
    assert.deepEqual(await r.run('result'),{results:[]}); assert.equal((await r.run('result',q)).state,'not_found');
  }
  await assert.rejects(f.open({catalog:()=>({...f.c,currentProjectId:null})}).run('result',q),/项目内/);
});

test('reviewed result: discovery on empty and legacy profiles does not create or migrate a ledger, storage errors are not misses',async t=>{
  const f=fixture(t),file=path.join(f.dir,'work.sqlite');
  assert.equal(f.tools.get('project_work_result').readOnly,true);
  assert.deepEqual(await f.run('result'),{results:[]});
  assert.deepEqual(await f.run('result',{key:'core',version:'none'}),{state:'not_found',key:'core',version:'none'});
  await assert.rejects(f.run('result',{key:'core',version:'a b'}));
  assert.equal(fs.existsSync(file),false);
  const legacy=new DatabaseSync(file);legacy.exec('CREATE TABLE work (project TEXT, owner TEXT, name TEXT, data TEXT, PRIMARY KEY(project,owner,name))');legacy.close();
  const bytes=fs.readFileSync(file);assert.deepEqual(await f.run('result'),{results:[]});assert.deepEqual(fs.readFileSync(file),bytes);
  fs.writeFileSync(file,'corrupt fixture');await assert.rejects(f.run('result',{key:'core'}));
});

test('reviewed result: cold queries wait for a short SQLite writer just like warm queries',async t=>{
  const f=fixture(t), key='ci', args=await resultAttempt(f,'short-lock',{key,version:'v1',evidence:'report#1',replaces:null});
  await f.run('review',args);
  const writer=new Worker(`const {parentPort,workerData}=require('node:worker_threads');
    const db=new (require('node:sqlite').DatabaseSync)(workerData); db.exec('BEGIN EXCLUSIVE');
    parentPort.postMessage('locked'); parentPort.once('message',()=>setTimeout(()=>{db.exec('COMMIT');db.close();},150));`,
    {eval:true,workerData:path.join(f.dir,'work.sqlite')});
  try {
    assert.deepEqual(await once(writer,'message'),['locked']);
    const cold=f.open({catalog:()=>{writer.postMessage('release');return f.c;}});
    assert.equal((await cold.run('result',{key})).source.attempt,args.attempt);
  } finally {await writer.terminate();}
});

test('reviewed result: lookup checks live identity but never enumerates the catalog or loads work history',async t=>{
  const f=fixture(t),key='ci',v='sha256-example';await f.run('review',await resultAttempt(f,'lookup',{key,version:v,evidence:'receipt#3',replaces:null}));
  let calls=0;const catalog={currentId:'lead',currentProjectId:'p',get conversations(){throw Error('roster must not be enumerated');},get projects(){throw Error('full project details not needed');}};
  const r=f.open({catalog:request=>{calls++;assert.equal(request.view,'scope');return catalog;}});
  assert.equal((await r.run('result',{key,version:v})).state,'accepted');catalog.currentProjectId='next-project';
  assert.equal((await r.run('result',{key})).state,'not_found');assert.equal(calls,2);
});

test('reviewed result: concurrent nominations accept only one initial version and paging remains stable after insertion',async t=>{
  const f=fixture(t),key='gate',r=f.open(),make=(version,extra={})=>resultAttempt(f,'work-'+version,{key,version,evidence:'receipt.json#gate',...extra});
  const a=await make('A',{replaces:null}),b=await make('B',{replaces:null});
  const replies=await Promise.allSettled([f.run('review',a),r.run('review',b)]);
  assert.deepEqual(replies.map(x=>x.status).sort(),['fulfilled','rejected']);
  const winner=replies[0].status==='fulfilled'?a:b;
  for(let i=0;i<15;i++) await f.run('review',await make('run-'+i));
  const first=await f.run('result');assert.equal(first.results.length,12);assert(first.before>0);
  await f.run('review',await make('later'));
  const next=await r.run('result',{before:first.before});assert.equal(next.before,undefined);
  assert.equal(new Set([...first.results,...next.results].map(x=>x.version)).size,16);
  assert.deepEqual(next.results.filter(x=>x.current),[{key,version:winner.result.version,current:true}]);
  assert(!JSON.stringify(first).includes('receipt.json'));
});

test('reviewed result: round closure is atomic and the source identifies the archived round, not a newer attempt',async t=>{
  const f=fixture(t),plan=iterativeSpec(f),key='research';await f.run('plan',plan);
  const one=await iterativeDelivery(f,f,plan,1,{outcome:'progress',progressKey:'source-A'});
  const r1={...one,result:{key,version:'a',evidence:'audit-A.md',replaces:null}};
  await f.run('review',r1); const old=await f.run('result',{key});
  assert.equal(old.source.round,1);assert.deepEqual(old.roundResult,one.roundResult);
  assert.equal((await f.run('status',{work:plan.work,step:'check',round:1})).history[0].id,old.source.attempt);
  const two=await iterativeDelivery(f,f,plan,2,{outcome:'met'});
  const r2={...two,result:{key,version:'b',evidence:'audit-B.md',replaces:'a'}};
  await assert.rejects(f.run('review',{...r2,result:{...r2.result,replaces:null}}),/版本已变化/);
  assert.equal((await f.run('status',{work:plan.work})).iteration.round,2);
  const db=new DatabaseSync(path.join(f.dir,'work.sqlite'));t.after(()=>db.close());
  db.exec("CREATE TRIGGER failed_save BEFORE UPDATE ON work BEGIN SELECT RAISE(ABORT,'fixture disk'); END");
  await assert.rejects(f.run('review',r2),/fixture disk/);
  assert.deepEqual(await f.run('result',{key}),old);assert.equal((await f.run('result',{key,version:'b'})).state,'not_found');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM work_rounds').get().n,1);
  db.exec('DROP TRIGGER failed_save'); await f.run('review',r2);
  assert.equal((await f.run('result',{key})).source.round,2);
});

test('reviewed result: a pinned local test receipt is addressable without another execution or reading its artifact',async t=>{
  const f=fixture(t),pin={path:'fixtures/core.json',sha256:'12'.repeat(32)},calls=[];
  const r=f.open({python:true,packet:true,local:async p=>{calls.push(p);return {state:'completed',result:'private run details',packet:{...pin,bytes:10},modelCalls:0};}});
  const work='local-test',step='fixed',key='ci',result={key,version:'sha-input1',evidence:'fixtures/core.json#passed',replaces:null};
  await r.run('plan',{work,goal:'synthetic test gate',steps:[{id:step,output:'test fields',criteria:'fixed input passes',executor:{kind:'python',script:'fixture.py',roles:[],packet:pin}}]});
  const {attempt}=await r.run('run_local',{work,step},new AbortController().signal);
  assert.equal((await r.run('result',{key})).state,'not_found');
  await r.run('review',{work,step,attempt,result,decision:'accepted',reason:'fixed gate passed'});r.close();
  const q=await f.run('result',{key});assert.deepEqual(q.packet,{...pin,bytes:10});assert.deepEqual(q.source,{work,step,attempt});
  assert.doesNotMatch(JSON.stringify(q),/private run details/);assert.equal(calls.length,1);
});

function removeUnstartedFixturePlan(f, work, legacy = false) {
  const db = new DatabaseSync(path.join(f.dir, 'work.sqlite'));
  try {
    const args = ['p', 'lead', work], where = 'WHERE project=? AND owner=? AND name=?';
    const plan = JSON.parse(db.prepare('SELECT data FROM work ' + where).get(...args).data);
    assert(plan.steps.every(step => step.attempts.length === 0));
    if (legacy) {
      delete plan.generation;
      db.prepare('UPDATE work SET data=? ' + where).run(JSON.stringify(plan), ...args);
    } else assert.equal(db.prepare('DELETE FROM work ' + where).run(...args).changes, 1);
  } finally { db.close(); }
}

for (const shape of ['single', 'batch']) test(`a pending ${shape} dispatch stays with its original plan after same-name replacement`, async t => {
  const f = fixture(t), work = `replaced-${shape}`, entered = Promise.withResolvers(), resume = Promise.withResolvers();
  let catalogReads = 0;
  const pendingHost = f.open({catalog: async () => {
    if (++catalogReads === 2) { entered.resolve(); await resume.promise; }
    return f.c;
  }});
  const provision = (label, member) => f.run('plan', {work, goal: label,
    steps: ['a','b','c'].map(id => ({id, member, output:`${label} ${id}`, criteria:'Verified fixture'}))});
  await provision('Original plan', 'worker');
  if (shape === 'batch') removeUnstartedFixturePlan(f, work, true); // A ledger created before generation IDs.
  const pending = pendingHost.run('dispatch', shape === 'single' ? {work, step:'a'} : {work, steps:['a','b','c']});
  const settled = pending.then(value => ({value}), error => ({error}));
  await entered.promise;
  try {
    removeUnstartedFixturePlan(f, work);
    await provision('Replacement plan', 'reviewer');
  } finally { resume.resolve(); }
  const {value,error} = await settled;
  assert.equal(f.guardedSends.size, 0, 'the previous request must not send a replacement brief');
  if (shape === 'single') assert.match(error?.message ?? '', /计划已变化/);
  else {
    assert.deepEqual(value.results.map(r => r.state), ['not_started']);
    assert.deepEqual(value.notAttempted, ['b','c']);
  }
  for (const step of ['a','b','c']) assert.equal((await f.run('status',{work,step})).totalAttempts,0);
  const current = await f.run('dispatch',{work,step:'a'});
  assert.equal(f.guardedSends.get(current.taskId).id,'reviewer');
  assert.match(f.guardedSends.get(current.taskId).message,/Replacement plan/);
});

test('a local capability check cannot claim a replacement plan with the same step name', async t => {
  const f = fixture(t), work = 'replaced-local', entered = Promise.withResolvers(), resume = Promise.withResolvers(), executions = [];
  const local = async ({executor}) => { executions.push(executor.script); return {state:'completed',result:'fixture'}; };
  const author = f.open({local, python:true});
  const pendingHost = f.open({local, python:async () => { entered.resolve(); await resume.promise; return true; }});
  const register = script => author.run('plan',{work,goal:'Fixture lifecycle',steps:[
    {id:'a',output:'evidence',criteria:'Check fixture',executor:{kind:'python',script,roles:[]}},
  ]});
  await register('original.py');
  const signal = new AbortController().signal;
  const pending = pendingHost.run('run_local',{work,step:'a'},signal).then(value => ({value}), error => ({error}));
  await entered.promise;
  try { removeUnstartedFixturePlan(f, work); await register('replacement.py'); }
  finally { resume.resolve(); }
  const {error} = await pending;
  assert.deepEqual(executions, [], 'the previous request must not invoke the replacement executor');
  assert.match(error?.message ?? '', /计划已变化/);
  assert.equal((await author.run('status',{work,step:'a'})).totalAttempts,0);
  const result = await author.run('run_local',{work,step:'a'},signal);
  assert.equal(result.state,'completed');
  assert.deepEqual(executions,['replacement.py']);
});

test('a late local result is returned to the original caller and not saved into a replacement plan',async t=>{
  const f=fixture(t),entered=Promise.withResolvers(),release=Promise.withResolvers();
  const r=f.open({local:async()=>{entered.resolve();await release.promise;return {state:'completed',result:'original result'};}});
  const {work}=f.spec,scope=['p','lead',work];
  const spec={work,goal:'Local fixture',steps:[{id:'a',criteria:'Check result',output:'Fixture',executor:{kind:'subagent',task:'Synthetic text'}}]};
  await r.run('plan',spec);
  const abort=new AbortController(),pending=r.run('run_local',{work,step:'a'},abort.signal);
  await entered.promise;
  try {
    const db=new DatabaseSync(path.join(f.dir,'work.sqlite'));
    try{assert.equal(db.prepare('DELETE FROM work WHERE project=? AND owner=? AND name=?').run(...scope).changes,1);}
    finally{db.close();}
    await r.run('plan',spec);
  } finally {release.resolve();}
  const result=await pending;
  assert.equal(abort.signal.aborted,false);
  assert.equal(result.planDeleted,true);assert.equal(result.state,'completed');
  assert.equal(result.receipt.result,'original result');
  assert.equal((await r.run('status',{work,step:'a'})).totalAttempts,0);
});

test('legacy direct sends mark only their admission window and reject a known deleted brief',async t=>{
  const f=fixture(t),r=f.open({verifyDispatch:false}),{work}=f.spec;
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  await r.run('plan',f.spec);
  const original=await r.run('brief',{work,step:'a'});
  const pending=r.directSend(original.send,async()=>{entered.resolve();await release.promise;return {exitCode:0};});
  await entered.promise;
  assert.equal(isUnguardedWorkDispatching(original.attempt),true);
  release.resolve();assert.equal((await pending).exitCode,0);
  assert.equal(isUnguardedWorkDispatching(original.attempt),false);
  const db=new DatabaseSync(path.join(f.dir,'work.sqlite'));
  try{assert.equal(db.prepare('DELETE FROM work WHERE project=? AND owner=? AND name=?').run('p','lead',work).changes,1);}
  finally{db.close();}
  await r.run('plan',f.spec);
  const denied=await r.directSend(original.send,()=>assert.fail('must not send a deleted brief'));
  assert.equal(denied.isError,true);assert.match(denied.content,/旧简报/);
  const replacement=await r.run('brief',{work,step:'a'});
  assert.equal((await r.directSend(replacement.send,()=>({exitCode:0}))).exitCode,0);
});

test('first-dispatch batch returns compact stable receipts, honors dependencies and never repeats accepted work', async t => {
  const f=fixture(t);
  const work='wave', steps=[
    ...Array.from({length:4},(_,i)=>({id:`a${i}`,member:'worker',output:`artifact ${i} `+'fixture text '.repeat(85),criteria:['Verify actual output']})),
    {id:'join',member:'reviewer',output:'verified synthesis',criteria:'Evidence intact',dependsOn:['a0','a1','a2','a3']},
  ];
  await f.run('plan',{work,goal:'synthetic wave',steps});
  await assert.rejects(f.run('dispatch',{work, steps:['a0','a0']}),/不可重复/);
  await assert.rejects(f.run('dispatch',{work, steps:['a0','a1'],reviewMaterial:'must not forward'}),/只接受/);
  assert.equal(f.guardedSends.size,0);
  const result=await f.run('dispatch',{work,steps:steps.map(s=>s.id)});
  assert.deepEqual(result.results.map(r=>r.state),['dispatched','dispatched','dispatched','dispatched','not_started']);
  assert.deepEqual(result.notAttempted,[]);
  assert.equal(f.guardedSends.size,4);
  assert(!JSON.stringify(result).includes('fixture text'));
  assert.deepEqual(await f.run('dispatch',{work,steps:steps.map(s=>s.id)}),result);
  assert.equal(f.guardedSends.size,4);
  let compact=0, full=0;
  for (const [i,{step,taskId,attempt}] of result.results.slice(0,4).entries()) {
    const args={work,step,taskId,attempt,decision:'accepted',reason:'Compared evidence with original',
      checks:[{criterion:1,outcome:'met',evidence:'Fixture original verified'}]};
    await assert.rejects(f.run('review',args),/任务结束/);
    Object.assign(f.tasks.get(taskId),{state:'completed',terminal:true});
    await assert.rejects(f.run('review',{...args,checks:[]}),/逐项满足/);
    const delta=await f.run('review',args), snapshot=await f.run('review',{...args,detail:true});
    assert.deepEqual(delta.ready,i===3?[{step:'join'}]:[]);
    assert.equal(delta.completed,false);
    assert.equal(snapshot.steps.find(s=>s.id===step).state,'accepted');
    assert.deepEqual(await f.run('review',args),delta);
    compact+=Buffer.byteLength(JSON.stringify(delta));full+=Buffer.byteLength(JSON.stringify(snapshot));
  }
  assert(compact*8<full);
  t.diagnostic(`Synthetic four-step wave: four individual dispatch calls vs one; four review responses ${full} -> ${compact} UTF-8 bytes`);
  assert((await f.run('dispatch',{work,step:'join'})).taskId);
});

test('uncertain batch reports remaining steps without sending them or repeating the unknown attempt', async t => {
  const f=fixture(t), r=f.open({afterGuard:async()=>{throw Error('fixture lost send response');}}), work='uncertain';
  const steps=['a','b','c'].map(id=>({id,member:'worker',output:`local file ${id}`,criteria:'verified'}));
  await r.run('plan',{work,goal:'retain exact receipts',steps});
  const args={work,steps:steps.map(s=>s.id)}, receipt=await r.run('dispatch',args);
  assert.equal(receipt.results[0].state,'receipt_pending');
  assert.deepEqual(receipt.notAttempted,['b','c']);
  assert.equal(f.tasks.size,1);
  assert.deepEqual((await r.run('dispatch',args)).notAttempted,['b','c']);
  assert.equal(f.tasks.size,1);
  const {taskId}=await r.run('link',{work,step:'a',attempt:receipt.results[0].attempt});
  assert.equal(taskId,[...f.tasks.keys()][0]);
  assert.deepEqual((await r.run('status',{work})).steps.slice(1).map(s=>s.state),['ready','ready']);
});

test('batch admission rechecks write duties and stops before any later step on an unconfirmed send', async t => {
  const f=fixture(t), worker=f.c.conversations.find(s=>s.id==='worker');
  f.c.projects=[{id:'p',cwd:'/fixture/root'}]; worker.cwd='/fixture/root';
  const r=f.open({beforeGuard:async()=>{worker.projectAccess='read-only';}}), work='guarded-write';
  await r.run('plan',{work,goal:'preserve the write boundary',steps:[
    {id:'a',member:'worker',requiresWrite:true,output:'only update fixture.txt',criteria:'verified'},
    {id:'b',member:'reviewer',output:'check independent evidence',criteria:'verified'},
  ]});
  const result=await r.run('dispatch',{work,steps:['a','b']});
  assert.equal(result.results[0].state,'receipt_pending');assert.deepEqual(result.notAttempted,['b']);
  assert.equal(f.tasks.size,0);
  assert.equal((await r.run('status',{work,step:'b'})).step.state,'ready');
});

test('a member sees only its active step, even just before the sender links the receipt', async t => {
  const f=fixture(t), entered=Promise.withResolvers(), release=Promise.withResolvers();
  const lead=f.open({afterGuard:async(id)=>{entered.resolve(id);await release.promise;}});
  const member=f.open({catalog:()=>({...f.c,currentId:'worker'})});
  const peer=f.open({catalog:()=>({...f.c,currentId:'reviewer'})});
  await lead.run('plan',{...f.spec,steps:[f.spec.steps[0],{...f.spec.steps[1],output:'PRIVATE OTHER STEP'}]});
  const pending=lead.run('dispatch',{work:f.spec.work,step:'a'});
  try {
    const taskId=await entered.promise, args={work:f.spec.work,taskId};
    const observed=await member.run('assignment',args);
    assert.deepEqual({...observed,attempt:undefined},{work:f.spec.work,taskId,step:'a',attempt:undefined,goal:f.spec.goal,output:'data.md',criteria:'核验原表'});
    assert(!JSON.stringify(observed).includes('PRIVATE OTHER STEP'));
    await assert.rejects(peer.run('assignment',args),/no active assignment/);
    await assert.rejects(lead.run('assignment',args),/no active assignment/);
    assert.equal((await member.run('assignment',{...args,work:'wrong'})).state,'unavailable');
    const task=f.tasks.get(taskId), original=task.message;
    task.message='different body';
    assert.equal((await member.run('assignment',args)).state,'unavailable');
    task.message=original;
    release.resolve(); assert.equal((await pending).taskId,taskId);
    assert.deepEqual(await member.run('assignment',args),observed);
    task.state='completed'; await assert.rejects(member.run('assignment',args),/no active assignment/);
  } finally { release.resolve(); await pending.catch(()=>{}); }
});

test('iterative objectives survive reopen, pin round receipts and complete only after consecutive evidence',async t=>{
  const f=fixture(t),spec=iterativeSpec(f),{work}=spec;
  let runtime=f;
  const first=await runtime.run('plan',spec);
  assert.equal(first.iteration.round,1);
  await assert.rejects(runtime.run('plan',{...spec,goal:'replace goal'}),/工作编号已/);
  await assert.rejects(runtime.run('brief',{work,step:'check'}),/轮次已变化/);
  const accept1=await iterativeDelivery(f,runtime,spec,1,{outcome:'met'});
  assert.equal((await runtime.run('status',{work})).steps[0].state,'awaiting_review');
  await assert.rejects(runtime.run('review',{...accept1,taskRevision:2}),/taskRevision/);
  await assert.rejects(runtime.run('review',{...accept1,roundResult:{outcome:'stalled'}}),/轮次结论/);
  const delta1=await runtime.run('review',accept1);
  assert.deepEqual(delta1, {step:'check',attempt:accept1.attempt,taskId:accept1.taskId,decision:'accepted',reviewedRound:1,round:2,iterationState:'active',streak:1,completed:false,ready:[{step:'check'}]});
  const after1=await runtime.run('status',{work});
  assert.equal(after1.iteration.streak,1);
  assert.equal(after1.iteration.round,2);
  assert.equal(after1.iteration.state,'active');
  assert.equal(after1.steps[0].state,'ready');
  assert.equal(after1.iteration.history[0].verified[0].taskId,accept1.taskId);
  runtime.close();runtime=f.open();
  assert.deepEqual(await runtime.run('status',{work}),after1);
  const archived=await runtime.run('status',{work,step:'check',round:1});
  assert.equal(archived.round,1);
  assert.deepEqual(archived.history[0].review.checks,accept1.checks);
  f.tasks.delete(accept1.taskId);
  assert.deepEqual((await runtime.run('status',{work,step:'check',round:1})).report,archived.report);
  await assert.rejects(runtime.run('status',{work,step:'check',historyOffset:1}),/上一页返回的 round/);
  await assert.rejects(runtime.run('review',accept1),/轮次已变化/);
  await assert.rejects(runtime.run('brief',{work,step:'check',round:1}),/轮次已变化/);
  const accept2=await iterativeDelivery(f,runtime,spec,2,{outcome:'met'});
  const complete=await runtime.run('review',{...accept2,detail:true});
  assert.equal(complete.goal,first.goal);
  assert.equal(complete.iteration.state,'completed');
  assert.equal(complete.iteration.history.length,2);
  assert.deepEqual(await runtime.run('review',{...accept2,detail:true}),complete);
  assert.deepEqual((await runtime.run('review',accept2)).ready,[]);
  await assert.rejects(runtime.run('brief',{work,step:'check',round:2}),/计划已结束/);
});

test('iterative objectives distinguish progress, a repeated result and an exhausted budget',async t=>{
  for(const [maxRounds,results,state] of [
    [4,[{outcome:'met'},{outcome:'progress',progressKey:'case:excluded-A'},{outcome:'progress',progressKey:'case:excluded-A'}],'stalled'],
    [2,[{outcome:'met'},{outcome:'progress',progressKey:'case:excluded-B'}],'limited'],
  ]) {
    const f=fixture(t),spec=iterativeSpec(f,{maxRounds});await f.run('plan',spec);
    let result;
    for(const [index,outcome] of results.entries()) result=await f.run('review',{...await iterativeDelivery(f,f,spec,index+1,outcome),detail:true});
    assert.equal(result.iteration.streak,0);
    assert.equal(result.iteration.state,state);
    assert.equal(result.iteration.history.at(-1).repeated,state==='stalled'?true:undefined);
    assert.equal(result.iteration.history.length,results.length);
  }
});

test('settlement format can be repaired on the same running delivery; three independently accepted rounds use three tasks',async t=>{
  const f=fixture(t),spec=iterativeSpec(f,{maxRounds:3,confirmations:1}), work=spec.work='a_'.repeat(32);
  const reviewer=f.open({catalog:()=>({...f.c,currentId:'reviewer'})});
  await f.run('plan',spec);
  for(const round of [1,2,3]) {
    const args={work,step:'check',round};
    const {attempt,taskId}=await f.run('dispatch',args), task=f.tasks.get(taskId);
    assert.match(task.requestKey,/^[\w-]{100}$/);assert.equal(task.state,'running');
    const {summaryFields}=await reviewer.run('assignment',{work,taskId});assert.deepEqual(summaryFields,['checks','roundResult']);
    const checks=[{criterion:1,observation:'独立复查原例',outcome:'met',evidence:'fixture.csv'}];
    if(round===1) {
      const bad=await reviewer.deliver(taskId,JSON.stringify({checks}));assert.equal(bad.exitCode,1);assert.match(bad.content,/缺少 roundResult.*当前 Task/);
      assert.equal(task.delivery,undefined);assert.equal(task.revision,undefined);
      const badKey=await reviewer.deliver(taskId,JSON.stringify({checks,roundResult:{outcome:'progress'}}));assert.match(badKey.content,/progressKey/);
      const partial=await reviewer.deliver(taskId,JSON.stringify({checks:[],roundResult:{outcome:'stalled'}}));assert.match(partial.content,/原编号/);
      const unknown=[{...checks[0],evidence:'',outcome:'unverified'}];assert.equal((await reviewer.deliver(taskId,JSON.stringify({checks:unknown,roundResult:{outcome:'stalled'}}))).exitCode,0);
    }
    const roundResult=round===3?{outcome:'met'}:{outcome:'progress',progressKey:['case-A','case-B'][round-1]};
    assert.equal((await reviewer.deliver(taskId,JSON.stringify({checks,roundResult}))).exitCode,0);
    Object.assign(task,{state:'completed',terminal:true,receiptPersisted:true,deliverySubmitted:true});
    const ack=await f.run('review',{...args,taskId,attempt,decision:'accepted',taskRevision:task.revision,roundResult,
      reason:'逐项对照原证据',checks:[{criterion:1,outcome:'met',evidence:'fixture.csv'}]});
    assert.equal(ack.completed,round===3);assert.equal(f.guardedSends.size,round);
  }
  const end=(await f.run('status',{work})).iteration;assert.equal(end.settledRounds,3);assert.equal(end.state,'completed');
});

test('same-task correction and concurrent review do not advance a round twice after reopening',async t=>{
  const f=fixture(t),spec=iterativeSpec(f,{maxRounds:3,confirmations:3}), {work}=spec;
  const member=f.open({catalog:()=>({...f.c,currentId:'reviewer'})});
  await f.run('plan',spec);
  let p=f, previous;
  const checks=[{criterion:1,outcome:'met',evidence:'Verified fixture row'}],roundResult={outcome:'met'};
  const complete=JSON.stringify({checks:checks.map(check=>({...check,observation:'Matches fixture'})),roundResult});
  for(let round=1;round<=3;round++) {
    const args={work,step:'check',round};
    if(previous)await assert.rejects(p.run('review',previous),/轮次已变化/);
    const {attempt,taskId}=await p.run('dispatch',args),task=f.tasks.get(taskId);
    assert.equal((await member.deliver(taskId,JSON.stringify({checks:[]}))).exitCode,1);
    assert.equal((await member.deliver(taskId,complete)).exitCode,0);
    const review={...args,attempt,taskId,decision:'accepted',reason:'Checked source and result independently',checks,roundResult,taskRevision:task.revision};
    await assert.rejects(p.run('review',review),/任务结束后/);
    Object.assign(task,{state:'completed',terminal:true,receiptPersisted:true,deliverySubmitted:true});
    assert.equal(f.guardedSends.size,round);
    const other=f.open();
    const outcomes=await Promise.allSettled([p.run('review',review),other.run('review',review)]);
    assert(outcomes.some(r=>r.status==='fulfilled'));
    for(const result of outcomes)if(result.status==='rejected')assert.match(result.reason.message,/轮次已变化/);
    other.close();p.close();p=f.open();
    const status=await p.run('status',{work});
    assert.equal(status.iteration.settledRounds,round);
    assert.equal(status.iteration.history.at(-1).verified[0].taskId,taskId);
    const archived=await p.run('status',args);
    assert.equal(archived.history[0].review.taskRevision,task.revision);
    previous=review;
  }
  const end=await p.run('status',{work});assert.equal(end.iteration.state,'completed');
  assert.equal((await p.run('status',{list:'ended'})).works[0],work);
  await assert.rejects(p.run('dispatch',{work,step:'check',round:3}),/计划已结束/);
  assert.equal(f.guardedSends.size,3);
});

test('work list defaults to ongoing plans; terminal receipts remain discoverable by cursor or exact name', async t=>{
  const f=fixture(t);await f.run('plan',f.spec);
  const db=new DatabaseSync(path.join(f.dir,'work.sqlite'));
  try {
    const row=JSON.parse(db.prepare("SELECT data FROM work WHERE name='paper'").get().data);
    const insert=db.prepare('INSERT INTO work VALUES(?,?,?,?)');
    row.steps.forEach(s=>s.attempts=[{id:'a',review:{decision:'accepted'}}]);
    for (let n=1;n<=53;n++) insert.run('p','lead','past-'+n,JSON.stringify(row));
    insert.run('outside','lead','other-project',JSON.stringify(row));
    assert.deepEqual(await f.run('status'),{works:['paper']});
    const p=await f.run('status',{list:'ended'});assert.equal(p.works.length,50);
    assert.deepEqual(await f.run('status',{list:'ended',before:p.before}),{works:['past-3','past-2','past-1']});
    assert.equal((await f.run('status',{work:'past-1'})).steps[0].state,'accepted');
  } finally {db.close();}
});

test('a pending iterative send is rejected at admission if a parallel step exhausts its allowed attempts', async t=>{
  const f=fixture(t),spec=iterativeSpec(f),{work}=spec;
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  let localRuns=0;
  const runtime=f.open({beforeGuard:async()=>{entered.resolve();await release.promise;},
    local:async()=>{localRuns++;return {state:'not_started',reason:'cancelled'};}});
  spec.steps.unshift({id:'local',executor:{kind:'subagent',task:'Inspect text'},output:'Observation',criteria:'Observable evidence'},
    {id:'parallel',member:'worker',output:'Synthetic output',criteria:'Check it'});
  spec.steps.at(-1).dependsOn=['parallel','local'];
  await runtime.run('plan',spec);
  await assert.rejects(runtime.run('brief',{work,step:'parallel',round:1}),/compact/);
  const pending=runtime.run('dispatch',{work,step:'parallel',round:1});
  await entered.promise;
  const args={work,step:'local',round:1},signal=new AbortController().signal;
  let guardedAttempt;
  try {
    const seen=await f.run('status',{work,step:'parallel'});
    guardedAttempt=seen.step.attempt;
    assert.equal(isWorkDispatching(guardedAttempt),true,'the application can see the guarded tool before host admission');
    assert.equal(seen.step.taskId,undefined);
    let attempt;
    for(let i=0;i<3;i++) {
      await assert.rejects(runtime.run('run_local',{...args,...(attempt?{previousAttempt:attempt}:{})},signal),error=>{
        const result=JSON.parse(error.message);
        assert.equal(result.state,'not_started');attempt=result.attempt;return true;
      });
    }
    await assert.rejects(runtime.run('run_local',{...args,previousAttempt:attempt},signal),/达到上限/);
    assert.equal(localRuns,3);
    const closed=(await runtime.run('status',{work})).iteration;
    assert.equal(closed.state,'limited');assert.deepEqual(closed.limit,{kind:'attempts',step:'local',used:3,max:3});assert.equal(closed.settledRounds,0);
    assert.deepEqual((await runtime.run('status')).works,[]);assert.deepEqual((await runtime.run('status',{list:'ended'})).works,[work]);
  } finally { release.resolve(); }
  assert.equal((await pending).state,'receipt_pending');
  assert.equal(isWorkDispatching(guardedAttempt),false);
  assert.equal(f.guardedSends.size,0);
});

test('step context survives reopening; only the compiled fields reach the local broker', async t => {
  const f=fixture(t), calls=[], local=async ({executor}) => {calls.push(executor); return {state:'completed',result:'secret prior result'};};
  const work='scoped', goal='Verify within scope', signal=new AbortController().signal;
  const a={id:'a',output:'secret sibling output',criteria:'check',executor:{kind:'subagent',task:'legacy\nbytes'}};
  const task='Check evidence ref E:9; unresolved: missing date.', b={id:'b',output:'report',criteria:'cite evidence',dependsOn:['a'],executor:{kind:'subagent',task,context:'step'}};
  const spec={work,goal,steps:[a,b]}, first=f.open({local});
  await first.run('plan',spec); first.close();
  const r=f.open({local}); await r.run('plan',spec);
  const receipt=await r.run('run_local',{work,step:'a'},signal);
  await assert.rejects(r.run('run_local',{work,step:'b'},signal),/前置/);
  await r.run('review',{work,step:'a',attempt:receipt.attempt,decision:'accepted',reason:'secret review'});
  await r.run('run_local',{work,step:'b'},signal);
  assert.deepEqual(calls,[a.executor,{kind:'subagent',task:'证据缺失时标为 unverified。\n'+JSON.stringify({goal,id:'b',output:b.output,criteria:b.criteria,task})}]);
});

test('compiled UTF-8 limit includes wrappers and goal at normalization', async t => {
  const f=fixture(t), calls=[], r=f.open({local:async p=>{calls.push(p.executor.task);return {state:'completed',result:'ok'};}});
  const step={id:'a',output:'结果',criteria:['验收']}, goal='目标';
  const base=Buffer.byteLength('证据缺失时标为 unverified。\n'+JSON.stringify({goal,...step,task:''}));
  const task='文'.repeat(Math.floor((4000-base)/3))+'x'.repeat((4000-base)%3);
  const plan=text=>r.run('plan',{work:'limit',goal,steps:[{...step,executor:{kind:'subagent',context:'step',task:text}}]});
  await assert.rejects(plan(task+'x'),/4000/); await plan(task);
  await r.run('run_local',{work:'limit',step:'a'},new AbortController().signal);
  assert.equal(Buffer.byteLength(calls[0]),4000);
});

test('Python packet is explicit, pinned and not available on legacy hosts or role-based runs', async t => {
  const f=fixture(t), calls=[], local=async ({executor})=>{calls.push(executor);return {state:'completed',result:'ok',packet:{...executor.packet,bytes:90},modelCalls:0};};
  const old=f.open({python:true,local}), r=f.open({python:true,packet:true,local});
  const pin={path:'checks/data.json',sha256:'ab'.repeat(32)}, executor={kind:'python',script:'checks/test.py',roles:[],packet:pin};
  const work='pinned', plan=(host,e)=>host.run('plan',{work,goal:'no automatic input',steps:[{id:'a',executor:e,output:'report',criteria:'ok'}]});
  const schema=host=>JSON.stringify(host.tools.get('project_work_plan').input_schema);
  assert.doesNotMatch(schema(old),/"packet"/); assert.match(schema(r),/"packet"/);
  await assert.rejects(plan(old,executor),/packet/);
  for (const packet of [{...pin,path:'../data.json'},{...pin,path:'data.json '},{...pin,path:'data.py'},{...pin,sha256:pin.sha256.toUpperCase()}]) await assert.rejects(plan(r,{...executor,packet}),/packet/);
  await assert.rejects(plan(r,{...executor,roles:[{role:'model'}]}),/packet/);
  await assert.rejects(plan(r,{...executor,preset:'builtin'}));
  await plan(r,executor);
  const args={work,step:'a'},signal=new AbortController().signal;
  assert.equal((await old.run('status',args)).step.executorUnavailable,true);
  await assert.rejects(old.run('run_local',args,signal),/packet/);
  const done=await r.run('run_local',args,signal); assert.deepEqual(calls,[{...executor,input:''}]);
  assert.deepEqual(done.evidence,{result:'ok',packet:{...pin,bytes:90},modelCalls:0});
  assert.deepEqual((await r.run('status',args)).history[0].localReceipt,{state:'completed',...done.evidence});
  const bad=f.open({python:true,packet:true,local:async()=>({state:'completed',result:'ok'})});
  await bad.run('plan',{work:'unbound',goal:'pinned evidence',steps:[{id:'a',executor,output:'report',criteria:'ok'}]});
  const uncertain=await bad.run('run_local',{work:'unbound',step:'a'},signal); assert.equal(uncertain.state,'local_unconfirmed');
  await assert.rejects(bad.run('review',{work:'unbound',step:'a',attempt:uncertain.attempt,decision:'accepted',reason:'no pin'}),/未确认/);
});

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
test('published cross-module example: local approval cannot substitute for the user path after a handoff or reopen', async t => {
  const f = fixture(t);
  // Exercise the exact copyable plan shipped in the ZIP, not another copy of its fields.
  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const sample = /<!-- integrated-acceptance-example -->\s*```json\s*([\s\S]*?)\s*```/.exec(readme);
  assert.ok(sample, 'missing executable plan example');
  const plan = JSON.parse(sample[1]), {work} = plan;
  const members = { FRAME_MEMBER: 'worker', PATH_MEMBER: 'reviewer' };
  for (const s of plan.steps) s.member = members[s.member];
  const finish = task => Object.assign(task, {state:'completed', terminal:true, receiptPersisted:true, deliverySubmitted:true});
  const frame = {work,step:'frames'}, path = {work,step:'integrated'};
  await f.run('plan', plan);
  await assert.rejects(f.run('dispatch', path), /前置/);
  const first = await f.run('dispatch', frame), source = f.tasks.get(first.taskId);
  assert.ok(source.message.includes(plan.goal));
  Object.assign(source, {revision:1, delivery:{summary:'局部帧序核对完成', artifacts:[{label:'帧序证据',path:'frame-log.txt'}], unresolved:[]}});
  finish(source);
  const accepted = await f.run('review', {...frame,taskId:first.taskId,attempt:first.attempt,decision:'accepted',reason:'独立核对帧序',artifactIndexes:[1]});
  assert.equal(accepted.completed, false);
  const member = f.open({catalog:()=>({...f.c,currentId:'reviewer'})});
  let previousTaskId;
  for (const outcome of ['unverified','unmet','met']) {
    const coordinator = f.open();
    const {attempt,taskId} = await coordinator.run('dispatch', {...path,...(previousTaskId && {previousTaskId})});
    const task = f.tasks.get(taskId);
    assert.ok(task.message.includes(plan.goal) && task.message.includes('frame-log.txt'));
    assert.equal(task.recipientId, 'reviewer');
    const evidence = outcome === 'unverified' ? '' : `fixture/${outcome}/integrated.log`;
    const check = {criterion:1, outcome, evidence, observation: {unverified:'只有局部回执',unmet:'尾段重复',met:'合并后仅一条且全文匹配'}[outcome]};
    assert.equal((await member.deliver(taskId, JSON.stringify({checks:[check]}))).exitCode, 0);
    finish(task);
    const args = {...path,attempt,taskId,taskRevision:task.revision};
    const signoff = {...args,decision:'accepted',reason:'核对集成路径',checks:[{criterion:1,outcome:'met',evidence:'independent fixture check'}]};
    if (outcome !== 'met') {
      // Even an optimistic coordinator cannot overwrite a missing/failed member check.
      await assert.rejects(coordinator.run('review',signoff), /未通过或未验证/);
      const more = await coordinator.run('review',{...args,decision:'revise',reason:check.observation});
      assert.equal(more.completed,false);
    } else assert.equal((await coordinator.run('review',signoff)).completed,true);
    coordinator.close(); previousTaskId = taskId;
  }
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

test('an explicitly authorized single text review keeps legacy-plan compatibility under guarded dispatch', async t => {
  const f=fixture(t), [step]=f.spec.steps, other={...f.spec.steps[1],dependsOn:[]};
  await f.run('plan',{...f.spec,steps:[step,other]});
  f.c.conversations.find(m=>m.id===step.member).projectTaskProfile='inline-review';
  const work=f.spec.work, reviewMaterial='Only this approved excerpt.';
  await assert.rejects(f.run('dispatch',{work,steps:[step.id,other.id]}),/文字评审/);
  assert.equal(f.tasks.size,0);
  const sent=await f.run('dispatch',{work,step:step.id,reviewMaterial});
  assert.equal(f.guardedSends.get(sent.taskId).message,reviewMaterial);
  assert.equal(f.tasks.size,1);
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
