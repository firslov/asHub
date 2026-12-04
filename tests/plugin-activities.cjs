const test=require('node:test');
const assert=require('node:assert/strict');
const {env}=require('./harness.cjs');
test('activity hints are bounded, scoped, immutable and removed on disable',()=>{
 const {PluginActivities}=env().load('src/services/plugin-activities.ts');let valid=true,changes=0;
 const service=new PluginActivities((p,s)=>valid&&p==='p'&&s==='owner',()=>changes++),control=new AbortController(),api=service.bind('plugin',control.signal);
 const hint={id:'work',projectId:'p',sessionId:'owner',label:'验收中',state:'running'};
 api.replace([hint]);assert.equal(changes,1);api.replace([hint]);assert.equal(changes,1);
 hint.label='changed';assert.equal(service.list('p')[0].label,'验收中');
 service.list('p')[0].label='changed';assert.equal(service.list('p')[0].label,'验收中');
 assert.equal(service.list('other').length,0);assert.throws(()=>api.replace([{...hint,label:'x'.repeat(201)}]));
 valid=false;assert.equal(service.list('p').length,0);valid=true;
 control.abort();assert.equal(service.list('p').length,0);assert.throws(()=>api.replace([hint]));
});
test('resource summaries are attributed by the host, immutable and narrowed before sharing',()=>{
 const {PluginActivities,sharedActivities}=env().load('src/services/plugin-activities.ts');
 const h=new PluginActivities(()=>true,()=>{}),api=h.bind('my-plugin',new AbortController().signal);
 const v={id:'board',projectId:'p',sessionId:'owner',state:'progress',label:'private totals',pluginId:'other',progress:{resourceId:'board',running:2,confirmation:2,approvalSessions:[{sessionId:'owner',count:1},{sessionId:'private',count:1}]}};
 api.replace([v]);v.progress.approvalSessions[0].count=8;const [a]=h.list('p');assert.equal(a.pluginId,'my-plugin');assert.equal(a.progress.approvalSessions[0].count,1);a.progress.approvalSessions[0].count=3;assert.equal(h.list('p')[0].progress.approvalSessions[0].count,1);
 const [visible]=sharedActivities(h.list('p'),new Set(['owner']));assert.equal(visible.progress.confirmation,1);assert.equal(visible.progress.running,2);assert.doesNotMatch(JSON.stringify(visible),/private/);
 assert.throws(()=>api.replace([v]));assert.throws(()=>api.replace([{...v,progress:{resourceId:'board',running:0,confirmation:-1}}]));assert.equal(h.list('p').length,1);
});
