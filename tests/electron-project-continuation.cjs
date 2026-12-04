const {app,BrowserWindow}=require('electron');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const path=require('node:path'),fs=require('node:fs'),os=require('node:os');
const {setup,delay}=require('./project-continuation-fixture.cjs');
app.setPath('userData',fs.mkdtempSync(path.join(os.tmpdir(),'ashub-project-progress-ui-')));
app.on('window-all-closed',()=>{});
let f,win,db;const timeout=setTimeout(()=>{console.error('Continuation UI timeout');app.exit(1)},45000);
app.whenReady().then(async()=>{try{
 f=await setup();const owner=(await f.api('/sessions',{cwd:f.e.dir,kind:'agent'})).value.instanceId,member=(await f.api('/sessions',{cwd:f.e.dir,kind:'agent'})).value.instanceId;
 const project=(await f.api('/api/projects',{action:'create',name:'项目协作验证',cwd:f.e.dir,add:[owner,member]})).value[0].id;
 const emptyProject=(await f.api('/api/projects',{action:'create',name:'空白项目',cwd:f.e.dir})).value.find(p=>p.name==='空白项目').id;
 db=new DatabaseSync(path.join(f.e.dir,'hub-sessions','plugin-data',encodeURIComponent(f.feature.pluginId),'work.sqlite'));
 const plan={spec:{goal:'核查交付材料并完成复核',iteration:{reviewStep:'one',maxRounds:4,confirmations:2}},
  goal:'核查交付材料并完成复核，不扩大原有工作范围',iteration:{round:2,streak:1,state:'active',history:[{round:1,outcome:'met'}]},
  steps:[{id:'one',member,dependsOn:[],attempts:[{id:'original-attempt',requestKey:'original-attempt',message:'Synthetic review',dispatchPhase:'prepared'}]}]};
 db.prepare('INSERT INTO work VALUES(?,?,?,?)').run(project,owner,'evidence-review',JSON.stringify(plan));
 win=new BrowserWindow({show:false,width:1100,height:850,webPreferences:{contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
 let confirmations=0, trackConfirmations=false, holdConfirmation;
 win.webContents.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']},({url,method},done)=>{
  const target=new URL(url);
  if(target.origin!==f.base){done({cancel:true});return;}
  if(method==='POST'&&target.pathname===`/api/plugin-resources/${encodeURIComponent(f.feature.pluginId)}/ashub-project-progress`){
   const request=holdConfirmation;
   if(trackConfirmations)confirmations++;
   if(request){holdConfirmation=undefined;request(done);return;}
  }
  done({cancel:false});
 });
 win.webContents.on('console-message',e=>{if(e.level==='error')console.error(e.message)});
 const js=code=>win.webContents.executeJavaScript(code).catch(e=>{throw Error(code+' :: '+e.message)}),wait=async (code,tries=150)=>{for(let i=0;i<tries;i++){if(await js(code))return;await delay(30)}throw Error('Timed out: '+code)};
 await win.loadURL(f.base);win.show();
 await js(`(async()=>{localStorage.setItem('ash.lang','zh');(await import('/js/i18n.js')).setLang('zh');
  const {selectProjectProgress}=await import('/js/extensions/project-progress.js');
  // Showing the window can supersede the initial catalog read with a focus refresh.
  const {refreshFeaturesForNavigation,features}=await import('/js/extensions/feature-state.js'); await refreshFeaturesForNavigation();
  const catalog=features.snapshot(), selected=selectProjectProgress(catalog.features);
  if(selected?.feature.pluginId!==${JSON.stringify(f.feature.pluginId)})throw Error('Expected installed workflow resource: '+JSON.stringify({supported:catalog.supported,error:catalog.error,project:catalog.features.find(f=>f.name==='项目管理')}));
  window.workflowHints=[{sessionId:${JSON.stringify(owner)},pluginId:selected.feature.pluginId,progress:{resourceId:selected.resourceId,running:1,confirmation:0}}];
  const fetchReal=fetch; window.fetch=async (input,init)=>{
   const response=await fetchReal(input,init), url=new URL(input,location.href);
   if(url.pathname.endsWith('/'+selected.resourceId)&&url.searchParams.get('projectId')===${JSON.stringify(project)}&&(!init?.method||init.method==='GET')&&response.ok&&window.workflowFixtureRequest){
    const data=await response.json(), fixture=window.workflowFixtureRequest;
    data.view.rows.unshift({title:'测试审批定位',status:'待你确认',conversationId:fixture.id,approvalRequestId:fixture.requestId,actions:[]});
    return new Response(JSON.stringify(data),{headers:response.headers});
   }
   if(url.pathname==='/api/projects'&&(!init?.method||init.method==='GET')&&response.ok){
    if(window.failWorkflowCatalog)return new Response('Temporary fixture outage',{status:503});
    const groups=await response.json(), project=groups.find(p=>p.id===${JSON.stringify(project)});
    if(project) project.activities=workflowHints;
    return new Response(JSON.stringify(groups),{headers:response.headers});
   } return response;
  };
 })()`);
 await js(`(async()=>{(await import('/js/projects.js')).showProjects(true)})()`);
 const groupFor=id=>`document.querySelector('[data-project-group="${id}"]')`;
 const pressEnter=()=>{for(const type of ['keyDown','char','keyUp'])win.webContents.sendInputEvent({type,keyCode:type==='char'?'\r':'Enter'});};
 const openManagement=async id=>{
  const group=groupFor(id);
  await wait(`!!${group}?.querySelector('.project-more')`);
  await js(`{ const toggle=${group}.querySelector('.project-toggle'); if(toggle.getAttribute('aria-expanded')==='false')toggle.click(); }
   ${group}.querySelector('.project-heading .project-more').click();${group}.querySelector('.project-manage').click()`);
  await wait(`!!document.getElementById('project-dialog-title')`);
  assert.equal(await js(`!!document.querySelector('dialog[open] .project-progress-button,.project-progress-dialog')`),false,'management has no duplicate progress entry');
 };
 const projectEntry=id=>`${groupFor(id)}?.querySelector('.project-sidebar-progress')`;
 const projectToggle=id=>`${groupFor(id)}?.querySelector('.project-toggle')`;
 const progressPanel='document.querySelector(".project-progress-dialog[open]")';
 const projectMore=id=>`${groupFor(id)}?.querySelector('.project-more')`;
 const openProgress=id=>`(${projectMore(id)}).click();${groupFor(id)}.querySelector('.project-workflows').click()`;
 const primaryAction='document.querySelector(".project-progress-dialog .extension-resource-row > .extension-resource-action")';
 const closeProgress=`document.querySelector('.project-progress-dialog .project-manage').click()`;
 const frames=`document.fonts.ready.then(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))`;
 const capture=async (selector,name)=>{
  const box=await js(`(()=>{const {left,top,right,bottom}=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:Math.floor(left),y:Math.floor(top),width:Math.ceil(right)-Math.floor(left),height:Math.ceil(bottom)-Math.floor(top)}})()`);
  fs.writeFileSync(path.join(os.tmpdir(),`ashub-collaboration-${name}.png`),(await win.webContents.capturePage(box)).toPNG());
 };
 await wait(`(${projectEntry(project)})?.offsetWidth>0`);
 assert.equal(await js(`(${projectToggle(project)}).getAttribute('aria-expanded')`),'false');
 assert.equal(await js(`(${projectEntry(project)}).getAttribute('aria-label')`),'项目协作验证 · 工作流，1 条进行中');
 assert.equal(await js(`(${projectEntry(project)}).title`),'项目协作验证 · 工作流，1 条进行中');
 const sidebarGeometry=async (theme,expanded)=>{
  await js(`(async()=>{
   document.documentElement.dataset.theme=${JSON.stringify(theme)};
   document.querySelector('.sidebar').style.width='145px';
   const toggle=${projectToggle(project)};
   if((toggle.getAttribute('aria-expanded')==='true')!==${expanded})toggle.click();
  })()`);
  await js(frames);
  const g=await js(`(async()=>{
   const store=await import('/js/store.js');
   store.updateSession(${JSON.stringify(owner)},{isProcessing:true});
   const group=${groupFor(project)},list=document.getElementById('projects');
   const rect=s=>group.querySelector(s).getBoundingClientRect().toJSON();
   return {sidebar:document.querySelector('.sidebar').getBoundingClientRect().width,list:[list.clientWidth,list.scrollWidth],name:rect('.project-name'),summary:rect('.project-summary'),
    toggle:rect('.project-toggle'),progress:rect('.project-sidebar-progress'),more:rect('.project-more')};})()`);
  if(process.env.ASHUB_LAYOUT_DIAGNOSTICS==='1')console.log('sidebar progress geometry',JSON.stringify({theme,expanded,...g}));
  assert(g.sidebar===145 && g.list[1]<=g.list[0]+1 && g.name.width>=46 && g.summary.width===12 && g.summary.right<=g.toggle.right &&
   g.toggle.right<g.progress.left && g.progress.width>=24 && (!expanded||g.progress.right<g.more.left),JSON.stringify(g));
  const color=theme==='light'?'rgb(65, 103, 110)':'rgb(153, 191, 196)';
  assert.equal(await js(`getComputedStyle((${projectEntry(project)}).querySelector('svg')).color`),color);
  if(!expanded){
   // The title transitions when the theme changes; capture the settled UI rather than a light-on-light intermediate frame.
   await wait(`getComputedStyle((${projectToggle(project)}).querySelector('.project-name')).color===getComputedStyle(document.body).color`);
   await capture(`[data-project-group="${project}"] .project-heading`,`sidebar-running-${theme}-145`);
  }
  return g.progress.left;
 };
 for(const theme of ['light','dark']){
  const folded=await sidebarGeometry(theme,false), open=await sidebarGeometry(theme,true);
  assert.equal(open,folded,'progress stays in the same slot when a project expands');
 }
 await js(`document.querySelector('.sidebar').style.removeProperty('width');(${projectToggle(project)}).click()`);
 await js(`(${projectEntry(project)}).focus()`);pressEnter();
 await wait(`!!(${progressPanel}) && (${progressPanel}).textContent.includes('evidence-review')`);
 assert.equal(await js(`(${progressPanel}).querySelector('h2').textContent`),'工作流');
 assert.equal(await js(`(${progressPanel}).querySelector('.project-progress-project').textContent`),'项目协作验证');
 assert.equal(await js(`document.querySelectorAll('.project-dialog[open]').length`),1,'sidebar opens progress without a management dialog');
 win.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'});win.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});
 await wait(`!document.querySelector('.project-progress-dialog') && document.activeElement===(${projectEntry(project)})`);
 assert.equal(await js(`(${projectToggle(project)}).getAttribute('aria-expanded')`),'false');
 const updateHints=code=>js(`(async()=>{${code};document.dispatchEvent(new CustomEvent('ash:host-state-changed',{detail:{domains:['projects']}}));await (await import('/js/projects.js')).loadSidebarProjects()})()`);
 await updateHints('window.failWorkflowCatalog=true').catch(()=>{});
 assert(await js(`(${projectEntry(project)}).hidden`),'stale directory counts are not presented as live after a project read fails');
 await updateHints('window.failWorkflowCatalog=false');await wait(`!(${projectEntry(project)}).hidden`);await js(`(${projectEntry(project)}).focus()`);
 await updateHints(`workflowHints=[{...workflowHints[0],progress:{...workflowHints[0].progress,running:1,confirmation:2}},
  {...workflowHints[0],pluginId:'wrong-plugin',progress:{...workflowHints[0].progress,running:12,confirmation:12}},
  {...workflowHints[0],sessionId:'outsider',progress:{...workflowHints[0].progress,running:12,confirmation:12}},
  {...workflowHints[0],progress:{...workflowHints[0].progress,resourceId:'wrong-resource',running:12,confirmation:12}},
  {...workflowHints[0],progress:{...workflowHints[0].progress,running:1.5,confirmation:12}},
  {sessionId:${JSON.stringify(owner)},label:'Legacy approval',state:'confirmation'}]`);
 await wait(`(${projectEntry(project)}).dataset.state==='confirmation'`);
 assert.equal(await js(`(${projectEntry(project)}).title`),'项目协作验证 · 工作流，2 条待你确认，1 条进行中');
 assert(await js(`document.activeElement===(${projectEntry(project)})`),'shape changes without replacing the focused button');
 for(const [theme,color] of [['light','rgb(128, 89, 23)'],['dark','rgb(215, 177, 111)']]){
  await js(`document.documentElement.dataset.theme='${theme}';document.querySelector('.sidebar').style.width='145px'`);await js(frames);
  await wait(`getComputedStyle((${projectEntry(project)}).querySelector('svg')).color===${JSON.stringify(color)}`);
  await delay(220);
  await capture(`[data-project-group="${project}"] .project-heading`,`sidebar-confirmation-${theme}-145`);
 }
 await js(`document.documentElement.dataset.theme='dark'`);
 await js(`document.querySelector('.sidebar').style.removeProperty('width');(${projectEntry(project)}).click()`);
 await wait(`(${progressPanel})?.textContent.includes('evidence-review')`);
 assert.equal(await js(`document.querySelector('.extension-resource-confirm')!==null`),false,'opening is not an approval action');
 await updateHints(`workflowHints=[{...workflowHints[0],progress:{...workflowHints[0].progress,confirmation:0}}]`);
 await wait(`(${projectEntry(project)}).dataset.state==='running'`);
 await updateHints(`window.savedWorkflowHints=workflowHints;workflowHints=[]`);
 await wait(`(${projectEntry(project)}).hidden`);
 assert(await js(`!!(${progressPanel})`),'the last workflow finishing does not dismiss the open panel');
 const beforeClose=await js(`(${projectMore(project)}).getBoundingClientRect().left`);
 await js(closeProgress);await wait(`!document.querySelector('.project-progress-dialog')&&document.activeElement===(${projectMore(project)})`);
 await js(openProgress(project));await wait(`(${progressPanel})?.textContent.includes('evidence-review')`);
 assert(await js(`(${projectEntry(project)}).hidden`),'the menu opens while the project has no signal');
 await js(closeProgress);await wait(`!document.querySelector('.project-progress-dialog')`);
 await updateHints(`workflowHints=savedWorkflowHints`);
 await wait(`(${projectEntry(project)}).dataset.state==='running'`);
 assert.equal(await js(`(${projectMore(project)}).getBoundingClientRect().left`),beforeClose,'state updates do not move the project menu');
 console.log('PASS workflow hint provenance, mixed priority, dynamic disappearance, focus stability and idle menu');
 await openManagement(project);
 assert.equal(await js(`!!document.querySelector('.extension-menu[aria-label="项目协作"],.extension-menu[aria-label="协作进度"]')`),false);
 await js(`document.querySelector('dialog[open] .project-dialog-head .project-manage').click()`);
 await wait(`!document.getElementById('project-dialog-title')`);
 await js(openProgress(emptyProject));
 await wait(`document.querySelector('.project-progress-dialog .extension-resource-note')?.textContent.includes('还没有协作计划')`);
 assert.equal(await js(`document.querySelectorAll('.project-progress-dialog :is(.resource-view-filters, .extension-resource-row)').length`),0);
 await capture('.project-progress-dialog','empty');
 await js(closeProgress);
 await wait(`!document.querySelector('.project-progress-dialog') && document.activeElement===(${projectMore(emptyProject)})`);
 const historyOwner=(await f.api('/sessions',{cwd:f.e.dir,kind:'agent'})).value.instanceId;
 const historyProject=(await f.api('/api/projects',{action:'create',name:'历史项目',cwd:f.e.dir,add:[historyOwner]})).value.find(p=>p.name==='历史项目').id;
 db.prepare('INSERT INTO work VALUES(?,?,?,?)').run(historyProject,historyOwner,'ended-only',JSON.stringify({goal:'Synthetic history',spec:{goal:'Synthetic history'},
  steps:[{id:'check',executor:{kind:'python'},dependsOn:[],attempts:[{id:'completed',localReceipt:{state:'completed'},review:{decision:'accepted'}}]}]}));
 await updateHints('');await wait(`(${projectMore(historyProject)})?.offsetWidth>0`);
 assert(await js(`(${projectEntry(historyProject)}).hidden`));
 await js(`(${projectMore(historyProject)}).focus()`);pressEnter();
 await wait(`!!${groupFor(historyProject)}.querySelector('.project-menu:popover-open')`);
 await js(`${groupFor(historyProject)}.querySelector('.project-workflows').focus()`);pressEnter();
 await wait(`(${progressPanel})?.textContent.includes('ended-only')&&document.querySelector('.resource-view-filter[aria-pressed="true"]').textContent.includes('已结束')`);
 await js(closeProgress);await wait(`!document.querySelector('.project-progress-dialog')&&document.activeElement===(${projectMore(historyProject)})`);
 console.log('PASS collapsed history-only project opens the ended list from the keyboard-accessible menu');
 await js(openProgress(project));
 await wait(`document.querySelector('.project-progress-dialog .extension-resource-row')?.textContent.includes('evidence-review')`);
 assert.equal(await js(`(${primaryAction})?.textContent`),'开启自动接续');
 assert.match(await js(`document.querySelector('.extension-resource-detail').textContent`),/第 2 轮.*连续达标 1\/2/);
 assert.match(await js(`document.querySelector('.extension-resource-detail').textContent`),/第 1 轮：已达标/);
 const layouts=[1100,390,320].flatMap(width=>['light','dark'].map(theme=>[width,theme]));
 for(const [width,theme] of layouts){
  win.setContentSize(width,720);await wait(`innerWidth===${width}`);
  await js(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`);await js(frames);
  // Resizing beneath a stationary pointer can hover the action. Measure its
  // resting appearance, not the deliberate hover fill or its transition.
  win.webContents.sendInputEvent({type:'mouseMove',x:1,y:1});
  const actionSelector='.project-progress-dialog .extension-resource-row > .extension-resource-action';
  await wait(`!document.querySelector(${JSON.stringify(actionSelector)}).matches(':hover')`);
  await js(`Promise.all(document.querySelector(${JSON.stringify(actionSelector)}).getAnimations().map(animation=>animation.finished.catch(()=>{})))`);
  const measured=await js(`(()=>{
   const row=document.querySelector('.extension-resource-row'), r=row.getBoundingClientRect();
   const action=row.querySelector(':scope > .extension-resource-action'), a=action.getBoundingClientRect(), link=row.querySelector('.extension-resource-link').getBoundingClientRect();
   const detail=row.querySelector('.extension-resource-detail').getBoundingClientRect(), style=getComputedStyle(action);
   const panel=row.closest('.project-progress-dialog'), head=panel.querySelector('.project-dialog-head');
   const titles=head.querySelector('.project-progress-heading'), close=head.querySelector('.project-manage');
   const titleBox=titles.getBoundingClientRect(), closeBox=close.getBoundingClientRect();
   const body=panel.querySelector('.project-progress-content');
   const controlsFit=[...body.querySelectorAll('button,a')].filter(n=>n.getClientRects().length).every(n=>{
    const box=n.getBoundingClientRect(), bounds=body.getBoundingClientRect(); return box.left>=bounds.left&&box.right<=bounds.right;
   });
   const checks={label:action.textContent==='开启自动接续',flushRight:Math.abs(a.right-r.right)<1,tapHeight:a.height>=34,
     afterDetail:a.top>=detail.bottom,horizontalGap:link.right<a.left,verticalOverlap:link.top<a.bottom&&link.bottom>a.top,
     outlined:style.backgroundColor==='rgba(0, 0, 0, 0)',textColor:style.color===getComputedStyle(row.querySelector('h3')).color,
     noHorizontalScroll:body.scrollWidth<=body.clientWidth+1&&controlsFit,
     headerFits:titles.scrollWidth<=titles.clientWidth+1&&titleBox.right<closeBox.left&&closeBox.right<=panel.getBoundingClientRect().right};
   return {checks,hover:action.matches(':hover'),bg:style.backgroundColor,row:r.toJSON(),action:a.toJSON(),link:link.toJSON(),detail:detail.toJSON(),title:titleBox.toJSON(),close:closeBox.toJSON()};
  })()`);
  if(process.env.ASHUB_LAYOUT_DIAGNOSTICS==='1')console.log('continuation layout',JSON.stringify({width,theme,...measured}));
  assert(!measured.hover&&Object.values(measured.checks).every(Boolean),
   `outlined continuation action sits beside the quiet conversation link at ${width}px: ${JSON.stringify(measured)}`);
  await capture('.project-progress-dialog',`${theme}-${width}`);
 }
 await js(`(${primaryAction}).click()`);
 await wait(`!!document.querySelector('.extension-resource-review')`);
 assert.match(await js(`document.querySelector('.extension-resource-review').textContent`),/核查交付材料/);
 for(const [width,theme] of layouts){
  await js(`document.querySelector('.app').classList.toggle('sidebar-collapsed',${width<600});document.documentElement.dataset.theme=${JSON.stringify(theme)}`);
  win.setContentSize(width,800);await wait(`innerWidth===${width}`);await js(frames);
  const geometry=await js(`(()=>{const body=document.querySelector('.project-progress-content'), r=body.getBoundingClientRect();
   const controls=[...body.querySelectorAll('.extension-resource-confirm button')].map(n=>n.getBoundingClientRect().toJSON());
   const readable=[...body.querySelectorAll('.extension-resource-review dd')].filter(n=>n.getClientRects().length)
    .every(n=>n.scrollWidth<=n.clientWidth+1&&n.scrollHeight<=n.clientHeight+1);
   return {scroll:body.scrollWidth,client:body.clientWidth,left:r.left,right:r.right,controls,readable};})()`);
  assert(geometry.scroll<=geometry.client+1&&geometry.readable&&geometry.controls.every(r=>r.left>=geometry.left&&r.right<=geometry.right),JSON.stringify(geometry));
  if(process.env.ASHUB_LAYOUT_DIAGNOSTICS==='1')console.log('progress confirmation',JSON.stringify({width,theme,...geometry}));
  await capture('.project-progress-dialog',`confirm-${theme}-${width}`);
  const bottom=await js(`(()=>{const body=document.querySelector('.project-progress-content');body.scrollTop=body.scrollHeight;
   const last=[...body.querySelectorAll('.extension-resource-review dd')].filter(n=>n.getClientRects().length).at(-1);
   const bars=body.querySelector('.extension-resource-confirm'), bounds=body.getBoundingClientRect();
   const controls=bars.getBoundingClientRect();
   return {scroll:body.scrollTop,actions:controls.toJSON(),body:bounds.toJSON(),last:!!last&&last.getBoundingClientRect().bottom<=controls.top};})()`);
  assert(bottom.last&&bottom.actions.top>=bottom.body.top&&bottom.actions.bottom<=bottom.body.bottom+1,JSON.stringify(bottom));
  if(width<=390)await capture('.project-progress-dialog',`confirm-tail-${theme}-${width}`);
  await js(`document.querySelector('.project-progress-content').scrollTop=0`);
 }
 const confirm='document.querySelector(".project-progress-dialog .extension-resource-confirm .p-btn-primary")';
 const cancel='document.querySelector(".project-progress-dialog .extension-resource-confirm .p-btn")';
 const notice='document.querySelector(".project-progress-dialog .plugins-message[role=status]")';
 const otherFocus='document.querySelector(".project-progress-dialog .project-dialog-head .project-manage")';
 const assertNoDispatch=()=>{
  assert(f.instances.every(instance=>instance.messages.length===0),'a failed confirmation does not dispatch a model');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM continuation').get().n,0,'a blocked POST cannot enable continuation');
 };
 const rejectConfirmation=async (width,moveFocus=false)=>{
  const previousCount=confirmations;
  const pending=Promise.withResolvers();holdConfirmation=pending.resolve;
  win.focus();win.webContents.focus();
  await js(`(${confirm}).focus()`);
  assert.equal(await js(`document.activeElement===(${confirm})`),true);
  pressEnter();
  const release=await pending.promise;
  try{
   await wait(`(${confirm}).disabled && document.activeElement!==(${confirm})`);
   if(moveFocus){
    await js(`(${otherFocus}).focus()`);
    assert(await js(`document.activeElement===(${otherFocus})`));
   }
  }finally{release({cancel:true});}
  await wait(`!(${confirm}).disabled && (${notice}).textContent.includes('fetch')`);
  const state=await js(`(()=>{const n=${notice},active=document.activeElement;return {active:active.tagName,focusedNotice:active===n,
   visible:!!n.getClientRects().length,noticeText:n.textContent,keptOther:active===(${otherFocus})}})()`);
  console.log('failed confirmation',JSON.stringify({width,moveFocus,...state}));
  assert(state.visible,'the failed POST shows a visible status message');
  if(moveFocus)assert(state.keptOther,'a late failure must not steal focus from the progress close button');
  else assert(state.focusedNotice,'keyboard focus goes to the current confirmation error after a failed POST');
  await js(frames);
  assert.equal(confirmations,previousCount+1,'no automatic confirm retry');
  assertNoDispatch();
 };
 trackConfirmations=true;
 for(const width of [1100,320]){
  await js(`document.querySelector('.app').classList.toggle('sidebar-collapsed',${width<600})`);
  win.setContentSize(width,800);await wait(`innerWidth===${width}`);await js(frames);
  await rejectConfirmation(width);
 }
 await rejectConfirmation(320,true);
 // Leaving the failed preview and explicitly opening/confirming a new preview
 // are separate user actions. Cancel still does not send anything.
 await js(`(${cancel}).focus()`);pressEnter();
 await wait(`!(${confirm}) && !!(${primaryAction})`);
 assert.equal(confirmations,3);assertNoDispatch();
 trackConfirmations=false;
 await js(`(${primaryAction}).click()`);
 await wait(`!!(${confirm})`);
 trackConfirmations=true;
 await js(`(${confirm}).focus()`);pressEnter();
 await wait(`document.querySelector('.extension-resource-detail')?.textContent.includes('自动接续：已开启')`);
 assert.equal(confirmations,4,'the original successful flow sends exactly one explicit confirm');
 assert.match(await js(`document.querySelector('.extension-resource-status').textContent`),/简报已准备，待派发/);
 assert(await js(`!!(${primaryAction})`),'enabled plan retains its primary control');
 plan.steps[0].attempts[0].dispatchPhase='started';
 db.prepare('UPDATE work SET data=? WHERE project=? AND owner=? AND name=?').run(JSON.stringify(plan),project,owner,'evidence-review');
 await wait(`document.querySelector('.extension-resource-status')?.textContent==='派发待核对'`,250);
 assert.match(await js(`document.querySelector('.extension-resource-detail').textContent`),/自动接续：已暂停/);
 assert.equal(await js(`!!(${primaryAction})`),false,'unresolved dispatch does not offer a continuation action');
 assert.equal(f.instances[0].messages.length,0,'ambiguous dispatch does not start a model');
 const {dispatchId}=f.e.load('src/services/conversation-service.ts');
 const {requestKey,message}=plan.steps[0].attempts[0];
 const hostTask=f.collaboration.create(owner,member,message,message,dispatchId(owner,requestKey),{projectId:project,requestKey});
 f.collaboration.start(hostTask.id);
 // The panel now reads passively. Simulate the normal durable link from work
 // dispatch, rather than requiring the read-only UI to recover a receipt.
 plan.steps[0].attempts[0].taskId=hostTask.id;
 db.prepare('UPDATE work SET data=? WHERE project=? AND owner=? AND name=?').run(JSON.stringify(plan),project,owner,'evidence-review');
 await wait(`document.querySelector('.extension-resource-status')?.textContent==='成员正在执行'`,250);
 const recoveredDetail=await js(`document.querySelector('.extension-resource-detail').textContent`);
 assert.match(recoveredDetail,/自动接续：已暂停/);
 assert.doesNotMatch(recoveredDetail,/派发结果未确认/);
 assert.equal(await js(`(${primaryAction})?.textContent`),'恢复接续');
 // Polling now inserts another plan for the same coordinator ahead of the
 // focused row. The original link must be rebuilt without losing focus or
 // jumping to the first link for this conversation.
 const linkFor=title=>`[...document.querySelectorAll('.project-progress-dialog .extension-resource-row')].find(r=>r.querySelector('h3').textContent===${JSON.stringify(title)})?.querySelector('a')`;
 await js(`{ const link=${linkFor('evidence-review')}; link.focus(); window.beforeProgressPoll=link; }`);
 assert(await js('document.activeElement===window.beforeProgressPoll'));
 const localPlan={spec:{goal:'Fixture local step'},goal:'Fixture local step',steps:[{id:'local-check',executor:{kind:'python'},dependsOn:[],attempts:[{id:'persisted-without-receipt'}]}]};
 db.prepare('INSERT INTO work VALUES(?,?,?,?)').run(project,owner,'second-plan',JSON.stringify(localPlan));
 await wait(`(${linkFor('second-plan')})?.closest('article').textContent.includes('本地执行未确认 · local-check')`,250);
 assert(await js(`window.beforeProgressPoll.isConnected===false && document.activeElement===(${linkFor('evidence-review')}) && document.activeElement!==(${linkFor('second-plan')})`));
 assert.equal(await js(`document.activeElement.getAttribute('href')`),`/${owner}`);
 // End a synthetic plan while the panel is open, then navigate through actual buttons.
 localPlan.steps[0].attempts[0].review={decision:'accepted'};
 db.prepare('UPDATE work SET data=? WHERE project=? AND owner=? AND name=?').run(JSON.stringify(localPlan),project,owner,'second-plan');
 const filter=label=>`[...document.querySelectorAll('.project-progress-dialog .resource-view-filter')].find(b=>b.firstElementChild?.textContent===${JSON.stringify(label)})`;
 const nav=label=>`[...document.querySelectorAll('.project-progress-dialog .extension-resource > .extension-resource-actions > button')].find(b=>b.textContent===${JSON.stringify(label)})`;
 await wait(`!(${linkFor('second-plan')}) && (${filter('已结束')})?.lastElementChild.textContent==='1'`,250);
 const seed=db.prepare('INSERT INTO work VALUES(?,?,?,?)');
 db.exec('BEGIN');
 for(let i=0;i<100;i++)seed.run(project,owner,`fixture-ended-${i}`,JSON.stringify(localPlan));
 db.exec('COMMIT');
 await js(`(${filter('已结束')}).focus()`);pressEnter();
 await wait(`(${filter('已结束')})?.getAttribute('aria-pressed')==='true' && !!(${linkFor('fixture-ended-99')}) && !(${linkFor('evidence-review')})`);
 assert.equal(await js(`!!(${linkFor('second-plan')})`),false,'oldest ended record is not on the first page');
 await wait(`!!(${nav('下一页')})`);
 await js(`(${nav('下一页')}).focus()`);pressEnter();
 await wait(`!!(${linkFor('second-plan')}) && !(${linkFor('fixture-ended-99')}) && !!(${nav('上一页')})`);
 assert.equal(await js(`(${filter('已结束')}).getAttribute('aria-pressed')`),'true');
 assert(await js(`(${progressPanel}).contains(document.activeElement)`),'paging keeps keyboard focus inside the modal');
 assert.equal(await js(`(${linkFor('second-plan')}).closest('article').querySelector('.resource-row-tools > .resource-delete-one')?.textContent`),'删除');
 await js(`(${nav('上一页')}).focus()`);pressEnter();
 await wait(`!!(${linkFor('fixture-ended-99')}) && !(${linkFor('second-plan')})`);
 await js(`(${filter('当前计划')}).focus()`);pressEnter();
 await wait(`(${filter('当前计划')})?.getAttribute('aria-pressed')==='true' && !!(${linkFor('evidence-review')}) && !(${linkFor('second-plan')})`);
 await js(closeProgress);await wait(`!document.querySelector('.project-progress-dialog')`);
 await js(`document.querySelector('.app').classList.remove('sidebar-collapsed')`);
 win.setContentSize(900,800);await wait('innerWidth===900');
 await js(openProgress(emptyProject));
 await wait(`!!(${progressPanel}) && (${progressPanel}).textContent.includes('还没有协作计划')`);
 const deleted=await f.api('/api/projects',{action:'delete',id:emptyProject});
 assert.equal(deleted.status,200);
 await js(`document.dispatchEvent(new CustomEvent('ash:host-state-changed',{detail:{domains:['projects']}}))`);
 await wait(`!(${progressPanel}) && !${groupFor(emptyProject)}`);
 assert.equal(await js('document.activeElement.id'),'sidebar-view-select','deleting the open project falls back to sidebar focus');
 await js(`window.workflowFixtureRequest={id:${JSON.stringify(member)},requestId:'target-request'};${openProgress(project)}`);
 const requestLink='document.querySelector(".project-progress-dialog .extension-resource-link")';
 await wait(`(${requestLink})?.textContent==='查看请求'`);
 await js(`(${requestLink}).click()`);
 await wait(`location.pathname==='/${member}/'&&!document.querySelector('.project-progress-dialog')`);
 // Same-session unrelated card first, then the matching card after replay would settle.
 await js(`globalThis.approvalClicks=0;globalThis.addFixtureCard=id=>{
  const stream=document.querySelector('session-view[session-id="${member}"] .session-stream');
  const card=document.createElement('div');card.className='permission-card';card.dataset.sessionId=${JSON.stringify(member)};card.dataset.requestId=id;
  const control=document.createElement('button');control.textContent='Fixture approve';control.onclick=()=>approvalClicks++;card.append(control);stream.append(card);
 };addFixtureCard('other-request');setTimeout(()=>addFixtureCard('target-request'),120)`);
 await wait(`document.activeElement.dataset.requestId==='target-request'`);
 assert.equal(await js('approvalClicks'),0,'locating a request never activates its control');
 await js(`workflowFixtureRequest.requestId='missing-request';${openProgress(project)}`);
 await wait(`(${requestLink})?.textContent==='查看请求'`);await js(`(${requestLink}).click()`);
 await wait(`document.body.textContent.includes('此请求已处理或不再可用。')`,180);
 await js(`window.workflowFixtureRequest=null;`);
 console.log('PASS workflow request link targets the exact card, never clicks approval, and reports an unavailable request');
 await js(`{ const toggle=${projectToggle(project)}; if(toggle.getAttribute('aria-expanded')==='true')toggle.click(); } (${projectEntry(project)}).click()`);
 await wait(`!!(${progressPanel}) && (${progressPanel}).textContent.includes('evidence-review')`);
 await js(`(async()=>{const {features}=await import('/js/extensions/feature-state.js'); window.originalWorkflowCatalog=features.snapshot();
  const snapshot=features.snapshot(), feature=snapshot.features.find(f=>f.id===${JSON.stringify(f.feature.id)});
  feature.projectResources=[{id:'alternate-workflow-view',placement:'project-progress'}]; features.apply(snapshot);features.emit();
 })()`);
 await wait(`!document.querySelector('.project-progress-dialog') && (${projectEntry(project)}).hidden && !${groupFor(project)}.querySelector('.project-workflows').hidden && document.activeElement===(${projectMore(project)})`);
 await js(`(async()=>{const {features}=await import('/js/extensions/feature-state.js');features.apply(originalWorkflowCatalog);features.emit()})()`);
 await wait(`(${projectEntry(project)}).dataset.state==='running'`);
 await js(`(${projectEntry(project)}).click()`);
 await wait(`!!(${progressPanel}) && (${progressPanel}).textContent.includes('evidence-review')`);
 await js(`import('/js/extensions/feature-state.js').then(({features})=>features.setEnabled(${JSON.stringify(f.feature.id)},false))`);
 await wait(`!document.querySelector('.project-progress-dialog') && (${projectEntry(project)}).hidden && document.activeElement===(${projectToggle(project)})`);
 await openManagement(project);
 console.log('PASS collaboration progress: sidebar-only entry, project scope, light/dark 1100/390/320px list and confirmation, keyboard filtering and paging, focus recovery, project deletion and plugin disable');
}finally{clearTimeout(timeout);win?.destroy();db?.close();await f?.hub.shutdown();}}).then(()=>app.exit(0),e=>{console.error(e);app.exit(1)});
