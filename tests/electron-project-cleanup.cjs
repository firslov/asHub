// Real project-scoped renderer, plugin confirmation and ledger. All projects,
// files, sessions and grants are fixtures; no real provider or profile is used.
const { app, BrowserWindow } = require('electron');
const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const assert = require('node:assert/strict');
const { setup, delay } = require('./project-continuation-fixture.cjs');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-cleanup-ui-'));
app.setPath('userData', profile);
app.on('window-all-closed', () => {});
let f, win, db;
const watchdog = setTimeout(() => { console.error('Project cleanup UI timed out'); app.exit(1); }, 50000);
app.whenReady().then(async () => {
  let code = 1;
  try {
    f = await setup();
    const session = async () => (await f.api('/sessions', { cwd: f.e.dir, kind: 'agent' })).value.instanceId;
    const owner = await session(), member = await session();
    const project = (await f.api('/api/projects', { action: 'create', name: '研究样例', cwd: f.e.dir, add: [owner, member] })).value[0].id;
    db = new DatabaseSync(path.join(f.e.dir, 'hub-sessions', 'plugin-data', encodeURIComponent(f.feature.pluginId), 'work.sqlite'));
    const running = f.collaboration.create(owner, member, 'test task', 'test task'); f.collaboration.start(running.id);
    const seed = (name, kind = 'idle') => {
      const step = { id: 'verify', dependsOn: [], member, attempts: [] };
      if (kind === 'running') step.attempts.push({ id: 'dispatch', taskId: running.id });
      if (kind === 'legacy') step.attempts.push({ id: 'previous-attempt', dispatchPhase: 'started' }); // No linked receipt or generation.
      if (kind === 'ended') { delete step.member; step.executor = { kind: 'python' };
        step.attempts.push({ id: 'local-' + name, localReceipt: { state: 'completed' }, review: { decision: 'accepted' } }); }
      const goal = '独立核对样例数据。';
      db.prepare('INSERT INTO work VALUES(?,?,?,?)').run(project, owner, name, JSON.stringify({ ...(kind === 'legacy' ? {} : { generation: randomUUID() }), goal, spec: { goal }, steps: [step] }));
    };
    seed('待整理甲'); seed('待整理乙'); seed('执行中', 'running'); seed('旧派发未确认', 'legacy'); seed('已结束甲', 'ended'); seed('已结束乙', 'ended');
    const stored = () => db.prepare('SELECT name FROM work WHERE project=? AND owner=? ORDER BY name').all(project, owner).map(r => r.name);
    win = new BrowserWindow({ show: false, width: 1024, height: 800, webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, ({ url }, done) => done({ cancel: new URL(url).origin !== f.base }));
    const js = code => win.webContents.executeJavaScript(code);
    const wait = async test => { for (let i = 0; i < 180; i++) { if (await js(test)) return; await delay(30); } throw Error('Timed out: ' + test); };
    const panel = '.project-progress-dialog[open]';
    const $ = selector => `document.querySelector(${JSON.stringify(panel + ' ' + selector)})`;
    const click = async selector => { await wait(`${$(selector)} && !${$(selector)}.disabled`); await js(`${$(selector)}.focus(); ${$(selector)}.click()`); };
    const many = selector => `[...document.querySelectorAll(${JSON.stringify(panel + ' ' + selector)})]`;
    const choose = '.resource-selection-entry', all = '.resource-selection-all input', boxes = '.resource-selection-item input';
    const apply = '.resource-selection-delete', yes = '.extension-resource-confirm .p-btn-danger', no = '.extension-resource-confirm .p-btn';
    const direct = title => `.resource-delete-one[aria-label="删除记录：${title}"]`;
    await win.loadURL(f.base); win.show();
    await js(`(async()=>{(await import('/js/i18n.js')).setLang('zh'); (await import('/js/projects.js')).showProjects(true);})()`);
    // Filter metadata presents existing actions, never invents a request or silently chooses between two targets.
    await js(`(async()=>{const {validateResourceView}=await import('/js/extensions/resource-view.js');const current={action:'current',active:true,label:'Current',count:2},ended={action:'ended',active:false,label:'Ended',count:0},a={id:'ended',label:'Ended',values:{}};
      validateResourceView({rows:[],actions:[],filters:[current,ended]});validateResourceView({rows:[],actions:[a]});
      for(const [filters,actions] of [[[current,{...ended,active:true}],[]],[[current,{...ended,count:-1}],[]],[[current,{...ended,action:'current'}],[]],[[current,ended],[a,a]]]){let rejected=false;try{validateResourceView({rows:[],actions,filters});}catch{rejected=true}if(!rejected)throw Error('Invalid filter view accepted');}})()`);
    const group = `document.querySelector('[data-project-group="${project}"]')`;
    await wait(`${group}?.querySelector('.project-workflows')?.hidden===false`);
    await js(`${group}.querySelector('.project-more').click();${group}.querySelector('.project-workflows').click()`);
    await wait(`${$(choose)} && ${many('.extension-resource-row')}.length===4`);
    const filters = '.resource-view-filter', otherFilter = filters + '[aria-pressed="false"]';
    const counts = () => js(`${many(filters)}.map(b=>[b.getAttribute('aria-pressed'),b.querySelector('.resource-view-filter-count').textContent])`);
    assert.deepEqual(await counts(), [['true','4'],['false','2']]);
    for (const [width,theme] of [[1100,'light'],[390,'light'],[320,'dark']]) {
      win.setContentSize(width,780); await wait(`innerWidth===${width}`);
      await js(`document.documentElement.dataset.theme='${theme}';document.fonts.ready.then(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))).then(()=>Promise.all([...document.querySelectorAll('${panel} button')].flatMap(b=>b.getAnimations().filter(a=>Number.isFinite(a.effect.getComputedTiming().endTime)).map(a=>a.finished.catch(()=>{})))))`);
      assert(await js(`(()=>{const p=document.querySelector('${panel}'),g=${$('.resource-view-filters')},b=${$(choose)},buttons=[...g.children,b];const boxes=buttons.map(x=>x.getBoundingClientRect());return p.scrollWidth<=p.clientWidth+1&&buttons.every((x,i)=>x.clientWidth+1>=x.scrollWidth&&boxes[i].left>=0&&boxes[i].right<=innerWidth)&&boxes.every((v,i)=>boxes.slice(i+1).every(z=>v.right<=z.left+1||z.right<=v.left+1||v.bottom<=z.top+1||z.bottom<=v.top+1));})()`), `filter and cleanup controls fit at ${width}`);
      if (process.env.ASHUB_CLEANUP_SCREENSHOTS) fs.writeFileSync(path.join(process.env.ASHUB_CLEANUP_SCREENSHOTS, `progress-list-${theme}-${width}.png`), (await win.webContents.capturePage()).toPNG());
    }
    assert.equal(await js(`${$(direct('执行中'))}!==null`), true);
    await click(direct('旧派发未确认')); await wait(`${$(yes)}?.textContent==='确认删除'`);
    assert.equal(stored().length, 6, 'preview must not mutate');
    assert.match(await js(`${$('.extension-resource-review')}.textContent`), /旧派发未确认/);
    await click(no); await wait(`${$(direct('旧派发未确认'))}===document.activeElement`);
    await click(direct('旧派发未确认')); await click(yes); await wait(`${many('.extension-resource-row')}.length===3`);
    assert.equal(stored().includes('旧派发未确认'), false);
    assert.deepEqual(await counts(), [['true','3'],['false','2']]);
    await click(choose); await wait(`${$(all)}===document.activeElement`);
    assert.equal(await js(`${$(apply)}.disabled`), true);
    assert.equal(await js(`${many(boxes)}.length`), 3, 'running and idle records can both be selected');
    await click(boxes); assert.equal(await js(`${$(all)}.indeterminate`), true);
    await click(all); assert.equal(await js(`${many(boxes)}.filter(b=>b.checked).length`), 3);
    // Do not lose the same selection while reading a preview and cancelling.
    await click(apply); await wait(`${$(yes)}!==null`);
    await click(no); await wait(`${many(boxes)}.filter(b=>b.checked).length===3`);
    win.setContentSize(320, 780); await wait('innerWidth===320');
    await js(`document.documentElement.dataset.theme='dark'`); await delay(250);
    assert.equal(await js(`(()=>{const p=document.querySelector('${panel}'),t=${$('.resource-selection-toolbar')}; const b=t.getBoundingClientRect(),a=${$(apply)}.getBoundingClientRect(),c=${$('.resource-selection-cancel')}.getBoundingClientRect();return t.scrollWidth<=t.clientWidth+1 && p.scrollWidth<=p.clientWidth+1 && b.left>=0 && b.right<=innerWidth && Math.abs(a.top-c.top)<1;})()`), true);
    if (process.env.ASHUB_CLEANUP_SCREENSHOTS) fs.writeFileSync(path.join(process.env.ASHUB_CLEANUP_SCREENSHOTS, 'cleanup-selection-dark.png'), (await win.webContents.capturePage()).toPNG());
    await click(apply); await wait(`${$(yes)}!==null`);
    db.prepare("UPDATE work SET data=json_set(data,'$.goal',?) WHERE project=? AND owner=? AND name=?").run('已变更', project, owner, '待整理乙');
    await click(yes); await wait(`${$('.resource-selection-reload')}!==null`);
    assert.equal(stored().length, 5, 'stale item must prevent the entire batch');
    await click('.resource-selection-reload'); await click(choose); await click(all); await click(apply); await click(yes);
    await wait(`${many('.extension-resource-row')}.length===0 && ${$('.plugins-message')}.textContent.includes('已删除 3 项')`);
    assert.deepEqual(stored().sort(), ['已结束甲', '已结束乙'].sort());
    assert.deepEqual(await counts(), [['true','0'],['false','2']]);
    assert.equal(f.collaboration.get(running.id).state, 'running', 'deleting a plan does not cancel a running member');
    console.log('PASS legacy current-plan deletion, mixed idle and running selection, visible-page select all, Cancel and return focus, 320px layout, and stale atomic batch');
    await click(otherFilter);
    await wait(`${$(direct('已结束甲'))}!==null && document.activeElement.matches('.resource-view-filter[aria-pressed="true"]')`);
    assert.deepEqual(await counts(), [['false','0'],['true','2']]);
    await click(direct('已结束甲')); await click(yes); await wait(`${$(direct('已结束乙'))}!==null && ${many('.extension-resource-row')}.length===1`);
    assert.equal(stored().includes('已结束甲'), false);
    // Simulate receipt loss *after* the local Hub commits the second single delete.
    await js(`(()=>{const real=window.fetch; window.cleanupConfirmCalls=0;window.fetch=async(url,opts)=>{const res=await real(url,opts);if(String(url).includes('/ashub-project-progress?')&&opts?.body&&JSON.parse(opts.body).confirm){window.cleanupConfirmCalls++;if(res.ok)throw Error('test: reply lost');}return res;};})()`);
    await click(direct('已结束乙')); await click(yes); await wait(`${$('.resource-selection-reload')}!==null`);
    assert.match(await js(`${$('.plugins-message')}.textContent`), /核对删除结果/);
    await click('.resource-selection-reload'); await wait(`${many('.extension-resource-row')}.length===0 && (${$('.extension-resource-note')}?.textContent ?? '').includes('还没有协作计划')`);
    assert.deepEqual(stored(), []); assert.equal(await js('window.cleanupConfirmCalls'), 1);
    assert.equal(f.collaboration.get(running.id).state, 'running');
    assert.equal((await f.api('/sessions')).value.length, 2); assert(f.instances.every(b => b.messages.length === 0));
    console.log('PASS ended records individually removed; lost response recovers by read only, running task and conversations kept, no model dispatch');
    code = 0;
  } catch (err) { console.error(err); }
  finally {
    try { win?.destroy(); db?.close(); await f?.hub.shutdown(); }
    catch (err) { console.error(err); code = 1; }
    clearTimeout(watchdog); app.exit(code);
  }
}).catch(err => { console.error(err); app.exit(1); });
