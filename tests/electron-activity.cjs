// Real renderers and CSS, synthetic messages only; no account or model access.
const {app,BrowserWindow}=require('electron');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
const root=process.env.ASHUB_TEST_ROOT||path.resolve(__dirname,'..');
const profile=fs.mkdtempSync(path.join(os.tmpdir(),'ashub-activity-ui-'));
app.setPath('userData',profile);let win,server;
const watchdog=setTimeout(()=>app.exit(2),30000);
const html=fs.readFileSync(path.join(root,'web/index.html'),'utf8');
const styles=[...html.matchAll(/<link\b[^>]*href="([^\"]+\.css)"[^>]*>/g)].map(m=>`<link rel="stylesheet" href="${m[1]}">`).join('');
const fixture=`<!doctype html><meta charset="utf-8">${styles}
<style>body{display:block;overflow:auto;padding:36px 24px}.live-wrap{max-width:900px;margin:auto;height:auto}.session-stream{padding:0;height:auto;overflow:visible}.sample-reply{font-size:16px;line-height:1.8;margin-bottom:22px}*{animation:none!important;transition:none!important}</style>
<script src="/vendor/marked.min.js"></script><script src="/vendor/dompurify.min.js"></script><script src="/js/markdown-compat.js"></script>
<div class="live-wrap"><div class="session-stream"></div></div>
<script type="module">
import * as activity from '/js/stream/activity.js';
import * as thinking from '/js/stream/thinking.js';
import * as groups from '/js/stream/tool-group.js';
import * as replyApi from '/js/stream/reply.js';
import {buildToolRow,renderDiffBlock,renderSubagentCancellation} from '/js/stream/renderers.js';
import {lang} from '/js/i18n.js';
window.fixture={activity,thinking,groups,replyApi,buildToolRow,renderDiffBlock,renderSubagentCancellation,lang};
</script>`;
app.whenReady().then(async()=>{
 server=http.createServer((req,res)=>{
  if(req.url==='/fixture'){res.setHeader('Content-Type','text/html');res.end(fixture);return;}
  const file=path.join(root,'web',new URL(req.url,'http://localhost').pathname);
  if(!file.startsWith(path.join(root,'web')+path.sep)){res.writeHead(404);res.end();return;}
  fs.readFile(file,(err,data)=>{if(err){res.writeHead(404);res.end();return;}res.setHeader('Content-Type',file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'application/octet-stream');res.end(data);});
 });await new Promise(r=>server.listen(0,'127.0.0.1',r));
 win=new BrowserWindow({width:1040,height:760,show:false,webPreferences:{nodeIntegration:false,contextIsolation:true}});
 await win.loadURL(`http://127.0.0.1:${server.address().port}/fixture`);
 const run=s=>win.webContents.executeJavaScript(s);
 for(let i=0;i<50&&!await run('!!window.fixture');i++)await new Promise(r=>setTimeout(r,50));
 for(const replaying of [false,true]) {
  const order=await run(`(()=>{
   const {activity,thinking,groups,replyApi}=fixture;
   const stream=document.querySelector('.session-stream');stream.replaceChildren();
   const session={id:'fixture',streamEl:stream,state:{replaying:${replaying},currentTurn:1},thinking:{},toolGroup:{},reply:{text:''},scroll:{stickToBottom:true}};
   activity.resetActivity(session);
   replyApi.appendReplyChunk(session,'**Opening');const original=session.reply.current;
   thinking.appendThinkingChunk(session,'**First summary**\\n\\n**Second summary**');thinking.finalizeThinking(session);
   replyApi.appendReplyChunk(session,' complete**');
   replyApi.fillFinalReply(session,'**Opening complete** Final tail.');replyApi.closeReply(session);
   const first=stream.querySelector('.execution-activity');
   const tool=document.createElement('div');tool.className='tool-row';tool.dataset.toolName='read_file';groups.appendToGroup(session,tool);groups.bumpToolCount(session);
   replyApi.appendReplyChunk(session,'After tool.');replyApi.closeReply(session);activity.activityEvent(session,'agent:processing-done');
   const replies=[...stream.querySelectorAll('.agent-reply')];
   return {order:[...stream.children].map(n=>n.className),sameNode:replies[0]===original,
    firstText:replies[0].querySelector('p').textContent,secondText:replies[1].querySelector('p').textContent,
    paragraphs:first.querySelectorAll('.thinking-block-inner p').length,
    summaries:[...first.querySelectorAll('.thinking-block-inner strong')].map(n=>n.textContent),
    toolsBeforeReply:first.querySelectorAll('.tool-row').length,copyButtons:replies[0].querySelectorAll('.reply-copy-btn').length};
  })()`);
  assert.deepEqual(order.order,['execution-activity','agent-reply','execution-activity','agent-reply']);
  assert(order.sameNode&&order.paragraphs===2&&order.toolsBeforeReply===0&&order.copyButtons===1);
  assert.deepEqual(order.summaries,['First summary','Second summary']);
  assert.equal(order.firstText,'Opening complete Final tail.');assert.equal(order.secondText,'After tool.');
 }
 console.log('PASS interleaved thinking order, intact reply/final reconciliation, separated summaries and tool boundaries');
 const review = await run(`(()=>{
  const {activity,thinking,lang}=fixture;
  const stream=document.querySelector('.session-stream');stream.replaceChildren();
  const session={streamEl:stream,state:{replaying:true},thinking:{},toolGroup:{},scroll:{stickToBottom:true}};
  activity.resetActivity(session);
  thinking.appendThinkingChunk(session,'**Keep this summary**');thinking.finalizeThinking(session);
  const block=stream.querySelector('.thinking-block'),head=block.querySelector('.thinking-block-head');
  head.click();lang.value='zh';document.dispatchEvent(new Event('langchange'));head.click();
  const probe=document.createElement('div');
  AsHubConversationPresentation.renderThinkingContent(probe,
    '[reference](https://example.test/evidence) ![chart](https://example.test/chart.png) <record>KEEP_LITERAL</record>');
  const table=document.createElement('div');
  AsHubConversationPresentation.renderThinkingContent(table,'| A | B |\\n| - | - |\\n| 10 | 20 |');
  const checklist=document.createElement('div');
  AsHubConversationPresentation.renderThinkingContent(checklist,'- [x] **Verified**\\n- [ ] Pending');
  const fallback=document.createElement('div'), originalParser=globalThis.marked;
  try {
    globalThis.marked={...originalParser,parse:()=>{throw Error('formatting unavailable')}};
    AsHubConversationPresentation.renderThinkingContent(fallback,'**Keep raw content**');
  } finally { globalThis.marked=originalParser; }
  return {tasks:[...checklist.querySelectorAll('li')].map(n=>n.textContent.trim()).join('|')==='☑ Verified|☐ Pending'&&!checklist.querySelector('input'),
    fallback:fallback.textContent==='**Keep raw content**'&&!fallback.classList.contains('thinking-formatted'),
    isolated:marked.parse('[normal reply](https://example.test)').includes('<a '),
    preview:!!block.querySelector('.thinking-preview')?.textContent.includes('Keep this summary'),
    source:probe.textContent.includes('https://example.test/evidence')&&probe.textContent.includes('chart.png')&&probe.textContent.includes('<record>KEEP_LITERAL</record>'),
    columns:table.querySelectorAll('td').length===2,
    inert:!probe.querySelector('a,img,record,script')};
 })()`);
 console.log('Review checks',review);
 assert.deepEqual(review,{tasks:true,fallback:true,isolated:true,preview:true,source:true,columns:true,inert:true});
 for(const theme of ['light','dark'])for(const width of [390,1040]){
  win.setContentSize(width,760);
  const result=await run(`(()=>{
   document.documentElement.dataset.theme='${theme}';
   const {activity,thinking,groups,buildToolRow,lang}=fixture;lang.value='zh';
   const stream=document.querySelector('.session-stream');stream.replaceChildren();
   const session={streamEl:stream,state:{replaying:true},thinking:{},toolGroup:{},scroll:{stickToBottom:true}};
   activity.resetActivity(session);window.timestampSession=session;
   const reply=document.createElement('div');reply.className='sample-reply';reply.textContent='已完成 40 / 73 张图的核对 正在等待项目成员返回下一批结果';stream.append(reply);
   thinking.appendThinkingChunk(session,'**核对统计口径**\\n\\n确认交易日与原始记录一致 再继续下一批计算');thinking.finalizeThinking(session);
   const thought=stream.querySelector('.thinking-block');
   for(let i=0;i<3;i++){
    const row=buildToolRow({toolCallId:'wait-'+i,name:'conversation_wait',title:'conversation_wait',kind:'execute',rawInput:{targets:[{id:'review-methods'}]}});
    groups.appendToGroup(session,row);groups.bumpToolCount(session);
    if(i<2){row.classList.add('ok');const mark=document.createElement('span');mark.className='tool-mark';mark.textContent='✓';row.append(mark);groups.refreshToolSummaries(row);}
   }
   const box=stream.querySelector('.execution-activity');box.querySelector('.execution-activity-head').click();
   thought.querySelector('.thinking-block-head').click();
   const report={names:[...stream.querySelectorAll('.tool-name')].map(n=>n.textContent.trim()),
    preview:thought.querySelector('.thinking-preview').textContent,formatted:!!thought.querySelector('.thinking-block-inner strong'),
    label:box.querySelector('.execution-activity-label').textContent,count:box.querySelector('.execution-activity-count').textContent,
    overflow:document.documentElement.scrollWidth>innerWidth};
   const probe=document.createElement('div');AsHubConversationPresentation.renderThinkingContent(probe,'**安全文本** <img src="https://example.test/tracker" onerror="alert(1)"><script>alert(1)<\\/script><a href="javascript:alert(1)">link</a>');
   report.safe=!probe.querySelector('img,script,a,input,style')&&!!probe.querySelector('strong');
   return report;
  })()`);
  const tableLayout=await run(`(()=>{
   const target=document.createElement('div');target.className='thinking-block-inner';
   document.querySelector('.execution-activity-body').append(target);
   AsHubConversationPresentation.renderThinkingContent(target,'| Column | Value |\\n| --- | --- |\\n| key | '+ 'long-value'.repeat(25) +' |');
   const cells=target.querySelectorAll('td').length, fits=document.documentElement.scrollWidth<=innerWidth;
   target.remove();return {cells,fits};
  })()`);
  assert.equal(tableLayout.cells,2);assert(tableLayout.fits);
  assert(result.names.every(n=>n==='等待协作结果'),JSON.stringify(result));assert(result.formatted&&result.safe);assert(!result.preview.includes('**'));assert.equal(result.label,'正在等待协作结果');assert.equal(result.count,'3 次调用');assert(!result.overflow);
  await fs.promises.writeFile(`/tmp/ashub-activity-${theme}-${width}.png`,(await win.webContents.capturePage()).toPNG());
  const interaction=await run(`(()=>{
   const {lang}=fixture;
   const group=document.querySelector('.tool-group'),head=group.querySelector('.tool-group-head');
   lang.value='en';document.dispatchEvent(new Event('langchange'));
   const names=[...group.querySelectorAll('.tool-label')].map(n=>n.textContent);
   const thought=document.querySelector('.thinking-block');thought.querySelector('.thinking-block-head').click();
   return {inline:head.hidden&&!group.classList.contains('collapsed'),names,
    thoughtLabel:thought.querySelector('.thinking-label').textContent,
    overflow:document.documentElement.scrollWidth>innerWidth};
  })()`);
  assert(interaction.inline&&!interaction.overflow);
  assert(interaction.names.every(n=>n==='Wait for collaborators'));
  assert(!interaction.thoughtLabel.includes('Thinking'));
  const timestamp=await run(`(()=>{
   const {activity}=fixture,session=window.timestampSession;
   activity.beginActivityFrame(session,{ts:Date.UTC(2026,9,30,8,12,34)});
   activity.activityEvent(session,'agent:processing-done');
   const head=session.streamEl.querySelector('.execution-activity-head');head.click();
   const time=head.querySelector('time'),rect=time.getBoundingClientRect();
   return {iso:time.dateTime,visible:!time.hidden,inside:rect.left>=0&&rect.right<=innerWidth,
    overflow:document.documentElement.scrollWidth>innerWidth};
  })()`);
  assert.deepEqual(timestamp,{iso:'2026-10-30T08:12:34.000Z',visible:true,inside:true,overflow:false});
  await fs.promises.writeFile(`/tmp/ashub-activity-time-${theme}-${width}.png`,(await win.webContents.capturePage()).toPNG());
  const cancellation=await run(`(()=>{
   const {renderSubagentCancellation,lang}=fixture;
   const stream=document.querySelector('.session-stream');stream.replaceChildren();
   const translations=[];
   for(const language of ['zh','en']){
    lang.value=language;
    const block=document.createElement('div');block.className='subagent-block subagent-failed';
    block.innerHTML='<div class="subagent-head subagent-done"><span class="subagent-type-badge">review</span><span class="subagent-icon">✗</span><span class="subagent-label">Review the background task</span></div>';
    stream.appendChild(block);
    const head=block.firstElementChild;
    renderSubagentCancellation(block,head);
    const badge=head.querySelector('.subagent-cancelled-badge'),rect=badge.getBoundingClientRect();
    translations.push({text:badge.textContent,fits:rect.width>0&&rect.left>=0&&rect.right<=innerWidth,
     failure:block.classList.contains('subagent-failed'),icon:head.querySelector('.subagent-icon').textContent});
   }
   return translations;
  })()`);
  assert.deepEqual(cancellation,[{text:'已取消',fits:true,failure:false,icon:'■'},{text:'Cancelled',fits:true,failure:false,icon:'■'}]);
  const timeline=await run(`(()=>{
   const {activity,groups,buildToolRow,renderDiffBlock,replyApi,lang}=fixture;lang.value='zh';
   const stream=document.querySelector('.session-stream');stream.replaceChildren();
   const session={id:'fixture',streamEl:stream,state:{replaying:true,currentTurn:3},thinking:{},toolGroup:{},reply:{text:''},scroll:{stickToBottom:true}};
   activity.resetActivity(session);
   let i=0;
   const batch=(n,second)=>{
    activity.activityEvent(session,'agent:processing-start');
    for(let j=0;j<n;j++){
     const id=++i,name=second&&j===n-1?'edit_file':j%3?'read_file':'grep';
     const file='src/services/conversation-presentation-'+id+'.ts';
     const row=buildToolRow({toolCallId:String(id),name,title:name,kind:name==='grep'?'search':name==='edit_file'?'write':'read',rawInput:{path:file}});
     const failed=second&&j===n-2;
     row.classList.add(failed?'err':'ok');
     const mark=document.createElement('span');mark.className='tool-mark';mark.textContent=failed?'✗':'✓';row.append(mark);
     groups.appendToGroup(session,row);groups.bumpToolCount(session);
     if(name==='edit_file')row.parentNode.append(renderDiffBlock({added:1,removed:1,hunks:[{lines:[
      {type:'removed',oldNo:42,text:'renderPhase();'},{type:'added',newNo:42,text:'renderWorkLog();'}]}]},file));
    }
    groups.closeToolGroup(session);
    activity.beginActivityFrame(session,{ts:Date.UTC(2026,9,30,12,21,second?58:55)});
    activity.activityEvent(session,'agent:processing-done');
   };
   batch(31,false);batch(17,true);
   replyApi.appendReplyChunk(session,'已核对渲染逻辑，并修复了回复内重复的执行摘要。');replyApi.closeReply(session);
   const box=stream.querySelector('.execution-activity'),head=box.querySelector('.execution-activity-head');
   const show=box.querySelector('.execution-activity-more');const visible=()=>[...box.querySelectorAll('.activity-call')].filter(e=>!e.hidden);
   const collapsed=box.querySelector('.execution-activity-body').hidden;
   head.focus();head.click();
   const preview=visible(),more=show.textContent;
   show.click();const all=visible().length;show.click();
   const overflow=document.documentElement.scrollWidth>innerWidth;
   return {boxes:stream.querySelectorAll('.execution-activity').length,collapsed,count:head.querySelector('.execution-activity-count').textContent,
    label:head.querySelector('.execution-activity-label').textContent,files:head.querySelector('.execution-activity-changes').textContent,
    preview:preview.length,priority:preview.some(e=>e.querySelector('.diff-path'))&&preview.some(e=>e.querySelector('.tool-row.err')),
    all,more,overflow,nested:[...box.querySelectorAll('.tool-group-head')].some(e=>!e.hidden)};
  })()`);
  assert.deepEqual(timeline,{boxes:1,collapsed:true,count:'48 次调用',label:'处理记录',files:'已更新 1 个文件',preview:5,priority:true,
   all:48,more:'查看其余 43 次调用',overflow:false,nested:false});
  await fs.promises.writeFile(path.join(process.env.ASHUB_ACTIVITY_OUTPUT||os.tmpdir(),`ashub-work-log-${theme}-${width}.png`),(await win.webContents.capturePage()).toPNG());
  console.log('PASS activity detail layout and 31 + 17 call log',theme,width,result);
 }
 const replay = await run(`(async()=>{
  const {activity,groups,buildToolRow}=fixture;
  const shell=document.createElement('div');shell.hidden=true;
  const index=new DOMParser().parseFromString(await (await fetch('/index.html')).text(),'text/html');
  shell.append(...[...index.body.children].filter(n=>n.tagName!=='SCRIPT'));document.body.append(shell);
  await import('/js/session-view.js');
  const { _insertReplayFragmentChunked: mount }=customElements.get('session-view').prototype;
  const stream=document.querySelector('.session-stream');
  const originalIdle=window.requestIdleCallback;
  try {
   const trial = (boundary) => {
    stream.replaceChildren();
    const frag=document.createDocumentFragment(), next=[], s={id:'fixture',_replayInsertToken:0,_replayFrag:frag,
      state:{replaying:true,currentTurn:12},streamEl:stream,toolGroup:{},scroll:{stickToBottom:true},_finishReplayInsert(){}};
    window.requestIdleCallback=fn=>next.push(fn);
    activity.resetActivity(s);
    for(let i=0;i<19;i++) frag.append(document.createElement('p'));
    const batch=(first,n)=>{
      activity.activityEvent(s,'agent:processing-start');
      for(let j=0;j<n;j++){
        const row=buildToolRow({toolCallId:String(first+j),name:'read_file',kind:'read'});
        row.classList.add('ok');row.dataset.fixtureId=String(first+j);groups.appendToGroup(s,row);
      }
      groups.closeToolGroup(s);
      activity.beginActivityFrame(s,{ts:Date.UTC(2026,0,1,15,31,first===1?41:45)});
      activity.activityEvent(s,'agent:processing-done');
    };
    batch(1,22);
    const pending=document.createElement('div');pending.className='agent-box pending';frag.append(pending);
    mount.call(s,frag);
    if(boundary==='reply') {
      const reply=document.createElement('p');reply.className='agent-reply';reply.textContent='Visible boundary';frag.prepend(reply);
    }
    if(boundary==='turn') s.state.currentTurn++;
    batch(23,21);
    const split=stream.querySelectorAll('.execution-activity').length===1&&frag.querySelectorAll('.execution-activity').length===1;
    const open=stream.querySelector('.execution-activity-head');open.click();
    while(next.length) next.shift()();
    const boxes=[...stream.querySelectorAll('.execution-activity')];
    return {split,counts:boxes.map(b=>b.querySelectorAll('.tool-row').length),headerRetained:open===boxes[0].querySelector('button'),
      expanded:!boxes[0].querySelector('.execution-activity-body').hidden,latest:boxes.at(-1).querySelector('time').dateTime,
      ordered:[...stream.querySelectorAll('.tool-row')].every((row,i)=>row.dataset.fixtureId===String(i+1)),pendingLast:stream.lastElementChild===pending};
   };
   const records=[trial('none'),trial('reply'),trial('turn')];
   stream.replaceChildren();
   const frag=document.createDocumentFragment(), next=[];
   const s={id:'fixture',_replayInsertToken:0,_replayFrag:frag,state:{replaying:true,currentTurn:0},streamEl:stream,
     reply:{text:''},thinking:{},toolGroup:{},scroll:{stickToBottom:true},_finishReplayInsert(){}};
   window.requestIdleCallback=fn=>next.push(fn);
   activity.resetActivity(s);
   for(let i=0;i<18;i++) frag.append(document.createElement('p'));
   const queued=id=>{
    const sep=document.createElement('div');sep.className='turn-sep';
    const box=document.createElement('div');box.className='agent-box pending';box.dataset.queueId=id;
    box.innerHTML='<span class="q-text">queued</span>';frag.append(sep,box);return box;
   };
   const first=queued('first'),second=queued('second');
   mount.call(s,frag);
   const {handlers}=await import('/js/sse.js');
   handlers['agent:query'].call(s,{query:'first consumed',queueId:'first'},{ts:Date.UTC(2026,0,1)});
   while(next.length) next.shift()();
   const boxes=[...stream.querySelectorAll('.agent-box')];
   return {records,queue:{count:boxes.length,original:boxes[0]===first&&boxes[1]===second,
    pending:boxes.filter(b=>b.classList.contains('pending')).map(b=>b.dataset.queueId),separators:stream.querySelectorAll('.turn-sep').length}};
  } finally {window.requestIdleCallback=originalIdle;shell.remove();}
 })()`);
 const expectedReplay={split:true,headerRetained:true,expanded:true,latest:'2026-01-01T15:31:45.000Z',ordered:true,pendingLast:true};
 assert.deepEqual(replay.records,[{...expectedReplay,counts:[43]},{...expectedReplay,counts:[22,21]},{...expectedReplay,counts:[22,21]}]);
 assert.deepEqual(replay.queue,{count:2,original:true,pending:['second'],separators:2});
 console.log('PASS replay mount seam: 22 + 21 merges when eligible without crossing replies or user turns');
}).then(()=>finish(0),e=>{console.error(e);finish(1)});
function finish(code){clearTimeout(watchdog);win?.destroy();server?.close();try{fs.rmSync(profile,{recursive:true,force:true})}catch{}app.exit(code);}
