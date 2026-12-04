import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {once} from 'node:events';
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return{promise,resolve}};
async function until(fn){for(let i=0;i<500;i++){if(fn())return;await new Promise(r=>setTimeout(r,10))}throw Error('Fixture timed out')}

test('real bridge uses current provider, persists checkpoint, restores and cancels summary requests', {timeout:45000}, async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'ashub-compact-kernel-'));
  process.env.AGENT_SH_HOME=dir;process.env.HISTFILE=path.join(dir,'history');
  for(const k of Object.keys(process.env))if(/(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN)$/.test(k))delete process.env[k];
  const requests=[],events=[];let handle;
  const server=http.createServer(async(req,res)=>{try{let body='';for await(const p of req)body+=p;const data=JSON.parse(body);requests.push(data);await handle(data,res)}catch(e){res.destroy(e)}});
  const send=(res,delta,finish='stop',prompt=100)=>{res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({choices:[{index:0,delta,finish_reason:null}]})+'\n\ndata: '+JSON.stringify({choices:[{index:0,delta:{},finish_reason:finish}],usage:{prompt_tokens:prompt,completion_tokens:20,total_tokens:prompt+20}})+'\n\ndata: [DONE]\n\n')};
  const respond=(res,text,prompt)=>send(res,{content:text},'stop',prompt);
  const callTool=(res,id,name,args)=>send(res,{tool_calls:[{index:0,id,type:'function',function:{name,arguments:JSON.stringify(args)}}]},'tool_calls');
  let bridge;const originalFetch=globalThis.fetch;
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening');const origin=`http://127.0.0.1:${server.address().port}`;
    globalThis.fetch=(input,init)=>{const u=new URL(typeof input==='string'||input instanceof URL?input:input.url);if(u.origin!==origin)throw Error('Only local fixture traffic allowed');return originalFetch(input,init)};
    await fs.writeFile(path.join(dir,'settings.json'),JSON.stringify({startupBanner:false,disabledBuiltins:['rolling-history','codex-provider'],defaultProvider:'fixture',autoCompact:false,providers:{fixture:{apiKey:'fake',baseURL:origin+'/v1',defaultModel:'fixture-model',models:['fixture-model',...([8192,16384,32768].map(contextWindow=>({id:`short-${contextWindow}`,contextWindow,maxTokens:contextWindow===16384?3072:contextWindow/2})))],contextWindow:60000}}}));
    const {AshBridge}=await import('../dist/bridges/ash.js');
    const {SessionStore}=await import('../dist/history/session-store.js');
    const {createCapture}=await import('../dist/history/capture.js');
    const {createCompactionStrategy}=await import('../dist/history/compaction-strategy.js');
    const {createHistoryReader}=await import('../dist/history/history-reader.js');
    const file=path.join(dir,'tree.jsonl'),store=new SessionStore(file,{create:{sessionId:'fixture',cwd:dir}});
    const initial=Array.from({length:10},(_,i)=>[{role:'user',content:i===0?'背景。'.repeat(100)+'完成验证前不要停止，不能发布':'补充 '+i},{role:'assistant',content:'tool evidence '.repeat(2000)}]).flat();
    const legacy={role:'assistant',content:null,tool_calls:[{id:'legacy-cancelled',type:'function',function:{name:'fixture',arguments:'{}'}}]};
    initial.splice(2,0,legacy);
    let capture;let projections=0;
    const strategy=createCompactionStrategy(()=>store,()=>capture,undefined,async()=>projections++);
    bridge=new AshBridge({sessionId:'fixture',cwd:dir,provider:'fixture',model:'fixture-model',initialMessages:initial,compactionStrategy:strategy,historyAccess:createHistoryReader(()=>store)});
    bridge.onEvent(e=>events.push(e));await bridge.ready();capture=createCapture(bridge,()=>store);await capture.flush();
    handle=async(data,res)=>{
      if(!data.tools){const input=JSON.parse(data.messages[1].content),id=input.records.at(-1).id;
        respond(res,JSON.stringify({state:{goal:[],open:[{text:'验证尚未完成',sourceIds:[id]}],next:[],blockers:[]},history:[]}));
      }else respond(res,'Main response');
    };
    const compacted=await bridge.compact({kind:'two-tier-pin',target:8000});
    assert(compacted && compacted.after<compacted.before);assert.equal(requests.length,1);
    assert.equal(requests[0].model,'fixture-model');assert(!requests[0].tools);assert.equal(requests[0].stream,true);
    assert.equal(store.getEntry(store.getActiveLeaf()).checkpoint.mode,'semantic');assert.equal(projections,1);
    const snap=await bridge.snapshot();assert(snap.messages[0].content.includes('完成验证前不要停止，不能发布'));
    assert.deepEqual(new SessionStore(file).buildMessages(),snap.messages);
    assert.deepEqual(store.getHistoryEntries()[2].message,legacy,'legacy call remains in raw journal');
    assert(!events.some(e=>e.name==='agent:response-chunk'),'summary must not render as the assistant answer');
    await bridge.submit('继续');assert(requests.at(-1).tools.some(t=>t.function.name==='conversation_history'));
    assert(requests.at(-1).messages.some(m=>String(m.content).includes('验证尚未完成')));
    // New source history gives a second eligible compaction, then cancel it.
    const large=(await bridge.snapshot()).messages.concat(initial);
    await bridge.compact({kind:'replace',messages:large});await capture.flush();
    const gate=deferred();let closed=false;
    const {getSettings}=await import('agent-sh/settings');getSettings().autoCompact=true;
    handle=async(_data,res)=>{res.on('close',()=>closed=true);await gate.promise;if(!res.destroyed)respond(res,'{}')};
    const before=requests.length,pending=bridge.submit('再次继续');await until(()=>requests.length>before);
    const leaf=store.getActiveLeaf();
    bridge.cancel();assert.equal((await pending).stopReason,'cancelled');await until(()=>closed);gate.resolve();assert.equal(store.getActiveLeaf(),leaf);
    assert.equal(requests.length,before+1,'cancelled auto-compaction must not start the main model request');

    let fixtureNumber=0;
    const repeatTokens=(label,n)=>label.padEnd(n*4,'x');
    const shortHistory=(window,pieces)=>Array.from({length:pieces},(_,i)=>[
      {role:'user',content:i===0?'Fixture constraint: retain full original user text.':'Fixture follow-up '+i},
      {role:'assistant',content:repeatTokens('Fixture evidence '+i+' ',Math.floor(window*0.11))},
    ]).flat();
    const openShort=async(t,window,initial,overhead=true,history=false,options={})=>{
      const id=`short-budget-${++fixtureNumber}`,workspace=path.join(dir,id);
      await fs.mkdir(workspace);
      const file=path.join(workspace,'tree.jsonl');
      const tree=new SessionStore(file,{create:{sessionId:id,cwd:workspace}});
      let cap;
      const short=new AshBridge({sessionId:id,cwd:workspace,provider:'fixture',model:`short-${window}`,
        initialMessages:initial,compactionStrategy:createCompactionStrategy(()=>tree,()=>cap),
        ...(history ? { historyAccess:createHistoryReader(()=>tree) } : {}),...options});
      t.after(()=>short.close());await short.ready();cap=createCapture(short,()=>tree);await cap.flush();
      short.core.handlers.call('config:settings').setSessionOverlay({autoCompact:overhead});
      short.core.handlers.advise('system-prompt:build',()=>repeatTokens('Fixture system prompt ',overhead?window*0.08:60));
      short.core.handlers.advise('dynamic-context:build',()=>repeatTokens('Fixture dynamic context ',overhead?window*0.07:30));
      if(overhead)short.extCtx.agent.registerTool({name:'budget_fixture_tool',description:repeatTokens('Fixture schema overhead ',window*0.08),
        input_schema:{type:'object',properties:{}},execute:async()=>{throw Error('Fixture tool must not run')}});
      return {short,tree,file};
    };
    const summarize=(data,res)=>{
      const input=JSON.parse(data.messages[1].content),id=input.records.at(-1).id;
      respond(res,JSON.stringify({state:{goal:[],open:[],next:[],blockers:[]},history:[{text:'Fixture evidence retained',sourceIds:[id]}]}));
    };
    for(const window of [8192,16384,32768])await t.test(`${window}: assembled overhead crosses high water; below-water calls do not compact`,async st=>{
      getSettings().autoCompact=true;
      const output=window===16384?3072:window/4;
      handle=(data,res)=>data.tools?safeMain(data,res):summarize(data,res);
      const safeMain=(data,res)=>{assert.equal(data.model,`short-${window}`);respond(res,'Fixture reply');};
      const low=await openShort(st,window,shortHistory(window,1));
      assert.equal(low.short.core.handlers.call('agent:get-compaction-state').autoCompactThresholdTokens,Math.floor((window-output)*0.85));
      const lo=requests.length;await low.short.submit('Low-water fixture');
      assert.equal(requests.length-lo,1);
      assert.equal(requests[lo].max_tokens,output);
      assert(requests[lo].messages[0].content.includes('Fixture system prompt'));
      assert(requests[lo].messages.at(-1).content.includes('Fixture dynamic context'));
      assert(requests[lo].tools.some(tool=>tool.function.name==='budget_fixture_tool'));
      const source=shortHistory(window,window===16384?5:4);
      const high=await openShort(st,window,source);
      const {requestBudget}=await import('../dist/history/compaction-strategy.js');
      assert.equal(requestBudget({messages:source,contextWindow:window,maxTokens:output}).shouldCompact,false);
      const hi=requests.length;await high.short.submit('High-water fixture');
      assert.equal(requests.length-hi,2,'overhead must push this request over the trigger threshold');
      assert(!requests[hi].tools);
      assert.equal(requests[hi].max_tokens,output);
      assert.equal(requests[hi+1].max_tokens,output);
      assert.equal(high.tree.getBranch().filter(e=>e.type==='compaction').length,1);
      assert.deepEqual(high.tree.getHistoryEntries().slice(0,source.length).map(e=>e.message),source);
    });
    await t.test('provider-reported prompt usage informs the next request; explicit threshold remains in effect',async st=>{
      const {requestBudget}=await import('../dist/history/compaction-strategy.js');
      const run=await openShort(st,8192,shortHistory(8192,2),false);
      const settings=run.short.core.handlers.call('config:settings');
      settings.setSessionOverlay({autoCompact:false,autoCompactThreshold:0.9});
      assert.equal(run.short.core.handlers.call('agent:get-compaction-state').autoCompactThreshold,0.9);
      let first=true;
      handle=(data,res)=>{
        if(!data.tools)return summarize(data,res);
        const estimate=requestBudget({messages:data.messages,tools:data.tools,contextWindow:8192,maxTokens:data.max_tokens}).estimate;
        respond(res,'Fixture usage reply',first?Math.ceil(estimate*1.7):estimate);first=false;
      };
      const start=requests.length;await run.short.submit('Fixture calibration source');
      assert.equal(requests.length-start,1);
      settings.setSessionOverlay({autoCompact:true});
      const request=requests[start],base=requestBudget({messages:request.messages,tools:request.tools,contextWindow:8192,maxTokens:request.max_tokens,thresholdRatio:0.9});
      assert(base.threshold-base.estimate>100,'uncalibrated request should be below the configured high water');
      assert(base.estimate*1.7>base.threshold,'reported usage should cross the high water');
      await run.short.submit('Fixture calibration follow-up');
      assert.equal(requests.length-start,3);
      assert(!requests[start+1].tools);
      assert.equal(run.tree.getBranch().filter(e=>e.type==='compaction').length,1);
    });
    await t.test('managed Codex counts opaque reasoning separately without stripping wire or journal fields',async st=>{
      const {registerCodexEndpoint}=await import('../dist/providers/codex-retry.js');
      const {requestBudget}=await import('../dist/history/compaction-strategy.js');
      const item={type:'reasoning',summary:[{type:'summary_text',text:'visible reasoning evidence'}],encrypted_content:'AbC='.repeat(8500)};
      const initial=[{role:'user',content:'Original fixture prompt'},{role:'assistant',content:'Fixture answer',reasoning_details:[{type:'codex.reasoning',item}]}];
      const {short,tree}=await openShort(st,8192,initial,false);
      const budget=await short.core.handlers.call('conversation:request-budget',{messages:initial,contextWindow:8192,baseURL:origin+'/v1'});
      const unregister=registerCodexEndpoint(origin+'/v1');
      try {
        assert.equal(budget.shouldCompact,true,'ordinary transports do not assume Codex semantics');
        const coded=requestBudget({messages:initial,contextWindow:8192,codex:true});
        assert.equal(coded.opaqueReasoningBytes,Buffer.byteLength(item.encrypted_content));
        assert(coded.estimate>10 && !coded.shouldCompact);
        short.core.handlers.call('config:settings').setSessionOverlay({autoCompact:true});
        handle=(data,res)=>data.tools?respond(res,'Provider fixture reply'):summarize(data,res);
        const at=requests.length; await short.submit('Continue with reasoning');
        assert.equal(requests.length-at,1,'the opaque field alone must not trigger an extra model call');
        assert.deepEqual(requests[at].messages.find(m=>m.reasoning_details)?.reasoning_details[0].item,item);
        assert.deepEqual(tree.getHistoryEntries()[1].message.reasoning_details[0].item,item);
      } finally { unregister(); }
    });
    await t.test('stable, recallable tool previews reduce wire input only when the native reader is visible',async st=>{
      const log='START '+('old fixture output 🧪\n'.repeat(1666))+'TAIL';
      const call={id:'log',type:'function',function:{name:'read_file',arguments:'{}'}};
      const source=[{role:'user',content:'Read a synthetic file'}, {role:'assistant',content:null,tool_calls:[call]},
        {role:'tool',tool_call_id:call.id,content:log}];
      const {short,tree,file}=await openShort(st,8192,source,false,true), at=requests.length;
      const settings=short.core.handlers.call('config:settings');settings.setSessionOverlay({autoCompact:true});
      const read=createHistoryReader(()=>tree);
      const get=(data)=>data.messages.find(m=>m.tool_call_id===call.id).content;
      handle=(data,res)=>data.tools?respond(res,'Reply kept'):summarize(data,res);
      await short.submit('Read only the necessary evidence');
      await short.submit('Follow up');
      assert.equal(requests.length-at,2,'large log does not cross the window by itself');
      const preview=get(requests[at]);
      assert(preview.length<6200 && preview.includes('START') && preview.includes('TAIL'));
      assert.equal(get(requests[at+1]),preview,'preview stays byte-stable across requests');
      const ref=/"toolResult":"([a-f0-9]{64})"/.exec(preview)?.[1];assert(ref);
      const p=await short.core.handlers.call('tool:conversation_history',{toolResult:ref,limit:5000});
      assert.equal(JSON.parse(p.content).text,log.slice(0,5000));
      await short.compact({kind:'two-tier-pin',target:500});
      assert.equal(read({toolResult:ref,offset:log.length-4}).text,'TAIL');
      const reopened=new SessionStore(file);
      assert.equal(createHistoryReader(()=>reopened)({toolResult:ref,offset:log.length-4}).text,'TAIL');
      assert.equal(tree.getHistoryEntries().find(e=>e.message.role==='tool').message.content,log);
      assert(!JSON.stringify(tree.getHistoryEntries()).includes('[asHub: output preview'));
      const {short:hidden}=await openShort(st,32768,source,false,true);
      hidden.core.bus.onPipe('agent:tools:visible',p=>({...p,tools:p.tools.filter(t=>t.name!=='conversation_history')}));
      await hidden.submit('No recall available');
      assert.equal(get(requests.at(-1)),log,'cannot advertise an unavailable recall tool');
    });
    await t.test('a model can recall a large tool result before turn-end capture',async st=>{
      const {short,tree}=await openShort(st,32768,[],false,true);
      const fixture='fixture line with unique evidence\n'.repeat(800);
      await fs.writeFile(path.join(short.opts.cwd,'fixture.txt'),fixture);
      const at=requests.length;
      let observed, capturedBeforeRecall;
      handle=(data,res)=>{
        if(requests.length===at+1)return callTool(res,'file-call','read_file',{path:'fixture.txt'});
        if(requests.length===at+2){
          const preview=data.messages.find(m=>m.tool_call_id==='file-call')?.content;
          const ref=/"toolResult":"([a-f0-9]{64})"/.exec(preview ?? '')?.[1];
          capturedBeforeRecall=tree.getHistoryEntries().some(e=>e.message.role==='tool');
          return callTool(res,'page-call','conversation_history',{toolResult:ref,offset:8000,limit:200});
        }
        const output=data.messages.find(m=>m.tool_call_id==='page-call')?.content ?? '';
        const prefix='\n</dynamic_context>\n\n';
        observed=output.startsWith('<dynamic_context>\n') && output.includes(prefix) ? output.slice(output.indexOf(prefix)+prefix.length) : output;
        respond(res,'Evidence recovered');
      };
      await short.submit('Recover a synthetic file line');
      assert.equal(capturedBeforeRecall,false);
      assert.equal(requests.length-at,3);
      assert.match(observed,/^\{"text":/);
      const text=JSON.parse(observed).text;
      assert.match(text,/fixture line with unique evidence/);
      const raw=(await short.snapshot({skipTokens:true})).messages.find(m=>m.tool_call_id==='file-call').content;
      assert.equal(text,raw.slice(8000,8200));
      assert(!raw.includes('[asHub: output preview'));
    });
    await t.test('a successful independent group wakes the model once, after the last delivery',async st=>{
      const {CollaborationTasks}=await import('../dist/collaboration.js');
      const tasks=new CollaborationTasks(path.join(dir,'group-tasks'));
      const watched=Array.from({length:3},(_,i)=>{
        const task=tasks.create('coordinator','member-'+i,'Synthetic group '+i,'fixture');tasks.start(task.id);return task;
      });
      const admitted=deferred();let observed;
      const conversationAccess={async waitTasks(targets,ms,signal,input,mode){
        const wait=tasks.waitMany(targets,ms,signal,undefined,undefined,undefined,undefined,input,mode);
        admitted.resolve([ms,mode]);return wait;
      }};
      const {short}=await openShort(st,32768,[],false,false,{conversationAccess});
      const at=requests.length;
      handle=(data,res)=>{
        if(requests.length===at+1)return callTool(res,'group-call','conversation_wait',{targets:watched.map(t=>({id:t.id})),until:'all',waitMs:1200000});
        const output=data.messages.find(m=>m.tool_call_id==='group-call')?.content??'';
        const end='\n</dynamic_context>\n\n';
        observed=output.startsWith('<dynamic_context>\n')&&output.includes(end)?output.slice(output.indexOf(end)+end.length):output;
        respond(res,'Group evidence ready for independent verification');
      };
      const turn=short.submit('Wait for this synthetic group');
      try {
        assert.deepEqual(await Promise.race([admitted.promise,turn.then(()=>null)]),[1200000,'all']);
        for(const [i,t] of watched.entries()) {
          tasks.deliver(t.id,t.recipientId,{summary:'Fixture evidence',artifacts:[],unresolved:[]});tasks.finish(t.id,'completed');
          if(i<2) {await new Promise(r=>setTimeout(r,35));assert.equal(requests.length-at,1);}
        }
        assert.equal((await turn).stopReason,'end_turn');
        assert.equal(requests.length-at,2);
        const result=JSON.parse(observed ?? '{}');
        assert.equal(result.reason,'changed');
        assert.deepEqual(result.results.map(r=>r.id),watched.map(t=>t.id));
      } finally {short.cancel();await turn.catch(()=>{});}
    });
    await t.test('new steering releases the long model wait without ending the member task',async st=>{
      const {CollaborationTasks}=await import('../dist/collaboration.js');
      const tasks=new CollaborationTasks(path.join(dir,'steering-tasks'));
      const watched=tasks.create('coordinator','member','Watch this synthetic task','fixture');
      tasks.start(watched.id);
      const waiting=deferred();
      let result;
      const conversationAccess={async waitTasks(targets,ms,signal,input,mode){
        const p=tasks.waitMany(targets,ms,signal,undefined,undefined,undefined,undefined,input,mode);
        waiting.resolve(ms);
        return p;
      }};
      const {short}=await openShort(st,32768,[],false,false,{conversationAccess});
      const at=requests.length;
      handle=(data,res)=>{
        if(requests.length===at+1)return callTool(res,'wait-call','conversation_wait',{targets:[{id:watched.id}],until:'all'});
        const output=data.messages.find(m=>m.tool_call_id==='wait-call')?.content;
        result={wait:JSON.parse(output ?? '{}'),messages:data.messages};
        respond(res,'New direction received');
      };
      const turn=short.submit('Wait for a synthetic member');
      try {
        assert.equal(await Promise.race([waiting.promise,turn.then(()=>null)]),600000);
        assert.equal(requests.length-at,1);
        assert.equal(short.steer('New direction from the user', 'steering-fixture'),true);
        await until(()=>result);
        assert.equal((await turn).stopReason,'end_turn');
        assert.equal(result.wait.reason,'input');
        assert.deepEqual(result.wait.results,[]);
        assert(result.messages.some(m=>m.role==='user' && m.content.includes('New direction from the user')));
        assert.equal(tasks.get(watched.id).state,'running');
      } finally { short.cancel(); await turn.catch(()=>{}); }
    });
    await t.test('manual default reuses the short budget and keeps parallel tools and durable original text',async st=>{
      const source=shortHistory(8192,5),batch=[
        {role:'user',content:'Fixture newest full constraint.'},
        {role:'assistant',content:null,tool_calls:['a','b'].map(id=>({id,type:'function',function:{name:'fixture',arguments:'{}'}}))},
        {role:'tool',tool_call_id:'b',content:'fixture B'},{role:'tool',tool_call_id:'a',content:'fixture A'},
        {role:'assistant',content:'fixture settled'},
      ];
      const {short,tree}=await openShort(st,8192,source.concat(batch),false);
      handle=summarize;
      const before=requests.length,result=await short.compact({kind:'two-tier-pin',target:0});
      assert(result&&result.before>result.after);
      assert.equal(requests.length-before,1);
      assert.equal(requests[before].max_tokens,2048);
      const live=(await short.snapshot()).messages;
      const calls=live.find(m=>m.tool_calls?.some(call=>call.id==='a'));
      assert.deepEqual(calls.tool_calls.map(call=>call.id),['a','b']);
      assert.deepEqual(live.filter(m=>m.role==='tool').map(m=>m.tool_call_id).sort(),['a','b']);
      assert.deepEqual(tree.getHistoryEntries().map(e=>e.message),source.concat(batch));
      assert(live[0].content.includes(source[0].content));
      assert(live.some(m=>m.content===batch[0].content));
    });
    await t.test('overflow retries at most once with an actual reduction; protected input does not buy a retry',async st=>{
      getSettings().autoCompact=false;
      const refuse=res=>{res.writeHead(400,{'content-type':'application/json'});res.end(JSON.stringify({error:{code:'context_length_exceeded',message:'maximum context length exceeded',type:'invalid_request_error'}}));};
      for(const mode of ['recover','refuse-twice','retry-transient','protected']){
        let main=0;
        handle=(data,res)=>{
          if(!data.tools)return summarize(data,res);
          main++;
          if(mode==='recover'&&main===2)return respond(res,'Recovered reply');
          if(mode==='retry-transient'&&main===2){res.writeHead(500);return res.end('synthetic transient failure');}
          refuse(res);
        };
        const original=mode==='protected'?Array.from({length:5},(_,i)=>[
          {role:'user',content:repeatTokens(`Protected ${i}`,600)},{role:'assistant',content:'ok'},
        ]).flat():shortHistory(8192,5);
        const run=await openShort(st,8192,original,false), at=requests.length;
        if(mode==='recover')assert.equal((await run.short.submit('Overflow fixture')).stopReason,'end_turn');
        else await assert.rejects(run.short.submit('Overflow fixture'),mode==='retry-transient'?/500|synthetic transient failure/:/maximum context length exceeded/);
        const sent=requests.slice(at);
        assert.equal(main,mode==='protected'?1:2);
        assert.equal(sent.filter(r=>!r.tools).length,mode==='protected'?0:1);
        if(mode!=='protected')assert(JSON.stringify(sent[2].messages).length<JSON.stringify(sent[0].messages).length*0.95);
        assert.deepEqual(run.tree.getHistoryEntries().slice(0,original.length).map(e=>e.message),original);
      }
    });
  }finally{
    bridge?.close();globalThis.fetch=originalFetch;server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await fs.rm(dir,{recursive:true,force:true});
  }
});
