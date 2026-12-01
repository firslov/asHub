// Real browser regression for remote workspace navigation; no live hub or account.
const { webkit, chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { createServer } = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.join(__dirname, 'public');
const group = { id: 'project', name: 'SharedProject'.repeat(6), sessionIds: ['one', 'two'] };
let catalog = [
  { instanceId: 'one', projectId: group.id, title: 'First conversation', cwd: '/work/main' },
  { instanceId: 'two', projectId: group.id, title: 'LongUnbrokenTitle'.repeat(5), cwd: '/elsewhere/' + 'LongDirectoryName'.repeat(4), projectExternal: true, waitingApproval: true },
];
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname.startsWith('/mobile/api/')) {
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname.endsWith('/me')) return res.end(JSON.stringify({ username: 'fixture' }));
    if (url.pathname.endsWith('/devices')) return res.end(JSON.stringify([{ id: 'desktop', name: 'Test Mac', online: true }]));
    if (url.pathname.endsWith('/rpc')) {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { op } = JSON.parse(body);
      return res.end(JSON.stringify({ sessions: catalog, capabilities: { projects: true }, 'project-groups': [group] }[op] ?? {}));
    }
  }
  const file = path.join(root, url.pathname.slice('/mobile/'.length) || 'index.html');
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
  res.setHeader('Content-Type', { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[path.extname(file)] || 'application/octet-stream');
  fs.createReadStream(file).pipe(res);
});

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const engine = process.env.NAV_ENGINE === 'chromium' ? chromium : webkit;
  let browser;
  try {
    browser = await engine.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 320, height: 740 }, hasTouch: true, serviceWorkers: 'block' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => { globalThis.EventSource = class { addEventListener() {} close() {} }; });
    await page.goto(`http://127.0.0.1:${server.address().port}/mobile/`);
    const active = () => page.evaluate(() => document.activeElement.id);
    const activate = async selector => { await page.locator(selector).focus(); await page.keyboard.press('Enter'); };
    const drawerOpen = open => page.waitForFunction(expected => $('menu').getAttribute('aria-expanded') === String(expected) && document.querySelector('main').inert === expected, open);
    await page.locator('.nav-group-toggle').waitFor();
    await activate('.nav-group-toggle');
    const title = page.locator('#sessions button[data-session-id="two"] .session-name');
    const directory = page.locator('#sessions .session-directory');
    const wraps = node => node.scrollWidth <= node.clientWidth + 1 && node.clientHeight > 2 * parseFloat(getComputedStyle(node).lineHeight);
    for (const width of [320, 1024]) {
      await page.setViewportSize({ width, height: 740 });
      assert(await page.locator('.nav-group-name').evaluate(wraps), 'long project label wraps without horizontal overflow');
      assert(await title.evaluate(wraps), 'long session title wraps without horizontal overflow');
      const a = await title.boundingBox(), b = await directory.boundingBox();
      assert(b.height >= 44 && b.y >= a.y + a.height, 'directory has a separate 44px target below the title');
      assert(await page.locator('#sidebar').evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    }
    await page.setViewportSize({ width: 320, height: 740 });
    await directory.tap();
    await page.getByRole('dialog', { name: '工作目录' }).waitFor();
    assert.equal(await page.evaluate(() => session), '', 'directory tap must not open the conversation');
    await page.keyboard.press('Escape');

    await activate('#sessions button[data-session-id="one"]');
    assert.equal(await active(), 'menu', 'selecting a session moves focus into the workspace without focusing the composer');
    assert(await page.locator('#menu').evaluate(node => node.offsetHeight >= 44 && node.offsetWidth >= 44));
    await page.keyboard.press('Enter');
    await drawerOpen(true);
    assert.equal(await page.getByRole('dialog', { name: '会话导航' }).count(), 1);
    assert.equal(await active(), 'close-sidebar');
    await page.keyboard.press('Shift+Tab');
    assert.equal(await active(), 'sharing-help');
    await page.keyboard.press('Tab');
    assert.equal(await active(), 'close-sidebar');
    await activate('#session-search-toggle');
    assert.equal(await active(), 'session-search');
    await page.keyboard.press('Escape');
    await drawerOpen(true);
    assert.equal(await active(), 'session-search-toggle');
    await activate('#view-filter');
    await page.getByRole('dialog', { name: '筛选对话' }).waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#modal').waitFor({ state: 'hidden' });
    await drawerOpen(true);
    await page.keyboard.press('Escape');
    await drawerOpen(false);
    assert.equal(await active(), 'menu');

    await activate('#menu');
    await directory.focus();
    const key = await directory.getAttribute('data-nav-key');
    catalog[1].title += ' updated';
    await page.evaluate(() => refreshSessions());
    assert.equal(await page.evaluate(() => document.activeElement.dataset.navKey), key, 'catalog replacement preserves directory-button focus');
    catalog = catalog.slice(0, 1);
    await page.evaluate(() => refreshSessions());
    assert.equal(await active(), 'view-filter', 'removed row focus falls back to a stable navigation control');
    await page.tap('#shade', { position: { x: 310, y: 50 } });
    await drawerOpen(false);
    assert.equal(await active(), 'menu');

    await activate('#menu');
    await page.setViewportSize({ width: 1024, height: 740 });
    await drawerOpen(false);
    assert(await page.locator('#sidebar').evaluate(node => !node.inert && !node.hasAttribute('aria-modal')));
    assert.deepEqual(errors, []);
    console.log(`PASS ${engine.name()} workspace: wrapping, independent directory target, drawer focus and dialog Escape, catalog replacement, shade and resize`);
  } finally {
    await browser?.close();
    server.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
