// Synthetic catalogs only: exercise real DOM, CSS and navigation in WebKit/Chromium.
const {webkit,chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const http=require('node:http'),fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const root=path.join(__dirname,'public');
const groups=[{id:'alpha',name:'寻找阿尔法',sessionIds:['leader','research','executor'],pinnedSessionIds:['leader'],activities:[{id:'workflow',sessionId:'leader',label:'证据核查 · 等待成员交付',state:'waiting'}]},{id:'paper',name:'Paper review',sessionIds:['reviewer']}];
const placement={kind:'project-progress',projectId:'alpha'};
const sources=[{sessionId:'leader',resourceId:'work-board',pluginId:'fixture-plugin',placement},
 {sessionId:'research',resourceId:'progress-alpha-research',pluginId:'fixture-plugin'}];
let enabledProgress=[], resourceCalls=[], reads=0;const browse=(label,list)=>({id:'browse',label,values:{list,page:'0'}}),results=new Map();
const progressView=ended=>({refresh:false,actions:[ended?browse('返回当前（1）','current'):browse('已结束（2）','ended')],note:ended?'已结束 · 2 项':'当前计划 · 1 项',rows:ended?[
 {title:'首轮未结算',status:'第 1 轮 · review 步骤已用尽 3 次尝试',detail:'第 1 轮 · 已结算 0/3 轮',actions:[]},
 {title:'三轮未达标',status:'已结算 3/3 轮，已达轮次上限',actions:[]}]:[{title:'进行中的计划',detail:'自动接续：已暂停',status:'进行中',actions:[]}]});
let catalog=[{instanceId:'research',title:'策略研究员',projectId:'alpha',isProcessing:true},{instanceId:'leader',title:'调度中枢',projectId:'alpha'},{instanceId:'executor',title:'执行队员',projectId:'alpha'},{instanceId:'reviewer',title:'文献整理',projectId:'paper'},{instanceId:'free',title:'随手记录',projectId:null}];
const server=http.createServer((req,res)=>{
 const u=new URL(req.url,'http://local');
 if(u.pathname.includes('/api/')){
  res.setHeader('Content-Type','application/json');
  if(u.pathname.endsWith('/me'))return res.end(JSON.stringify({username:'fixture'}));
  if(u.pathname.endsWith('/devices'))return res.end(JSON.stringify([{id:'desktop',name:'我的 Mac',online:true}]));
  if(u.pathname.endsWith('/rpc')){let body='';req.on('data',d=>body+=d);return req.on('end',()=>{
   const {op,args}=JSON.parse(body);
   if(op==='project-tasks')return res.end(JSON.stringify(args.taskId ? {taskProfile:'inline-review',state:'completed',terminal:true,
     review:{summary:'评审结论：'+('LongWord'.repeat(60)),unresolved:['核对资料']}}
     : [{id:'review-1',sourceId:'leader',recipientId:'worker',taskProfile:'inline-review',state:'completed'}]));
   if(op==='plugin-resource'){
    resourceCalls.push(args);if(args.projectId!=='alpha'||!enabledProgress.some(e=>e.sessionId===args.session&&e.resourceId===args.resourceId)){res.writeHead(403);return res.end('{}');}
    if(args.receipt)return res.end(JSON.stringify({view:results.get(args.receipt)}));
    if(args.body){if(args.body.action!=='browse'){res.writeHead(400);return res.end('{}');}results.set(args.requestId,progressView(args.body.values.list==='ended'));return res.end(JSON.stringify({state:'done',result:{resourceReceipt:args.requestId}}));}
    reads++;return res.end(JSON.stringify({view:progressView(false)}));
   }
   res.end(JSON.stringify(op==='sessions'?catalog:op==='capabilities'?{projects:true,tasks:true,pluginResources:true}:op==='plugin-entries'?[]:op==='project-groups'?groups.map(g=>g.id==='alpha'&&args.progress?{...g,progressSources:enabledProgress}:g):{}));
  })}
  res.writeHead(404);return res.end('{}');
 }
 const file=path.join(root,u.pathname.slice('/mobile/'.length)||'index.html');
 if(!file.startsWith(root+path.sep)||!fs.existsSync(file)){res.writeHead(404);return res.end()}
 res.setHeader('Content-Type',({'.js':'text/javascript','.css':'text/css','.html':'text/html','.woff2':'font/woff2'})[path.extname(file)]||'application/octet-stream');res.end(fs.readFileSync(file));
});
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const browser=await (process.env.NAV_ENGINE==='chromium'?chromium:webkit).launch({headless:true,...(process.env.WEBKIT_EXECUTABLE && process.env.NAV_ENGINE!=='chromium'?{executablePath:process.env.WEBKIT_EXECUTABLE}:{})});
 try{
  const initialViewport={width:390,height:844};
  const page=await browser.newPage({viewport:initialViewport,isMobile:true,hasTouch:true,serviceWorkers:'block'}),errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(size=>{
   Object.defineProperty(navigator,'standalone',{value:true});
   // Own the viewport inputs, not the CSS output: native resize events can otherwise overwrite the simulated keyboard height.
   const viewport=Object.assign(new EventTarget(),size,{offsetTop:0,offsetLeft:0,scale:1});
   Object.defineProperty(window,'visualViewport',{value:viewport});
   globalThis.resizeTestViewport=size=>{
    Object.assign(viewport,size);
    viewport.dispatchEvent(new Event('resize'));
   };
   globalThis.testStreams=[];
   globalThis.EventSource=class{
    constructor(url){this.url=String(url);this.closed=false;testStreams.push(this);setTimeout(()=>{if(!this.closed){this.onmessage?.({data:JSON.stringify({meta:{name:'agent:response-segment'},payload:{text:'这里是已同步的工作内容\n\n'+Array.from({length:50},(_,i)=>'第 '+i+' 段进展').join('\n\n')}})});this.onmessage?.({data:JSON.stringify({meta:{name:'hub:replay-done'},payload:{}})})}},10)}
    addEventListener(){}close(){this.closed=true}
   };
  },initialViewport);
  const setViewportSize=async size=>{
   await page.setViewportSize(size);
   await page.evaluate(size=>resizeTestViewport(size),size);
  };
  await page.goto(`http://127.0.0.1:${server.address().port}/mobile/`);
  await page.waitForSelector('[data-group-id="alpha"]');
  assert.equal(await page.locator('[data-group-id="alpha"] .nav-work-status').first().textContent(),'证据核查 · 等待成员交付');
  assert(await page.locator('#devices').isDisabled(),'single device needs no picker');
  assert.equal(await page.locator('#sessions .session-button').count(),0,'projects visible without auto expanding everything');
  await page.locator('[data-group-id="alpha"] .nav-group-toggle').tap();
  assert.deepEqual(await page.locator('[data-group-id="alpha"] .session-button').evaluateAll(es=>es.map(e=>e.dataset.sessionId)),['leader','research','executor']);
  await page.screenshot({path:'/tmp/ashub-navigation-home.png'});
  for(const width of [320,390]) {
   await setViewportSize({width,height:844});
   await page.getByRole('button',{name:'协作任务',exact:true}).click();
   assert.equal(await page.getByRole('button',{name:/只读评审/}).count(),0);
   await page.getByRole('button',{name:'已结束的任务（1）'}).click();
   await page.getByRole('button',{name:/只读评审/}).click();
   const review=page.locator('.review-summary'); await review.waitFor();
   assert.match(await review.textContent(),/^评审结论：/);
   assert.equal(await page.locator('.review-unresolved li').textContent(),'核对资料');
   assert(await page.locator('#modal').evaluate(e=>e.scrollWidth<=e.clientWidth+1),'review text must wrap within the dialog at '+width);
   await page.evaluate(()=>$('modal').close());
  }
  const plans=page.getByRole('button',{name:'工作流',exact:true});
  assert.equal(await plans.count(),0,'older desktops offer tasks, not invented plan progress');
  enabledProgress=[{...sources[1],placement:null},{...sources[1],placement:{...placement,projectId:'paper'}},
    {...sources[0],resourceId:'../invalid'},{...sources[0],sessionId:'reviewer'}];
  await page.evaluate(()=>refreshSessions());assert.equal(await plans.count(),0,'invalid explicit placement cannot fall back to the legacy ID');
  enabledProgress=[sources[0],{...sources[0],resourceId:'progress-alpha-leader',placement:undefined}];
  await page.evaluate(()=>refreshSessions());await plans.click();
  for(const id of ['work-board','progress-alpha-leader'])assert.equal(await page.getByRole('dialog').getByRole('button',{name:`调度中枢 · ${id}`,exact:true}).count(),1);
  await page.locator('#modal-close').click();
  enabledProgress=sources;
  await page.evaluate(()=>refreshSessions());await plans.click();
  await page.getByRole('dialog').getByRole('button',{name:'调度中枢'}).click();await page.getByText('进行中的计划',{exact:true}).waitFor();
  await page.getByRole('button',{name:'已结束（2）'}).click();await page.getByText('第 1 轮 · review 步骤已用尽 3 次尝试').waitFor();
  assert.equal(await page.getByText('已结算 3/3 轮，已达轮次上限').count(),1);
  await setViewportSize({width:320,height:568});assert(await page.locator('#modal').evaluate(e=>e.scrollWidth<=e.clientWidth+1));
  await page.evaluate(()=>refreshSessions());assert.equal(await page.getByText('首轮未结算').count(),1,'catalog polling must preserve selected history');
  assert.equal(reads,1);assert(resourceCalls.every(a=>a.session==='leader'&&(!a.body||a.body.action==='browse')));
  await page.getByRole('button',{name:'返回当前（1）'}).click();await page.getByText('进行中的计划',{exact:true}).waitFor();
  const leader=catalog.find(s=>s.instanceId==='leader');leader.projectId='paper'; // Stale group still advertises the resource.
  await page.evaluate(()=>refreshSessions());await page.getByText('共享范围已变更或设备离线，请返回项目重新打开。').waitFor();
  leader.projectId='alpha';enabledProgress=[];await page.evaluate(()=>refreshSessions());
  assert.equal(await page.getByText('进行中的计划',{exact:true}).count(),0);await page.locator('#modal-close').click();
  await setViewportSize(initialViewport);
  // A scheduled catalog refresh between pointer-down and pointer-up must not eat a tap.
  const row=page.locator('[data-group-id="alpha"] [data-session-id="leader"]');
  const bounds=await row.boundingBox();await page.mouse.move(bounds.x+bounds.width/2,bounds.y+bounds.height/2);
  await page.mouse.down();await page.evaluate(()=>renderSessions());await page.mouse.up();
  await page.waitForTimeout(150);
  assert.equal(await page.evaluate(()=>session),'leader','unchanged polling must preserve an in-progress tap');
  await page.waitForFunction(()=>session==='leader'&&streamReady);
  assert.equal(await page.locator('#chat-project').textContent(),'寻找阿尔法');
  await page.waitForFunction(()=>{const e=document.getElementById('messages');return e.scrollHeight-e.scrollTop-e.clientHeight<5});
  await page.locator('#query').fill('保留这条草稿');
  await page.locator('#menu').tap();
  assert.equal(await page.locator('#sessions .active').count(),2,'recent and project membership stay highlighted');
  await page.locator('#session-search-toggle').tap();await page.locator('#session-search').fill('Paper');
  assert.deepEqual(await page.locator('#sessions .session-button').evaluateAll(es=>es.map(e=>e.dataset.sessionId)),['reviewer']);
  await page.locator('#sessions .session-button').tap();await page.waitForFunction(()=>session==='reviewer'&&streamReady);
  await page.locator('#menu').tap();await page.locator('#session-search-close').tap();
  await page.locator('[data-nav-key="recent:leader"]').tap();await page.waitForFunction(()=>session==='leader');
  assert.equal(await page.locator('#query').inputValue(),'保留这条草稿');
  await page.reload();await page.waitForFunction(()=>session==='leader'&&streamReady);
  assert.equal(await page.locator('#query').inputValue(),'保留这条草稿');
  await page.waitForFunction(()=>{const e=document.getElementById('messages');return e.scrollHeight-e.scrollTop-e.clientHeight<5});
  // Slow sidebar metadata must not delay latest content on reload or PWA resume.
  for(const foreground of [false,true]) {
    let releaseMetadata,metadataRequested=false;
    const metadataGate=new Promise(resolve=>releaseMetadata=resolve);
    await page.route('**/api/devices/*/rpc',async route=>{
      if(route.request().postDataJSON()?.op==='project-groups'){metadataRequested=true;await metadataGate;}
      await route.continue();
    });
    try {
      if(foreground)await page.evaluate(()=>{
        Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange'));
        Object.defineProperty(document,'hidden',{configurable:true,value:false});document.dispatchEvent(new Event('visibilitychange'));
      });
      else await page.reload();
      await page.waitForFunction(()=>session==='leader'&&streamReady);
      assert(metadataRequested,'the optional catalog remains blocked while the conversation is ready');
      await page.waitForFunction(()=>document.querySelector('.reply')?.textContent.includes('第 49 段进展'));
      assert.equal(await page.locator('#query').inputValue(),'保留这条草稿');
      await page.waitForFunction(()=>{const e=document.getElementById('messages');return e.scrollHeight-e.scrollTop-e.clientHeight<5});
    } finally { releaseMetadata();await page.unrouteAll({behavior:'wait'});if(foreground)await page.evaluate(()=>{delete document.hidden;}); }
    await page.waitForFunction(()=>document.getElementById('chat-project').textContent==='寻找阿尔法');
  }
  // Searching before device discovery completes must cancel restoration too.
  let releaseDevices,devicesRequested=false;
  const deviceGate=new Promise(resolve=>releaseDevices=resolve);
  await page.route('**/api/devices',async route=>{devicesRequested=true;await deviceGate;await route.continue()});
  await page.reload();for(let i=0;i<100&&!devicesRequested;i++)await page.waitForTimeout(10);
  assert(devicesRequested);await page.locator('#session-search-toggle').tap();await page.locator('#session-search').fill('Paper');
  releaseDevices();await page.waitForSelector('#sessions [data-session-id="reviewer"]');
  assert.equal(await page.evaluate(()=>session),'','late device discovery must respect active search');
  assert.equal(await page.locator('#session-search').inputValue(),'Paper');
  await page.unroute('**/api/devices');
  // Removed sharing is checked before restoring a saved conversation.
  catalog=catalog.filter(s=>s.instanceId!=='leader');await page.reload();await page.waitForSelector('[data-group-id="alpha"]');
  assert.equal(await page.evaluate(()=>session),'');assert.equal(await page.evaluate(()=>testStreams.length),0);
  assert.equal(await page.evaluate(()=>navigation.recent.includes('leader')),false);
  // Long grouped lists use one touch scroller, including keyboard/landscape sizes.
  await page.evaluate(()=>{
   sessions=Array.from({length:80},(_,i)=>({instanceId:'member'+i,title:'项目成员 '+i+' · 较长的中文对话名称',projectId:'alpha'}));
   groups=[{id:'alpha',name:'一个较长的研究项目名称 · 共享协作',sessionIds:sessions.map(s=>s.instanceId),pinnedSessionIds:['member2','member1'],activities:[{id:'w',sessionId:'member2',label:'较长的项目工作流状态提示 · 等待成员交付并进行验收'.repeat(3),state:'waiting'}]}];
   navigation={last:'',recent:[],expanded:['alpha'],collapsed:[]};viewFilter='browse';renderSessions();
  });
  for(const [width,height] of [[390,844],[320,568],[568,320],[1024,768]]){
   await setViewportSize({width,height});
   for(const home of [true,false]){
    await page.evaluate(home=>{session=home?'':'member2';renderSessions();menu(!home)},home);
    await page.waitForTimeout(250);
    const geometry=await page.evaluate(()=>{
     const side=$('sidebar'),list=$('sessions');side.scrollTop=600;const before=side.scrollTop;
     const activity=groups[0].activities[0];activity.state=activity.state==='waiting'?'running':'waiting';renderSessions();
     const after=side.scrollTop;side.scrollTop=side.scrollHeight;
     const b=side.getBoundingClientRect(),a=$('account').getBoundingClientRect();
     return {before,after,footer:a.bottom<=b.bottom+1,nested:list.scrollHeight>list.clientHeight+1,overflow:document.documentElement.scrollWidth>innerWidth};
    });
    assert(geometry.before>=599&&Math.abs(geometry.after-geometry.before)<2&&!geometry.nested&&!geometry.overflow&&geometry.footer,JSON.stringify({width,height,home,geometry}));
   }
  }
  const projectToggle=page.locator('[data-group-id="alpha"] .nav-group-toggle');
  const visualDir=process.env.ASHUB_NAV_VISUAL_DIR;
  if(visualDir)fs.mkdirSync(visualDir,{recursive:true});
  for(const width of [390,320]){
   await setViewportSize({width,height:844});
   for(const theme of ['dark','light']){
    await page.evaluate(theme=>{
     document.documentElement.dataset.theme=theme;
     session='';menu(false);renderSessions();$('sidebar').scrollTop=0;
    },theme);
    await page.locator('#new-chat').focus();
    // On macOS WebKit, Option+Tab includes buttons in tab navigation.
    await page.keyboard.press(process.platform==='darwin'&&process.env.NAV_ENGINE!=='chromium'?'Alt+Tab':'Tab');
    assert.equal(await page.evaluate(()=>document.activeElement.dataset.navKey||document.activeElement.id),'group:alpha','Tab reaches the project heading');
    const geometry=await projectToggle.evaluate(toggle=>{
     const status=toggle.nextElementSibling;
     const range=document.createRange();range.selectNodeContents(status);
     const lines=range.getClientRects();
     const box=toggle.getBoundingClientRect(), sidebar=$('sidebar').getBoundingClientRect();
     const {outlineStyle,outlineWidth,outlineOffset}=getComputedStyle(toggle);
     const outline=parseFloat(outlineWidth)+parseFloat(outlineOffset);
     return {
      expanded:toggle.getAttribute('aria-expanded')==='true',
      focused:toggle.matches(':focus-visible')&&outlineStyle==='solid'&&parseFloat(outlineWidth)>=2,
      fits:box.left-outline>=sidebar.left&&box.right+outline<=sidebar.right&&box.top-outline>=sidebar.top&&box.bottom+outline<=sidebar.bottom,
      lines:lines.length, gap:lines[0]?.top-box.bottom-outline,
     };
    });
    if(visualDir)await page.screenshot({path:path.join(visualDir,`remote-project-focus-${width}-${theme}.png`),animations:'disabled'});
    assert(geometry.expanded&&geometry.focused&&geometry.fits&&geometry.lines>1&&geometry.gap>=2,JSON.stringify({width,theme,geometry}));
   }
  }
  await page.keyboard.press('Enter');
  assert.equal(await projectToggle.getAttribute('aria-expanded'),'false','Enter collapses the focused project');
  await page.keyboard.press('Space');
  assert.equal(await projectToggle.getAttribute('aria-expanded'),'true','Space reopens the project without losing focus');
  await page.evaluate(()=>{const activity=groups[0].activities[0];activity.label='项目状态已刷新 · '+activity.label;renderSessions()});
  assert(await projectToggle.evaluate(e=>e.matches(':focus-visible')),'updated catalog preserves visible keyboard focus');
  await setViewportSize(initialViewport);
  await page.evaluate(()=>{
   resizeTestViewport({height:360});sessionSearchExpanded=true;renderSessions();
   $('sidebar').scrollTop=$('sidebar').scrollHeight;
  });
  const keyboardGeometry=()=>page.evaluate(()=>{
   const side=$('sidebar'),sidebar=side.getBoundingClientRect(),footer=$('account').getBoundingClientRect();
   return {height:visualViewport.height,appliedHeight:document.documentElement.style.getPropertyValue('--viewport-height'),
    sidebarHeight:sidebar.height,footerTop:footer.top,footerBottom:footer.bottom,scrollTop:side.scrollTop};
  });
  const shrunk=await keyboardGeometry();
  assert.equal(shrunk.height,360);
  assert.equal(shrunk.appliedHeight,'360px');
  assert(Math.abs(shrunk.sidebarHeight-360)<=1&&shrunk.scrollTop>0&&shrunk.footerTop>=0&&shrunk.footerBottom<=361,
   'keyboard does not trap footer: '+JSON.stringify(shrunk));
  await page.evaluate(height=>{
   resizeTestViewport({height});sessionSearchExpanded=false;renderSessions();
   $('sidebar').scrollTop=0;document.documentElement.dataset.theme='dark';
  },initialViewport.height);
  const restored=await keyboardGeometry();
  assert.equal(restored.height,initialViewport.height);
  assert.equal(restored.appliedHeight,initialViewport.height+'px');
  assert(Math.abs(restored.sidebarHeight-initialViewport.height)<=1&&restored.scrollTop===0,
   'sidebar restores after keyboard dismissal: '+JSON.stringify(restored));
  console.log('PASS keyboard viewport '+(process.env.NAV_ENGINE==='chromium'?'Chromium':'WebKit')+': '+JSON.stringify({shrunk,restored}));
  await page.waitForTimeout(300);
  assert.equal(await page.locator('.session-name').first().evaluate(e=>getComputedStyle(e).color),'rgb(235, 231, 220)','dark text must remain legible');
  await page.screenshot({path:'/tmp/ashub-navigation-dark.png'});
  assert.deepEqual(errors,[]);console.log('PASS navigation: WebKit/Chromium PWA, project pins, two-tap open, global search, recent shortcuts, draft/reload restoration, revoked access, long lists, 320/390 light/dark keyboard focus and project expansion, landscape/iPad and keyboard layout');
 }finally{await browser.close();server.closeAllConnections();server.close()}
})().catch(e=>{console.error(e);server.closeAllConnections();server.close();process.exitCode=1});
