const { env, Bridge, assert, path, root, fs } = require('../tests/harness.cjs');
const { once } = require('node:events');
(async () => {
  const { createGateway } = await import('./server.mjs');
  let holdArchiveRead;
  const hostFs = { ...fs, promises: { ...fs.promises, async readFile(file, ...args) {
    const bytes = await fs.promises.readFile(file, ...args);
    if (holdArchiveRead?.file === file) {
      const hold = holdArchiveRead;
      holdArchiveRead = undefined;
      hold.entered.resolve();
      await hold.release.promise;
    }
    return bytes;
  } } };
  const e = env({ modules: { 'node:fs': hostFs }, globals: { fetch, WebSocket, setTimeout, clearTimeout, setInterval, clearInterval,Response,ReadableStream } });
  const gateway = createGateway({ database: path.join(e.dir, 'gateway.sqlite'), publicUrl: 'http://127.0.0.1/mobile/', testing: true });
  gateway.server.listen(0, '127.0.0.1'); await once(gateway.server, 'listening');
  const remote = `http://127.0.0.1:${gateway.server.address().port}/mobile/`;
  e.context.process.env.NODE_ENV = 'test'; e.context.process.env.ASHUB_REMOTE_URL = remote; e.context.process.env.ASHUB_TOKEN = 'test-local-token';
  let saved, received = 0, startedBridges = 0, bridge, decision;
  class TestBridge extends Bridge {
    constructor(opts) { super(opts); startedBridges++; bridge = this; this.level = 'high'; }
    getThinking() { return {model:'deepseek-v4-flash',provider:'deepseek',level:this.level,levels:['off','low','high','max'],supported:true}; }
    setThinking(level) { this.level = level; this.emit('event', {name:'agent:info',payload:{thinkingLevel:level}}); }
    decidePermission(requestId, outcome, sessionWide) { decision = { requestId, outcome, sessionWide }; }
    async submit(value) {
      received++;
      this.emit('event', { name: 'agent:response-chunk', payload: { blocks: [{ type: 'text', text: 'Hello from the desktop 🟡' }] } });
      this.emit('event', { name: 'agent:response-done', payload: { response: 'Hello from the desktop 🟡' } });
      return { stopReason: 'done' };
    }
  }
  const body = { username: 'hub-integration', password: 'hub integration password', create: true, roots: [e.dir], deviceName: 'Integration' };
  const enrolled=await (await fetch(remote+'api/device/enroll',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})).json();
  saved=JSON.stringify({...enrolled,roots:body.roots.map(r=>fs.realpathSync(r)),deviceName:body.deviceName});const vault=new Map();
  const currentHost = fs.realpathSync(root) === fs.realpathSync(path.join(__dirname, '..'));
  const historyHub = currentHost
    ? e.load('src/hub.ts', 'export const historyCheck = {startHub, _replayOwners, rebuildReplay, publishCompaction};').historyCheck
    : e.hub();
  const hub = historyHub.startHub({ host: '127.0.0.1', port: 0, webRoot: path.join(root, 'web'), makeBridge: o => new TestBridge(o), pluginSecretStore:{read:k=>vault.get(k)||null,write:(k,v)=>vault.set(k,v)}, remoteSecretStore: { read: () => saved, write: value => { saved = value; } } });
  await once(hub.server, 'listening'); const local = `http://127.0.0.1:${hub.server.address().port}`;
  const headers = { Authorization: 'Bearer test-local-token', 'X-Ashub-Local': '1', 'Content-Type': 'application/json' };
  async function call(route, body, cookie) {
    const res = await fetch(remote + route, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1', ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    assert(res.ok, `${route}: ${res.status}`); return { data: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] };
  }
  async function wait(fn) { for (let i = 0; i < 100; i++) { const r = await fn(); if (r) return r; await new Promise(r => setTimeout(r, 30)); } throw Error('timed out'); }
  let reader;
  try {
    assert((await fetch(local + '/api/mobile')).status === 401, 'mobile setup requires local authentication');
    assert((await fetch(local + '/api/mobile', { headers: { Authorization: headers.Authorization } })).status === 403, 'mobile setup requires custom header');
    const resource=await require('./interconnect-fixture.cjs')(local,headers,wait);
    assert((await fetch(local+'/api/mobile/connect',{method:'POST',headers,body:'{}'})).status===410,'old route cannot bypass scope confirmation');
    await wait(async () => (await (await fetch(local + '/api/mobile', { headers })).json()).status === 'online');
    const { cookie } = await call('api/login', { username: body.username, password: body.password });
    const device = (await call('api/devices', undefined, cookie)).data[0].id;
    const rpc = async (op, args = {}) => (await call(`api/devices/${device}/rpc`, { op, args }, cookie)).data;
    await rpc('create', { project: (await rpc('projects'))[0].id, requestId: 'create-hub-00000001' });
    const created = await wait(async () => { const r = await rpc('request-status', { requestId: 'create-hub-00000001' }); return r.state === 'done' && r.result; });
    const sid = created.instanceId; assert(sid, 'real Hub create shape');
    assert((await rpc('sessions')).some(s => s.instanceId === sid), 'shared session missing');
    assert((await rpc('capabilities')).artifacts, 'new connector capabilities');
    assert((await rpc('capabilities')).thinking, 'native thinking capability advertised');
    assert((await rpc('thinking', {session:sid})).levels.join(',') === 'off,low,high,max', 'native levels pass through gateway');
    const changed = await rpc('set-thinking', {session:sid,model:'deepseek-v4-flash',provider:'deepseek',level:'max'});
    assert(changed.level === 'max' && bridge.level === 'max', 'remote selection reaches real Hub route');
    for (const [args,status] of [
      [{model:'old-model',provider:'deepseek',level:'high'},409],
      [{model:'deepseek-v4-flash',provider:'deepseek',level:'medium'},400],
      [{level:'high'},400],
      [{session:'ffffff',model:'deepseek-v4-flash',provider:'deepseek',level:'high'},403]
    ]) {
      const r = await fetch(remote + `api/devices/${device}/rpc`, {method:'POST',headers:{Origin:'http://127.0.0.1',Cookie:cookie,'Content-Type':'application/json'},body:JSON.stringify({op:'set-thinking',args:{session:sid,...args}})});
      assert(r.status === status, 'invalid or unauthorized thinking selection rejected: '+r.status);
      assert(bridge.level === 'max', 'rejected selection cannot change the desktop');
    }
    const sessionCapabilities=await rpc('capabilities');
    const sessionControls=!!(sessionCapabilities.sessionNetwork && sessionCapabilities.sessionDelete);
    if (sessionControls) {
    const initialNetwork=await rpc('session-network',{session:sid});assert(initialNetwork.enabled===null,'initial proxy follows global');
    for(const enabled of [false,true,null]) {
      const network=await rpc('set-session-network',{session:sid,enabled});
      const localPolicy=await (await fetch(local+'/api/settings/network',{headers})).json();
      assert(network.enabled===enabled && network.effective===(enabled??localPolicy.proxyEnabled),'remote VPN returns effective state');
      assert((localPolicy.sessions[sid]??null)===enabled,'remote VPN reaches real Hub');
      assert(!('sessions' in network),'other session network settings stay private');
    }
    for(const [op,args] of [['session-network',{session:'ffffff'}],['set-session-network',{session:'ffffff',enabled:false}],['session-delete',{session:'ffffff',confirm:true,requestId:'unauthorized-delete-01'}]]) {
      const denied=await fetch(remote+`api/devices/${device}/rpc`,{method:'POST',headers:{Origin:'http://127.0.0.1',Cookie:cookie,'Content-Type':'application/json'},body:JSON.stringify({op,args})});
      assert(denied.status===403,'session controls cannot access unshared sessions');
    }
    } else {
      for (const op of ['session-network','set-session-network','session-delete']) {
        const unsupported=await fetch(remote+`api/devices/${device}/rpc`,{method:'POST',headers:{Origin:'http://127.0.0.1',Cookie:cookie,'Content-Type':'application/json'},body:JSON.stringify({op,args:{session:sid,enabled:false,confirm:true,requestId:'legacy-delete-000001'}})});
        assert(unsupported.status===403,'older desktop rejects unsupported '+op);
      }
    }
    const grouped = await fetch(local + '/api/projects', { method: 'POST', headers, body: JSON.stringify({ action: 'create', cwd: e.dir, name: 'Remote project', add: [sid] }) });
    assert(grouped.ok, 'create local project');
    const groups = await rpc('project-groups'); assert(groups.length === 1 && groups[0].sessionIds.includes(sid), 'remote project membership');
    assert((await rpc('project-tasks', {projectId: groups[0].id})).length === 0, 'empty project tasks');
    const filename = '成果 #1 🟡.zip', bytes = Buffer.alloc(7 * 1024 * 1024 + 19, 153);
    fs.writeFileSync(path.join(e.dir, filename), bytes);
    const download = new URL(`api/devices/${device}/artifact`, remote); download.searchParams.set('session',sid);download.searchParams.set('path',filename);
    const head = await fetch(download,{method:'HEAD',headers:{Cookie:cookie}});
    assert(head.ok && Number(head.headers.get('content-length')) === bytes.length, 'remote file metadata');
    assert(head.headers.get('content-disposition').includes(encodeURIComponent(filename)), 'Unicode attachment filename');
    const file = await fetch(download,{headers:{Cookie:cookie}});
    assert(file.ok && Buffer.from(await file.arrayBuffer()).equals(bytes), 'file larger than one relay frame streams intact');
    assert(file.headers.get('content-security-policy') === 'sandbox', 'download cannot execute on app origin');
    assert((await fetch(download)).status === 401, 'download requires login');
    const other = await call('api/register', {username:'other-account', password:'another test password'});
    assert((await fetch(download,{headers:{Cookie:other.cookie}})).status === 404, 'other accounts cannot download device files');
    download.searchParams.set('path','../outside');assert((await fetch(download,{headers:{Cookie:cookie}})).status===403,'remote traversal denied');
    fs.writeFileSync(path.join(e.dir,'empty'),'');download.searchParams.set('path','empty');
    assert((await (await fetch(download,{headers:{Cookie:cookie}})).arrayBuffer()).byteLength===0,'empty file completes');
    const stream = await fetch(remote + `api/devices/${device}/events?session=${sid}`, { headers: { Cookie: cookie } }); reader = stream.body.getReader();
    let frames = '', timedOut = false; const timer = setTimeout(() => { timedOut = true; reader.cancel(); }, 8000);
    while (!frames.includes('hub:replay-done')) { const next = await reader.read(); if (next.done) break; frames += new TextDecoder().decode(next.value); }
    assert(!timedOut, 'initial real Hub replay');
    await rpc('submit', { session: sid, query: 'Review this image', images: [{ mimeType: 'image/png', data: 'aW1hZ2U=' }], requestId: 'submit-hub-00000001' });
    while (!frames.includes('Hello from the desktop')) { const next = await reader.read(); if (next.done) break; frames += new TextDecoder().decode(next.value); }
    clearTimeout(timer); assert(!timedOut && frames.includes('Review this image'), 'real Hub query and stream');
    assert(received === 1, 'exactly one model invocation');
    const imageId = frames.match(/"id":"([a-f0-9]+_img_[a-z0-9_]+)"/)?.[1]; assert(imageId, 'image persisted into real Hub replay');
    const image = await rpc('image', { session: sid, id: imageId }); assert(image.data === 'aW1hZ2U=', 'image round trip');
    await reader.cancel();
    const largeQuery = '助手长消息：' + '内容🌐'.repeat(22000);
    await rpc('submit', { session: sid, query: largeQuery, requestId: 'submit-hub-large-replay' });
    await wait(async () => (await rpc('request-status', { requestId: 'submit-hub-large-replay' })).state === 'done');
    // Old publishers ignore the new browser's opt-in and preserve legacy replay.
    // With a current publisher, also test clients that do not send the opt-in.
    const legacyOptIn = sessionCapabilities.conversationHistory ? '' : '&paged=1';
    const replay = await fetch(remote + `api/devices/${device}/events?session=${sid}&history=recent${legacyOptIn}`, { headers: { Cookie: cookie }, signal: AbortSignal.timeout(8000) });
    assert(replay.ok && replay.body, 'reopen the conversation over the gateway');
    reader = replay.body.getReader();
    const decoder = new TextDecoder();
    let history = '';
    while (!history.includes('hub:replay-done')) {
      const next = await reader.read();
      if (next.done) break;
      history += decoder.decode(next.value, { stream: true });
    }
    assert(history.includes('hub:replay-done'), 'remote replay must reach the completion event');
    assert(history.includes(largeQuery), 'remote replay must preserve the complete long Unicode message');
    bridge.emit('event', { name: 'permission:request', payload: { requestId: 'permission-live', expiresAt: Date.now() + 30000, title: 'Test approval' } });
    await rpc('permission', { session: sid, requestId: 'permission-live', outcome: 'approved', sessionWide: true });
    assert(decision.outcome === 'approved' && decision.sessionWide === false, 'remote approval cannot grant session-wide permission');
    const duplicate = await fetch(remote + `api/devices/${device}/rpc`, { method: 'POST', headers: { Origin: 'http://127.0.0.1', Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ op: 'permission', args: { session: sid, requestId: 'permission-live', outcome: 'approved' } }) });
    assert(duplicate.status === 409, 'resolved approval cannot be reused');
    for (const scope of ['site', 'daily7', 'acp']) {
      const requestId = 'grant-' + scope;
      bridge.emit('event', {name:'permission:request', payload:{requestId, ...(scope==='acp'?{requiresDesktop:true}:{scope}), expiresAt:Date.now()+30000}});
      const args = {session:sid, requestId, outcome:'approved', scope:'once', onceOnly:false};
      const rejected = await fetch(remote + `api/devices/${device}/rpc`, {method:'POST',
        headers:{Origin:'http://127.0.0.1', Cookie:cookie, 'Content-Type':'application/json'},
        body:JSON.stringify({op:'permission',args})});
      assert(rejected.status === 403, 'mobile cannot approve a persistent ' + scope + ' grant');
      if (scope === 'site') {
        const approved = await fetch(local + '/api/permission/decide', {method:'POST',headers,
          body:JSON.stringify({sessionId:sid,requestId,outcome:'approved'})});
        assert(approved.ok && decision.outcome === 'approved', 'desktop can approve the pending site grant');
      } else {
        await rpc('permission', {...args,outcome:'denied'});
        assert(decision.outcome === 'denied','mobile can decline the pending grant');
      }
    }
    await reader.cancel(); reader = undefined;
    const rpcReply = (op, args, auth = cookie) => fetch(remote + `api/devices/${device}/rpc`, {
      method: 'POST', headers: { Origin: 'http://127.0.0.1', Cookie: auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ op, args }),
    });
    if (currentHost) {
      assert(sessionCapabilities.conversationHistory, 'current desktop advertises conversation history pagination');
      const session = historyHub._replayOwners.get(sid);
      const rows = Array.from({length: 52}, (_, i) => ({ role: i % 2 ? 'assistant' : 'user',
        content: i === 26 ? `正文 ${i} ` + '长消息🌐'.repeat(12000) : `正文 ${i}` }));
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/hZkAAAAASUVORK5CYII=';
      rows[48].content = [{type:'image_url', image_url:{url:'data:image/png;base64,'+png}}];
      const savedOutput = 'saved tool output 🧪\n'.repeat(2800) + 'original tail';
      const savedCall = {id:'saved-history-fixture', type:'function', function:{name:'read_file', arguments:'{"path":"fixture.txt"}'}};
      const toolMessages = [{role:'assistant', tool_calls:[savedCall]}, {role:'tool', tool_call_id:savedCall.id, content:savedOutput}];
      const idList = await session.store.appendMessages([...rows.slice(0, 27), ...toolMessages, ...rows.slice(27)]);
      const ids = [...idList.slice(0, 27), ...idList.slice(29)];
      // The older result has no replay frame. It must travel through the
      // publisher's signed journal cursor, not the live SSE projection.
      await historyHub.rebuildReplay(session, rows, ids);
      const bounded = await fetch(remote + `api/devices/${device}/events?session=${sid}&history=recent&paged=1`,
        { headers: {Cookie: cookie}, signal: AbortSignal.timeout(8000) });
      assert(bounded.ok && bounded.body, 'paged mobile subscription');
      reader = bounded.body.getReader();
      const pending = new TextDecoder();
      let wire = '';
      const until = async marker => {
        while (!wire.includes(marker)) {
          const next = await reader.read();
          if (next.done) break;
          wire += pending.decode(next.value, {stream:true});
        }
        assert(wire.includes(marker), 'expected SSE marker ' + marker);
      };
      await until('hub:replay-done');
      assert(wire.includes('正文 51') && !wire.includes('hub:history-window') && !wire.includes('正文 26'), 'older prose is not part of the recent subscription');
      assert(!wire.includes('saved tool output'), 'older tool output is not part of the first subscription');
      const metadata = wire.split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)))
        .find(event => event.meta?.name === 'hub:conversation-history').payload;
      assert(metadata.context.length === 24 && metadata.context[0].id === ids[28], 'first screen has exactly 24 original messages');
      const imageCursor = metadata.context.find(r => r.id === ids[48]).images[0];
      const image = await rpc('conversation-history', {session:sid, mode:'detail', cursor:imageCursor});
      assert(image.image?.data === png, 'image-only message uses a scoped lazy cursor');
      const first = await rpc('conversation-history', {session:sid, mode:'before', cursor:metadata.before});
      assert(first.messages.length === 16 && first.before, 'bounded first page and next cursor');
      const original = first.messages.find(r => r.id === ids[26]);
      assert(original?.more, 'long original has a detail cursor');
      let assembled = original.text, more = original.more;
      while (more) {
        const part = await rpc('conversation-history', {session:sid, mode:'detail', cursor:more});
        assembled += part.text; more = part.more;
      }
      assert(assembled === rows[26].content, 'bounded detail reads recover the exact Unicode original');
      const saved = first.messages.find(r => r.id === ids[27])?.activity;
      assert(saved?.count === 1, 'the older reply has a folded activity cursor');
      const historyDetail = cursor => rpc('conversation-history', {session:sid, mode:'detail', cursor});
      const {records:[record]} = await historyDetail(saved.cursor);
      assert(record.name === 'read_file' && record.input.text === savedCall.function.arguments, 'saved tool name and arguments survive RPC');
      assert(record.output.more, 'older tool results use bounded detail reads');
      let toolOutput = record.output.text, toolMore = record.output.more;
      while (toolMore) {
        const part = await historyDetail(toolMore);
        toolOutput += part.text; toolMore = part.more;
      }
      assert(toolOutput === savedOutput, 'paged tool details recover the exact Unicode result');
      await session.store.appendCompaction(ids[50], 4400);
      await historyHub.publishCompaction(session, session.store.buildMessages());
      await until('hub:compaction-marker');
      const older = await rpc('conversation-history', {session:sid, mode:'before', cursor:first.before});
      assert(older.messages[0].text === '正文 0', 'pre-compaction cursor still reads original text after compaction');
      const afterCompaction = await historyDetail(saved.cursor);
      assert(afterCompaction.records[0]?.id === record.id && afterCompaction.records[0].output.text === record.output.text,
        'compaction preserves the older tool cursor');
      wire = '';
      session.store.setActiveLeaf(ids[25]);
      await historyHub.rebuildReplay(session, rows.slice(0,26), ids.slice(0,26));
      await until('hub:replay-done');
      assert(wire.includes('hub:branch-switched') && wire.includes('hub:conversation-history') && wire.includes('正文 25') && !wire.includes('正文 51'), 'branch rebuild stays bounded and replaces the old branch');
      assert((await rpcReply('conversation-history', {session:sid, mode:'before', cursor:first.before})).status === 409, 'branch switch invalidates the old cursor');
      assert((await rpcReply('conversation-history', {session:sid, mode:'detail', cursor:saved.cursor})).status === 409, 'branch switch invalidates old tool cursors too');
      await reader.cancel(); reader = undefined;
      console.log('PASS conversation history: paged replay, saved tool arguments and results, Unicode detail, live compaction and stale branch cursors');
    }
    const archivedHistory = sessionCapabilities.archivedHistory === true;
    if (fs.realpathSync(root) === fs.realpathSync(path.join(__dirname, '..')))
      assert(archivedHistory, 'new scoped Hub advertises archivedHistory');
    if (archivedHistory) {
    const sessionsDir = path.join(e.dir, 'hub-sessions');
    const archivedFile = path.join(sessionsDir, 'archived.json');
    const allowedCwd = fs.mkdtempSync(path.join(e.dir, 'shared-archive-'));
    const outsideCwd = fs.mkdtempSync(path.join(path.dirname(e.dir), 'not-shared-'));
    const symlinkCwd = path.join(e.dir, 'archive-symlink');
    fs.symlinkSync(outsideCwd, symlinkCwd, 'dir');
    const archives = { aaaa10: 110, aaaa11: 111, aaaa12: 112, aaaa13: 113, aaaa14: 114, aaaa15: 115, aaaa16: 116, aaaa17: 117, [sid]: 118 };
    const saveIndex = () => fs.writeFileSync(archivedFile, JSON.stringify(archives));
    const meta = (id, cwd, kind = 'agent') => fs.writeFileSync(path.join(sessionsDir, `${id}.meta.json`), JSON.stringify({ id, cwd, kind, title: `Fixture ${id}`, startedAt: 100 }));
    const frame = (name, payload) => 'data: ' + JSON.stringify({ meta: { name }, payload }) + '\n\n';
    const longText = '🎉\\\u0000\n'.repeat(800000) + '尾';
    const archivePath = path.join(sessionsDir, 'aaaa10.replay.jsonl');
    const archiveText = frame('agent:query', { query: 'Oldest archived question' }) + frame('agent:response-segment', { text: longText })
      + frame('agent:query', { query: '/fixture', command: true }) + frame('agent:query', { query: 'Newest archived question' });
    saveIndex();
    meta('aaaa10', allowedCwd); meta('aaaa11', allowedCwd);
    meta('aaaa12', outsideCwd); meta('aaaa13', allowedCwd, 'terminal');
    meta('aaaa14', allowedCwd); meta('aaaa15', symlinkCwd); meta('aaaa16', allowedCwd); meta('aaaa17', allowedCwd);
    fs.writeFileSync(path.join(sessionsDir, 'aaaa14.deleted'), '1');
    fs.mkdirSync(path.join(sessionsDir, 'aaaa17.replay.jsonl'));
    fs.writeFileSync(archivePath, archiveText);
    for (const id of ['aaaa12', 'aaaa13', 'aaaa14', 'aaaa15', 'aaaa16']) fs.writeFileSync(path.join(sessionsDir, `${id}.replay.jsonl`), frame('agent:query', { query: `Private ${id}` }));
    const initialBridgeCount = startedBridges;
    const catalog = await rpc('archived-sessions');
    assert(catalog.map(entry => entry.id).sort().join(',') === 'aaaa10,aaaa11,aaaa16,aaaa17', 'catalog includes only still-archived shared agent metadata');
    assert(catalog.find(entry => entry.id === 'aaaa10').cwd === allowedCwd && catalog.find(entry => entry.id === 'aaaa10').title === 'Fixture aaaa10', 'archive catalog shape');
    const empty = await rpc('archived-history', { session: 'aaaa11' });
    assert(empty.messages.length === 0 && empty.nextOffset === null, 'empty archive is valid');
    const unavailable = await rpcReply('archived-history', { session: 'aaaa17' });
    assert(unavailable.status === 500, 'read failure is retryable, not an empty success');
    fs.rmdirSync(path.join(sessionsDir, 'aaaa17.replay.jsonl'));
    assert((await rpc('archived-history', { session: 'aaaa17' })).messages.length === 0, 'a failed read can be retried without reconnecting');
    let offset, all = [], pages = 0;
    do {
      const page = await rpc('archived-history', { session: 'aaaa10', ...(offset === undefined ? {} : { offset }) });
      if (++pages === 1) assert(page.messages.at(-1).text === 'Newest archived question', 'offset 0 loads the latest page in chronology');
      assert(Buffer.byteLength(JSON.stringify(page)) < 6 * 1024 * 1024, 'escaped Unicode page fits the relay');
      assert(page.messages.every(message => message.text.isWellFormed()), 'archive chunks preserve Unicode pairs');
      all = [...page.messages, ...all];
      assert(page.nextOffset === null || page.nextOffset > (offset ?? 0), 'page cursor advances');
      offset = page.nextOffset;
    } while (offset !== null && pages < 30);
    assert(offset === null && pages > 1 && all[0].text === 'Oldest archived question' && all.at(-1).text === 'Newest archived question', 'prepend yields exactly chronological archive');
    assert(all.slice(1, -1).every(row => row.role === 'assistant') && all.slice(1, -1).map(row => row.text).join('') === longText, 'oversized archived output round trips without losing any text');
    assert(startedBridges === initialBridgeCount && fs.readFileSync(archivePath, 'utf8') === archiveText && JSON.parse(fs.readFileSync(archivedFile)).aaaa10 === 110, 'archive reads do not start the bridge, restore or write history');
    for (const session of ['aaaa12', 'aaaa13', 'aaaa14', 'aaaa15', sid]) {
      const denied = await rpcReply('archived-history', { session });
      assert(denied.status === 404 && !(await denied.text()).includes('Private'), 'direct reads cannot expose ineligible archives');
    }
    assert((await rpcReply('archived-history', { session: 'aaaa10', offset: -1 })).status === 400, 'invalid offset rejected');
    for (const op of ['archive', 'unarchive']) assert((await rpcReply(op, { session: 'aaaa10' })).status === 403, 'no archive write RPC');
    assert((await rpcReply('archived-sessions', {}, other.cookie)).status === 404, 'another account cannot read the catalog');
    assert((await rpcReply('archived-history', { session: 'aaaa10' }, other.cookie)).status === 404, 'another account cannot read archived text');
    const whileReading = async (change, auth = cookie, status = 404) => {
      const hold = { file: path.join(sessionsDir, 'aaaa16.replay.jsonl'), entered: Promise.withResolvers(), release: Promise.withResolvers() };
      holdArchiveRead = hold;
      const pending = rpcReply('archived-history', { session: 'aaaa16' }, auth);
      await Promise.race([hold.entered.promise, pending.then(response => { throw Error(`archive read not held: ${response.status}`); })]);
      try { await change(); } finally { hold.release.resolve(); }
      const result = await pending;
      assert(result.status === status && !(await result.text()).includes('Private'), 'recheck authorization and archive state after awaited read');
    };
    const { cookie: logoutCookie } = await call('api/login', { username: body.username, password: body.password });
    await whileReading(() => call('api/logout', {}, logoutCookie), logoutCookie, 401);
    await whileReading(() => { fs.rmdirSync(allowedCwd); fs.symlinkSync(outsideCwd, allowedCwd, 'dir'); });
    assert((await rpc('archived-sessions')).length === 0, 'invalidated real directory removes all titles');
    fs.unlinkSync(allowedCwd); fs.mkdirSync(allowedCwd);
    await whileReading(async () => {
      const restored = await fetch(local + '/api/sessions/unarchive', { method: 'POST', headers, body: JSON.stringify({ id: 'aaaa16' }) });
      assert(restored.ok, 'test fixture restores via the local desktop operation');
    });
    assert(!(await rpc('archived-sessions')).some(row => row.id === 'aaaa16'), 'locally restored archive no longer exposes a title');
    delete archives.aaaa16; delete archives[sid]; saveIndex();
    assert((await rpc('sessions')).some(row => row.instanceId === sid), 'normal active-session RPC continues to work');
    console.log(`PASS archived history: ${pages} pages for ${Buffer.byteLength(longText)} UTF-8 output bytes, no bridge start; scoped reads, retry, read-only and account/real-path/index rechecks verified`);
    } else {
      for (const [op, args] of [['archived-sessions', {}], ['archived-history', { session: sid }]]) {
        const response = await rpcReply(op, args);
        // Older publishers either reject the unknown operation directly or
        // apply their generic session-argument validation before dispatching.
        assert([400, 403].includes(response.status), `older desktop rejects unsupported ${op}: ${response.status}`);
      }
      console.log('PASS released desktop fallback: no archive capability and unsupported archive RPCs rejected');
    }

    const { DevicePublisher } = await import('../examples/extensions/multi-machine/publisher.mjs');
    for (const scoped of [false, true]) {
      const publisher = new DevicePublisher({ dataDir: e.dir, ...(scoped && { access: () => publisher.access }) });
      publisher.config = { roots: [fs.realpathSync(e.dir)] };
      publisher.access = scoped ? { request: async route => route === '/sessions' ? [{ kind: 'agent', cwd: e.dir }] : [] } : null;
      assert((await publisher.execute('capabilities', {})).archivedHistory === false, 'unscoped legacy adapter or older Hub does not advertise archive reads');
      await require('node:assert/strict').rejects(publisher.execute('archived-history', { session: 'aaaa10' }), { status: 403 });
      if (scoped) assert((await publisher.execute('sessions', {})).length === 1, 'older scoped Hub retains existing conversations');
    }
    await resource('disable-sharing'); assert([...vault.values()].some(v=>v&&JSON.parse(v).enabled===false),'local disable persists disabled identity');
    await wait(async () => !(await call('api/devices', undefined, cookie)).data[0].online);
    const rebind = async (name, roots = body.roots) => {
      await resource('configure-sharing',{...body,create:false,deviceName:name,roots:roots.join('\n')}); await wait(async () => (await (await fetch(local + '/api/mobile',{headers})).json()).status === 'online');
      const list = (await call('api/devices',undefined,cookie)).data;
      assert(list.length === 1 && list[0].id === device && list[0].name === name, 'rebind reuses device identity and updates name');
    };
    await rebind('Re-enabled');
    const narrow = path.join(e.dir, 'narrow'); fs.mkdirSync(narrow);
    await rebind('Narrowed', [narrow]); assert((await rpc('sessions')).length === 0, 'updated roots take effect');
    if (archivedHistory) assert((await rpc('archived-sessions')).length === 0 && (await rpcReply('archived-history', { session: 'aaaa10' })).status === 404, 'updated sharing grant removes archive titles and text');
    assert((await fetch(download,{headers:{Cookie:cookie}})).status===403,'removed sharing blocks downloads');
    assert((await rpc('project-groups')).length===0,'removed sharing hides project groups');
    await rebind('Updated'); assert((await rpc('sessions')).some(s => s.instanceId === sid), 'restored roots share original sessions');
    if (sessionControls) {
    const deleteArgs={session:sid,confirm:true,requestId:'delete-integration-0001'};
    await rpc('session-delete',deleteArgs);
    await wait(async()=>{const status=await rpc('request-status',{requestId:deleteArgs.requestId});return status.state==='done'&&status.result?.ok});
    assert(!(await rpc('sessions')).some(s=>s.instanceId===sid),'deleted session removed from desktop/remote list');
    assert(!(await rpc('project-groups')).some(p=>p.sessionIds.includes(sid)),'deleted project member is no longer shared');
    assert((await rpc('session-delete',deleteArgs)).state==='done','lost deletion reply remains retryable after removal');
    assert(fs.existsSync(path.join(e.dir,filename)),'deletion preserves work directory files');
    }
    console.log('Session controls: '+(sessionControls?'new desktop verified':'released desktop fallback verified'));
    console.log('PASS actual Hub: local authentication, bind, create, shared projects, bounded file downloads and account isolation, streaming, image round trip, one-time approvals, disconnect, re-enable, stable identity, per-session VPN, confirmed/idempotent deletion');
  } finally { await reader?.cancel(); await hub.shutdown(); await gateway.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
