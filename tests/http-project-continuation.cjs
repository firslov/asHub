const test=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const path=require('node:path');
const {setup,delay}=require('./project-continuation-fixture.cjs');
test('installed project plugin: explicit consent -> worker receipt -> single idle wake -> stop', {timeout:35000},async()=>{
 const f=await setup();let db;
 try{
  const owner=(await f.api('/sessions',{cwd:f.e.dir,kind:'agent'})).value.instanceId;
  const member=(await f.api('/sessions',{cwd:f.e.dir,kind:'agent'})).value.instanceId;
  const created=await f.api('/api/projects',{action:'create',name:'Synthetic project',cwd:f.e.dir,add:[owner,member]});assert.equal(created.status,200,JSON.stringify(created));const project=created.value[0].id;
  const task=f.collaboration.create(owner,member,'Synthetic task','task');f.collaboration.start(task.id);
  db=new DatabaseSync(path.join(f.e.dir,'hub-sessions','plugin-data',encodeURIComponent(f.feature.pluginId),'work.sqlite'));
  const plan={spec:{goal:'Synthetic scope'},goal:'Synthetic scope',steps:[{id:'one',member,dependsOn:[],attempts:[{id:'attempt',taskId:task.id}]}]};
  db.prepare('INSERT INTO work VALUES(?,?,?,?)').run(project,owner,'workflow',JSON.stringify(plan));
  const emptyProject=(await f.api('/api/projects',{action:'create',name:'Empty project',cwd:f.e.dir})).value.find(p=>p.name==='Empty project').id;
  const progressBase=f.resource.replace(/continuation$/,'ashub-project-progress');
  const progress=progressBase+'?projectId='+project, emptyProgress=progressBase+'?projectId='+emptyProject;
  assert.equal((await f.api(f.resource)).value.view.rows[0].status,'自动接续未开启');
  assert.equal((await f.api(progressBase)).value.view.rows[0].title,'workflow','old clients can use the unscoped route');
  const empty=(await f.api(emptyProgress)).value.view;
  assert.deepEqual(empty.rows,[]);assert.deepEqual(empty.actions,[]);assert.match(empty.note,/还没有协作计划/);
  const view=(await f.api(progress)).value.view;assert.equal(view.rows[0].status,'成员正在执行');assert.match(view.rows[0].detail,/自动接续：未开启/);assert.equal(f.instances[0].messages.length,0);
  const act=view.rows[0].actions[0];
  assert.notEqual((await f.api(emptyProgress,{action:act.id,values:act.values})).status,200);
  const pending=await f.api(progress,{action:act.id,values:act.values});assert.equal(pending.status,200,JSON.stringify(pending));assert(pending.value.confirmation);
  assert.equal((await f.api(progress)).value.view.rows[0].status,'成员正在执行');
  assert.equal((await f.api(emptyProgress,{confirm:pending.value.confirmation.id})).status,409);
  assert.equal((await f.api(progressBase,{confirm:pending.value.confirmation.id})).status,409);
  // A stop must invalidate a preview even before the first grant exists.
  assert.equal((await f.api('/'+owner+'/cancel',{})).status,200);
  assert.equal((await f.api(progress,{confirm:pending.value.confirmation.id})).status,409);
  const fresh=await f.api(progress,{action:act.id,values:act.values});
  const confirm=await f.api(progress,{confirm:fresh.value.confirmation.id});assert.equal(confirm.status,200,JSON.stringify(confirm));
  assert.deepEqual(confirm.value.view.rows.map(row=>row.title),['workflow']);
  const hints=async()=>(await f.api('/api/projects')).value.find(p=>p.id===project).activities;
  assert.equal((await hints()).find(h=>!h.progress)?.state,'waiting');
  const board=(await hints()).find(h=>h.progress);assert.equal(board.pluginId,f.feature.pluginId);assert.deepEqual(board.progress,{resourceId:'ashub-project-progress',running:1,confirmation:0});
  f.collaboration.finish(task.id,'completed');
  for(let i=0;i<90&&!f.instances[0].messages.length;i++)await delay(200);
  assert.equal(f.instances[0].messages.length,1);assert.match(f.instances[0].messages[0].content,/project_work_status/);
  await f.api(f.resource);await delay(1200);assert.equal(f.instances[0].messages.length,1);
  for(let i=0;i<45&&(await hints()).find(h=>!h.progress)?.state!=='running';i++)await delay(60);
  assert.equal((await hints()).find(h=>!h.progress)?.state,'running');
  assert.equal((await f.api('/'+owner+'/cancel',{})).status,200);f.instances[0].finish?.();
  const stopped=await f.api(f.resource);assert.equal(stopped.value.view.rows[0].status,'已暂停');
  // Passive reads do not run the scheduler. Its directory projection catches up
  // on the normal poll; the view above must already reflect the revoked grant.
  for(let i=0;i<45&&(await hints()).find(h=>!h.progress)?.state!=='paused';i++)await delay(60);
  assert.equal((await hints()).find(h=>!h.progress)?.state,'paused');
  await f.api('/api/extensions/'+f.feature.id+'/enabled',{enabled:false});assert.equal((await f.api('/api/projects')).value[0].activities,undefined);
 }finally{f.instances.forEach(b=>b.finish?.());db?.close();await f.hub.shutdown();}
});

test('desktop confirmation clears only the selected active plan and its automation, not the running task or another project', async()=>{
 const f=await setup();let db;
 try {
  const session=async()=>(await f.api('/sessions',{cwd:f.e.dir,kind:'agent'})).value.instanceId;
  const owner=await session(),member=await session(),other=await session();
  const create=async(name,add)=>(await f.api('/api/projects',{action:'create',name,cwd:f.e.dir,add})).value.find(p=>p.name===name).id;
  const project=await create('First',[owner,member]),second=await create('Second',[other]);
  const task=f.collaboration.create(owner,member,'Fixture','Fixture');f.collaboration.start(task.id);
  db=new DatabaseSync(path.join(f.e.dir,'hub-sessions','plugin-data',encodeURIComponent(f.feature.pluginId),'work.sqlite'));
  const plan={goal:'Same name, independent ledger',spec:{goal:'Fixture'},steps:[{id:'one',member,dependsOn:[],attempts:[{id:'attempt',taskId:task.id}]}]};
  const add=db.prepare('INSERT INTO work VALUES(?,?,?,?)');add.run(project,owner,'same',JSON.stringify(plan));add.run(second,other,'same',JSON.stringify({...plan,steps:[]}));
  const base=f.resource.replace(/continuation$/,'ashub-project-progress'),scope=base+'?projectId='+project,otherScope=base+'?projectId='+second;
  const row=(await f.api(scope)).value.view.rows[0],enable=row.actions.find(a=>a.id==='enable');
  const request=await f.api(scope,{action:enable.id,values:enable.values});assert(request.value.confirmation);
  const enabled=await f.api(scope,{confirm:request.value.confirmation.id});assert.equal(enabled.status,200);
  const v=enabled.value.view,selection=v.selection,body={action:selection.action,values:{...selection.values,keys:[v.rows[0].selectionKey]}};
  assert.equal((await f.api(otherScope,body)).status,409);assert.equal((await f.api(base,body)).status,409);
  const remove=await f.api(scope,body);assert.equal(remove.status,200);const confirmation=remove.value.confirmation.id;
  assert.equal((await f.api(otherScope,{confirm:confirmation})).status,409);
  assert.equal(db.prepare('SELECT count(*) AS n FROM work').get().n,2);
  const result=await f.api(scope,{confirm:confirmation});assert.equal(result.status,200,JSON.stringify(result.value));assert.equal(result.value.view.rows.length,0);
  assert.deepEqual(db.prepare('SELECT project FROM work').all().map(r=>r.project),[second]);assert.equal(db.prepare('SELECT count(*) AS n FROM continuation').get().n,0);
  assert.equal(f.collaboration.get(task.id).state,'running');assert.equal((await f.api('/sessions')).value.length,3);
  assert(!(await f.api('/api/projects')).value.find(p=>p.id===project).activities?.length);assert(f.instances.every(b=>!b.messages.length));
 } finally {db?.close();await f.hub.shutdown();}
});

test('mobile discovery and read-only history use shared coordinator scope, not member task completion', {timeout:20000},async()=>{
 const f=await setup();let db,client,channel;const abort=new AbortController();
 try {
  const owner=(await f.api('/sessions',{cwd:f.e.dir,kind:'agent'})).value.instanceId;
  const member=(await f.api('/sessions',{cwd:f.e.dir,kind:'agent'})).value.instanceId;
  const {value:[{id:project}]}=await f.api('/api/projects',{action:'create',name:'Scoped progress',cwd:f.e.dir,add:[owner,member]});
  const {SharedConversations}=await import('../dist/extensions/shared-conversations.js');
  const {DevicePublisher}=await import('../examples/extensions/multi-machine/publisher.mjs');
  const sharing=new SharedConversations(path.join(f.e.dir,'isolated-grants.json'));sharing.start(Number(new URL(f.base).port));
  const grant=sharing.approve('fixture',sharing.prepare('fixture',{roots:[f.e.dir]}));channel=sharing.bind('fixture',abort.signal).open(grant);
  client=new DevicePublisher({dataDir:f.e.dir,access:true});client.config={enabled:true,deviceId:'fixture',roots:[require('node:fs').realpathSync(f.e.dir)]};client.access=channel;
  const read=(op,args={})=>client.execute(op,args),groups=()=>read('project-groups',{progress:true});
  db=new DatabaseSync(path.join(f.e.dir,'hub-sessions','plugin-data',encodeURIComponent(f.feature.pluginId),'work.sqlite'));
  const add=db.prepare('INSERT INTO work VALUES(?,?,?,?)'),policy={reviewStep:'review',maxRounds:3,confirmations:1};
  const plan=(state,history,attempts)=>({spec:{goal:'PRIVATE-GOAL',iteration:policy},goal:'PRIVATE-GOAL',iteration:{state,round:history.length||1,history,streak:0},steps:[{id:'review',dependsOn:[],member,attempts}]});
  const revise={review:{decision:'revise',reason:'PRIVATE-REASON'}};
  add.run(project,owner,'active',JSON.stringify(plan('active',[],[])));add.run(project,owner,'attempt-limit',JSON.stringify(plan('active',[],[revise,revise,revise])));
  const past=plan('limited',[{},{},{}],[{review:{decision:'accepted'}}]);add.run(project,owner,'round-limit',JSON.stringify(past));
  for(let i=0;i<24;i++)add.run(project,owner,'old-'+i,JSON.stringify(past));
  add.run(project,member,'other-coordinator',JSON.stringify(past));add.run('other-project',owner,'unshared-project',JSON.stringify(past));
  let sources;for(let i=0;i<40;i++){sources=(await groups())[0]?.progressSources;if(sources?.length===2)break;await delay(80);}
  assert.equal(sources?.length,2);assert.equal((await read('project-groups'))[0].progressSources,undefined);
  for(const source of sources){assert.deepEqual(source.placement,{kind:'project-progress',projectId:project});assert.equal(source.resourceId,`progress-${project}-${source.sessionId}`);}
  const ref=sources.find(e=>e.sessionId===owner);const args={pluginId:ref.pluginId,resourceId:ref.resourceId,session:owner};
  const current=(await read('plugin-resource',args)).view;assert.deepEqual(current.rows.map(r=>r.title),['active']);assert.equal(current.refresh,false);
  const browse=async(action)=>{const id=require('node:crypto').randomUUID();await read('plugin-resource',{...args,requestId:id,body:{action:action.id,values:action.values}});await client.drain();const r=await read('request-status',{requestId:id});assert.equal(r.state,'done',JSON.stringify(r));return (await read('plugin-resource',{...args,receipt:r.result.resourceReceipt})).view;};
  const history=await browse(current.actions.find(a=>a.label==='已结束（26）'));
  assert.equal(history.rows.length,24);const next=await browse(history.actions.find(a=>a.label==='下一页'));
  assert.deepEqual(next.rows.map(r=>r.title),['round-limit','attempt-limit']);assert.match(next.rows[0].status,/已结算 3\/3 轮，已达轮次上限/);assert.match(next.rows[1].status,/review 步骤已用尽 3 次尝试/);assert.match(next.rows[1].detail,/已结算 0\/3/);
  assert.doesNotMatch(JSON.stringify([current,history,next]),/PRIVATE-|other-coordinator|unshared-project/);
  assert.deepEqual((await browse(next.actions.find(a=>a.label.startsWith('返回当前')))).rows,current.rows);
  await assert.rejects(read('plugin-resource',{...args,session:member}));assert.equal((await f.api(`/api/plugin-resources/${ref.pluginId}/${ref.resourceId}?remoteSession=${owner}`,{action:'enable',values:{}})).status,409);
  assert.equal(db.prepare('SELECT count(*) AS n FROM continuation').get().n,0);assert(f.instances.every(x=>!x.messages.length));
  sharing.revoke('fixture',grant);await assert.rejects(read('plugin-resource',args));
 } finally {abort.abort();channel?.close();db?.close();await f.hub.shutdown();}
});

test('project progress waits for admission and links the original host receipt without a foreground link', {timeout:15000},async()=>{
 const f=await setup(),entered=Promise.withResolvers(),release=Promise.withResolvers();
 let db,locked,sending;
 try{
  const owner=(await f.api('/sessions',{cwd:f.e.dir,kind:'agent'})).value.instanceId;
  const member=(await f.api('/sessions',{cwd:f.e.dir,kind:'agent'})).value.instanceId;
  const {value:[{id:project}]}=await f.api('/api/projects',{action:'create',name:'Dispatch boundary',cwd:f.e.dir,add:[owner,member]});
  const progress=f.resource.replace(/continuation$/,'ashub-project-progress')+'?projectId='+project;
  const row=async()=>(await f.api(progress)).value.view.rows[0];
  db=new DatabaseSync(path.join(f.e.dir,'hub-sessions','plugin-data',encodeURIComponent(f.feature.pluginId),'work.sqlite'));
  const data=db.prepare('SELECT data FROM work WHERE project=? AND owner=? AND name=?');
  const stored=()=>JSON.parse(data.get(project,owner,'workflow').data).steps[0].attempts[0];
  const requestKey='exact-original-attempt',message='派发边界的隔离测试';
  const plan={spec:{goal:'Check exact receipt'},goal:'Check exact receipt',steps:[{id:'one',member,dependsOn:[],
   attempts:[{id:requestKey,requestKey,message,dispatchPhase:'prepared'}]}]};
  db.prepare('INSERT INTO work VALUES(?,?,?,?)').run(project,owner,'workflow',JSON.stringify(plan));
  const {actions:[a],status}=await row();assert.equal(status,'简报已准备，待派发');
  const pending=await f.api(progress,{action:a.id,values:a.values});assert(pending.value.confirmation);
  assert.equal((await f.api(progress,{confirm:pending.value.confirmation.id})).status,200);
  assert.match((await row()).detail,/自动接续：已开启/);assert.equal(stored().taskId,undefined);
  const bridge=f.instances[1],submit=bridge.submit,snapshot=bridge.snapshot,access=f.instances[0].opts.conversationAccess;
  // Hold the recipient context lock until the panel checks the pending send.
  bridge.snapshot=async options=>{
   if(options?.skipTokens){entered.resolve();await release.promise;}
   return snapshot.call(bridge,options);
  };
  locked=access.read(member,1);await Promise.race([entered.promise,locked]);
  let duringSubmit;
  bridge.submit=q=>{duringSubmit=stored();return submit(q);};
  sending=access.send(member,message,undefined,requestKey);
  void sending.catch(()=>{});
  const flight=await row();assert.equal(flight.status,'正在派发');assert.match(flight.detail,/自动接续：已开启/);
  assert.equal(access.dispatchReceipt({requestKey}),null);assert.equal(stored().taskId,undefined);
  // The host notifies its subscribers from task start, before the foreground
  // tool can read the receipt or persist a link. No work tool runs afterwards.
  release.resolve();await locked;
  const sent=await sending;
  assert.equal(duringSubmit.taskId,sent.taskId);assert.equal(duringSubmit.message,undefined);
  assert.equal((await row()).status,'成员正在执行');assert.match((await row()).detail,/自动接续：已开启/);
  // Use a real dispatched task and route the permission through the session bus,
  // installed broker, SQLite plan, HTTP resource and sidebar catalog together.
  const signal=(name,payload)=>bridge.emit('event',{name,payload});
  const requestId='original-member-approval';signal('permission:request',{requestId,expiresAt:Date.now()+60000});
  const confirmation=await row();assert.equal(confirmation.approvalRequestId,requestId);assert.equal(confirmation.conversationId,member);
  const summary=async()=>(await f.api('/api/projects')).value.find(p=>p.id===project)?.activities?.find(a=>a.progress)?.progress;
  for(let i=0;i<45&&(await summary())?.confirmation!==1;i++)await delay(60);
  assert.deepEqual(await summary(),{resourceId:'ashub-project-progress',running:0,confirmation:1,approvalSessions:[{sessionId:member,count:1}]});
  assert.equal(f.instances[0].messages.length,0);signal('permission:resolved',{requestId,outcome:'denied'});
  assert.equal((await row()).approvalRequestId,undefined);
  const pause=(await row()).actions[0];assert.equal(pause.id,'pause');
  const paused=await f.api(progress,{action:pause.id,values:pause.values});assert.equal(paused.status,200);
  assert.equal(paused.value.view.rows[0].status,'成员正在执行');assert.match(paused.value.view.rows[0].detail,/自动接续：已暂停/);
  bridge.finish();await delay(10);
  const complete=await row();assert.equal(complete.status,'待协调验收');assert.match(complete.detail,/自动接续：已暂停/);
  assert.equal(f.instances[0].messages.length,0);assert.equal(bridge.messages.length,1);
 }finally{
  release.resolve();await Promise.allSettled([locked,sending]);
  f.instances.forEach(b=>b.finish?.());db?.close();await f.hub.shutdown();
 }
});
