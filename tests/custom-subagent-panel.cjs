// Run with Electron. Only a loopback fixture and a temporary profile are used.
const assert = require('node:assert/strict');
const fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path');
const { once } = require('node:events');
const { app, BrowserWindow } = require('electron');
const webRoot = path.resolve(__dirname, '../web');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-custom-subagents-ui-'));
app.setPath('userData', temp); app.setPath('sessionData', temp);
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed', () => {});
const watchdog = setTimeout(() => { console.error('Custom subagents fixture timed out'); app.exit(1); }, 30000);
const tools = ['read_file', 'grep', 'write_file', 'bash'];
const unavailable = { available: false, profiles: [], tools: [] };
const makeProfile = (id, name) => ({ id, name, description: 'Review fixture', systemPrompt: 'Inspect documented layout',
  tools: ['read_file'], maxIterations: 10, budgetTokens: 8000 });
const projects = {
  alpha: { revision: 'a1', profiles: [] },
  beta: { revision: 'b1', profiles: [makeProfile('beta-a', 'Beta role')] },
};
const ownership = { aaaa: 'alpha', bbbb: 'beta', cccc: null };
const data = projectId => projectId ? { available: true, projectId, tools, ...structuredClone(projects[projectId]) } : unavailable;
const requests = [], writes = [], gates = [];
let serverError;
const hold = (method, sid) => {
  let release, seen, complete;
  const promise = new Promise(resolve => { release = resolve; });
  const arrived = new Promise(resolve => { seen = resolve; });
  const drained = new Promise(resolve => { complete = resolve; });
  gates.push({ method, sid, promise, seen, complete });
  return { release, arrived, drained };
};
async function serve(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const json = (value, code = 200) => { if (!res.destroyed) res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(value)); };
  const match = url.pathname.match(/^\/api\/sessions\/([a-z]+)\/sa-custom$/);
  if (match) {
    const [, sid] = match, projectId = ownership[sid], method = req.method;
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    requests.push({ method, sid, body });
    if (method !== 'GET') writes.push({ method, sid, body });
    const gateIndex = gates.findIndex(g => g.method === method && g.sid === sid);
    const prior = data(projectId);
    if (gateIndex >= 0) {
      const [gate] = gates.splice(gateIndex, 1);
      gate.seen(); await gate.promise;
      if (res.destroyed) gate.complete(); else { res.once('finish', gate.complete); res.once('close', gate.complete); }
    }
    if (method === 'GET') return json(prior);
    if (!projectId || ownership[sid] !== projectId || body.projectId !== projectId || projects[projectId].revision !== body.revision) {
      return json({ error: 'Fixture revision conflict' }, 409);
    }
    const project = projects[projectId];
    if (method === 'POST') {
      const profile = { ...body.profile, id: body.profile.id || `${projectId}-${writes.length}` };
      const index = project.profiles.findIndex(p => p.id === profile.id);
      if (index < 0) project.profiles.push(profile); else project.profiles[index] = profile;
    } else if (method === 'DELETE') project.profiles = project.profiles.filter(p => p.id !== body.id);
    else if (method === 'PATCH') {
      const role = project.profiles.find(p => p.id === body.id);
      if (!role?.writePaths) return json({ error: 'No grant' }, 409);
      delete role.writePaths; delete role.writeRoot;
    }
    project.revision += '+';
    return json(data(projectId));
  }
  if (url.pathname.endsWith('/sa-types')) return json([{ type: 'review', description: 'Existing preset', tools: ['read_file'], maxIterations: 60, budgetTokens: 64000 }]);
  if (url.pathname.endsWith('/sa-model')) return json({ models: {} });
  if (url.pathname === '/api/models') return json({ providers: [] });
  if (url.pathname === '/sessions') return json(Object.entries(ownership).map(([instanceId, projectId]) => ({ instanceId, projectId, kind: 'agent' })));
  const file = path.resolve(webRoot, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
  if (!file.startsWith(webRoot + path.sep) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return res.writeHead(404).end();
  const ext = path.extname(file);
  let contents = fs.readFileSync(file);
  if (ext === '.html') contents = contents.toString().replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '');
  res.writeHead(200, { 'Content-Type': ext === '.js' ? 'text/javascript' : ext === '.css' ? 'text/css' : 'text/html' }).end(contents);
}

app.whenReady().then(async () => {
  const server = http.createServer((req, res) => void serve(req, res).catch(error => { serverError = error; res.destroy(); }));
  let win;
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    win = new BrowserWindow({ show: false, width: 1120, height: 850, webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (r, cb) => cb({ cancel: new URL(r.url).origin !== origin }));
    win.webContents.on('console-message', event => { if (event.level === 'error') console.error('Renderer:', event.message); });
    await win.loadURL(origin);
    const js = async expr => {
      try { return await win.webContents.executeJavaScript(expr); }
      catch (error) { console.error('Failed renderer expression:', expr); throw error; }
    };
    const wait = async expr => {
      for (let i = 0; i < 180; i++) {
        if (serverError) throw serverError;
        if (await js(expr)) return;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      const details = await js(`({ sid: store.activeSessionId.peek(), hint: store.activeSessionMeta.peek()?.projectId,
        status: document.querySelector('.sa-custom-status')?.textContent, list: document.querySelector('.sa-custom-list')?.textContent,
        form: document.querySelector('#sa-custom form')?.hidden })`);
      throw Error('UI timeout: ' + expr + '\n' + JSON.stringify({ details, requests }));
    };
    const select = selector => `document.querySelector(${JSON.stringify(selector)})`;
    const action = name => select(`#sa-custom [data-action="${name}"]`);
    const field = name => select(`#sa-custom [name="${name}"]`);
    const row = name => select(`#sa-custom [data-row-action="${name}"]`);
    const form = select('#sa-custom form');
    const status = select('.sa-custom-status');
    const list = select('.sa-custom-list');
    const fill = (name, value) => js(`${field(name)}.value=${JSON.stringify(value)}`);
    const sid = id => js(`store.activeSessionId.value=${JSON.stringify(id)}`);
    await js(`(async()=>{
      document.getElementById('page-loader')?.remove();
      window.store=await import('/js/store.js'); window.i18n=await import('/js/i18n.js'); i18n.setLang('en');
      store.setSessions(${JSON.stringify(Object.entries(ownership).map(([instanceId, projectId]) => ({ instanceId, projectId, kind: 'agent' })))});
      store.activeSessionId.value='aaaa'; (await import('/js/subagent-panel.js')).setSgOpen(true);
    })()`);
    await wait(`!${action('add')}.hidden && !!document.querySelector('#sa-types [data-type="review"]')`);
    assert.equal(await js(`${select('#sa-custom-title')}.textContent`), 'Custom subagents');
    assert.match(await js(`${select('.sa-custom-note')}.textContent`), /shared within this project/);
    assert.match(await js(`${select('#sa-types')}.textContent`), /Existing preset/);
    await js(`${action('add')}.focus(); ${action('add')}.click()`);
    assert.equal(await js(`document.activeElement.name`), 'name');
    for (const width of [1120, 760]) {
      win.setContentSize(width, 850);
      await wait(`innerWidth === ${width}`);
      assert.equal(await js(`(() => {
        const editor = ${form}; const bounds = editor.getBoundingClientRect();
        return bounds.width > 0 && bounds.left >= 0 && bounds.right <= innerWidth &&
          [...editor.querySelectorAll('.p-input')].every(input => {
            const r = input.getBoundingClientRect(); return r.width > 0 && r.left >= bounds.left && r.right <= bounds.right;
          });
      })()`), true, `custom role editor fits at ${width}px`);
    }
    assert.equal(await js(`${select('#sa-custom .sa-custom-tools')}.querySelectorAll(':checked').length`), 0);
    assert.equal(await js(`!!${select('#sa-custom input[value=bash]')}`), false);
    await fill('name', 'Layout QA'); await fill('systemPrompt', 'Check only the layout.');
    await js(`${select('#sa-custom input[value=read_file]')}.click(); ${action('submit')}.click()`);
    await wait(`${form}.hidden && ${list}.textContent.includes('Layout QA')`);
    assert.deepEqual(writes[0], { method: 'POST', sid: 'aaaa', body: { projectId: 'alpha', revision: 'a1', profile: {
      name: 'Layout QA', description: '', systemPrompt: 'Check only the layout.', tools: ['read_file'], maxIterations: 12, budgetTokens: 8000 } } });
    await js(`i18n.setLang('zh'); ${row('edit')}.click()`);
    assert.equal(await js(`${select('#sa-custom-title')}.textContent`), '自定义子代理');
    assert.equal(await js(`${action('submit')}.textContent`), '保存角色');
    assert.match(await js(`${select('.sa-custom-note')}.textContent`), /在此项目内共享/);
    await js(`${field('name')}.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))`);
    assert.equal(await js(`${form}.hidden && !document.getElementById('subagent-panel').hidden && document.activeElement.dataset.rowAction==='edit'`), true);
    await js(`${row('edit')}.click()`);
    await fill('description', '核对中文标点'); await js(`${action('submit')}.click()`);
    await wait(`${form}.hidden && ${list}.textContent.includes('核对中文标点')`);
    assert.equal(writes[1].body.profile.id, projects.alpha.profiles[0].id);
    await js(`${row('delete')}.click()`);
    assert.match(await js(`${select('.sa-custom-confirm')}.textContent`), /删除「Layout QA」/);
    assert.equal(await js(`document.activeElement.dataset.action`), 'cancel');
    await js(`${action('submit')}.click()`);
    await wait(`${form}.hidden && ${status}.textContent.includes('已删除')`);
    assert.deepEqual(Object.keys(writes[2].body).sort(), ['id', 'projectId', 'revision']);
    assert.equal(writes[2].method, 'DELETE');
    assert.match(await js(`${select('#sa-types')}.textContent`), /Existing preset/);
    console.log('PASS create, edit and confirmed delete; English and Chinese labels, keyboard focus, tool defaults and unchanged presets');

    await js(`i18n.setLang('en'); ${action('add')}.click()`);
    await fill('name', 'Pending draft'); await fill('systemPrompt', 'Preserve me.');
    projects.alpha.revision = 'a-external';
    const conflictRead = hold('GET', 'aaaa'); await js(`${action('submit')}.click()`); await conflictRead.arrived;
    assert.equal(await js(`${action('submit')}.disabled`), true);
    conflictRead.release();
    await wait(`${status}.textContent.includes('your draft was kept') && !${action('submit')}.disabled`);
    assert.equal(await js(`${field('systemPrompt')}.value`), 'Preserve me.');
    assert.equal(writes.length, 4, 'conflict does not automatically replay');
    await js(`${action('submit')}.click()`);
    await wait(`${form}.hidden && ${list}.textContent.includes('Pending draft')`);
    assert.equal(writes[4].body.revision, 'a-external');

    const lateRead = hold('GET', 'aaaa');
    await js(`document.dispatchEvent(new CustomEvent('ash:host-state-changed',{detail:{domains:['projects']}}))`);
    await lateRead.arrived;
    await sid('bbbb'); await wait(`${list}.textContent.includes('Beta role') && !${list}.hidden`);
    lateRead.release(); await lateRead.drained;
    assert.equal(await js(`${list}.textContent.includes('Pending draft')`), false);
    await sid('cccc'); await wait(`${status}.textContent.includes('unavailable')`);
    assert.equal(await js(`${action('add')}.hidden && ${form}.hidden && ${list}.hidden`), true);
    await sid('aaaa'); await wait(`${list}.textContent.includes('Pending draft') && !${list}.hidden`);
    await js(`${row('edit')}.click()`); await fill('description', 'Must stay in Alpha');
    const lateWrite = hold('POST', 'aaaa'); await js(`${action('submit')}.click()`); await lateWrite.arrived;
    ownership.aaaa = 'beta';
    await js(`store.updateSession('aaaa',{projectId:'beta'})`);
    await wait(`${list}.textContent.includes('Beta role') && !${list}.hidden && ${form}.hidden`);
    assert.equal(await js(`${field('description')}.value`), '', 'source draft fields are cleared');
    lateWrite.release(); await lateWrite.drained;
    await wait(`!${action('add')}.disabled && ${list}.textContent.includes('Beta role')`);
    assert.equal(writes.length, 6);
    assert.equal(writes.at(-1).body.projectId, 'alpha');
    assert.equal(await js(`${list}.textContent.includes('Pending draft') || !${form}.hidden`), false);
    assert.equal(projects.beta.profiles[0].description, 'Review fixture');

    // A save that really succeeds in the original project must not publish
    // its response to another project selected while the write is in flight.
    await js(`${action('add')}.click()`);
    await fill('name', 'Beta-only success'); await fill('systemPrompt', 'Use this Beta fixture.');
    const lateSuccess = hold('POST', 'aaaa'); await js(`${action('submit')}.click()`); await lateSuccess.arrived;
    ownership.aaaa = 'beta'; ownership.bbbb = 'alpha';
    await js(`store.updateSession('bbbb',{projectId:'alpha'})`);
    await sid('bbbb'); await wait(`${list}.textContent.includes('Pending draft') && !${list}.hidden`);
    lateSuccess.release(); await lateSuccess.drained;
    assert.equal(projects.beta.profiles.at(-1).name, 'Beta-only success');
    assert.equal(await js(`${list}.textContent.includes('Beta-only success') || !${form}.hidden`), false);
    assert.equal(writes.length, 7);
    console.log('PASS 409 reread retains draft and requires explicit retry; stale GET and successful POST ignored, moved session does not affect destination, unavailable hides actions');

    // The host notifies an already-open drawer after an approved role is stored.
    projects.alpha.profiles.push({ ...makeProfile('alpha-ai', 'Generated reviewer'), generated: true,
      writeRoot: '/fixture/project', writePaths: ['reports/review.md'] });
    projects.alpha.revision = 'a-generated';
    await js(`document.dispatchEvent(new CustomEvent('ash:host-state-changed',{detail:{domains:['projects']}}))`);
    await wait(`${list}.textContent.includes('Generated reviewer')`);
    const badge = select('.sa-custom-origin');
    assert.equal(await js(`${badge}.textContent`), 'AI generated');
    assert.equal(await js(`${list}.querySelectorAll('.sa-custom-origin').length`), 1);
    await js(`i18n.setLang('zh')`);
    assert.equal(await js(`${badge}.textContent`), 'AI 生成');
    assert.equal(await js(`${select('.sa-custom-write-scope summary')}.textContent`), '已授权写入的文件');
    assert.match(await js(`${select('.sa-custom-write-scope pre')}.textContent`), /reports\/review\.md/);
    await js(`${row('revoke')}.click(); ${action('submit')}.click()`);
    await wait(`${status}.textContent.includes('已撤销写入授权') && !${row('revoke')}`);
    assert.equal(writes.at(-1).method, 'PATCH');
    assert.equal(writes.at(-1).body.id, 'alpha-ai');
    assert.equal(await js(`${list}.textContent.includes('Generated reviewer')`), true);
    await sid('aaaa'); await wait(`${list}.textContent.includes('Beta-only success')`);
    assert.equal(await js(`${list}.textContent.includes('Generated reviewer')`), false);
    console.log('PASS open drawer refreshes and marks approved AI role, with bilingual label and project isolation');
  } finally {
    win?.destroy(); server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    fs.rmSync(temp, { recursive: true, force: true });
  }
}).then(() => { clearTimeout(watchdog); app.exit(0); }, error => { clearTimeout(watchdog); console.error(error); app.exit(1); });
