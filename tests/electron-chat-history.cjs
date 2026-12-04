const {app,BrowserWindow}=require('electron');
const assert=require('node:assert/strict'), {once}=require('node:events');
const {env,Bridge,root,path}=require('./harness.cjs');
const e=env();process.env.AGENT_SH_HOME=e.dir;app.setPath('userData',path.join(e.dir,'browser'));
app.on('window-all-closed',()=>{});
let win,hub;const timer=setTimeout(()=>{console.error('Transcript UI timeout');app.exit(1);},30000);
app.whenReady().then(async()=>{try{
 const h=e.load('src/hub.ts','export const verify={startHub,owners:_replayOwners,rebuildReplay,publishCompaction,sseFrame};').verify;
 hub=h.startHub({host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:o=>new Bridge(o)});
 if(!hub.server.listening)await once(hub.server,'listening');const base='http://127.0.0.1:'+hub.server.address().port;
 const {instanceId:id}=await (await fetch(base+'/sessions',{method:'POST',body:JSON.stringify({cwd:e.dir,kind:'agent'})})).json();
 const s=h.owners.get(id);
 const data=Array.from({length:52},(_,i)=>({role:i%2?'assistant':'user',content:`正文 ${i}\n\n`+'原文段落\n\n'.repeat(8)}));
 const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/hZkAAAAASUVORK5CYII=';
 data[48].content=[{type:'image_url',image_url:{url:'data:image/png;base64,'+png}}];
 data[44].content=data[46].content='这两条独立提问内容相同';
 const preview='正文 51\n\n'+('这是一段长度超过预览下限的完整正文。'.repeat(65))+'\n\n';
 data[51].content=preview+'正文从下一段接续。'.repeat(125)+'**展开后可见的加粗**';
 // A genuine tree/replay with known stable IDs, no real model or user data.
 const call={id:'saved-old-tool',type:'function',function:{name:'read_file',arguments:'{"path":"fixture.txt"}'}};
 const output='STORE ONLY '+ 'z'.repeat(54_000) + ' TOOL TAIL';
 const extraTools=[{role:'assistant',tool_calls:[call]}, {role:'tool',tool_call_id:call.id,content:output}];
 const allIds=await s.store.appendMessages([...data.slice(0,3),...extraTools,...data.slice(3)]);
 const ids=[...allIds.slice(0,3),...allIds.slice(5)];
 // No old SSE frames: the first reply must get the full record by journal cursor.
 await h.rebuildReplay(s,data,ids);
 const expectedFrom=i=>Array.from(ids).slice(i);
 win=new BrowserWindow({show:true,width:1280,height:800,webPreferences:{contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
 await win.loadURL(base);const js=code=>win.webContents.executeJavaScript(code);
 const wait=async code=>{for(let i=0;i<160;i++){if(await js(code))return;await new Promise(r=>setTimeout(r,25));}throw Error('Timed out: '+code);};
 await js(`(async()=>{(await import('/js/i18n.js')).setLang('zh');(await import('/js/session-manager.js')).openTab(${JSON.stringify(id)})})()`);
 await wait('document.querySelectorAll(".conversation-history-message").length===24 && document.querySelector(".conversation-history-button")?.textContent==="查看更早消息"');
 assert.equal(await js('document.querySelectorAll(".conversation-history-message.agent-box").length'),12);
 assert.equal(await js('document.querySelectorAll(".conversation-history-role:not([hidden])").length'),0);
 await wait('document.querySelector(".stream-loading").hidden && getComputedStyle(document.querySelector("#page-loader")).visibility === "hidden" && Number(getComputedStyle(document.querySelector(".terminal-wrap")).opacity) > .99');
 await js(`document.fonts.ready.then(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))`);
 if(process.env.CHAT_UI_SCREENSHOTS){
  await js(`document.querySelector('.session-stream').scrollTop=0; new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));`);
  const screenshot=await win.webContents.capturePage();
  require('node:fs').writeFileSync(path.join(process.env.CHAT_UI_SCREENSHOTS,'desktop.png'),screenshot.toPNG());
 }
 assert((await js('document.querySelector(".session-stream").textContent')).includes('正文 51'));
 const rows=()=>js('[...document.querySelectorAll(".conversation-history-messages > .conversation-history-message")].map(n=>n.dataset.historyId)');
 assert.deepEqual(await rows(),expectedFrom(28));
 const reply=`[data-history-id="${ids[51]}"]`;
 const expand=`${reply} .conversation-history-expand`;
 const withinReply=code=>js(`(()=>{const row=document.querySelector(${JSON.stringify(reply)}),button=row.querySelector('.conversation-history-expand');return (${code});})()`);
 assert.match(await withinReply("row.querySelector('.conversation-history-prose').textContent"), /完整正文。\s*$/);
 assert.equal(await withinReply('button.textContent'),'展开此回复');
 assert(await withinReply("document.getElementById(button.getAttribute('aria-controls'))===row.querySelector('.conversation-history-prose')"));
 // Assert the layout size; the real pointer assertion below checks actual hit-testing.
 const buttonSize=await withinReply(`({height:button.offsetHeight,border:getComputedStyle(button).borderTopWidth})`);
 assert(buttonSize.height>=32 && buttonSize.border==='0px',JSON.stringify(buttonSize));
 let failFirst=true;
 win.webContents.session.webRequest.onBeforeRequest({urls:[`${base}/*`]},({url},done)=>{
  const detail=new URL(url).searchParams.get('detail');
  const cancel=failFirst && detail?.startsWith(`${ids[51]}.`);
  if(cancel)failFirst=false;
  done({cancel:!!cancel});
 });
 const clickExpand=async()=>{
  const {x,y,hit}=await js(`(()=>{const b=document.querySelector(${JSON.stringify(expand)});b.scrollIntoView({block:'center'});const r=b.getBoundingClientRect();const x=Math.round(r.x+r.width/2),y=Math.round(r.y+r.height/2);return {x,y,hit:document.elementFromPoint(x,y)===b};})()`);
  assert(hit,'the visible disclosure can be hit with a real mouse event');
  for(const type of ['mouseDown','mouseUp']) win.webContents.sendInputEvent({type,x,y,button:'left',clickCount:1});
 };
 await wait('getComputedStyle(document.querySelector("#page-loader")).visibility==="hidden" && Number(getComputedStyle(document.querySelector(".terminal-wrap")).opacity)>.99');
 if(process.env.CHAT_UI_SCREENSHOTS){
  await withinReply("(button.scrollIntoView({block:'center'}),new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))");
  require('node:fs').writeFileSync(path.join(process.env.CHAT_UI_SCREENSHOTS,'expand-desktop.png'),(await win.webContents.capturePage()).toPNG());
 }
 await clickExpand();
 await wait(`document.querySelector(${JSON.stringify(reply+' .conversation-history-detail [role="status"]')}).textContent==='未能展开这条消息，请重试。'`);
 assert.equal(await withinReply("button.getAttribute('aria-disabled')"),null);
 await withinReply('(button.focus({preventScroll:true}), button.click())');
 await wait(`document.querySelector(${JSON.stringify(reply+' strong')})?.textContent==='展开后可见的加粗'`);
 assert.equal(await withinReply("getComputedStyle(button).display"),'none');
 assert(await withinReply('document.activeElement === row'),'the completed disclosure moves focus to its reply');
 assert.deepEqual(await rows(),expectedFrom(28),'expanding text does not load more messages');
 const imageRow=`[data-history-id="${ids[48]}"]`;
 await js(`{const button=document.querySelector('${imageRow} [data-i18n="history.image"]');button.focus({preventScroll:true});button.click();}`);
 await wait(`document.querySelector('${imageRow} img')?.naturalWidth===1`);
 assert(await js(`document.activeElement === document.querySelector('${imageRow}')`),'the loaded image returns focus to its message');
 const extra=[{role:'user',content:'重连间隔内的提问'},{role:'assistant',content:'重连间隔内的答复'}];
 const newer=await s.store.appendMessages(extra); data.push(...extra); ids.push(...newer);
 const reconnect=()=>js(`import('/js/session-manager.js').then(m=>m.forceReconnect())`);
 await reconnect();
 await wait(`!!document.querySelector('[data-history-id="${newer[1]}"]')`);
 assert.deepEqual(await rows(),expectedFrom(30),'an unexpanded reconnect still mounts only the latest 24');
 await js(`(()=>{const el=document.querySelector('.session-stream'); const node=el.querySelectorAll('.agent-box')[2]; el.scrollTop+=node.getBoundingClientRect().top-el.getBoundingClientRect().top-20;window.beforeNode=node;window.rel=()=>beforeNode.getBoundingClientRect().top-el.getBoundingClientRect().top;})()`);
 const pageButton='document.querySelector(".conversation-history-controls button")';
 const loadEarlier=async()=>{
  win.focus();win.webContents.focus();
  await js(`(${pageButton}).focus({preventScroll:true})`);
  for(const type of ['keyDown','char','keyUp'])win.webContents.sendInputEvent({type,keyCode:type==='char'?'\r':'Enter'});
 };
 await loadEarlier();
 await wait('document.querySelectorAll(".conversation-history-message").length===40');
 assert(await js(`document.activeElement===${pageButton}`),'a nonfinal page keeps the focused button');
 assert.equal(await js(`${pageButton}.getAttribute('aria-disabled')`),null);
 assert(Math.abs(await js('rel()')-20)<3,'prepend preserves the reading position');
 assert((await js('document.querySelector(".conversation-history-messages").textContent')).includes('正文 31'));
 const before=await js('document.querySelector(".session-stream").scrollTop');
 await s.store.appendCompaction(ids[50],4400);
 await h.publishCompaction(s,s.store.buildMessages());
 await wait('Boolean(document.querySelector(".compaction-marker"))');
 assert(await js('beforeNode.isConnected'),'compaction does not replace the transcript DOM');
 assert.equal(await js('document.querySelector(".session-stream").scrollTop'),before);
 assert.equal(await js('document.querySelectorAll(".conversation-history-message").length'),40);
 const next=await s.store.appendMessages([{role:'user',content:'保留旧页之后的新消息'}]); ids.push(...next);
 await reconnect();
 await wait(`!!document.querySelector('[data-history-id="${next[0]}"]')`);
 assert.deepEqual(await rows(),expectedFrom(14),'refresh appends new original rows without discarding pages');
 assert(await js('beforeNode.isConnected'),'same-branch reconnect preserves already visible paragraphs');
 for(const width of [390,320]){
  win.setContentSize(width,800);await wait('innerWidth==='+width);
  await js("document.querySelector('.app').classList.add('sidebar-collapsed');document.documentElement.dataset.theme='dark'");
  await wait('document.querySelector(".session-stream").clientWidth>'+Math.floor(width*.6));
  const layout=await js(`(()=>{const h=document.querySelector('.conversation-history');const b=h.querySelector('button');return [h.clientWidth,h.scrollWidth,b.clientWidth,b.scrollWidth,...['.session-stream','.terminal-wrap','.app'].map(s=>{const e=document.querySelector(s);return [e?.clientWidth, getComputedStyle(e).gridTemplateColumns,getComputedStyle(e).paddingInline]})];})()`);
  assert(layout[0]>60 && layout[1]<=layout[0]+1 && layout[3]<=layout[2]+1,JSON.stringify({width,layout}));
 }
 await loadEarlier();
 await wait(`${pageButton}.hidden`);
 assert.deepEqual(await rows(),expectedFrom(0));
 assert.equal(await js('document.activeElement.dataset.historyId'),ids[0],'when paging ends, focus moves to the oldest row');
 const saved=`[data-history-id="${ids[3]}"] .history-activity`;
 assert(await js(`document.querySelector(${JSON.stringify(saved)}).open===false`));
 assert(!(await js('document.querySelector(".session-stream").textContent')).includes('STORE ONLY'));
 await js(`document.querySelector(${JSON.stringify(saved+' summary')}).click()`);
 await wait(`document.querySelector(${JSON.stringify(saved+' .history-activity-list')})?.textContent.includes('STORE ONLY')`);
 const more=saved+' .history-activity-field .history-activity-more';
 for(let i=0;i<8;i++) {
   if(await js(`document.querySelector(${JSON.stringify(more)}).hidden`))break;
   await js(`document.querySelector(${JSON.stringify(more)}).click()`);
   await wait(`!document.querySelector(${JSON.stringify(more)}).hasAttribute('aria-disabled')`);
 }
 assert.equal(await js(`document.querySelectorAll(${JSON.stringify(saved+' pre')})[1].textContent`),output);
 if(process.env.CHAT_UI_SCREENSHOTS){
   await js(`new Promise(resolve=>requestAnimationFrame(()=>{
     document.querySelector(${JSON.stringify(saved+' summary')}).scrollIntoView({block:'start'});
     requestAnimationFrame(resolve);
   }))`);
   require('node:fs').writeFileSync(path.join(process.env.CHAT_UI_SCREENSHOTS,'activity-desktop.png'),(await win.webContents.capturePage()).toPNG());
 }
 // The durable transcript already displays the consumed message. Retained
 // queue frames must not revive its controls, even beside the same text queued
 // under a different ID. A reconnect must not consume the composer's draft.
 const body='相同正文的两条消息', consumed='queue-consumed', live='queue-live';
 const [entryId]=await s.store.appendMessages([{role:'user',content:body}]);
 const frame=(name,p)=>h.sseFrame({source:id,name,ts:Date.now()},p);
 s.queuedItems=new Map([[live,{id:live,query:body,delivery:'queue',revision:0}]]);
 s.replay.push(frame('agent:queued',{query:body,queueId:consumed,delivery:'steer'}),
   frame('agent:query',{query:body,entryId,queueId:consumed,steering:true}),frame('agent:processing-done',{}),
   frame('agent:queued',{query:body,queueId:live,delivery:'queue'}));
 await js(`document.getElementById('query').value='保持此草稿';`);
 await reconnect();
 await wait(`!!document.querySelector('[data-history-id="${entryId}"]') && document.querySelector('session-view:not([hidden])')._replayWireDone && !document.querySelector('session-view:not([hidden])').state.replaying`);
 const queued=await js(`[...document.querySelectorAll('.agent-box.pending')].map(box=>box.dataset.queueId)`);
 assert.deepEqual(queued,[live],'bounded replay keeps the live queue entry, not the already-consumed one');
 assert.equal(await js(`document.getElementById('query').value`),'保持此草稿');
 console.log('PASS desktop history: bounded initial mount, original text and tool paging, focus, pixel anchor, live compaction, narrow viewport, exact queue replay and draft');
 win.destroy();await hub.shutdown();clearTimeout(timer);app.exit(0);
}catch(error){console.error(error);win?.destroy();try{await hub?.shutdown();}catch{}clearTimeout(timer);app.exit(1);}});
