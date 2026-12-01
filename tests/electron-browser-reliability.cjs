// Real Chromium, with all HTTPS traffic served by an isolated fixture partition.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const electron = require('electron');
const { app, BrowserWindow, webContents } = electron;
const { createBrowserPages } = require('../electron/browser-pages.cjs');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-browser-reliability-'));
app.setPath('userData', path.join(temp, 'profile'));
const origin = 'https://reliability.example';
const id = 'browser-reliability';
const url = origin + '/fixture';
const html = `<!doctype html><meta charset=utf-8>
<label>Line<input aria-label="Line" value="draft"></label>
<label>Address<input aria-label="Address" type="email" value="old@example.test"></label>
<label>Notes<textarea aria-label="Notes"></textarea></label>
<button onclick="this.dataset.clicks=Number(this.dataset.clicks||0)+1">Count</button>`;
const watchdog = setTimeout(() => { console.error('Reliability test timed out'); app.exit(1); }, 30000);
const cases = process.argv.slice(2);
const enabled = name => !cases.length || cases.includes(name);
const find = (page, name) => {
  const ref = page.items.find(item => item.name === name && item.ref)?.ref;
  assert(ref, `Missing reference for ${name}`);
  return ref;
};
// Bound failures on the old implementation without cancelling the host operation.
async function bounded(promise) {
  const timer = new AbortController();
  try {
    return await Promise.race([promise, sleep(2500, undefined, { signal: timer.signal }).then(() => {
      throw Error('test watchdog: AX operation did not settle');
    })]);
  } finally { timer.abort(); }
}

app.whenReady().then(async () => {
  const windows = [];
  const activation = new AbortController();
  let service, guest, intercept;
  let approvals = 0;
  try {
    service = createBrowserPages({ electron, resolvePublic: async () => true, notify() {
      const status = service.status(id);
      if (!status || guest?.id === status.pageId) return;
      guest = webContents.fromId(status.pageId);
      const send = guest.debugger.sendCommand.bind(guest.debugger);
      guest.debugger.sendCommand = async (method, args) => {
        const wait = intercept?.(method, args);
        const response = await send(method, args);
        if (wait) await wait;
        return response;
      };
    } });
    const partition = 'persist:ashub-browser-' + createHash('sha256').update(id + '\0' + origin).digest('hex');
    electron.session.fromPartition(partition).protocol.handle('https', () => new Response(html, {headers:{'Content-Type':'text/html'}}));
    service.enable('fixture', activation.signal);
    const pages = service.bind(id, 'fixture', async () => { approvals++; return true; }, temp);
    const open = () => pages.run({op:'open', url});
    const observe = () => pages.run({op:'observe'});
    const js = code => guest.executeJavaScript(code);
    function holdAX(method = 'Accessibility.getFullAXTree', skip = 0, count = 1) {
      let release, entered, attempts = 0;
      const seen = new Promise(resolve => { entered = resolve; });
      const gate = new Promise(resolve => { release = resolve; });
      intercept = name => {
        if (name !== method || skip-- > 0) return;
        if (++attempts >= count) intercept = undefined;
        entered();
        return gate;
      };
      return { release, seen, attempts: () => attempts };
    }
    if (enabled('ax')) {
      const first = holdAX();
      try { await assert.rejects(bounded(open()), /accessibility.*timed out/i); }
      finally { first.release(); }
      assert(service.status(id), 'snapshot timeout should leave successfully loaded page open');
      const late = holdAX();
      const pageId = service.status(id).pageId;
      let current;
      try {
        const before = approvals;
        current = await bounded(observe());
        assert.equal(late.attempts(), 1);
        assert.equal(approvals, before, 'retrying observation must not request approval');
        assert.equal(service.status(id).pageId, pageId, 'retrying observation must not reopen the page');
      } finally { late.release(); }
      await sleep(50);
      await pages.run({op:'click', ref:find(current,'Count')});
      const stalled = holdAX('Accessibility.getFullAXTree', 0, 2);
      try {
        await assert.rejects(bounded(observe()), /accessibility.*timed out/i);
        assert.equal(stalled.attempts(), 2, 'a persistent stall is only retried once');
      } finally { stalled.release(); }
      const cancelled = holdAX();
      const abort = new AbortController();
      try {
        const reading = pages.run({op:'observe'}, abort.signal);
        await cancelled.seen;
        abort.abort(Error('fixture cancelled'));
        await assert.rejects(bounded(reading), /fixture cancelled/);
        current = await observe();
      } finally { cancelled.release(); }
      await sleep(50);
      const stalledDispatch = holdAX('Accessibility.getPartialAXTree', 1);
      try {
        const count = approvals;
        await assert.rejects(bounded(pages.run({op:'click', ref:find(current,'Count')})), /could not confirm action.*accessibility.*timed out/i);
        assert.equal(approvals, count + 1);
        current = await observe();
      } finally { stalledDispatch.release(); }
      await sleep(50);
      assert.equal(await js("document.querySelector('button').dataset.clicks"), '1', 'late AX reply must not dispatch a click');
      const tools = new Map();
      const { default: activate } = await import('../examples/extensions/browser-automation/index.mjs');
      activate({services:{browserPages:pages}, agent:{registerTool:t=>tools.set(t.name,t),registerInstruction(){},adviseInstruction(){}},bus:{onPipe(){}},onDispose(){}});
      const afterClick = holdAX('Accessibility.getFullAXTree', 1);
      try {
        const operating = tools.get('browser_act').execute({action:'click', ref:find(current,'Count'), expect:'Loaded',}, null, {});
        await afterClick.seen;
        await js("document.body.append(Object.assign(document.createElement('h2'), {textContent:'Loaded'})); void 0");
        const reply = await bounded(operating);
        assert.equal(reply.isError, false);
        assert.equal(JSON.parse(reply.content).status, 'verified');
        await observe();
      } finally { afterClick.release(); }
      await sleep(50);
      assert.equal(await js("document.querySelector('button').dataset.clicks"), '2');
      console.log('PASS AX: first screen, observe, cancellation, pre-dispatch recheck, and post-action expect');
    } else await open();

    if (enabled('write')) {
      const write = async (name, value, op = 'write') => pages.run({op, ref:find(await observe(), name), value});
      for (const [name, selector, value, draft] of [
        ['Line', 'input', 'one\ntwo', 'draft'],
        ['Address', 'input[type=email]', ' new@example.test ', 'old@example.test'],
      ]) {
        const count = approvals;
        await assert.rejects(write(name, value), /cannot preserve/i);
        assert.equal(approvals, count, 'lossy write must not request approval');
        assert.equal(await js(`document.querySelector('${selector}').value`), draft);
        assert.equal((await write(name, value, 'fill')).status, 'verified');
        assert.equal(await js(`document.querySelector('${selector}').value`), value.replace('\n', '').trim());
      }
      const source = 'first\r\nsecond\rthird\n';
      const normalized = 'first\nsecond\nthird\n';
      const digest = value => createHash('sha256').update(value).digest('hex');
      fs.writeFileSync(path.join(temp, 'notes.txt'), source);
      const result = await pages.run({op:'write', ref:find(await observe(),'Notes'), sourcePath:'notes.txt'});
      assert.equal(result.status, 'verified');
      assert.equal(result.sourceSha256, digest(source));
      assert.equal(result.sha256, digest(normalized));
      assert.equal(await js("document.querySelector('textarea').value"), normalized);
      await js("document.querySelector('textarea').oninput = e => { e.target.value += '!'; }; void 0");
      assert.equal((await write('Notes', 'edit')).status, 'unverified');
      console.log('PASS write: no lossy input mutation, legacy fill, LF textarea read-back and source digest');
    }

    if (enabled('mount')) {
      for (let i = 0; i < 2; i++) {
        const win = new BrowserWindow({show:false, width:640, height:480});
        windows.push(win);
        await win.loadURL('about:blank');
        win.showInactive();
      }
      const [a,b] = windows;
      assert(a.isVisible());
      assert(!b.isFocused(), 'second window must remain unfocused');
      const attached = win => win.contentView.children.some(view => view.webContents === guest);
      service.mount(a, id, {x:0,y:0,width:450,height:350});
      service.mount(b, id, {x:10,y:20,width:420,height:320});
      assert(attached(a) && !attached(b), 'unfocused request must not steal a visible pane');
      service.mount(a, 'another-conversation', null);
      assert(!b.isFocused());
      assert(!attached(a) && attached(b), 'waiting window should mount without focus or a second layout call');
      assert.deepEqual(b.contentView.children.find(view => view.webContents === guest).getBounds(), {x:10,y:20,width:420,height:320});
      service.mount(a, id, {x:0,y:0,width:450,height:350});
      assert(!attached(a) && attached(b));
      service.detach(a);
      service.detach(b);
      assert(!attached(a) && !attached(b), 'withdrawn layout must not be restored');
      console.log('PASS mount: proactive handoff to unfocused window and withdrawal');
    }
    process.exitCode = 0;
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    clearTimeout(watchdog);
    activation.abort();
    for (const win of windows) if (!win.isDestroyed()) win.destroy();
    fs.rmSync(temp, { recursive:true, force:true });
    app.exit(process.exitCode);
  }
});
