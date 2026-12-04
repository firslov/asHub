const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { env, Bridge, fs, path, root } = require('./harness.cjs');
const { createHash } = require('node:crypto');
const tick = () => new Promise(resolve => setImmediate(resolve));

async function fixture(t, onResponse = () => {}) {
  const e = env();
  const h = e.load('src/hub.ts', 'export const replayAudit = {createSession,openSseMulti,routeEvent,sseFrame,rebuildReplay,shutdownHub,archiveSession,getSseWriter};').replayAudit;
  const sessions = new Map(), s = await h.createSession(sessions, {makeBridge:o=>new Bridge(o)}, e.dir);
  const responses = new Map(), clients = [];
  s.replay = Array.from({length:1200}, (_, index) => h.sseFrame({source:s.id,name:'agent:tool-completed',ts:1},
    {toolCallId:'history-'+index,success:true,marker:index,text:'history '+index+' '+'x'.repeat(300)}));
  const server = http.createServer((req,res) => {
    responses.set(req.url,res);onResponse(req,res);
    void h.openSseMulti(req,res,sessions,s.id+':all','',req.url.startsWith('/mobile')).catch(error=>res.destroy(error));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{for(const client of clients)client.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await h.shutdownHub(undefined,sessions);});
  const connect = name => new Promise((resolve,reject) => {
    const request = http.get(`http://127.0.0.1:${server.address().port}/${name}`, response => {
      const events=[];let tail='',failure;const waits=new Set();
      const notify=()=>{for(const check of [...waits])check();};
      response.setEncoding('utf8');
      response.on('data', chunk=>{tail+=chunk;let end;while((end=tail.indexOf('\n\n'))>=0){const raw=tail.slice(0,end);tail=tail.slice(end+2);const data=raw.split('\n').find(line=>line.startsWith('data: '));if(data)events.push(JSON.parse(data.slice(6)));}notify();});
      response.on('error',error=>{failure=error;notify();});
      const client={events,close(){request.destroy();response.destroy();},until(predicate){
        if(predicate(events))return Promise.resolve();
        return new Promise((done,fail)=>{const timeout=setTimeout(()=>finish(Error('SSE predicate timed out')),5000);
          const finish=error=>{clearTimeout(timeout);waits.delete(check);error?fail(error):done();};
          const check=()=>{if(failure)finish(failure);else if(predicate(events))finish();};waits.add(check);check();});
      }};
      clients.push(client);resolve(client);
    });request.on('error',reject);
  });
  const attached = async name => {for(let n=0;n<100;n++){if(s.sseClients.has(responses.get('/'+name)))return;await tick();}throw Error('SSE subscription did not attach');};
  return {h,s,sessions,responses,connect,attached};
}

async function queueReplayFixture(t, onResponse = () => {}) {
  const e=env();
  const h=e.load('src/hub.ts','export const queueAudit={startHub,sseFrame,routeEvent,rebuildReplay,owners:_replayOwners};').queueAudit;
  class QueueBridge extends Bridge {
    withdrawQueued() { return true; }
    updateQueued(_, _query, promote) { return promote ? 'steer' : 'queue'; }
  }
  const hub=h.startHub({host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:o=>new QueueBridge(o)});
  t.after(()=>hub.shutdown());
  if(!hub.server.listening)await once(hub.server,'listening');
  const address=hub.server.address(), base=`http://127.0.0.1:${address.port}`;
  const post=async (url,body)=>fetch(base+url,{method:'POST',body:JSON.stringify(body)});
  const create=await post('/sessions',{cwd:e.dir,kind:'agent'});
  assert.equal(create.status,200);
  const {instanceId:id}=await create.json(), s=h.owners.get(id);
  hub.server.prependListener('request',(req,res)=>{if(req.url?.startsWith('/events?'))onResponse(req,res);});
  const connect=async (mode)=>{
    const response=await fetch(`${base}/events?subs=${id}:${mode}`,{signal:AbortSignal.timeout(8000)});
    assert.equal(response.status,200);
    const reader=response.body.getReader(), decoder=new TextDecoder();
    t.after(()=>reader.cancel());
    let tail='';
    return async predicate=>{
      const events=[];
      for(;;){
        const end=tail.indexOf('\n\n');
        if(end===-1){const {value,done}=await reader.read();assert(!done,'stream ended before frame');tail+=decoder.decode(value,{stream:true});continue;}
        const raw=tail.slice(0,end);tail=tail.slice(end+2);
        const data=raw.split('\n').find(line=>line.startsWith('data: '));
        if(data){const event=JSON.parse(data.slice(6));events.push(event);if(predicate(event))return events;}
      }
    };
  };
  const frame=(name,payload)=>h.sseFrame({source:id,name,ts:1},payload);
  const queue=async()=>{const response=await fetch(`${base}/${id}/queue`);assert.equal(response.status,200);return response.json();};
  return {h,s,id,post,connect,frame,queue,clock:e.clock,timers:e.timers};
}
const replayEnding=event=>event.meta.name==='hub:replay-done';
const queuedControls=events=>events.filter(e=>['agent:queued','agent:queue-updated'].includes(e.meta.name));

test('HTTP stop puts buffered reply text before the terminal, with or without a bridge cancellation event', async t => {
  const {h,s,id,post,connect}=await queueReplayFixture(t);
  for(const running of [true,false]) {
    const text=running?'partial from the active bridge':'partial from an idle bridge';
    s.replay=[];
    s.bridge.isProcessing=()=>running;
    s.bridge.cancel=()=>{if(running)h.routeEvent(s,{name:'agent:cancelled',payload:{}});};
    h.routeEvent(s,{name:'agent:response-chunk',payload:{blocks:[{type:'text',text}]}});
    const stopped=await post(`/${id}/cancel`,{});assert.equal(stopped.status,200);await stopped.json();
    const saved=s.replay.map(f=>JSON.parse(f.split('\ndata: ')[1]));
    assert.deepEqual(saved.map(e=>e.meta.name),['agent:response-segment','agent:cancelled'],'buffered Markdown must be published before the stop');
    assert.equal(saved[0].payload.text,text);assert.equal(s.segmentText,'');
    const ids=s.replay.map(f=>Number(/^id: (\d+)/.exec(f)[1]));assert(ids[0]<ids[1],'incremental replay IDs remain ordered');
    const reread=await (await connect('recent'))(replayEnding);
    assert.deepEqual(reread.filter(e=>['agent:response-segment','agent:cancelled'].includes(e.meta.name)).map(e=>e.meta.name),saved.map(e=>e.meta.name));
  }
});

for (const terminal of ['rejected-after-stop','returned-cancelled','event-then-rejected','kernel-finally']) {
  test(`HTTP stop seals the reply and exposes one cancellation (${terminal})`, async t => {
    const {s,id,post,connect}=await queueReplayFixture(t);
    const bridge=s.bridge, live=await connect('all');
    await live(replayEnding);
    let turn, stops=0;
    const output=text=>bridge.emit('event',{name:'agent:response-chunk',payload:{blocks:[{type:'text',text}]}});
    bridge.isProcessing=()=>!!turn;
    bridge.submit=()=>{turn=Promise.withResolvers();return turn.promise;};
    bridge.cancel=()=>{stops++;};
    const settled=async value=>{const old=turn;turn=undefined;value(old);await tick();};
    assert.equal((await post(`/${id}/submit`,{query:'first question'})).status,200);
    output('before stop ');
    assert.equal((await post(`/${id}/cancel`,{})).status,200);
    assert.equal(stops,1);
    output('final buffer');
    if(terminal==='event-then-rejected'||terminal==='kernel-finally')bridge.emit('event',{name:'agent:cancelled',payload:{}});
    if(terminal==='kernel-finally') {
      output('\n');
      bridge.emit('event',{name:'agent:response-done',payload:{response:'before stop final buffer'}});
    }
    await settled(['returned-cancelled','kernel-finally'].includes(terminal)?old=>old.resolve({stopReason:'cancelled'}):old=>old.reject(Error('backend stopped the pending turn')));
    const significant=events=>Array.from(events).filter(e=>['agent:response-segment','agent:cancelled','agent:processing-done','agent:error'].includes(e.meta.name))
      .map(e=>[e.meta.name,e.payload.text]);
    const first=significant(s.replay.map(f=>JSON.parse(f.split('\ndata: ')[1])));
    assert.deepEqual(first.slice(0,2),[['agent:response-segment','before stop final buffer'],['agent:cancelled',undefined]]);
    assert.equal(first.filter(([name])=>name==='agent:cancelled').length,1);
    assert(!first.some(([name])=>name==='agent:error'));
    assert.deepEqual(first.filter(([name])=>name==='agent:response-segment'),[['agent:response-segment','before stop final buffer']]);
    if(terminal==='kernel-finally')assert(!s.replay.some(frame=>JSON.parse(frame.split('\ndata: ')[1]).meta.name==='agent:response-done'));
    assert.equal((await post(`/${id}/submit`,{query:'second question'})).status,200);
    output('only the second turn');
    await settled(old=>old.resolve({stopReason:'end_turn'}));
    let secondStarted=false;
    const onWire=await live(e=>{
      if(e.meta.name==='agent:query'&&e.payload.query==='second question')secondStarted=true;
      return secondStarted&&e.meta.name==='agent:processing-done';
    });
    const replay=await (await connect('all'))(replayEnding);
    assert.deepEqual(significant(replay).slice(-2),[['agent:response-segment','only the second turn'],['agent:processing-done',undefined]]);
    assert.deepEqual(significant(onWire).slice(0,2),first.slice(0,2));
  });
}

test('a stopping direct turn keeps ownership until settlement, even if its bridge already reports idle', async t => {
  const {s,id,post,connect}=await queueReplayFixture(t);
  const bridge=s.bridge, pending=[], next='message after stop'; let busy=false, stops=0;
  bridge.isProcessing=()=>busy;
  bridge.supportsQueue=true;
  bridge.submit=()=>{busy=true;const d=Promise.withResolvers();pending.push(d);return d.promise;};
  bridge.cancel=()=>{stops++;busy=false;}; // The terminal event and submit promise arrive separately.
  const send=query=>post(`/${id}/submit`,{query}), stop=()=>post(`/${id}/cancel`,{});
  const emit=(name,payload={})=>bridge.emit('event',{name,payload});
  const saved=()=>s.replay.map(f=>JSON.parse(f.split('\ndata: ')[1]));
  assert.equal((await send('first message')).status,200);
  assert.equal((await stop()).status,200);
  // The client can retry a conflict; do not dispatch or record the new text before the old boundary.
  assert.equal((await send(next)).status,409);
  assert.equal((await stop()).status,200);
  assert.equal(stops,1);
  assert.equal(pending.length,1);
  assert(!saved().some(e=>e.payload.query===next));
  emit('agent:cancelled');
  assert.equal((await send(next)).status,409,'late cleanup still owns the old submission');
  pending[0].reject(Error('old turn was cancelled')); await tick();
  assert.equal((await stop()).status,200,'a repeated stop after settlement is harmless');
  assert.equal((await send(next)).status,200);
  emit('agent:response-chunk',{blocks:[{type:'text',text:'second answer'}]});
  busy=false; pending[1].resolve({stopReason:'end_turn'}); await tick();
  const replay=await (await connect('all'))(replayEnding);
  const relevant=replay.filter(e=>['agent:query','agent:response-segment','agent:cancelled','agent:error','agent:processing-done'].includes(e.meta.name));
  assert.deepEqual(relevant.map(e=>[e.meta.name,e.payload.query??e.payload.text]),[
    ['agent:query','first message'],['agent:cancelled',undefined],['agent:query',next],['agent:response-segment','second answer'],['agent:processing-done',undefined],
  ]);
  assert.equal(s._cancelled,false);
});

test('a bridge that signals cancellation but never settles cannot lock out the next direct submit forever', async t => {
  const {s,id,post,clock,timers}=await queueReplayFixture(t);
  let busy=false, resolveNext;
  s.bridge.isProcessing=()=>busy;
  s.bridge.submit=()=>{busy=true;return new Promise(resolve=>{resolveNext=resolve;});};
  s.bridge.cancel=()=>{busy=false;s.bridge.emit('event',{name:'agent:cancelled',payload:{}});};
  const send=query=>post(`/${id}/submit`,{query});
  assert.equal((await send('never settles')).status,200);
  assert.equal((await post(`/${id}/cancel`,{})).status,200);
  assert.equal((await send('retry')).status,409);
  const watchdog=timers.get(s._idleTimer);
  assert.ok(watchdog,'the original deadline still bounds settlement');
  clock(s.lastActivity+watchdog.ms+1);watchdog.fn();await tick();
  assert.equal((await send('retry')).status,200);
  busy=false;resolveNext({stopReason:'end_turn'});await tick();
  assert.equal(s.replay.filter(f=>JSON.parse(f.split('\ndata: ')[1]).meta.name==='agent:cancelled').length,1);
});

test('bounded replay does not resurrect a consumed queued prompt when its durable row replaces the query frame', async t => {
  const {s,id,post,connect,frame,queue}=await queueReplayFixture(t);
  const query='isolated enqueued note', queueId='consumed', answer='isolated reply after dequeue';
  const [first,entryId]=await s.store.appendMessages([{role:'user',content:'first question'},{role:'user',content:query},{role:'assistant',content:answer}]);
  s.replay=[frame('agent:query',{query:'first question',entryId:first}),frame('agent:processing-start',{}),
    frame('agent:queued',{query,queueId,delivery:'queue'}),frame('agent:queue-updated',{query,queueId,delivery:'steer',revision:1}),
    frame('agent:query',{query,queueId,entryId,steering:true}),frame('agent:response-segment',{text:answer}),frame('agent:processing-done',{})];
  assert.deepEqual(await queue(),[]);
  const withdraw=await post(`/${id}/queue/withdraw`,{id:queueId,requestId:'fixture-consumed-withdraw'});
  assert.equal(withdraw.status,409);await withdraw.text();
  const full=await (await connect('all'))(replayEnding);
  assert.deepEqual(queuedControls(full).map(e=>e.meta.name),['agent:queued','agent:queue-updated']);
  assert(full.some(e=>e.meta.name==='agent:query'&&e.payload.queueId===queueId));
  const recent=await (await connect('recent'))(replayEnding);
  assert(!recent.some(e=>e.meta.name==='agent:query'&&e.payload.queueId===queueId),'durable overlap is projected only once');
  assert(recent.find(e=>e.meta.name==='hub:conversation-history').payload.context.some(row=>row.id===entryId&&row.text===query));
  assert.deepEqual(queuedControls(recent),[],'history cannot restore a queue card that is not in the server queue');
});

test('bounded replay snapshots live queue controls in order and emits later edits after replay', async t => {
  let release;
  const {h,s,id,post,connect,frame,queue}=await queueReplayFixture(t,(_req,res)=>{
    const write=res.write.bind(res);let blocked=true;
    res.write=(...args)=>{const ok=write(...args);return blocked?false:ok;};
    release=()=>{blocked=false;res.emit('drain');};
  });
  const prompt='same edited prompt', image={id:'fixture-ref',mimeType:'image/png'};
  const first={id:'live-first',query:prompt,images:[image],delivery:'steer',revision:2,queuedAt:1234};
  const second={id:'live-second',query:prompt,delivery:'queue',revision:1,queuedAt:5678};
  const long={id:'long',query:'😀'.repeat(32_000),delivery:'queue'};
  const withdrawn={id:'withdrawn',query:'not pending',delivery:'queue'};
  s.queuedItems=new Map([first,second,long,withdrawn].map(item=>[item.id,{...item}]));
  s.replay=[frame('agent:queued',{query:'outside the window',queueId:first.id}),
    ...Array.from({length:330},(_,i)=>frame('ui:info',{message:`note ${i}`})),
    frame('agent:queued',{query:'legacy no-ID frame'}),frame('agent:queued',{query:'before edits',queueId:second.id}),
    frame('agent:queued',{...withdrawn,queueId:withdrawn.id})];
  const drop=await post(`/${id}/queue/withdraw`,{id:withdrawn.id,requestId:'fixture-withdraw-pending'});
  assert.equal(drop.status,200);await drop.json();
  assert.deepEqual(await queue(),[first,second,long]);
  const until=await connect('recent');
  try{
    for(let n=0;!s.sseClients.size;n++){assert(n<100,'recent subscriber did not attach');await tick();}
    const changed=await post(`/${id}/queue/update`,{id:first.id,action:'edit',revision:2,query:'new live edit',requestId:'fixture-pending-queue-update'});
    assert.equal(changed.status,200);assert.equal((await changed.json()).revision,3);
  }finally{release();}
  const initial=await until(replayEnding);
  assert.deepEqual(queuedControls(initial).map(({meta,payload})=>[meta.name,payload]),
    [first,second,long].map(item=>['agent:queued',{...item,queueId:item.id}]),'snapshot must not inherit old evidence or observe later mutable queue state');
  assert.deepEqual(queuedControls(initial).slice(0,2).map(e=>e.meta.ts),[first.queuedAt,second.queuedAt],
    'reconnect keeps the original time for each queued item, even outside the history window');
  const live=await until(e=>e.meta.name==='agent:queue-updated');
  assert.equal(live.at(-1).payload.query,'new live edit');assert.equal(live.at(-1).payload.revision,3);
  const branch=[{role:'user',content:'rebuilt branch text'}], ids=await s.store.appendMessages(branch);
  await h.rebuildReplay(s,branch,ids);
  const rebuilt=await until(replayEnding);
  assert.equal(rebuilt[0].meta.name,'hub:branch-switched');
  assert.deepEqual(queuedControls(rebuilt).map(({payload})=>[payload.queueId,payload.query,payload.revision]),
    [[first.id,'new live edit',3],[second.id,prompt,1],[long.id,long.query,undefined]],'branch rebuild keeps the current queue even without old add/update frames');
});

test('archived HTTP history does not mistake missing committed replay for an empty archive', async t => {
  const e=env(), h=e.hub(), id='abcdef';
  const dir=path.join(e.dir,'hub-sessions');
  const replayPath=path.join(dir,`${id}.replay.jsonl`);
  const checkpointPath=path.join(dir,`${id}.replay-state.json`);
  const text='committed answer';
  const frame='data: '+JSON.stringify({meta:{name:'agent:response-segment'},payload:{text}})+'\n\n';
  const checkpoint=bytes=>JSON.stringify({leaf:null,bytes:Buffer.byteLength(bytes),sha256:createHash('sha256').update(bytes).digest('hex')});
  await h.saveArchivedSession(id,1);
  fs.writeFileSync(checkpointPath,checkpoint(frame));
  let bridgeStarts=0;
  const hub=h.startHub({host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:()=>{bridgeStarts++;return new Bridge();}});
  t.after(()=>hub.shutdown());
  await once(hub.server,'listening');
  const get=()=>fetch(`http://127.0.0.1:${hub.server.address().port}/api/sessions/archived/${id}/history`);
  const missing=await get();
  assert.equal(missing.status,500,'a checkpoint proving committed bytes is not an empty history');
  await missing.text();
  assert(!fs.existsSync(replayPath),'read-only view must not create or repair replay data');
  assert.equal(fs.readFileSync(checkpointPath,'utf8'),checkpoint(frame));
  const {SessionStore}=e.load('src/history/session-store.ts');
  const treePath=path.join(dir,`${id}.jsonl`);
  const tree=new SessionStore(treePath,{create:{sessionId:id,cwd:e.dir}});
  const saved=[{role:'user',content:'<query_context>Fixture working directory</query_context>\n\ntree question'},
    {role:'assistant',content:'tree answer'}];
  await tree.appendMessages(saved);
  const treeBytes=fs.readFileSync(treePath);
  assert.deepEqual(await (await get()).json(),{messages:[{role:'user',text:'tree question'},{role:'assistant',text:'tree answer'}]},
    'read-only tree fallback shows the original question without model context');
  assert(fs.readFileSync(treePath).equals(treeBytes));
  fs.writeFileSync(replayPath,frame);
  assert.deepEqual(await (await get()).json(),{ messages:[{role:'assistant',text}] },'reappearing committed data is retryable');
  fs.unlinkSync(replayPath);
  fs.unlinkSync(treePath);
  for (const empty of [checkpoint(''), JSON.stringify({leaf:null})]) {
    fs.writeFileSync(checkpointPath,empty);
    assert.deepEqual(await (await get()).json(),{messages:[]},'explicitly empty and legacy leaf-only checkpoints can still be empty');
  }
  assert.equal(bridgeStarts,0);
});

test('archive reopened after compaction still shows original turns omitted from live replay', async t => {
  const e=env();
  const h=e.load('src/hub.ts','export const archiveAudit={startHub,createSession,rebuildReplay,archiveSession};').archiveAudit;
  const {req,Res}=require('./harness.cjs');
  const sessions=new Map();
  const original=[{role:'user',content:'Earlier original question 🌱'},{role:'assistant',content:'Earlier original answer 🔎'},
    {role:'user',content:'Latest user question'},{role:'assistant',content:'Latest answer'}];
  const session=await h.createSession(sessions,{makeBridge:o=>new Bridge(o)},e.dir);
  session.bridge.messages=original;
  await session.capture.flush();
  await session.store.appendCompaction(session.store.getHistoryEntries()[2].id,1000);
  const view=session.store.buildBranchWithIds();
  session.bridge.messages=view.messages;
  session.capture.resetTo(view.entryIds);
  await h.rebuildReplay(session,view.messages,view.entryIds);
  assert(session.replay.some(frame=>frame.includes('hub:compaction-marker')),'fixture used live compaction projection');
  assert(!session.replay.some(frame=>frame.includes('"text":"Earlier original answer 🔎"')));
  const archived=new Res();
  await h.archiveSession(req({id:session.id}),archived,sessions);
  assert.equal(archived.statusCode,200);
  let bridgeStarts=0;
  const hub=h.startHub({host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:()=>{bridgeStarts++;return new Bridge();}});
  t.after(()=>hub.shutdown());
  await once(hub.server,'listening');
  const dir=path.join(e.dir,'hub-sessions');
  const files=['.jsonl','.replay.jsonl','.replay-state.json'].map(suffix=>path.join(dir,session.id+suffix));
  const before=files.map(file=>fs.readFileSync(file));
  const url=`http://127.0.0.1:${hub.server.address().port}/api/sessions/archived/${session.id}/history`;
  const responses=await Promise.all([fetch(url),fetch(url)]);
  for (const response of responses) {
    assert.equal(response.status,200);
    assert.deepEqual(await response.json(),{messages:original.map(({role,content:text})=>({role,text}))});
  }
  for (const [i,file] of files.entries()) assert(fs.readFileSync(file).equals(before[i]),'reading must not rewrite archive data');
  assert.equal(bridgeStarts,0,'reading must not restore the archived kernel');
});

test('desktop recent history bounds tool-heavy replay and pages original text through a compaction', async t => {
  const e=env();
  const h=e.load('src/hub.ts','export const desktopAudit={startHub,rebuildReplay,publishCompaction,sseFrame,routeEvent,owners:_replayOwners};').desktopAudit;
  const hub=h.startHub({host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:o=>new Bridge(o)});
  t.after(()=>hub.shutdown());
  if(!hub.server.listening)await once(hub.server,'listening');
  const base=`http://127.0.0.1:${hub.server.address().port}`;
  const {instanceId:id}=await (await fetch(base+'/sessions',{method:'POST',body:JSON.stringify({cwd:e.dir,kind:'agent'})})).json();
  const s=h.owners.get(id);
  const rows=Array.from({length:35},(_,i)=>({role:i%2?'assistant':'user',content:`visible-${i}`}));
  rows.push({role:'assistant',content:'high-content '+ '😃'.repeat(7000)});
  const ids=await s.store.appendMessages([...rows,...Array(23_542).fill({role:'tool',content:'tool journal entry'})]);
  const frame=(name,payload)=>h.sseFrame({source:id,name,ts:1},payload);
  const oldestReplay=frame('agent:query',{query:'visible-0'});
  h.routeEvent(s,{name:'permission:request',payload:{requestId:'approval-outside-window',action:'Review fixture'}});
  const pendingFrame=s.pendingPermissions.get('approval-outside-window').replayFrame;
  const tools=Array.from({length:23_542},(_,i)=>frame('agent:tool-started',{toolCallId:'tool-'+i,name:'fixture'}));
  s.replay=[oldestReplay,pendingFrame,...tools.slice(0,-400),
    frame('agent:query',{query:'visible-34',entryId:ids[34]}),...tools.slice(-400),
    frame('agent:response-segment',{text:rows.at(-1).content}),frame('agent:response-segment',{text:'unpersisted tail'})];
  const stream=await fetch(`${base}/events?subs=${id}:recent`, {headers:{accept:'text/event-stream'}});
  assert.equal(stream.status,200,stream.ok?'':await stream.text());
  assert.match(stream.headers.get('content-type'),/text\/event-stream/);
  const reader=stream.body.getReader();
  t.after(()=>reader.cancel());
  const decoder=new TextDecoder();let pending='',wireBytes=0;
  const until=async name=>{
    const out=[];
    for(;;){
      const end=pending.indexOf('\n\n');
      if(end<0){const {value,done}=await reader.read(); assert.equal(done,false,JSON.stringify(out.map(f=>f.meta.name))+pending.slice(0,300)); wireBytes+=value.byteLength;pending+=decoder.decode(value,{stream:true});continue;}
      const raw=pending.slice(0,end);pending=pending.slice(end+2);
      const line=raw.split('\n').find(l=>l.startsWith('data: '));
      if(line){const event=JSON.parse(line.slice(6));out.push(event);if(event.meta.name===name)return out;}
    }
  };
  const first=await until('hub:replay-done');
  const window=first.find(f=>f.meta.name==='hub:conversation-history').payload;
  assert(first.length<=330 && wireBytes<256*1024,`unexpected first paint: ${first.length} frames, ${wireBytes} bytes`);
  assert.equal(window.context.length,24,'tool volume must not decide visible message count');
  assert.equal(window.context[0].text,'visible-12');
  assert(window.context.some(m=>m.text==='visible-34'));
  assert(window.context.some(m=>m.text.startsWith('high-content')));
  assert.deepEqual(first.filter(f=>f.meta.name==='agent:response-segment').map(f=>f.payload.text), ['unpersisted tail']);
  assert(!first.some(f=>f.meta.name==='agent:query'),'the recovered owner is a proof, not another displayed message');
  assert(first.some(f=>f.meta.name==='agent:processing-done'),'the inactive replay suffix is not left running');
  assert.equal(first.find(f=>f.meta.name==='permission:request').payload.pending,true,'a live approval must not disappear behind history bounds');
  h.routeEvent(s,{name:'permission:resolved',payload:{requestId:'approval-outside-window',outcome:'denied'}});
  const get=(key,token)=>fetch(`${base}/${id}/conversation-history?${key}=${encodeURIComponent(token)}`);
  const savedTools=await (await get('detail',window.activity.cursor)).json();
  assert.equal(window.activity.count,23542);
  assert.equal(savedTools.records.length,12);
  assert(savedTools.records.every(record=>record.output.text==='tool journal entry'));
  assert(savedTools.more);
  const long=window.context.at(-1);
  let complete=long.text, token=long.more;
  while(token){const result=await (await get('detail',token)).json();complete+=result.text;token=result.more;}
  assert.equal(complete,rows.at(-1).content);
  const firstPage=await (await get('before',window.before)).json();
  assert.equal(firstPage.messages.length,12);
  assert.equal(firstPage.messages.at(-1).text,'visible-11');
  assert.equal((await get('before',window.before+'x')).status,409);
  const leaf=s.store.getActiveLeaf(), currentFrames=s.replay.slice();
  const cut=s.store.getTranscript().latest;
  await s.store.appendCompaction(cut,50_000);
  await h.publishCompaction(s,s.store.buildMessages());
  const notice=await until('hub:compaction-marker');
  assert(!notice.some(f=>f.meta.name==='hub:branch-switched'));
  assert.equal(s.replay[0],currentFrames[0]);
  assert.equal((await get('before',window.before)).status,200,'model compaction does not expire a display cursor');
  s.store.setActiveLeaf(leaf);
  const view=s.store.buildBranchWithIds();
  await h.rebuildReplay(s,view.messages,view.entryIds);
  const switched=await until('hub:replay-done');
  assert(switched.length<=326,'explicit branch replacement is bounded for desktop');
  assert.equal(switched[0].meta.name,'hub:branch-switched');
  assert.equal((await get('before',window.before)).status,409);
  assert.equal((await get('detail',long.more)).status,409);
  assert.equal((await get('detail',window.activity.cursor)).status,409,'tools use the same branch isolation as prose');
  await reader.cancel();
});

test('a restored compacted branch archives original turns without context-drop placeholder rows', async t => {
  const e=env();
  const h=e.load('src/hub.ts','export const branchArchive={startHub,createSession,forkEndpoint,getContext,dropContext,archiveSession};').branchArchive;
  const {req,Res}=require('./harness.cjs');
  const {emptyMemory}=e.load('src/history/context-memory.ts');
  const sessions=new Map();
  const s=await h.createSession(sessions,{makeBridge:o=>new Bridge(o)},e.dir);
  const row=(role,content)=>({role,content});
  const earlier=[row('user','Original earlier question 🌱'),row('assistant','Original earlier answer')];
  const dropped=[row('user','A question removed from the active branch'),row('assistant','A removed reply')];
  const kept=[row('user','Active latest question'),row('assistant','Active latest answer 🧰')];
  s.bridge.messages=[...earlier,...dropped,...kept];
  await s.capture.flush();
  const sourceLeaf=s.store.getActiveLeaf();
  const firstKeptId=s.store.getHistoryEntries()[2].id;
  const checkpoint=await s.store.appendCompaction(firstKeptId,2000,{version:1,sourceLeaf,mode:'fallback',memory:emptyMemory(),
    diagnostics:{target:1000,estimatedAfter:800,elapsedMs:0,inputTokens:0,omittedRecords:0}});
  const [alternate]=await s.store.appendMessages([row('user','Unselected branch')],s.store.getRootId());
  const fork=async id=>{
    const res=new Res();await h.forkEndpoint(req({entryId:id}),res,s);
    assert.equal(res.statusCode,200,res.body);assert.equal(res.json().leafId,id);
  };
  await fork(alternate);
  await fork(checkpoint);
  const context=new Res();await h.getContext(context,s);
  assert.equal(context.json().messages[0].meta.ashubCheckpoint,checkpoint);
  const droppedResponse=new Res();
  await h.dropContext(req({indices:[1,2],revision:context.json().revision}),droppedResponse,s);
  assert.equal(droppedResponse.statusCode,200,droppedResponse.body);
  assert(s.bridge.messages.some(m=>m.meta?.hubPlaceholder===true),'fixture preserves the internal context placeholder');
  const archived=new Res();await h.archiveSession(req({id:s.id}),archived,sessions);
  assert.equal(archived.statusCode,200,archived.body);

  let bridgeStarts=0;
  const hub=h.startHub({host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:o=>{bridgeStarts++;return new Bridge(o);}});
  t.after(()=>hub.shutdown());await once(hub.server,'listening');
  const base=`http://127.0.0.1:${hub.server.address().port}`;
  const getArchive=async()=>{
    const res=await fetch(`${base}/api/sessions/archived/${s.id}/history`);
    assert.equal(res.status,200);return res.json();
  };
  const expected={messages:[...earlier,...kept].map(({role,content:text})=>({role,text}))};
  assert.deepEqual(await getArchive(),expected);
  assert.equal(bridgeStarts,0);
  const post=async (endpoint,body)=>{
    const res=await fetch(`${base}${endpoint}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    assert.equal(res.status,200,await res.text());
  };
  await post('/api/sessions/unarchive',{id:s.id});
  const missing=await fetch(`${base}/api/sessions/archived/${s.id}/history`);
  assert.equal(missing.status,404);await missing.text();
  await post('/api/sessions/archive',{id:s.id});
  assert.deepEqual(await getArchive(),expected,'restore then rearchive keeps the same transcript');
});

test('cold tree recovery and branch switch replay keep model context out of chat text', {timeout:12000}, async t => {
  const e=env(),h=e.hub(),sessions=new Map();
  const opts={host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:o=>new Bridge(o)};
  const s=await h.createSession(sessions,opts,e.dir);
  const wrap=text=>`<query_context>Fixture workspace context</query_context>\n\n${text}`;
  const firstText='First visible question 🌱\nsecond line';
  const otherText='Other branch question 🧰';
  const firstContent=wrap(firstText);
  const otherContent=[{type:'text',text:wrap(otherText)},{type:'image_url',image_url:{url:'data:image/png;base64,AA=='}}];
  s.bridge.messages=[{role:'user',content:firstContent},{role:'assistant',content:'First reply'}];
  await s.capture.flush();
  const firstLeaf=s.store.getActiveLeaf();
  const [otherLeaf]=await s.store.appendMessages([{role:'user',content:otherContent}],s.store.getRootId());
  s.store.setActiveLeaf(firstLeaf);
  assert.equal((await h.shutdownHub(undefined,sessions)).length,0);
  const dir=path.join(e.dir,'hub-sessions');
  fs.rmSync(path.join(dir,`${s.id}.replay.jsonl`),{force:true});
  const tree=path.join(dir,`${s.id}.jsonl`),original=fs.readFileSync(tree);

  const hub=h.startHub(opts);
  t.after(()=>hub.shutdown());await once(hub.server,'listening');
  const base=`http://127.0.0.1:${hub.server.address().port}`;
  const getContext=async()=>{
    const response=await fetch(`${base}/${s.id}/context`);
    assert.equal(response.status,200);return response.json();
  };
  const queries=async()=>{
    const abort=new AbortController();
    const response=await fetch(`${base}/events?subs=${s.id}:all`,{signal:AbortSignal.any([abort.signal,AbortSignal.timeout(5000)])});
    const reader=response.body.getReader(),decoder=new TextDecoder();
    let pending='';const result=[];
    try {
      for (;;) {
        const {value,done}=await reader.read();assert(!done,'SSE ended before replay-done');
        pending+=decoder.decode(value,{stream:true});
        let index;
        while((index=pending.indexOf('\n\n'))>=0){
          const frame=pending.slice(0,index);pending=pending.slice(index+2);
          const line=frame.split('\n').find(line=>line.startsWith('data: '));if(!line)continue;
          const {meta,payload}=JSON.parse(line.slice(6));
          if(meta.name==='agent:query') {
            const {query,images,entryId}=payload;
            result.push({query,entryId,...(images?{images}:{})});
          }
          if(meta.name==='hub:replay-done') return result;
        }
      }
    } finally { abort.abort();await reader.cancel().catch(()=>{}); }
  };
  assert.equal((await getContext()).messages[0].content,firstContent);
  const cold=await queries();
  assert(fs.readFileSync(tree).equals(original),'read-only projection does not rewrite the original journal');
  const fork=await fetch(`${base}/${s.id}/fork`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({entryId:otherLeaf})});
  assert.equal(fork.status,200);assert.equal((await fork.json()).leafId,otherLeaf);
  assert.deepEqual((await getContext()).messages[0].content,otherContent);
  const switched=await queries();
  const journal=fs.readFileSync(tree,'utf8');
  assert.equal(journal,original.toString('utf8')+JSON.stringify({type:'leaf',leafId:otherLeaf})+'\n','fork persists only the leaf change');
  assert.deepEqual({cold,switched},{cold:[{query:firstText,entryId:s.store.getBranch(firstLeaf)[1].id}],
    switched:[{query:`${otherText} `,images:[{data:'AA==',mimeType:'image/png'}],entryId:otherLeaf}]}); // preserve existing multimodal text spacing
});

const deletionScenarios=[
  ['deleting a lazy session during replay startup ends only its single-session HTTP stream', 'lazy-one'],
  ['deleting an attached session detaches only that tab from desktop SSE', 'attached'],
  ['deleting both sessions before lazy attachment ends desktop SSE', 'lazy-both'],
];
for (const [name,scenario] of deletionScenarios) test(name, {timeout:12000}, async t => {
  const token='local-replay-fixture';
  const e=env();
  e.context.process.env.ASHUB_TOKEN=token;
  const h=e.hub(), sessions=new Map();
  const opts={host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:o=>new Bridge(o)};
  const doomedDir=path.join(e.dir,'doomed');
  fs.mkdirSync(doomedDir);
  const doomed=await h.createSession(sessions,opts,doomedDir);
  const survivor=await h.createSession(sessions,opts,e.dir);
  assert.equal((await h.shutdownHub(undefined,sessions)).length,0);

  let enteredReady, releaseReady;
  const readyEntered=new Promise(resolve=>{enteredReady=resolve;});
  const readyGate=new Promise(resolve=>{releaseReady=resolve;});
  let starts=0;
  const hub=h.startHub({...opts,makeBridge:o=>{
    starts++;
    const bridge=new Bridge(o);
    if(scenario==='lazy-both' || (scenario==='lazy-one' && o.cwd===doomedDir)) {
      bridge.ready=()=>{enteredReady();return readyGate;};
    }
    return bridge;
  }});
  const abort=new AbortController();
  t.after(()=>{abort.abort();releaseReady();return hub.shutdown();});
  await once(hub.server,'listening');
  assert.equal(starts,0,'restored sessions should be lazy');
  const base=`http://127.0.0.1:${hub.server.address().port}`;
  const headers={authorization:`Bearer ${token}`};
  const request=(url,init={})=>fetch(base+url,{signal:AbortSignal.any([abort.signal,AbortSignal.timeout(5000)]),headers,...init});
  async function* frames(response) {
    const decoder=new TextDecoder();
    let pending='';
    for await (const chunk of response.body) {
      pending+=decoder.decode(chunk,{stream:true});
      let index;
      while((index=pending.indexOf('\n\n'))>=0) {
        const line=pending.slice(0,index).split('\n').find(line=>line.startsWith('data: '));
        pending=pending.slice(index+2);
        if(line) yield JSON.parse(line.slice(6));
      }
    }
  }
  const subscribe=async subs=>{
    const response=await request(`/events?subs=${subs}`);
    assert.equal(response.status,200);
    assert.match(response.headers.get('content-type'),/^text\/event-stream/);
    return frames(response);
  };
  const until=async (stream,source,name)=>{
    for (;;) {
      const {value,done}=await stream.next();
      assert(!done,`SSE ended before ${source}:${name}`);
      if(value.meta.source===source && value.meta.name===name) return value;
    }
  };
  const eof=async stream=>{
    try {
      for await (const frame of stream) assert.notEqual(frame.meta.name,'hub:replay-done');
    } catch (error) {
      if(error.name!=='TimeoutError') throw error;
      assert.fail('SSE did not reach EOF after DELETE');
    }
  };
  const remove=async session=>{
    const deleted=await request(`/${session.id}`,{method:'DELETE'});
    assert.equal(deleted.status,200,await deleted.text());
  };
  const single=scenario==='lazy-one' ? await subscribe(`${doomed.id}:all`) : null;
  if(single) {
    await until(single,doomed.id,'hub:replay-starting');
    await readyEntered;
  }
  const multi=await subscribe(`${doomed.id}:all,${survivor.id}:all`);
  const pending=new Map([
    [doomed.id,scenario==='attached'?'hub:replay-done':'hub:replay-starting'],
    [survivor.id,scenario==='lazy-both'?'hub:replay-starting':'hub:replay-done'],
  ]);
  while(pending.size) {
    const {value,done}=await multi.next();
    assert(!done,'SSE ended before both tabs reached the expected startup state');
    if(pending.get(value.meta.source)===value.meta.name) pending.delete(value.meta.source);
  }

  // Leave lazy bridges gated: DELETE must cancel restore without attaching.
  await remove(doomed);
  if(single) await eof(single);
  if(scenario!=='lazy-both') {
    const title='Still subscribed';
    const updated=await request(`/${survivor.id}/title`,{method:'POST',body:JSON.stringify({title})});
    assert.equal(updated.status,200,await updated.text());
    assert.equal((await until(multi,survivor.id,'session:title')).payload.title,title);
  }
  await remove(survivor);
  await eof(multi);
});

test('real HTTP replay retains each historical frame and admits concurrent live events once', async t => {
  const f=await fixture(t),client=await f.connect('stream');await f.attached('stream');
  f.h.routeEvent(f.s,{name:'agent:tool-completed',payload:{toolCallId:'live-call',success:true,marker:'LIVE'}});
  await client.until(events=>events.some(event=>event.payload?.marker==='LIVE'));
  const history=client.events.filter(event=>typeof event.payload?.marker==='number').map(event=>event.payload.marker);
  assert.deepEqual(history,Array.from({length:1200},(_,i)=>i));
  assert.equal(client.events.filter(event=>event.payload?.marker==='LIVE').length,1);
  assert(client.events.findIndex(event=>event.meta.name==='hub:replay-done')<client.events.findIndex(event=>event.payload?.marker==='LIVE'));
});

test('desktop and mobile live streams and reconnect replay keep child cancellations distinct', async t => {
  const f=await fixture(t);
  const desktop=await f.connect('desktop'),mobile=await f.connect('mobile');
  await Promise.all([f.attached('desktop'),f.attached('mobile')]);
  const route=(name,payload)=>f.h.routeEvent(f.s,{name,payload});
  const task='Long task '.repeat(200);
  for(const subagentId of ['finished','limited','stopped']) route('subagent:started',{subagentId,task});
  route('subagent:done',{subagentId:'finished',task,degraded:null});
  route('subagent:done',{subagentId:'limited',task,degraded:'budget'});
  route('agent:cancelled',{});
  route('subagent:done',{subagentId:'stopped',task,cancelled:true,degraded:null});
  const childResults=events=>events.filter(event=>event.meta.name==='subagent:done').map(event=>event.payload);
  const check=async(client,preview)=>{
    await client.until(events=>childResults(events).length===3);
    const children=childResults(client.events);
    assert.deepEqual(children.map(({subagentId,cancelled,degraded})=>({subagentId,cancelled,degraded})),[
      {subagentId:'finished',cancelled:undefined,degraded:null},
      {subagentId:'limited',cancelled:undefined,degraded:'budget'},
      {subagentId:'stopped',cancelled:true,degraded:null},
    ]);
    assert(children.every(result=>result.detailsOmitted===preview));
    assert(children.every(result=>preview?result.task.length<task.length:result.task===task));
  };
  await Promise.all([check(desktop,undefined),check(mobile,undefined)]);
  desktop.close();mobile.close();
  const desktopReplay=await f.connect('desktop-reconnect'),mobileReplay=await f.connect('mobile-reconnect');
  await Promise.all([check(desktopReplay,undefined),check(mobileReplay,true)]);
});

test('branch replay retains child outcomes for the same history entry and tool call', async t => {
  const f=await fixture(t);
  const route=(name,payload)=>f.h.routeEvent(f.s,{name,payload});
  const outcomes=[{degraded:null},{degraded:'budget'},{cancelled:true,degraded:null},{cancelled:true,degraded:null}];
  const calls=outcomes.map((_,index)=>({id:`call-${index}`,function:{name:'review',arguments:'{"task":"review"}'}}));
  route('agent:query',{query:'review this branch',entryId:'user-entry'});
  for(const [index,outcome] of outcomes.entries()) {
    const toolCallId=calls[index].id,subagentId=`child-${index}`;
    route('agent:tool-started',{toolCallId,name:'review'});
    if(index===3) {
      route('agent:query',{query:'another turn while cancellation settles',entryId:'later-entry'});
      route('subagent:done',{toolCallId,...outcome});
    } else {
      route('subagent:started',{toolCallId,subagentId});
      route('subagent:done',{toolCallId,subagentId,...outcome});
    }
  }
  const messages=[{role:'user',content:'review this branch'},{role:'assistant',content:null,tool_calls:calls},
    ...calls.map(({id},index)=>({role:'tool',tool_call_id:id,content:index===0?'Error: a quoted log line':"Subagent 'review' launched. Results will appear in the next turn."}))];
  const readOutcomes=()=>Array.from(f.s.replay,line=>JSON.parse(line.split('\n').find(part=>part.startsWith('data: ')).slice(6)))
    .filter(event=>event.meta.name==='agent:tool-completed').map(({payload})=>({cancelled:payload.cancelled,degraded:payload.degraded,exitCode:payload.exitCode}));
  const expected=[{cancelled:undefined,degraded:null,exitCode:0},{cancelled:undefined,degraded:'budget',exitCode:0},
    {cancelled:true,degraded:null,exitCode:1},{cancelled:true,degraded:null,exitCode:1}];
  const ids=['user-entry','assistant-entry','tool-0','tool-1','tool-2','tool-3'];
  await f.h.rebuildReplay(f.s,messages,ids);
  assert.deepEqual(readOutcomes(),expected);
  await f.h.rebuildReplay(f.s,messages,ids);
  assert.deepEqual(readOutcomes(),expected);
  await f.h.rebuildReplay(f.s,messages,['other-user-entry',...ids.slice(1)]);
  assert.deepEqual(readOutcomes(),calls.map((_,index)=>({cancelled:undefined,degraded:undefined,exitCode:index===0?1:0})));
});

test('branch rebuild keeps late cancelled and partial children apart when model call IDs repeat across turns', async t => {
  const f=await fixture(t);
  const route=(name,payload)=>f.h.routeEvent(f.s,{name,payload});
  const toolCallId='reused-call';
  const launch=(entryId,subagentId)=>{
    route('agent:query',{query:entryId,entryId});
    route('agent:tool-started',{toolCallId,name:'review'});
    route('subagent:started',{toolCallId,subagentId});
    route('agent:tool-completed',{toolCallId,exitCode:0});
  };
  launch('first-entry','first-child');
  launch('second-entry','second-child');
  route('subagent:done',{toolCallId,subagentId:'second-child',degraded:'budget'});
  route('subagent:done',{toolCallId,subagentId:'first-child',cancelled:true,degraded:null});
  const entries=['first-entry','second-entry'];
  const messages=entries.flatMap(content=>[
    {role:'user',content},
    {role:'assistant',content:null,tool_calls:[{id:toolCallId,function:{name:'review',arguments:'{"task":"review"}'}}]},
    {role:'tool',tool_call_id:toolCallId,content:'Background child launched'},
  ]);
  const ids=entries.flatMap(entryId=>[entryId,entryId+'-assistant',entryId+'-tool']);
  const outcomes=()=>Array.from(f.s.replay,line=>JSON.parse(line.split('\n').find(part=>part.startsWith('data: ')).slice(6)))
    .filter(event=>event.meta.name==='agent:tool-completed').map(({payload})=>({cancelled:payload.cancelled,degraded:payload.degraded,exitCode:payload.exitCode}));
  const expected=[{cancelled:true,degraded:null,exitCode:1},{cancelled:undefined,degraded:'budget',exitCode:0}];
  await f.h.rebuildReplay(f.s,messages,ids);
  assert.deepEqual(outcomes(),expected);
  await f.h.rebuildReplay(f.s,messages,ids);
  assert.deepEqual(outcomes(),expected);
});

test('a branch rebuild retains an active child only with its retained launch and task', async t => {
  const f=await fixture(t);
  const route=(name,payload)=>f.h.routeEvent(f.s,{name,payload});
  const query='Run the review',task='Review these files',toolCallId='background-call',subagentId='running-child';
  route('agent:query',{query,entryId:'kept-entry'});
  route('agent:tool-started',{toolCallId,name:'research',rawInput:{task}});
  route('subagent:started',{toolCallId,subagentId,task,type:'research'});
  route('agent:tool-completed',{toolCallId,exitCode:0});
  route('agent:tool-started',{toolCallId:'edited-call',name:'research',rawInput:{task:'Discarded task'}});
  route('subagent:started',{toolCallId:'edited-call',subagentId:'discarded-child',task:'Discarded task',type:'research'});
  route('agent:tool-completed',{toolCallId:'edited-call',exitCode:0});
  const messages=[{role:'user',content:query},
    {role:'assistant',content:null,tool_calls:[
      {id:toolCallId,function:{name:'research',arguments:JSON.stringify({task})}},
      {id:'edited-call',function:{name:'research',arguments:JSON.stringify({task:'Edited task'})}},
    ]},
    {role:'tool',tool_call_id:toolCallId,content:'Background review launched'},
    {role:'tool',tool_call_id:'edited-call',content:'Other review launched'}];
  const ids=['kept-entry','assistant-entry','tool-entry','edited-entry'];
  const decode=()=>Array.from(f.s.replay,line=>JSON.parse(line.split('\n').find(part=>part.startsWith('data: ')).slice(6)));

  await f.h.rebuildReplay(f.s,messages,ids);
  const child=decode().filter(event=>event.meta.name==='subagent:started');
  assert.deepEqual(child.map(event=>event.payload),[{subagentId,toolCallId,task,type:'research'}]);
  const mobile=await f.connect('mobile-reconnect');await f.attached('mobile-reconnect');
  route('subagent:done',{subagentId,toolCallId,cancelled:true,degraded:null});
  await mobile.until(events=>events.some(event=>event.meta.name==='subagent:done'));
  const childIndex=mobile.events.findIndex(event=>event.meta.name==='subagent:started'&&event.payload?.subagentId===subagentId);
  const doneIndex=mobile.events.findIndex(event=>event.meta.name==='subagent:done'&&event.payload?.subagentId===subagentId);
  assert(childIndex>=0&&doneIndex>childIndex);
  assert.equal(mobile.events[doneIndex].payload.cancelled,true);
  await f.h.rebuildReplay(f.s,messages,ids);
  assert.equal(decode().find(event=>event.meta.name==='agent:tool-completed').payload.cancelled,true);
});

test('branch replacement during queued history follows its original snapshot without mixing branches', async t => {
  let release;
  const f=await fixture(t,(req,res)=>{
    const write=res.write.bind(res);let blocked=true;
    res.write=(...args)=>{const ok=write(...args);return blocked?false:ok;};
    release=()=>{blocked=false;res.emit('drain');};
  });
  const client=await f.connect('branch');await f.attached('branch');
  await f.h.rebuildReplay(f.s,[{role:'user',content:'new branch query'},{role:'assistant',content:'new branch answer'}]);
  release();
  await client.until(events=>events.filter(event=>event.meta.name==='hub:replay-done').length===2);
  const branch=client.events.findIndex(event=>event.meta.name==='hub:branch-switched');
  assert(branch>0);assert.equal(client.events.filter(event=>typeof event.payload?.marker==='number').length,1200);
  assert(client.events.slice(branch).every(event=>typeof event.payload?.marker!=='number'));
  assert(client.events.slice(branch).some(event=>event.payload?.query==='new branch query'));
  assert(client.events.slice(branch).some(event=>event.payload?.text==='new branch answer'));
});

test('archiving while an SSE replay is backpressured releases the writer without late frames', {timeout:10000}, async t => {
  const f=await fixture(t,(_req,res)=>{
    const write=res.write.bind(res);
    res.write=(...args)=>{write(...args);return false;};
  });
  const client=await f.connect('archive-mid-replay');await f.attached('archive-mid-replay');
  const response=f.responses.get('/archive-mid-replay');
  const writer=f.h.getSseWriter(response);
  assert(writer.pendingFrames>0);
  const flushed=writer.flush(), finished=once(response,'finish');
  f.h.routeEvent(f.s,{name:'agent:tool-completed',payload:{toolCallId:'before-close',marker:'BEFORE'}});
  const {req,Res}=require('./harness.cjs');
  const archive=new Res();await f.h.archiveSession(req({id:f.s.id}),archive,f.sessions);
  assert.equal(archive.statusCode,200,archive.body);
  await finished;
  assert.equal(await flushed,false,'closing must settle the queued replay barrier');
  assert.equal(writer.pendingFrames,0);
  assert(!f.sessions.has(f.s.id));
  assert.equal(f.s.sseClients.size,0);
  f.h.routeEvent(f.s,{name:'agent:tool-completed',payload:{toolCallId:'after-close',marker:'AFTER'}});
  response.emit('drain');await tick();
  assert(!client.events.some(event=>event.payload?.marker==='AFTER'));
  const persisted=fs.readFileSync(path.join(f.s.cwd,'hub-sessions',`${f.s.id}.replay.jsonl`),'utf8');
  assert(persisted.includes('"marker":"BEFORE"'),'accepted live frame still reaches the archive');
  assert(!persisted.includes('"marker":"AFTER"'));
});

test('a stalled HTTP consumer does not block a healthy client or lose its own queued live tail', async t => {
  let release;
  const f=await fixture(t,(req,res)=>{
    if(req.url!=='/slow')return;
    const write=res.write.bind(res);let blocked=true;
    res.write=(...args)=>{const ok=write(...args);return blocked?false:ok;};
    release=()=>{blocked=false;res.emit('drain');};
  });
  const slow=await f.connect('slow');await f.attached('slow');
  const fast=await f.connect('fast');await fast.until(events=>events.some(event=>event.meta.name==='hub:replay-done'));
  assert.equal(slow.events.length,0);
  f.h.routeEvent(f.s,{name:'agent:tool-completed',payload:{toolCallId:'shared-live',success:true,marker:'SHARED'}});
  await fast.until(events=>events.some(event=>event.payload?.marker==='SHARED'));
  assert.equal(slow.events.length,0);
  release();await slow.until(events=>events.some(event=>event.payload?.marker==='SHARED'));
  for(const client of [fast,slow]) {
    assert.equal(client.events.filter(event=>typeof event.payload?.marker==='number').length,1200);
    assert.equal(client.events.filter(event=>event.payload?.marker==='SHARED').length,1);
  }
});
