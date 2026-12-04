// Real remote shell, HTTP/SSE, synthetic history and two loopback browser engines.
const assert = require('node:assert/strict');
const http = require('node:http'), fs = require('node:fs'), path = require('node:path');
const { chromium, webkit } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = path.join(__dirname, 'public');
const widths = { chromium: 390, webkit: 320 };
const types = { '.html':'text/html', '.js':'text/javascript', '.css':'text/css', '.woff2':'font/woff2', '.svg':'image/svg+xml' };
const previous = Array.from({length:8}, (_, i) => ({id:'old-'+i, role:'user', text:`第 ${i} 条早期消息\n` + '更早的内容。\n'.repeat(8)}));
const context = [
  {id:'c1', role:'user', text:'第一屏用户原文\n' + '这是正在阅读的段落。\n'.repeat(29)},
  {id:'c2', role:'assistant', text:'**第一屏助手原文**\n\n### 结果曲线\n\n收益：$x_1^2$，代码：`$x_1^2$`。\n\n[逐日净值 CSV]('+encodeURI('实验报告/净值.csv')+') · ![高清图]('+encodeURI('实验报告/曲线.png')+') · ![外部图片](https://example.invalid/chart.png)\n\n' + '正文并不是整理摘要。\n\n'.repeat(33), more:'detail-A', ts:Date.UTC(2026,11,2,10,9,45)},
];
const pageMeta = { before:'page-A', context, pinned:{id:'old-0',role:'user',text:'置顶的早期提问'}, boundary:'branch1:start', limited:true };
const pending = [], attempts = [];
let alphaLegacy = false;
function frame(res, name, payload = {}) { res.write(`data: ${JSON.stringify({meta:{name,ts:Date.now()},payload})}\n\n`); }
function reset(attempt, metadata = pageMeta) {
  const {res} = attempt;
  res.write('event: reset\ndata: {}\n\n');
  if (attempt.sid === 'alpha' && attempt.history === 'recent') {
    // Cover a legacy preview marker before the archived branch frame, with
    // and without subsequent paged metadata (publisher downgrade).
    frame(res, 'hub:history-window', {hasEarlier:true});
    frame(res, 'hub:branch-switched');
    if (!alphaLegacy) frame(res, 'hub:conversation-history', metadata);
  } else if (attempt.sid === 'legacy' && attempt.history === 'recent') frame(res,'hub:history-window',{hasEarlier:true});
  frame(res, 'agent:query', {query:attempt.sid+' 当前提问'});
  frame(res, 'agent:response-segment', {text:attempt.sid+' 当前回复'});
  frame(res, 'agent:processing-done');
  frame(res, 'hub:replay-done', {activity:false});
}
function json(res, value, status = 200) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {'Content-Type':'application/json'}); res.end(JSON.stringify(value));
}
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://fixture.test');
    if (!url.pathname.startsWith('/mobile/')) { res.writeHead(404).end(); return; }
    const route = url.pathname.slice('/mobile/'.length);
    if (route === 'api/me') return json(res,{username:'fixture'});
    if (route === 'api/devices') return json(res,[{id:'one',name:'测试设备',online:true}]);
    if (route === 'api/devices/one/events' && req.method === 'GET') {
      res.writeHead(200, {'Content-Type':'text/event-stream','Cache-Control':'no-cache'});
      const {session:sid,history,paged} = Object.fromEntries(url.searchParams);
      const attempt = {sid,history,paged,res}; attempts.push(attempt); reset(attempt); return;
    }
    if (route === 'api/devices/one/rpc') {
      let body = ''; for await (const part of req) body += part;
      const {op,args} = JSON.parse(body);
      if (op === 'sessions') return json(res,[{instanceId:'alpha',title:'分页会话'}, {instanceId:'beta',title:'另一会话'}, {instanceId:'legacy',title:'旧设备会话'}]);
      if (op === 'capabilities') return json(res,{artifacts:true});
      if (op === 'conversation-history') { pending.push({args,res}); return; }
      return json(res, {error:'fixture RPC not supported'}, 404);
    }
    const file = path.resolve(root, route || 'index.html');
    if (!file.startsWith(root + path.sep) || !fs.statSync(file,{throwIfNoEntry:false})?.isFile()) return res.writeHead(404).end();
    res.setHeader('Content-Type',types[path.extname(file)] || 'application/octet-stream'); res.end(fs.readFileSync(file));
  } catch (error) { json(res,{error:String(error)},500); }
});
async function untilRequest(count) {
  for(let n=0;n<150;n++) { if (pending.length >= count) return; await new Promise(r => setTimeout(r,20)); }
  throw Error(`Waiting for history request ${count}; received ${pending.length}`);
}
async function test(engine, base) {
  attempts.length = pending.length = 0; alphaLegacy = false;
  const browser = await (engine === 'webkit' ? webkit : chromium).launch({headless:true});
  try {
    const page = await browser.newPage({viewport:{width:widths[engine],height:690},hasTouch:true,isMobile:true,serviceWorkers:'block'});
    page.setDefaultTimeout(6500);
    const errors=[]; page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => route.request().url().startsWith(base) ? route.continue() : route.abort());
    const wait = async test => page.waitForFunction(test);
    const scroller = page.locator('#messages');
    const reachTop = () => scroller.evaluate(n => { n.dispatchEvent(new WheelEvent('wheel',{deltaY:-200})); n.scrollTop = 0; });
    const root = page.locator('.conversation-history');
    const earlier = root.getByRole('button', {name:'查看更早消息'});
    const detail = root.locator('.conversation-history-expand');
    const refresh = root.getByRole('button', {name:'重新同步对话'});
    const reply = (i, body, status) => json(pending[i].res, body, status);
    const a = () => attempts.filter(a => a.sid === 'alpha').at(-1);
    const select = async (label, sid) => {
      const entry = page.locator('#sessions').getByText(label,{exact:true}).first();
      if (!(await entry.isVisible())) await page.locator('#menu').tap();
      await entry.tap();
      await page.waitForFunction(sid => session === sid && streamReady, sid);
    };
    await page.goto(base);
    await page.locator('#sessions').getByText('分页会话',{exact:true}).waitFor();
    await select('分页会话','alpha');
    assert.equal(a().history,'recent'); assert.equal(a().paged,'1');
    assert.equal(await page.locator('.history-window').count(),0);
    assert.match(await root.innerText(), /第一屏用户原文/);
    assert.equal(await root.locator('strong').first().textContent(),'第一屏助手原文');
    const historicalResult=root.locator('[data-history-id="c2"] .reply');
    assert.equal(await historicalResult.locator('h3').count(),1);
    assert.equal(await historicalResult.locator('.katex').count(),1,'the actual paged history retains the rendered formula');
    assert.equal(await historicalResult.locator('code').textContent(),'$x_1^2$','a code sample is not math');
    const savedLinks=await historicalResult.locator('a[href]').evaluateAll(nodes=>nodes.map(n=>{const u=new URL(n.href);return [n.textContent,u.pathname,u.searchParams.get('session'),u.searchParams.get('path')]}));
    assert.deepEqual(savedLinks,[['逐日净值 CSV','/mobile/api/devices/one/artifact','alpha','实验报告/净值.csv'],['高清图','/mobile/api/devices/one/artifact','alpha','实验报告/曲线.png']]);
    assert(!((await historicalResult.innerText()).includes('%E')) && await historicalResult.locator('img').count()===0);
    const preview=await historicalResult.getByRole('link',{name:'逐日净值 CSV'}).evaluate(a=>{
      const old=globalThis.AsHubFilePreview;let result;
      try { globalThis.AsHubFilePreview={open:o=>{result=[o.name,new URL(o.url).searchParams.get('session'),o.current()]}};a.click();return result; }
      finally { globalThis.AsHubFilePreview=old; }
    });
    assert.deepEqual(preview,['净值.csv','alpha',true],'a saved file opens the authorized preview for the same shared conversation');
    assert.equal(await root.locator('time').getAttribute('datetime'),'2026-12-02T10:09:45.000Z');
    await scroller.getByText('alpha 当前回复',{exact:true}).waitFor();
    assert.equal(await scroller.evaluate(n=>n.scrollWidth <= n.clientWidth + 1), true);
    if (process.env.CHAT_UI_SCREENSHOTS) {
      await wait(() => document.querySelector('#sidebar').getBoundingClientRect().right <= 1);
      await reachTop();
      await page.screenshot({path:path.join(process.env.CHAT_UI_SCREENSHOTS,`${engine}-${widths[engine]}.png`)});
    }
    // Stop follow-bottom with a reading gesture before navigating to the top.
    await reachTop();
    await earlier.focus(); await page.keyboard.press('Enter'); await untilRequest(1);
    assert.deepEqual(pending[0].args,{session:'alpha',cursor:'page-A',mode:'before'});
    assert.equal(await earlier.getAttribute('aria-disabled'),'true');
    assert(await earlier.evaluate(b=>document.activeElement === b),'busy paging keeps keyboard focus');
    await page.keyboard.press('Enter'); // A second activation must not send another request.
    const anchor = await scroller.evaluate(n => {
      const item = n.querySelector('[data-history-id="c1"]');
      n.scrollTop += item.getBoundingClientRect().top - n.getBoundingClientRect().top + 56;
      return item.getBoundingClientRect().top;
    });
    reply(0,{messages:previous,before:'page-B'});
    await root.locator('[data-history-id="old-7"]').waitFor();
    assert(await earlier.evaluate(b=>document.activeElement === b && !b.hasAttribute('aria-disabled')),'a nonfinal page keeps its button focused and operable');
    assert.equal(pending.length,1,'one RPC while the history page is reading');
    assert.equal(await root.locator('[data-history-id="old-0"]').count(), 1, 'natural row replaces a duplicate pin');
    assert(Math.abs(await scroller.locator('[data-history-id="c1"]').evaluate(n=>n.getBoundingClientRect().top) - anchor) <= 2, 'prepend must use position at arrival, not at request start');
    const compact = (id, time) => frame(a().res,'hub:compaction-marker',{checkpointId:id,compactedAt:time,beforeTokens:91023,afterTokens:11023});
    compact('first', Date.UTC(2026,11,2,10,13));
    const firstCard = scroller.locator('.compaction-marker').first();
    await firstCard.locator('summary').tap();
    frame(a().res,'agent:tool-started',{name:'fixture',toolCallId:'between'});
    frame(a().res,'agent:tool-completed',{name:'fixture',toolCallId:'between'});
    compact('second', Date.UTC(2026,11,2,10,17));
    compact('second', Date.UTC(2026,11,2,10,17));
    await firstCard.getByText('本轮已整理 2 次').waitFor();
    assert.equal(await firstCard.locator('.cm-details dl:visible').count(),2);
    assert.equal(await scroller.locator('.compaction-marker').count(),1);
    frame(a().res,'agent:query',{query:'分页后仍有新消息'});
    frame(a().res,'agent:response-chunk',{blocks:[{type:'text',text:'新实时回复'}]});
    frame(a().res,'agent:response-done'); frame(a().res,'agent:processing-done');
    await scroller.getByText('新实时回复',{exact:true}).waitFor();
    frame(a().res,'agent:query',{query:'正在写入时停止'}); frame(a().res,'agent:processing-start');
    frame(a().res,'agent:response-chunk',{blocks:[{type:'text',text:'**未写完的部分**'}]});
    frame(a().res,'agent:response-segment',{text:'**未写完的部分**'}); frame(a().res,'agent:cancelled'); frame(a().res,'agent:processing-done');
    const stopped=scroller.locator('article.reply').filter({hasText:'未写完的部分'});
    await stopped.locator('.reply-stopped').waitFor();
    assert.equal(await stopped.locator('strong').textContent(),'未写完的部分');
    assert.equal(await scroller.locator('.reply-stopped').count(),1,'only the partial message is marked');
    assert.equal(await root.locator('[data-history-id="old-7"]').count(),1);
    reset(a());
    await wait(() => streamReady && !!document.querySelector('[data-history-id="old-7"]'));
    assert.equal(await root.locator('[data-history-id="old-7"]').count(),1,'same boundary replay preserves loaded pages');
    assert.equal(await detail.textContent(),'展开此回复');
    assert.equal(await detail.evaluate(b=>document.getElementById(b.getAttribute('aria-controls'))?.classList.contains('conversation-history-text')),true);
    assert(await detail.evaluate(b=>b.getBoundingClientRect().height>=44&&getComputedStyle(b).borderTopWidth==='0px'));
    if (process.env.CHAT_UI_SCREENSHOTS) {
      await detail.scrollIntoViewIfNeeded();
      await page.screenshot({path:path.join(process.env.CHAT_UI_SCREENSHOTS,`expand-${engine}-${widths[engine]}.png`)});
    }
    await detail.focus(); await page.keyboard.press('Enter'); await untilRequest(2);
    assert.deepEqual(pending[1].args,{session:'alpha',cursor:'detail-A',mode:'detail'});
    reply(1,{text:'\n\n**原文续段**',more:'detail-B'});
    await root.getByText('原文续段',{exact:true}).waitFor();
    assert.equal(await detail.textContent(),'继续展开');
    assert(await detail.evaluate(b=>document.activeElement === b && !b.hasAttribute('aria-disabled')),'partial expansion retains focus');
    await detail.tap(); await untilRequest(3); reply(2,{error:'missing'},404);
    await root.getByText(/不存在或不再共享/).waitFor();
    assert.equal(await detail.isVisible(),false); assert.equal(await refresh.isVisible(),false);
    await earlier.tap(); await untilRequest(4); reply(3,{error:'retry'},503);
    await root.getByText(/无法读取历史，请重试/).waitFor();
    await earlier.focus(); await page.keyboard.press('Enter'); await untilRequest(5);
    assert.deepEqual(pending[4].args,pending[3].args);
    reply(4,{error:'stale'},409); await root.getByText(/历史位置已失效/).waitFor();
    assert(await refresh.evaluate(b=>document.activeElement === b),'a stale page moves focus to resync');
    await refresh.tap();
    await page.waitForFunction(() => streamReady && !!document.querySelector('[data-history-id="old-7"]'));
    assert(attempts.filter(a=>a.sid==='alpha').length >= 2);
    assert(attempts.filter(a=>a.sid==='alpha').every(a=>a.history==='recent'&&a.paged==='1'));
    await earlier.waitFor(); await earlier.tap(); await untilRequest(6);
    assert.equal(pending[5].args.cursor, 'page-A', '409 resync supplies a new start without erasing already-visible prose');
    reply(5,{messages:previous,before:'page-B'});
    await earlier.waitFor({state:'visible'});
    await wait(() => document.querySelector('.conversation-history-action').getAttribute('aria-disabled') !== 'true');
    assert.equal(await root.locator('[data-history-id="old-7"]').count(),1);
    // A new branch invalidates the prior cursor and all visible paged material.
    reset(a(),{...pageMeta,boundary:'branch2:start',before:'page-C'});
    await wait(() => streamReady && !document.querySelector('[data-history-id="old-7"]'));
    await reachTop(); await earlier.tap(); await untilRequest(7);
    assert.equal(pending[6].args.cursor,'page-C');
    await page.locator('#menu').tap(); await select('另一会话','beta');
    reply(6,{messages:[{id:'late',role:'user',text:'迟到旧会话正文'}],before:null});
    assert.equal(await root.count(),0);
    assert.doesNotMatch(await scroller.innerText(), /迟到旧会话正文|第一屏用户原文/);
    await page.locator('#menu').tap(); await select('旧设备会话','legacy');
    assert.equal(await root.count(),0);
    await scroller.getByRole('button',{name:'查看完整历史与处理记录'}).tap();
    await page.waitForFunction(() => streamReady && !document.querySelector('.history-window'));
    assert.deepEqual(attempts.filter(a=>a.sid==='legacy').map(a=>[a.history,a.paged]),[['recent','1'],['all',undefined]]);
    await page.locator('#menu').tap(); await select('分页会话','alpha');
    assert.equal(await root.count(), 1);
    const oldAttempt = a(); alphaLegacy = true;
    oldAttempt.res.end();
    const legacyAction = scroller.getByRole('button',{name:'查看完整历史与处理记录'});
    await legacyAction.waitFor();
    await wait(() => streamReady);
    assert.notEqual(a(), oldAttempt);
    assert.equal(await root.count(),0);
    assert.equal(await page.locator('.history-window').count(),1,'keep the fallback across the replayed branch frame');
    await scroller.evaluate(n => { n.dispatchEvent(new WheelEvent('wheel',{deltaY:-120})); n.scrollTop = 0; });
    await legacyAction.tap();
    await wait(() => streamReady && !document.querySelector('.history-window'));
    assert.equal(a().history,'all'); assert.equal(a().paged, undefined);
    alphaLegacy = false;
    await page.locator('#menu').tap(); await select('另一会话','beta');
    await page.locator('#menu').tap(); await select('分页会话','alpha');
    const modern = { ...pageMeta, canonical:true, pinned:undefined, boundary:'modern' };
    const c3 = {id:'c3', role:'user', text:context[0].text};
    const c4 = {id:'c4', role:'assistant', text:'重连收到的新答复'};
    const rowIds = () => root.locator('.conversation-history-rows > [data-history-id]').evaluateAll(rows=>rows.map(row=>row.dataset.historyId));
    reset(a(),modern);
    await wait(() => streamReady && !!document.querySelector('[data-history-id="c1"]'));
    reset(a(),{...modern,context:[context[1],c3],before:'page-new'});
    await wait(() => streamReady && !!document.querySelector('[data-history-id="c3"]'));
    assert.deepEqual(await rowIds(),['c2','c3'],'an unexpanded window rolls forward without accumulating history');
    await reachTop(); await earlier.tap(); await untilRequest(8);
    assert.equal(pending[7].args.cursor,'page-new');
    reply(7,{messages:[context[0]],before:'page-more'});
    await root.locator('[data-history-id="c1"]').waitFor();
    reset(a(),{...modern,context:[c3,c4],before:'page-next'});
    await wait(() => streamReady && !!document.querySelector('[data-history-id="c4"]'));
    assert.deepEqual(await rowIds(),['c1','c2','c3','c4'],'loaded pages and distinct same-text messages survive reconnect');
    await reachTop(); await earlier.focus(); await page.keyboard.press('Enter'); await untilRequest(9);
    assert.equal(pending[8].args.cursor,'page-more');
    reply(8,{messages:[{id:'first-ever',role:'user',text:'最早的原文'},
      {id:'saved-answer',role:'assistant',text:'已保存的答复',activity:{count:1,cursor:'saved-tool'}}],before:null});
    await root.locator('[data-history-id="first-ever"]').waitFor();
    assert.equal(await earlier.count(),0,'no more paging control on the final page');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.historyId),'first-ever','final page moves focus to the first row');
    const activity=root.locator('[data-history-id="saved-answer"] .history-activity');
    assert.equal(await activity.getAttribute('open'),null);
    assert.equal(pending.length,9,'collapsed tool cards do not fetch');
    await activity.locator('summary').tap(); await untilRequest(10);
    assert.deepEqual(pending[9].args,{session:'alpha',cursor:'saved-tool',mode:'detail'});
    reply(9,{records:[{id:'t1',name:'read_file',input:{text:'{"path":"fixture.txt"}'},output:{text:'旧日志原文',more:'tool-output'}}],more:'older-saved-tool'});
    await activity.getByText('旧日志原文',{exact:true}).waitFor();
    assert.equal(await activity.locator('pre').count(),2);
    if (process.env.CHAT_UI_SCREENSHOTS) await page.screenshot({path:path.join(process.env.CHAT_UI_SCREENSHOTS,`activity-${engine}-${widths[engine]}.png`)});
    await activity.getByRole('button',{name:'继续展开'}).tap(); await untilRequest(11);
    assert.equal(pending[10].args.cursor,'tool-output');
    reset(a(),{...modern,context:[c4],boundary:'switched-for-tool',before:null});
    await wait(() => streamReady && !document.querySelector('[data-history-id="saved-answer"]'));
    reply(10,{text:'不应显示的旧工具响应',more:null});
    assert.doesNotMatch(await scroller.innerText(),/不应显示的旧工具响应|旧日志原文/);
    assert.deepEqual(errors,[]);
    console.log(`PASS ${engine} ${widths[engine]}px: bounded SSE, original text, focus, in-flight reading anchor, deduplication, compaction and same-boundary replay, live output, detail, 404/409/503, stale conversation response, legacy fallback`);
  } finally { await browser.close(); }
}
server.listen(0,'127.0.0.1',async()=>{
  try {
    const base=`http://127.0.0.1:${server.address().port}/mobile/`;
    for (const engine of process.argv.slice(2).length ? process.argv.slice(2) : ['chromium','webkit']) await test(engine,base);
    const sw=fs.readFileSync(path.join(root,'sw.js'),'utf8'), html=fs.readFileSync(path.join(root,'index.html'),'utf8');
    assert.match(sw,/['"]\.\/conversation-history\.js['"]/);
    assert.match(html,/conversation-history\.js" defer><\/script><script src="\.\/app\.js" defer/);
  } catch(error) { console.error(error); process.exitCode=1; }
  finally { server.closeAllConnections(); server.close(); }
});
