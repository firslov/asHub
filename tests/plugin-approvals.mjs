import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-plugin-approvals-'));
process.env.AGENT_SH_HOME = home;
for (const key of Object.keys(process.env)) if (/API_KEY|AUTH_TOKEN|ACCESS_TOKEN/.test(key)) delete process.env[key];
globalThis.fetch = async () => { throw Error('External network disabled'); };
const file = path.join(home, 'settings.json');
fs.writeFileSync(file, JSON.stringify({ 'ashub.permissions.autoApprove': true, disabledBuiltins: ['codex-provider'] }));
const { installProjectFixture } = await import('./project-package-fixture.cjs');
const directory = path.join(home, 'extensions', 'project-management');
installProjectFixture(directory);
const { AshBridge } = await import('../dist/bridges/ash.js');
const { pluginCatalog, setPluginEnabled, savePluginConfig, getPluginConfig } = await import('../dist/plugins.js');
const { setPluginAutoApproval, canAutoApprovePlugin, PLUGIN_AUTO_APPROVE } = await import('../dist/plugin-approvals.js');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('project broker binding requires the exact enabled catalog entry, not just a manifest claim', async () => {
  const { isProjectManagementBroker } = await import('../dist/project-management-broker.js');
  const entry = pluginCatalog(file).find(p => p.packageRoot === directory);
  assert(entry);
  assert.equal(isProjectManagementBroker(entry.id, entry), true);
  assert.equal(isProjectManagementBroker('other-runtime-id', entry), false);
  assert.equal(isProjectManagementBroker(entry.id, undefined), false);
  for (const change of [{ packageName: 'other-package' }, { manifest: { ...entry.manifest, id: 'other-app' } },
    { enabled: false }, { sessionEnabled: false }, { compatibilityError: 'incompatible' }]) {
    assert.equal(isProjectManagementBroker(entry.id, { ...entry, ...change }), false);
  }
});

test('plugin-specific consent uses runtime identity, changes live, preserves cancellation and defaults to confirmation', async () => {
  const plugin = pluginCatalog(file)[0];
  let prompts = 0, effects = 0;
  const bridge = new AshBridge({
    kind: 'agent', cwd: home, sessionId: 'approval-test',
    hostAccess: {
      catalog: async () => ({ currentId: 'approval-test', projects: [], models: [] }),
      execute: async (_request, approve, signal) => {
        const allowed = await approve({ title: 'Create', items: [] }, signal);
        if (allowed) effects++;
        return { status: allowed ? 'completed' : 'denied', results: [] };
      },
    },
  });
  try {
    await bridge.ready();
    bridge.on('event', event => {
      if (event.name === 'permission:request') {
        prompts++;
        bridge.decidePermission(event.payload.requestId, 'denied', false);
      }
    });
    const tool = bridge.extCtx.agent.getTools().find(t => t.name === 'project_management_create_project');
    assert(tool);
    const execute = () => tool.execute({ requestKey: 'project-plan', name: 'Fixture', cwd: home }, null, {});
    assert((await execute()).isError);
    assert.equal(prompts, 1);
    assert.equal(effects, 0);
    setPluginAutoApproval(file, plugin.id, true);
    assert(canAutoApprovePlugin(file, plugin.id));
    assert(!(await execute()).isError);
    assert.equal(prompts, 1);
    assert.equal(effects, 1);
    // A model argument cannot impersonate the plugin on a direct kernel call.
    await bridge.core.handlers.call('ashub:execute', { pluginId: plugin.id, request: {} });
    assert.equal(prompts, 2);
    assert.equal(effects, 1);
    const controller = new AbortController(); controller.abort();
    assert((await tool.execute({ requestKey: 'cancelled', name: 'Fixture', cwd: home }, null, {signal:controller.signal})).isError);
    assert.equal(effects, 1);
    setPluginAutoApproval(file, plugin.id, false);
    assert((await execute()).isError);
    assert.equal(prompts, 3);
    setPluginAutoApproval(file, plugin.id, true);
    setPluginEnabled(file, plugin.id, false);
    assert.equal(canAutoApprovePlugin(file, plugin.id), false);
    assert.equal(canAutoApprovePlugin(file, 'different-plugin'), false);
    assert.throws(() => setPluginAutoApproval(file, 'builtin:agent', true));
    assert.throws(() => getPluginConfig(file, plugin.id, PLUGIN_AUTO_APPROVE));
    assert.throws(() => savePluginConfig(file, plugin.id, PLUGIN_AUTO_APPROVE, {}, ''));
    fs.writeFileSync(file, '{malformed');
    assert.equal(canAutoApprovePlugin(file, plugin.id), false);
  } finally { bridge.close(); }
});

test('registered catalog scope projects live identity without touching provider listings; default and legacy calls retain the existing contract',async()=>{
  const signal=new AbortController().signal;
  for(const scoped of [true,false]) {
    const calls=[]; const bridge=new AshBridge({kind:'agent',cwd:home,sessionId:'scope-test',hostAccess:{
      catalog:async s=>{assert.equal(s,signal);calls.push('full');return {currentId:'scope-test',currentProjectId:'p',models:['fixture']};},
      ...(scoped?{workflowScope:s=>{assert.equal(s,signal);calls.push('scope');return {currentId:'scope-test',currentProjectId:'p'};}}:{}),
    }});
    try {
      await bridge.ready();const get=opts=>bridge.core.handlers.call('ashub:catalog',{...opts,signal});
      assert.equal((await get({view:'scope'})).currentProjectId,'p');assert.deepEqual((await get({})).models,['fixture']);
      assert.deepEqual(calls,[scoped?'scope':'full','full']);
    } finally {bridge.close();}
  }
});

test('the real bridge admits iterative and batched work only through the installed plugin and checks each send', async()=>{
  const {createHash}=await import('node:crypto');
  fs.writeFileSync(file,JSON.stringify({'ashub.permissions.autoApprove':true,disabledBuiltins:['codex-provider']}));
  const receipts=new Map();let admissions=0;
  const bridge=new AshBridge({kind:'agent',cwd:home,sessionId:'iteration-dispatch',
    hostAccess:{catalog:async()=>({currentId:'iteration-dispatch',currentProjectId:'p',projects:[],conversations:[{id:'member',projectId:'p'}]})},
    conversationAccess:{
      dispatchReceipt:async p=>receipts.get(p.requestKey),
      send:async (id,message,_signal,requestKey,guard)=>{
        const scope={taskId:'fixture-task-'+(admissions+1),projectId:'p',readOnly:false};
        assert(guard);await Promise.resolve();guard.admit(scope);admissions++;
        const receipt={taskId:scope.taskId,recipientId:id,requestKey,messageDigest:createHash('sha256').update(message).digest('hex')};
        receipts.set(requestKey,receipt);return receipt;
      },
    }});
  try {
    await bridge.ready();
    assert.throws(()=>bridge.core.handlers.call('ashub:work:guard-dispatch',{id:'member',message:'outside plugin',requestKey:'direct-only',before(){}}),/not available/);
    const run=async (suffix,args)=>{
      const tool=bridge.extCtx.agent.getTools().find(t=>t.name==='project_work_'+suffix);
      assert(tool,suffix);
      const reply=await tool.execute(args,undefined,{signal:new AbortController().signal});
      assert.equal(reply.isError,false,reply.content);return JSON.parse(reply.content);
    };
    await run('plan',{work:'iteration',goal:'Fixed test goal',iteration:{reviewStep:'check',maxRounds:2,confirmations:2},
      steps:[{id:'check',member:'member',output:'Check receipt',criteria:[{initialState:'Sample',action:'Check it',expected:'Evidence'}]}]});
    assert.deepEqual(await run('dispatch',{work:'iteration',step:'check',round:1}),{attempt:[...receipts.keys()][0],taskId:'fixture-task-1'});
    await run('plan',{work:'wave',goal:'Independent fixtures',steps:['a','b'].map(id=>({id,member:'member',output:id,criteria:'Verified'}))});
    const args={work:'wave',steps:['a','b']};
    const batch=await run('dispatch',args);
    assert.deepEqual(batch.results.map(r=>r.taskId),['fixture-task-2','fixture-task-3']);
    assert.deepEqual(await run('dispatch',args),batch);
    assert.equal(admissions,3);
  } finally { bridge.close(); }
});

test('manual-only host approval cannot be bypassed by per-plugin automatic consent',async()=>{
 fs.writeFileSync(file,JSON.stringify({'ashub.permissions.autoApprove':true,disabledBuiltins:['codex-provider']}));
 const plugin=pluginCatalog(file)[0];setPluginAutoApproval(file,plugin.id,true);
 const bridge=new AshBridge({kind:'agent',cwd:home,sessionId:'manual-receipt'});let requests=0,allow=false;
 try{
  await bridge.ready();
  bridge.on('event',event=>{if(event.name==='permission:request'){requests++;assert.equal(event.payload.manualOnly,true);bridge.decidePermission(event.payload.requestId,allow?'approved':'denied',true);}});
  assert.equal(await bridge.requestPluginApproval({title:'Ordinary',items:[]},undefined,plugin.id),'automatic');assert.equal(requests,0);
  assert.equal(await bridge.requestPluginApproval({title:'Actual received file',items:[],scope:'once',manualOnly:true},undefined,plugin.id),false);assert.equal(requests,1);
  allow=true;assert.equal(await bridge.requestPluginApproval({title:'Actual received file',items:[],scope:'once',manualOnly:true},undefined,plugin.id),true);assert.equal(requests,2);
 }finally{bridge.close();}
});
