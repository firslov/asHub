import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

// Model traffic is a closed loopback fixture; no user settings or project is loaded.
test('real Ash bridge presents approval and then runs the Python workflow through a local child model', { timeout: 20000 }, async t => {
  if (process.platform !== 'darwin' || !process.getBuiltinModule('node:fs').existsSync('/usr/bin/python3')) {
    return t.skip('requires the supported macOS preview runtime');
  }
  const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'ashub-debug-bridge-')));
  const home = path.join(scratch, 'home'), cwd = path.join(scratch, 'repo');
  mkdirSync(home);
  mkdirSync(path.join(cwd, 'src'), { recursive: true });
  mkdirSync(path.join(cwd, 'tests'));
  writeFileSync(path.join(cwd, 'src/status.mjs'), 'export const count = 1;\n');
  writeFileSync(path.join(cwd, 'tests/status.test.mjs'), "import {test} from 'node:test'; import assert from 'node:assert/strict'; import {count} from '../src/status.mjs'; test('real test result', () => assert.equal(count, 1));\n");
  const role = { id: '00000000-0000-4000-8000-000000000001', name: 'Fixture reviewer',
    systemPrompt: 'PRIVATE_SAVED_ROLE_INSTRUCTIONS', tools: ['read_file', 'ls', 'edit_file'], maxIterations: 4, budgetTokens: 1000 };
  const live = { projectId: 'fixture-project', profiles: [role] };
  const requests = [];
  let scans = 0, degraded = false, proseOnly = false;
  const server = http.createServer(async (request, response) => {
    try {
      let wire = '';
      for await (const chunk of request) wire += chunk;
      const body = JSON.parse(wire);
      requests.push(body);
      const task = body.messages.find(m => typeof m.content === 'string' && m.content.includes('ordinary local functionality'));
      const stage = task && JSON.parse(task.content.split('\n')[1]);
      const phase = stage?.phase;
      let delta;
      if (!phase) delta = { content: 'DIRECT_ROLE_OK' };
      else if (proseOnly) delta = { content: '{"findings":[]}' };
      else if (phase === 'scan' && (degraded || (!scans && !body.messages.some(m => m.role === 'tool')))) {
        delta = { tool_calls: [{ index: 0, id: 'fixture-read', type: 'function',
          function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/status.mjs' }) } }] };
      } else {
        const value = phase === 'scan' ? { findings: scans++ === 0 ? [
          { path: 'src/status.mjs', summary: 'Synthetic finding', evidence: 'Synthetic observation' },
        ] : [] } : phase === 'verify' ? { verdicts: stage.findings.map(({ id }) => ({ id, confirmed: true, evidence: 'Synthetic confirmation' })) }
          : { fixed: true, summary: 'Synthetic fix receipt; no write performed' };
        delta = { tool_calls: [{ index: 0, id: `fixture-submit-${requests.length}`, type: 'function',
          function: { name: 'submit_result', arguments: JSON.stringify(value) } }] };
      }
      const base = { id: 'debug-fixture', object: 'chat.completion.chunk', created: 1, model: body.model };
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const chunk = (delta, finish_reason) => 'data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
      response.end(chunk(delta, null) + chunk({}, delta.tool_calls ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
    } catch { response.writeHead(400).end(); }
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(scratch, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (url.origin !== origin) throw Error('No external network in debug workflow fixture');
    return originalFetch(input, init);
  };
  process.env.AGENT_SH_HOME = home;
  process.env.HISTFILE = path.join(home, 'shell-history');
  for (const key of Object.keys(process.env)) {
    if (/(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN)$/.test(key)) delete process.env[key];
  }
  writeFileSync(path.join(home, 'settings.json'), JSON.stringify({
    defaultProvider: 'fixture', startupBanner: false, disabledBuiltins: ['rolling-history'],
    providers: { fixture: { apiKey: 'fixture-only', baseURL: `${origin}/v1`, defaultModel: 'fixture-model',
      models: ['fixture-model', 'fixture-scan', 'fixture-verify', 'fixture-fix'] } },
  }));
  const { AshBridge } = await import('../dist/bridges/ash.js');
  const bridge = new AshBridge({ cwd, sessionId: 'fixture-session', provider: 'fixture', model: 'fixture-model',
    customSubagents: () => live, customSubagentWriteAllowed: () => assert.fail('workflow consulted saved write grant'),
    hostAccess: { catalog: async () => assert.fail('workflow should not refresh the full catalog'),
      workflowScope: () => ({ currentId: 'fixture-session', currentProjectId: 'fixture-project',
        projects: [{ id: 'fixture-project', cwd, sessionIds: ['fixture-session'] }] }) } });
  t.after(() => bridge.close());
  await bridge.ready();
  const tool = bridge.extCtx.agent.getTools().find(x => x.name === 'workflow_debug');
  assert(tool);
  const progress = [];
  const options = { action: 'start', goal: 'Check fixture display count', scopes: ['src'], tests: ['tests/status.test.mjs'], rounds: 2,
    agents: { scan: { role: 'fixture reviewer', model: 'fixture-scan' }, verify: { model: 'fixture-verify' },
      fix: { role: role.id, model: 'fixture-fix' } } };
  const approvals = [], stageIds = [], completions = [];
  let approved = false, mutateDuringApproval = false;
  const stop = bridge.onEvent(event => {
    if (event.name === 'subagent:started') stageIds.push(event.payload.subagentId);
    if (event.name === 'subagent:done') completions.push(event.payload);
    if (event.name !== 'permission:request' || !event.payload.explicit) return;
    approvals.push(event.payload);
    queueMicrotask(() => {
      if (mutateDuringApproval) live.profiles = [{ ...role, systemPrompt: 'Different role instructions' }];
      bridge.decidePermission(event.payload.requestId, approved ? 'approved' : 'denied');
    });
  });
  t.after(stop);
  const invoke = (args = options) => tool.execute(args, c => progress.push(c), { signal: new AbortController().signal });
  const denied = await invoke();
  assert.equal(JSON.parse(denied.content).state, 'denied', denied.content);
  assert.equal(requests.length, 0);
  assert.deepEqual(progress, []);
  approved = mutateDuringApproval = true;
  const stale = await invoke();
  assert.match(JSON.parse(stale.content).reason, /role or model changed/);
  assert.equal(requests.length, 0);
  mutateDuringApproval = false;
  live.profiles = [role];
  const invalid = await invoke({ ...options, agents: { scan: { model: 'fixture-scan@other' } } });
  assert.match(JSON.parse(invalid.content).reason, /listed on the active provider/);
  assert.equal(approvals.length, 2);

  const custom = bridge.extCtx.agent.getTools().find(x => x.name === 'subagent_custom');
  const direct = await custom.execute({ action: 'run', role: role.id, task: 'Run the saved role directly' }, undefined,
    { signal: new AbortController().signal });
  assert.match(direct.content, /DIRECT_ROLE_OK/);
  const [directRequest] = requests.splice(0);
  const toolNames = body => body.tools.map(tool => tool.function.name).sort();
  assert.deepEqual(toolNames(directRequest), ['edit_file', 'ls', 'read_file']);
  assert.match(JSON.stringify(directRequest.messages), /PRIVATE_SAVED_ROLE_INSTRUCTIONS/);
  stageIds.length = 0;

  const received = await invoke();
  const result = JSON.parse(received.content);
  assert.equal(result.state, 'clean', received.content);
  assert.equal(result.rounds, 2);
  assert.equal(result.usage.requests, 5);
  assert.equal(result.usage.estimatedRequests, 5);
  assert.equal(completions.at(-1).usage.requests, 1);
  assert.equal(approvals.length, 3);
  assert.match(JSON.stringify(approvals.at(-1)), /Fixture reviewer.*fixture-scan/);
  assert.doesNotMatch(JSON.stringify(approvals.at(-1)), /PRIVATE_SAVED_ROLE_INSTRUCTIONS|fixture-only|fingerprint/);
  assert.deepEqual(requests.map(body => body.model), ['fixture-scan', 'fixture-scan', 'fixture-verify', 'fixture-fix', 'fixture-scan']);
  for (const body of requests.filter(body => body.model !== 'fixture-verify')) {
    assert.deepEqual(toolNames(body), ['read_file', 'submit_result']);
    assert.match(JSON.stringify(body.messages), /PRIVATE_SAVED_ROLE_INSTRUCTIONS/);
  }
  assert.doesNotMatch(JSON.stringify(requests[2].messages), /PRIVATE_SAVED_ROLE_INSTRUCTIONS/);
  assert(requests[1].messages.some(m => m.role === 'tool' && String(m.content).includes('export const count = 1')));
  assert(progress.some(x => /scan/.test(x)) && progress.some(x => /test/.test(x)));
  assert.equal(stageIds.length, 4);
  assert.match(await bridge.core.handlers.call('subagent:resume', { id: stageIds[0], task: 'Continue reading' }), /no completed subagent/);

  proseOnly = true;
  const priorRequests = requests.length;
  const unsubmitted = await invoke();
  assert.equal(JSON.parse(unsubmitted.content).state, 'interrupted');
  assert.equal(requests.length, priorRequests + 1, 'invalid stage must not call a second extraction model');
  proseOnly = false;

  degraded = true;
  live.profiles = [{ ...role, maxIterations: 1 }];
  const stopped = await invoke();
  assert.equal(JSON.parse(stopped.content).state, 'interrupted', stopped.content);
  assert.match(JSON.parse(stopped.content).reason, /scan stage failed/);
  assert.equal(completions.at(-1).degraded, 'iterations');
  assert.equal(completions.at(-1).resumable, false);
});
