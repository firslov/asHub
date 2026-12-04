// Real mobile DOM with synthetic HTTP only. No account, device or provider access.
const assert = require('node:assert/strict');
const fs = require('node:fs'), http = require('node:http'), path = require('node:path');
const { chromium, webkit } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = path.join(__dirname, 'public');
const source = { sessionId: 'leader', resourceId: 'progress-alpha-leader', pluginId: 'fixture-plugin' };
const group = { id: 'alpha', name: '隔离项目', sessionIds: ['leader'], activities:[{sessionId:'leader',state:'waiting',label:'隔离计划 · 等待成员交付'}] };
const current = { view: { refresh: false, actions: [{ id:'browse', label:'已结束（1）', values:{list:'ended'} }], rows:[{ title:'当前计划', actions:[] }] } };
const ended = { view: { refresh:false, actions:[], rows:[{title:'已结束的计划', actions:[]}] } };
const review = { id:'review', sourceId:'leader', recipientId:'worker', taskProfile:'inline-review', state:'completed' };
let online, postCount, statuses, pending, rejectTask, heldTask, expired, account;
const types = { '.js':'text/javascript', '.css':'text/css', '.html':'text/html', '.woff2':'font/woff2', '.svg':'image/svg+xml' };
const json = (res, data, status = 200) => { if (!res.destroyed && !res.writableEnded) { res.writeHead(status, {'Content-Type':'application/json'}); res.end(JSON.stringify(data)); } };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://fixture.invalid'), route = url.pathname.slice('/mobile/'.length);
  if (route === 'api/me') return json(res,{username:account});
  if (route === 'api/devices') {
    if (expired) return json(res,{error:'夹具账号已过期'},401);
    if (account==='fixture-next') return json(res,[{id:'legacy',name:'另一账号的电脑',online:true}]);
    return json(res,[{id:'fresh',name:'新设备',online},{id:'legacy',name:'旧设备',online:true}]);
  }
  if (route.endsWith('/rpc')) {
    let body=''; for await (const chunk of req) body+=chunk;
    const {op,args}=JSON.parse(body), legacy=route.includes('/legacy/');
    if (op==='capabilities') return json(res,{projects:true,tasks:true,pluginResources:!legacy});
    if (op==='project-groups') return json(res,[{...group,...(!legacy ? {progressSources:[source]} : {})}]);
    if (op==='sessions') return json(res,[{instanceId:'leader',title:'协调对话',projectId:'alpha'}]);
    if (op==='plugin-entries') return json(res,[]);
    if (op==='project-tasks') {
      if (!args.taskId) return json(res,[review]);
      if (rejectTask) { rejectTask=false; return json(res,{error:'暂时无法读取评审'},503); }
      if (!heldTask) { heldTask=res; return; }
      return json(res,{taskProfile:'inline-review',state:'completed',terminal:true,review:{summary:'最新评审 '+ 'W'.repeat(500),unresolved:['核查证据']}});
    }
    if (op==='plugin-resource') {
      if (args.receipt) return json(res,ended);
      if (!args.body) return json(res,current);
      assert.equal(args.body.action,'browse'); postCount++;
      return json(res,{state:'pending'});
    }
    if (op==='request-status') {
      statuses.push(args.requestId);
      if (postCount === 1 || postCount === 2) {
        // Hold the first poll. Subsequent polls are immediately pending so a
        // leaked loop is observable without waiting for the whole deadline.
        if (statuses.filter(id => id===args.requestId).length===1) { pending=res; return; }
        return json(res,{state:'pending'});
      }
      return json(res,{state:'done',result:{resourceReceipt:'fixture-receipt'}});
    }
    return json(res,{error:'Unknown fixture RPC'},404);
  }
  const file=path.resolve(root,route || 'index.html');
  if (!url.pathname.startsWith('/mobile/') || !file.startsWith(root+path.sep) || !fs.statSync(file,{throwIfNoEntry:false})?.isFile()) return res.writeHead(404).end();
  res.writeHead(200,{'Content-Type':types[path.extname(file)] || 'application/octet-stream'}); res.end(fs.readFileSync(file));
});
async function waitFor(predicate) {
  for (let i=0;i<150;i++) { if (predicate()) return; await new Promise(r=>setTimeout(r,20)); }
  assert.fail('Timed out waiting for fixture request');
}
async function test(engine, base) {
  online=true; postCount=0; statuses=[]; pending=null; rejectTask=false; heldTask=null; expired=false; account='fixture';
  const browser=await ({chromium,webkit})[engine].launch({headless:true});
  try {
    const width=engine==='webkit'?320:390;
    const page=await browser.newPage({viewport:{width,height:650},isMobile:true,hasTouch:true,serviceWorkers:'block'});
    page.setDefaultTimeout(6000);
    const errors=[]; page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',route=>route.request().url().startsWith(base)?route.continue():route.abort());
    await page.goto(base);
    const project=page.locator('[data-group-id="alpha"]'), modal=page.getByRole('dialog');
    const progress=project.getByRole('button',{name:'工作流',exact:true});
    const tasks=project.getByRole('button',{name:'协作任务',exact:true});
    const indicator=project.locator('.nav-workflow-signal');
    assert.equal(await indicator.count(),0,'registration alone does not imply active work');
    source.progress={running:2,confirmation:0};await page.evaluate(()=>refreshSessions());
    assert.equal(await indicator.getAttribute('data-state'),'running');
    let failGroups=true;const groupFault=async route=>{const p=route.request().postDataJSON();return failGroups&&p.op==='project-groups'?route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'fixture temporarily unavailable'})}):route.fallback();};
    await page.route('**/rpc',groupFault);await page.evaluate(()=>refreshSessions());assert.equal(await indicator.count(),0,'a failed status refresh must not present a cached count as live');
    failGroups=false;await page.unroute('**/rpc',groupFault);
    source.progress={running:1,confirmation:1};await page.evaluate(()=>refreshSessions());
    assert.match(await indicator.getAttribute('aria-label'),/需在桌面确认/);
    await indicator.focus();await page.keyboard.press('Enter');await modal.getByText('当前计划',{exact:true}).waitFor();await page.keyboard.press('Escape');await modal.waitFor({state:'hidden'});
    await page.waitForFunction(()=>document.activeElement?.dataset.navKey==='workflow:alpha');await indicator.tap();
    await modal.getByText('当前计划',{exact:true}).waitFor();assert.equal(postCount,0,'clicking a signal must not send an action');
    online=false;await page.evaluate(()=>refreshDevices());assert.equal(await indicator.count(),0,'offline work must not advertise its last-known signal');
    await page.locator('#modal-close').tap();assert.equal(await project.locator('.nav-work-status').count(),0,'offline must also clear the old textual activity');online=true;await page.evaluate(()=>refreshDevices());await indicator.tap();await modal.getByText('当前计划',{exact:true}).waitFor();
    delete source.progress;await page.evaluate(()=>refreshSessions());assert.equal(await indicator.count(),0);assert(await modal.isVisible());await page.locator('#modal-close').tap();
    await project.locator('.nav-group-toggle').tap();
    const beginProgress=async()=>{
      await progress.tap(); await modal.getByText('当前计划',{exact:true}).waitFor();
      pending=null; await modal.getByRole('button',{name:'已结束（1）'}).tap();
      await waitFor(()=>pending);
    };
    const stopAndCheck=async close=>{
      await beginProgress(); const atClose=statuses.length;
      await close(); json(pending,{state:'pending'});
      await page.waitForTimeout(1250); // Existing receipt loop sleeps one second.
      assert.equal(statuses.length,atClose,'leaving read-only progress must stop receipt polling');
      assert.equal(postCount,atClose,'leaving does not retry the browse action');
      assert.equal(await page.getByText('已结束的计划',{exact:true}).count(),0);
    };
    await stopAndCheck(async()=>{await page.locator('#modal-close').tap(); await modal.waitFor({state:'hidden'});});
    await stopAndCheck(async()=>{
      online=false; await page.evaluate(()=>refreshDevices());
      await modal.getByText('共享范围已变更或设备离线，请返回项目重新打开。').waitFor();
    });
    await page.locator('#modal-close').tap(); online=true; await page.evaluate(()=>refreshDevices());
    await progress.tap(); await modal.getByText('当前计划',{exact:true}).waitFor();
    await modal.getByRole('button',{name:'已结束（1）'}).tap(); await modal.getByText('已结束的计划',{exact:true}).waitFor();
    assert.equal(postCount,3); assert.equal(statuses.length,3);
    await page.locator('#modal-close').tap();
    await tasks.tap(); await modal.getByRole('button',{name:'已结束的任务（1）'}).tap();
    await modal.getByRole('button',{name:/只读评审/}).tap(); await waitFor(()=>heldTask);
    await modal.getByRole('button',{name:'返回任务列表'}).tap(); await modal.getByRole('button',{name:/只读评审/}).waitFor();
    json(heldTask,{taskProfile:'inline-review',state:'completed',terminal:true,review:{summary:'过期评审正文'}});
    rejectTask=true; await modal.getByRole('button',{name:/只读评审/}).tap();
    await modal.getByText('暂时无法读取评审').waitFor();
    await modal.getByRole('button',{name:'重试读取'}).tap(); await modal.getByText(/最新评审/).waitFor();
    assert.equal(await page.getByText('过期评审正文',{exact:true}).count(),0);
    assert(await modal.evaluate(e=>e.scrollWidth<=e.clientWidth+1),'long review wraps at mobile width');
    await page.locator('#modal-close').tap();
    await page.locator('#devices').selectOption('legacy');
    await page.waitForFunction(()=>groups[0]?.id==='alpha' && device==='legacy');
    if (await project.locator('.nav-group-toggle').getAttribute('aria-expanded')==='false') await project.locator('.nav-group-toggle').tap();
    await tasks.waitFor(); assert.equal(await progress.count(),0,'old device continues to expose only tasks');
    heldTask=null; await tasks.tap(); await modal.getByRole('button',{name:'已结束的任务（1）'}).tap();
    await modal.getByRole('button',{name:/只读评审/}).tap(); await waitFor(()=>heldTask);
    expired=true; await page.evaluate(()=>refreshDevices());
    await page.locator('#auth').waitFor(); await modal.waitFor({state:'hidden'});
    json(heldTask,{taskProfile:'inline-review',state:'completed',terminal:true,review:{summary:'上一账号的迟到正文'}});
    assert.equal(await page.getByText('上一账号的迟到正文',{exact:true}).count(),0);
    expired=false; account='fixture-next'; await page.reload();
    await page.waitForFunction(()=>user==='fixture-next' && device==='legacy');
    assert.equal(await page.getByText('上一账号的迟到正文',{exact:true}).count(),0);
    assert.deepEqual(errors,[]);
    console.log(`PASS ${engine} ${width}px: close/offline stop read-only browse polling; reconnect, task return/retry, long review, old-device navigation and expired-account isolation`);
  } finally { await browser.close(); }
}
server.listen(0,'127.0.0.1',async()=>{
  try { const base=`http://127.0.0.1:${server.address().port}/mobile/`;
    for (const engine of process.argv.slice(2).length ? process.argv.slice(2) : ['chromium','webkit']) await test(engine,base);
  } catch(error) { console.error(error);process.exitCode=1; }
  finally { server.closeAllConnections();server.close(); }
});
