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
 const plan={spec:{goal:'核查交付材料并完成复核'},goal:'核查交付材料并完成复核，不扩大原有工作范围',steps:[{id:'one',member,dependsOn:[],attempts:[{id:'uncertain'}]}]};
 db.prepare('INSERT INTO work VALUES(?,?,?,?)').run(project,owner,'evidence-review',JSON.stringify(plan));
 win=new BrowserWindow({show:false,width:1100,height:850,webPreferences:{contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
 win.webContents.on('console-message',e=>{if(e.level==='error')console.error(e.message)});
 const js=code=>win.webContents.executeJavaScript(code).catch(e=>{throw Error(code+' :: '+e.message)}),wait=async (code,tries=150)=>{for(let i=0;i<tries;i++){if(await js(code))return;await delay(30)}throw Error('Timed out: '+code)};
 await win.loadURL(f.base);win.show();
 await js(`(async()=>{localStorage.setItem('ash.lang','zh');(await import('/js/i18n.js')).setLang('zh')})()`);
 await js(`(async()=>{(await import('/js/projects.js')).showProjects(true)})()`);
 const openManagement=async id=>{
  const group=`document.querySelector('[data-project-group="${id}"]')`;
  await wait(`!!${group}?.querySelector('.project-more')`);
  await js(`${group}.querySelector('.project-heading .project-more').click();${group}.querySelector('.project-manage').click()`);
  await wait(`!!document.querySelector('dialog[open] .project-progress-button:not([hidden])')`);
 };
 const openProgress=`document.querySelector('dialog[open] .project-progress-button').click()`;
 const closeProgress=`document.querySelector('.project-progress-dialog .project-manage').click()`;
 const frames=`document.fonts.ready.then(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))`;
 const capture=async (selector,name)=>{
  const box=await js(`(()=>{const {left,top,right,bottom}=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:Math.floor(left),y:Math.floor(top),width:Math.ceil(right)-Math.floor(left),height:Math.ceil(bottom)-Math.floor(top)}})()`);
  fs.writeFileSync(path.join(os.tmpdir(),`ashub-collaboration-${name}.png`),(await win.webContents.capturePage(box)).toPNG());
 };
 await openManagement(emptyProject);
 assert.equal(await js(`!!document.querySelector('.extension-menu[aria-label="项目协作"],.extension-menu[aria-label="协作进度"]')`),false);
 await js(openProgress);
 await wait(`document.querySelector('.project-progress-dialog .extension-resource-note')?.textContent.includes('还没有协作计划')`);
 assert.equal(await js(`document.querySelectorAll('.project-progress-dialog .extension-resource button,.project-progress-dialog .extension-resource-row').length`),0);
 await js(closeProgress);
 await wait(`!document.querySelector('.project-progress-dialog')`);
 await js(`document.querySelector('dialog[open] .project-dialog-head .project-manage').click()`);
 await wait(`!document.getElementById('project-dialog-title')`);
 await openManagement(project);
 await js(frames);
 assert(await js(`(()=>{
  const b=document.querySelector('.project-progress-button'), cwd=document.querySelector('.project-field:has(input[name=cwd])'), picker=document.querySelector('.project-picker');
  const r=b.getBoundingClientRect(), c=cwd.getBoundingClientRect(), p=picker.getBoundingClientRect();
  return b.type==='button'&&b.getAttribute('aria-label')==='协作进度'&&r.top>=c.bottom&&r.bottom<=p.top&&Math.abs(r.width-c.width)<1;
 })()`),'progress is a full-width secondary entry before the member picker');
 await capture('.project-progress-button','entry');
 await js(`document.querySelector('dialog[open] .project-field input').value='未保存标题';${openProgress}`);
 await wait(`document.querySelector('.project-progress-dialog .extension-resource-row')?.textContent.includes('evidence-review')`);
 await js(closeProgress);
 await wait(`!document.querySelector('.project-progress-dialog')`);
 assert.equal(await js(`document.querySelector('dialog[open] .project-field input').value`),'未保存标题');
 assert.equal(await js(`document.activeElement.classList.contains('project-progress-button')`),true);
 await js(openProgress);
 await wait(`document.querySelector('.project-progress-dialog .extension-resource-row')?.textContent.includes('evidence-review')`);
 assert.equal(await js(`document.querySelectorAll('.extension-resource-row button').length`),1);
 for(const [width,theme] of [[1100,'light'],[390,'light'],[320,'dark']]){
  win.setContentSize(width,720);await wait(`innerWidth===${width}`);
  await js(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`);await js(frames);
  assert(await js(`(()=>{
   const row=document.querySelector('.extension-resource-row'), r=row.getBoundingClientRect();
   const action=row.querySelector('button'), a=action.getBoundingClientRect(), link=row.querySelector('a').getBoundingClientRect();
   const detail=row.querySelector('.extension-resource-detail').getBoundingClientRect();
   return action.textContent==='开启自动接续'&&Math.abs(a.right-r.right)<1&&a.height>=34&&a.top>=detail.bottom&&link.right<a.left&&
     link.top<a.bottom&&link.bottom>a.top&&getComputedStyle(action).backgroundColor==='rgba(0, 0, 0, 0)';
  })()`),'outlined continuation action sits beside the quiet conversation link at '+width+'px');
  await capture('.project-progress-dialog',`${theme}-${width}`);
 }
 await js(`document.querySelector('.extension-resource-row button').click()`);
 await wait(`!!document.querySelector('.extension-resource-review')`);
 assert.match(await js(`document.querySelector('.extension-resource-review').textContent`),/核查交付材料/);
 for(const width of [1100,390,320]){
  await js(`document.querySelector('.app').classList.toggle('sidebar-collapsed',${width<600})`);
  win.setContentSize(width,800);await wait(`innerWidth===${width}`);
  await js(`document.fonts.ready.then(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))`);
  assert(await js(`(()=>{const p=document.querySelector('.project-progress-dialog[open]');return p.scrollWidth<=p.clientWidth+1&&[...p.querySelectorAll('button')].filter(b=>b.offsetWidth).every(b=>b.getBoundingClientRect().right<=p.getBoundingClientRect().right+1)})()`),'confirmation fits '+width);
 }
 await js(`Array.from(document.querySelectorAll('.extension-resource button')).find(b=>b.textContent==='确认').click()`);
 await wait(`document.querySelector('.extension-resource-row')?.textContent.includes('等待你的决定')`);
 assert.equal(await js(`document.querySelectorAll('.extension-resource-row button').length`),1);
 assert.equal(f.instances[0].messages.length,0,'ambiguous dispatch does not start a model');
 await js(`document.querySelector('.app').classList.add('sidebar-collapsed')`);
 for(const theme of ['light','dark']){await js(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`);await delay(250);assert(await js(`(()=>{const p=document.querySelector('.project-progress-dialog[open]'),r=p.getBoundingClientRect();return document.elementFromPoint(r.x+r.width/2,r.y+100)?.closest('.project-progress-dialog')===p})()`),'progress must be above the management dialog');fs.writeFileSync('/tmp/ashub-project-continuation-'+theme+'.png',(await win.webContents.capturePage()).toPNG());}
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
 console.log('PASS collaboration progress: management entry, project-scoped empty state, preserved edit draft, explicit confirmation, 320/390px layout, light/dark, and Open conversation focus across polling');
}finally{clearTimeout(timeout);win?.destroy();db?.close();await f?.hub.shutdown();}}).then(()=>app.exit(0),e=>{console.error(e);app.exit(1)});
