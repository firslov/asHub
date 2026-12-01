const { env, Bridge, fs, path, root } = require('./harness.cjs');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const test = require('node:test');

test('custom roles stay project-local, survive restart, and guard stale writes', async () => {
  const e = env();
  e.context.process.env.ASHUB_TOKEN = 'roles-fixture';
  const bridges = new Map();
  const opts = { host: '127.0.0.1', port: 0, webRoot: path.join(root, 'web'), makeBridge: input => {
    bridges.set(input.sessionId, input);
    return new Bridge(input);
  } };
  let hub, base;
  const start = async () => {
    hub = e.hub().startHub(opts);
    await once(hub.server, 'listening');
    base = `http://127.0.0.1:${hub.server.address().port}`;
  };
  const headers = { Authorization: 'Bearer roles-fixture', 'Content-Type': 'application/json' };
  async function api(url, body, status = 200, method = body === undefined ? 'GET' : 'POST', more = {}) {
    const res = await fetch(base + url, { method, headers: { ...headers, ...more }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const raw = await res.text();
    assert.equal(res.status, status, `${method} ${url}: ${raw}`);
    return status === 403 ? raw : JSON.parse(raw);
  }
  await start();
  try {
    const session = (await api('/sessions', { cwd: e.dir })).instanceId;
    const teammate = (await api('/sessions', { cwd: e.dir })).instanceId;
    const other = (await api('/sessions', { cwd: e.dir })).instanceId;
    const endpoint = id => `/api/sessions/${id}/sa-custom`;
    const first = endpoint(session), second = endpoint(other);
    assert.equal((await fetch(base + first)).status, 401);
    assert.deepEqual(await api(first), { available: false, profiles: [], tools: [] });
    const makeGroup = async (name, add) => (await api('/api/projects', { action: 'create', name, add, cwd: e.dir })).find(p => p.name === name).id;
    const a = await makeGroup('Fixture A', [session, teammate]);
    const b = await makeGroup('Fixture B', [other]);
    const empty = await api(first);
    const profile = { name: '甲骨文审校员', description: 'Check line references', systemPrompt: 'Keep uncertain readings marked.', tools: ['read_file'], maxIterations: 9, budgetTokens: 8000 };
    const add = { projectId: a, revision: empty.revision, profile };
    await api(first, add, 403, 'POST', { Origin: 'https://foreign.invalid' });
    await api(first, { ...add, profile: { ...profile, tools: ['bash'] } }, 400);
    await api(first, { ...add, profile: { ...profile, maxIterations: 61 } }, 400);
    await api(first, { ...add, profile: { ...profile, model: 'unknown:provider' } }, 400);
    await api(second, add, 409);
    const saved = await api(first, add);
    assert.match(saved.profiles[0].id, /^[a-f0-9-]+$/);
    assert.deepEqual(saved.profiles[0], { ...profile, id: saved.profiles[0].id });
    assert.deepEqual(await api(endpoint(teammate)), saved);
    assert.equal((await api(second)).profiles.length, 0);
    assert.equal(bridges.get(session).customSubagents().profiles[0].name, profile.name);
    assert.equal(bridges.get(other).customSubagents().profiles.length, 0);
    assert(!JSON.stringify(await api('/api/projects')).includes(profile.systemPrompt));
    await api(first, add, 409);
    await api(first, { ...add, revision: saved.revision }, 400);
    const revisionBody = { projectId: a, revision: saved.revision };
    const updateBody = { ...revisionBody, profile: { ...saved.profiles[0], name: '释文审校员' } };
    const updated = await api(first, updateBody);
    assert.equal(updated.profiles[0].name, '释文审校员');
    assert.equal(updated.profiles[0].id, saved.profiles[0].id);
    await api(first, revisionBody, 400);

    // Move the conversation while a save's body is still arriving. The
    // under-test Hub must not write the now-stale editor to either project.
    const prefetched = JSON.stringify({ projectId: a, revision: updated.revision, profile: { ...profile, name: 'Must not persist' } });
    let serverReceived;
    const started = new Promise(resolve => { serverReceived = resolve; });
    const observed = req => {
      if (req.url !== first || req.method !== 'POST') return;
      hub.server.off('request', observed);
      // Let the async access guard finish. Attaching a data listener first
      // would start flowing the body before the endpoint subscribes to it.
      const attached = () => req.listenerCount('data') ? serverReceived() : setImmediate(attached);
      attached();
    };
    hub.server.on('request', observed);
    let writeBody;
    const response = new Promise((resolve, reject) => {
      writeBody = http.request(base + first, { method: 'POST', headers: { ...headers, 'Content-Length': Buffer.byteLength(prefetched) } }, res => { res.resume(); res.once('end', () => resolve(res.statusCode)); });
      writeBody.on('error', reject);
      writeBody.write(prefetched.slice(0, 1));
    });
    await started;
    try { await api('/api/projects', { action: 'members', id: b, add: [session] }); }
    finally { writeBody.end(prefetched.slice(1)); }
    assert.equal(await response, 409);
    assert.equal(bridges.get(session).customSubagents().projectId, b);
    assert.equal((await api(first)).profiles.length, 0);
    assert.equal((await api(endpoint(teammate))).profiles.length, 1);
    await hub.shutdown();
    await start();
    assert.deepEqual(await api(endpoint(teammate)), updated);
    await api(`/${teammate}/context`);
    assert.equal(bridges.get(teammate).customSubagents().profiles[0].name, '释文审校员');
    const remove = { projectId: a, revision: updated.revision, id: updated.profiles[0].id };
    const deleted = await api(endpoint(teammate), remove, 200, 'DELETE');
    assert.deepEqual(deleted.profiles, []);
    await api(endpoint(teammate), remove, 409, 'DELETE');
    assert.equal((await api(first)).projectId, b);
  } finally { await hub.shutdown(); }
});

test('a corrupt or unavailable profile store cannot be overwritten', () => {
  const e = env();
  const dir = path.join(e.dir, 'roles');
  const store = new (e.load('src/custom-subagents.ts').CustomSubagentStore)(dir);
  const profile = { name: 'Reviewer', systemPrompt: 'Check terms.', tools: [], maxIterations: 4, budgetTokens: 256 };
  const snapshot = store.mutate('project A', 'empty', { save: profile });
  assert.throws(() => store.mutate('project A', snapshot.revision, { save: { ...profile, name: 'Ｒｅｖｉｅｗｅｒ' } }), { status: 400 });
  const [file] = fs.readdirSync(dir).map(name => path.join(dir, name));
  fs.writeFileSync(file, 'corrupt');
  assert.throws(() => store.read('project A'), { status: 503 });
  assert.throws(() => store.mutate('project A', 'empty', { save: profile }), { status: 503 });
  assert.equal(fs.readFileSync(file, 'utf8'), 'corrupt');
  assert.equal(store.read('project B').profiles.length, 0);
});
