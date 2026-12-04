// Desktop SPA with real Hub routes, isolated workspaces, and native browser input.
const assert = require('node:assert/strict'), { once } = require('node:events');
const { chromium, webkit } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { env, Bridge, root, path, fs } = require('./harness.cjs');
const e = env();
process.env.AGENT_SH_HOME = e.dir;
(async () => {
  const { startHub, rebuildReplay, routeEvent, owners } = e.load('src/hub.ts',
    'export const audit={startHub,rebuildReplay,routeEvent,owners:_replayOwners};').audit;
  const hub = startHub({ host:'127.0.0.1', port:0, webRoot:path.join(root,'web'), makeBridge:o=>new Bridge(o) });
  try {
    if (!hub.server.listening) await once(hub.server,'listening');
    const base = `http://127.0.0.1:${hub.server.address().port}`;
    async function seed(label) {
      const cwd = path.join(e.dir,label); fs.mkdirSync(cwd);
      fs.writeFileSync(path.join(cwd,'paper.html'), `<p>${label} ARTIFACT</p>`);
      const response = await fetch(base+'/sessions',{ method:'POST', body:JSON.stringify({cwd,kind:'agent'}) });
      assert(response.ok);
      const { instanceId:id } = await response.json();
      const turns = [{role:'user',content:`Request ${label}`},{role:'assistant',content:`Reply ${label}`}];
      const s = owners.get(id);
      await rebuildReplay(s,turns,await s.store.appendMessages(turns));
      return id;
    }
    function live(id) {
      const s = owners.get(id);
      for (const [name,payload] of [['agent:query',{query:'Attachment fixture'}],
        ['agent:response-segment',{text:'[Open attachment](paper.html)'}],['agent:processing-done',{}]]) {
        routeEvent(s,{name,payload});
      }
    }
    const failures = [];
    const drivers = { chromium, webkit };
    for (const engine of process.argv.length > 2 ? process.argv.slice(2) : Object.keys(drivers)) {
      const a = await seed(`A-${engine}`), b = await seed(`B-${engine}`), c = await seed(`C-${engine}`);
      const browser = await drivers[engine].launch({headless:true});
      try {
        const page = await browser.newPage({viewport:{width:1170,height:840},serviceWorkers:'block'});
        page.setDefaultTimeout(6000);
        const errors = [], turnRequests = [];
        page.on('pageerror',error=>errors.push(error.message));
        page.on('request',request=>{
          const route = new URL(request.url()).pathname;
          if (request.method()==='POST' && /\/(?:cancel|query)$/.test(route)) turnRequests.push(route);
        });
        await page.route('**/*',route=>route.request().url().startsWith(base+'/')?route.continue():route.abort());
        await page.goto(base);
        await page.waitForFunction(()=>getComputedStyle(document.getElementById('page-loader')).visibility==='hidden');
        const session = id=>page.locator(`session-view[session-id="${id}"]`);
        const link = id=>session(id).getByRole('link',{name:'Open attachment'});
        const dialog = page.locator('.artifact-preview');
        const open = id=>page.evaluate(async id=>(await import('/js/session-manager.js')).openTab(id),id);
        const closeTab = id=>page.evaluate(async id=>(await import('/js/session-manager.js')).closeTab(id),id);
        const focus = ()=>page.evaluate(()=>document.activeElement.id || document.activeElement.tagName);
        const expectFocus = id=>page.waitForFunction(id=>document.activeElement.id===id,id);
        const preview = async(id,label)=>{
          await link(id).focus(); await page.keyboard.press('Enter');
          await dialog.getByText(`${label}-${engine} ARTIFACT`,{exact:true}).waitFor();
        };
        await open(a); await session(a).getByText(`Request A-${engine}`,{exact:true}).waitFor(); live(a); await link(a).waitFor();
        await open(b); await session(b).getByText(`Request B-${engine}`,{exact:true}).waitFor(); live(b); await link(b).waitFor();
        await preview(b,'B');
        await open(b); await dialog.getByText(`B-${engine} ARTIFACT`,{exact:true}).waitFor();
        // Native browser session history; no replacement fake popstate event.
        await page.evaluate(()=>history.back()); await page.waitForURL(base+`/${a}/`); await link(a).waitFor();
        if (await dialog.count()) {
          console.log(`${engine}: Back activated A but left the B attachment open; focus=${await focus()}`);
          await page.keyboard.press('Escape'); await dialog.waitFor({state:'detached'});
          console.log(`${engine}: closing the stale attachment lands on ${await focus()}`);
          assert.fail('switching via browser Back must remove the previous attachment modal');
        }
        await expectFocus('query');
        await page.keyboard.type('Draft for A'); assert.equal(await page.locator('#query').inputValue(),'Draft for A');
        await preview(a,'A');
        await page.evaluate(()=>history.forward()); await page.waitForURL(base+`/${b}/`);
        await dialog.waitFor({state:'detached'}); await expectFocus('query');
        console.log(`PASS ${engine}: Back/Forward close the old modal, focus the new composer, and leave the same-session preview open`);

        await preview(b,'B');
        await page.evaluate(async ({b,c})=>(await import('/js/session-manager.js')).replaceSessionTab(b,c,'agent'),{b,c});
        await page.waitForURL(base+`/${c}/`); await dialog.waitFor({state:'detached'}); await expectFocus('query');
        await session(c).getByText(`Request C-${engine}`,{exact:true}).waitFor(); live(c); await link(c).waitFor();
        await preview(c,'C'); await closeTab(a); assert.equal(await dialog.count(),1,'closing a background tab leaves the active attachment alone');
        await closeTab(c); await page.waitForURL(base+'/');
        await dialog.waitFor({state:'detached'}); await expectFocus('no-session-cta');
        // Existing focus on a usable shell control must survive an ordinary activation.
        await page.locator('#sidebar-create').focus(); await open(a);
        await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
        assert.equal(await focus(),'sidebar-create');
        assert.deepEqual(turnRequests,[],'navigation does not submit or cancel a turn');
        assert.deepEqual(errors,[]);
        console.log(`PASS ${engine}: replacement, background close, last-tab empty view, and ordinary focus retention`);
      } catch (error) { failures.push(error); console.error(engine,error); }
      finally { await browser.close(); }
    }
    if (failures.length) throw Error(`${failures.length} desktop preview navigation checks failed`);
  } finally { await hub.shutdown(); }
})().catch(error=>{ console.error(error); process.exitCode=1; });
