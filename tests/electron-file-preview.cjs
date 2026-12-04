const {app,BrowserWindow}=require('electron');
const {fixture,scenarios,reviewScenarios}=require('./file-preview-fixture.cjs');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const assert=require('node:assert/strict');

async function previewKeyboard(win) {
 const js=code=>win.webContents.executeJavaScript(code);
 const wait=async predicate=>{
  for(let i=0;i<100;i++){if(await js(predicate))return;await new Promise(resolve=>setTimeout(resolve,20));}
  throw Error('Preview keyboard timed out: '+predicate);
 };
 const key=(keyCode,modifiers=[])=>{
  win.webContents.sendInputEvent({type:'keyDown',keyCode,modifiers});
  if(keyCode==='Enter')win.webContents.sendInputEvent({type:'char',keyCode:'\r',modifiers});
  win.webContents.sendInputEvent({type:'keyUp',keyCode,modifiers});
 };
 await js(`(async()=>{
  document.getElementById('original').focus();shortcutEffects.length=0;
  globalThis.pendingReveals=0;
  await AsHubFilePreview.open({url:'/artifact?path=page.html',name:'page.html',lang:'en',
   nativeAction:()=>{pendingReveals++;return new Promise(resolve=>globalThis.finishReveal=resolve);}});
 })()`);
 win.show();win.focus();win.webContents.focus();
 await js(`document.querySelector('.artifact-preview button[title="View source"]').focus()`);
 key('Enter');
 await wait(`!!document.querySelector('.artifact-preview button[title="Page preview"]')`);
 const afterToggle = await js('({tag:document.activeElement.tagName,title:document.activeElement.title})');
 assert.deepEqual(afterToggle,{tag:'BUTTON',title:'Page preview'},'keyboard view switch retains focus on its action');
 key('Tab');
 assert(await js(`document.activeElement!==document.querySelector('.artifact-preview button[title="Page preview"]')`),'Tab still traverses natively');
 await js(`document.querySelector('.artifact-preview button[title="Show in folder"]').focus()`);
 key('Enter');
 await wait('pendingReveals===1');
 assert(await js(`document.querySelector('.artifact-preview button[title="Show in folder"]').disabled`),'async controls stay disabled until the result settles');
 key('Enter');
 await js('new Promise(requestAnimationFrame)');
 assert.equal(await js('pendingReveals'),1,'a pending action is not started again');
 await js('document.activeElement.blur()');
 assert.equal(await js('document.activeElement.tagName'),'BODY');
 key('W',['control']);
 key('Escape');
 await wait(`!document.querySelector('.artifact-preview')`);
 assert.deepEqual(await js('shortcutEffects'),[],'body-focus shortcuts are isolated while preview is open');
 assert.equal(await js('document.activeElement.id'),'original');
 await js('finishReveal()');
 key('Escape');
 await wait(`shortcutEffects.includes('cancel')`);
 assert.deepEqual(await js('shortcutEffects'),['cancel'],'Escape still belongs to the conversation after preview closes');
 console.log('PASS native HTML source toggle, Tab, pending action focus and Escape with body focus (no session shortcuts)');
}

app.setPath('userData',fs.mkdtempSync(path.join(os.tmpdir(),'ashub-file-preview-')));
const timer=setTimeout(()=>app.exit(1),90000);
app.whenReady().then(async()=>{
 let server,win;
 try {
  const f=await fixture();server=f.server;
  win=new BrowserWindow({show:false,width:1200,height:850,webPreferences:{contextIsolation:true,nodeIntegration:false}});
  win.webContents.on('console-message',(_,level,msg)=>{if(level>=2)console.error(msg);});
  await win.loadURL(f.url);
  console.log(await win.webContents.executeJavaScript('('+scenarios.toString()+')()'));
  const reviewErrors = await win.webContents.executeJavaScript('('+reviewScenarios.toString()+')()');
  if(reviewErrors.length)throw Error(reviewErrors.join('\n'));
  await previewKeyboard(win);
  const preview = code => win.webContents.executeJavaScript(code);
  const width = () => preview("document.querySelector('.artifact-preview-image').getBoundingClientRect().width");
  const zoomIn = "document.querySelector('.artifact-preview button[title=放大]').click()";
  await preview("AsHubFilePreview.open({url:'/artifact?path=NAV.SVG',name:'NAV.SVG',lang:'zh'})");
  for(let i=0;i<5;i++)await preview(zoomIn);
  const beforeNarrow = await width();
  win.setContentSize(390,844);
  for (let i=0;i<50 && await preview('innerWidth')!==390;i++) await new Promise(resolve=>setTimeout(resolve,20));
  if(await preview('innerWidth')!==390)throw Error('Narrow viewport not applied');
  await preview(zoomIn);
  const afterZoom = await width();
  if(afterZoom<=beforeNarrow)throw Error(`Narrowing the window made Zoom In shrink the SVG: ${beforeNarrow} -> ${afterZoom}`);
  await preview("document.querySelector('.artifact-preview button[title=适应窗口]').click()");
  if(await width()>390)throw Error('SVG did not refit to the narrowed viewport');
  console.log('PASS SVG viewport resize: zoom direction preserved and refit uses narrow width');
  const hasRemote=fs.existsSync(path.join(__dirname,'../remote/public'));
  if (!hasRemote) console.log('SKIP remote preview: remote/public is absent; checking the narrow desktop layout instead');
  else for(const asset of ['remote-style.css','remote-preview/file-preview.css','remote-preview/file-preview.js','remote-preview/file-preview-renderers.js']) {
   const response=await fetch(`${f.url}/${asset}`,{method:'HEAD'});assert.equal(response.status,200,`missing remote asset: ${asset}`);
  }
  await win.loadURL(f.url+(hasRemote?'?remote=1':''));
  await win.webContents.executeJavaScript("document.documentElement.dataset.theme='dark'");
  console.log(await win.webContents.executeJavaScript('('+scenarios.toString()+')()'));
  const mobileReview = await win.webContents.executeJavaScript('('+reviewScenarios.toString()+')()');
  if(mobileReview.length)throw Error(mobileReview.join('\n'));
  console.log(`PASS preview keyboard isolation, Unicode search and fitted image zoom (desktop/${hasRemote?'remote assets':'narrow desktop'})`);
  if(f.hits.some(([method,name])=>method==='GET' && ['large.txt','large.svg','large.html'].includes(name)))throw Error('large file was fetched');
  if(f.hits.some(([,name])=>name==='unrequested.css'||name==='unrequested.png'))throw Error('Static HTML preview requested a linked resource');
  if(f.hits.some(([,name])=>name==='svg-probe.png'))throw Error('SVG preview requested an external image');
  await win.webContents.executeJavaScript("AsHubFilePreview.open({url:'/artifact?path=report.md',name:'report.md',lang:'zh',pdfBase:'/vendor/pdfjs/'})");
  const screenshotDir=process.env.FILE_PREVIEW_SCREENSHOTS;
  const capture=async name=>{if(screenshotDir){fs.mkdirSync(screenshotDir,{recursive:true});fs.writeFileSync(path.join(screenshotDir,name),(await win.webContents.capturePage()).toPNG());}};
  await capture('ashub-file-preview-mobile.png');
  win.setSize(1200,850);
  await win.webContents.executeJavaScript("document.documentElement.dataset.theme='light';AsHubFilePreview.open({url:'/artifact?path=preview.pdf',name:'preview.pdf',lang:'en',pdfBase:'/vendor/pdfjs/'})");
  await capture('ashub-file-preview-desktop.png');
  win.webContents.sendInputEvent({type:'keyDown',keyCode:'ESC'});
  win.webContents.sendInputEvent({type:'keyUp',keyCode:'ESC'});
  await new Promise(resolve=>setTimeout(resolve,60));
  const escape = await win.webContents.executeJavaScript("({open:!!document.querySelector('.artifact-preview'),effects:shortcutEffects})");
  if(escape.open || escape.effects.length)throw Error('Native Escape must close only the preview: '+JSON.stringify(escape));
  console.log('PASS native Escape closes preview without interrupting the conversation');
  const popups=[];
  win.webContents.setWindowOpenHandler(({url})=>{popups.push(url);return {action:'deny'};});
  await win.webContents.executeJavaScript("globalThis.externalLinks=[];AsHubFilePreview.open({url:'/artifact?path=report.md',name:'report.md',openExternal:url=>externalLinks.push(url)})");
  const point=await win.webContents.executeJavaScript(`(()=>{const a=document.querySelector('a[href="https://example.invalid/docs"]');a.scrollIntoView();const r=a.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
  win.webContents.sendInputEvent({type:'mouseDown',button:'middle',clickCount:1,...point});
  win.webContents.sendInputEvent({type:'mouseUp',button:'middle',clickCount:1,...point});
  await new Promise(resolve=>setTimeout(resolve,100));
  const externalLinks=await win.webContents.executeJavaScript('externalLinks');
  if(popups.length || externalLinks.length!==1 || externalLinks[0]!=='https://example.invalid/docs')throw Error('Middle-click must use the system browser without an Electron child window: '+JSON.stringify({popups,externalLinks}));
  console.log('PASS native middle-click uses external browser adapter without child windows');

  clearTimeout(timer);win.destroy();server.close();app.exit(0);
 } catch(e) {console.error(e);win?.destroy();server?.close();app.exit(1);}
});
