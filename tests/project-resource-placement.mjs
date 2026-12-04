import test from 'node:test';
import assert from 'node:assert/strict';
import harness from './harness.cjs';
import uiHarness from './ui-harness.cjs';
import fixture from './project-continuation-fixture.cjs';
import { FeatureRegistry } from '../web/js/extensions/feature-registry.js';
import { selectProjectProgress } from '../web/js/extensions/project-progress.js';

const placement = 'project-progress', legacyId = 'ashub-project-progress';

test('only live desktop project registrations invalidate and contribute passive descriptors', () => {
  const { PluginInteractions } = harness.env().load('src/extensions/interactions.ts');
  const controller = new AbortController();
  let changes = 0;
  const interactions = new PluginInteractions(null, null, controller.signal, undefined, undefined, undefined, undefined, () => changes++);
  const api = interactions.bind('owner', controller.signal);
  const resource = {view() { assert.fail(); }, prepare() { assert.fail(); }};
  api.register('mobile', {...resource, remote: { conversationId() { assert.fail(); } }});
  assert.throws(() => api.register('invalid', {...resource, placement}));
  assert.equal(changes, 0);
  const desktop = {...resource, projectScoped: true, placement};
  const dispose = api.register('board', desktop);
  Object.defineProperty(desktop, 'placement', {get() { assert.fail(); }});
  interactions.projectResources('owner')[0].id = 'mutated';
  const list = id => JSON.parse(JSON.stringify(interactions.projectResources(id)));
  assert.deepEqual(list('owner'), [{id: 'board', placement}]);
  assert.deepEqual(list('other'), []);
  dispose();
  api.register('board', {...resource, projectScoped: true});
  dispose();
  assert.deepEqual(list('owner'), [{id:'board'}]);
  controller.abort();
  assert.deepEqual(list('owner'), []);
  assert.equal(changes, 4);
});

test('toolbar reconciles both owners on selection changes and keeps mixed panel content', async () => {
  const {El} = uiHarness, menu = new El(), panels = new El();
  menu.insertBefore = node => menu.append(node);
  const doc = Object.assign(new El(), {body:panels, getElementById:() => ({parentElement:menu}),
    querySelector:() => panels, createElement:() => new El(), createElementNS:() => new El()});
  const dialogs = [], disposed = [];
  doc.createElement = tag => {
    const node = new El();
    if (tag === 'dialog') {
      node.showModal = () => dialogs.push(node);
      node.close = () => node.dispatchEvent({type:'close'});
    }
    return node;
  };
  let publish, snapshot, reveal;
  const features = {subscribe:fn => { publish = features => fn(snapshot = {features}); }, snapshot:() => snapshot};
  const win = Object.assign(new El(), {electronAPI:{onRevealPluginResource:fn => { reveal = fn; }}});
  const mounts = [];
  const e = harness.env({globals:{document:doc, window:win}, modules:{
    './feature-state.js':{features, bundledFeatures:[], featuresReady() {}, refreshFeaturesForNavigation() {}}, './tool-menu.js':{mountToolMenu() {}},
    '../panel-manager.js':{registerPanel() {}, unregisterPanel() {}}, '../i18n.js':{t:k => k},
    '../../vendor/signals-core.js':{effect:fn => {fn(); return () => {}; }}, './entry-state.js':{conversationEntries:{value:[]}},
    '../session-manager.js':{}, './resource-view.js':{mountResource:(_, f, id) => {mounts.push([f.id,id]); return () => disposed.push([f.id,id]); }},
  }});
  e.load('web/js/extensions/feature-ui.js').initializeFeatureUI();
  const board = {type:'resource', id:'board'};
  const provider = id => ({id, name:id, pluginId:id, enabled:true, state:'active', scope:'application',
    projectResources:[{id:'board', placement}], ui:{version:1, panels:[
      {id:'solo', title:'Solo', components:[board]}, {id:'mixed', title:'Mixed', components:[board, {type:'text',text:'Notes'}]},
    ]}});
  const a = provider('a'), b = provider('b');
  const triggers = () => menu.children.filter(n => !n.removed).map(n => n.title).sort();
  publish([b,a]);
  assert.deepEqual(triggers(), ['a · Mixed','b · Mixed','b · Solo']);
  assert.deepEqual(mounts, [['b','board'],['b','board']]);
  assert.equal(panels.children.at(-1).children[1].children[0].textContent, 'Notes');
  publish([b,{...a,projectResources:[]}]);
  assert.deepEqual(triggers(), ['a · Mixed','a · Solo','b · Mixed']);
  assert.deepEqual(mounts.slice(2), [['a','board'],['a','board']]);

  for (const panel of a.ui.panels) {
    const owner = {...a, ui:{...a.ui, panels:[panel]}};
    publish([owner]);
    const shortcuts = panel.id === 'solo' ? [] : ['a · Mixed'];
    assert.deepEqual(triggers(), shortcuts);
    const start = mounts.length, retired = disposed.length;
    const open = () => reveal({plugin:a.pluginId, resource:'board'});
    await open();
    const first = dialogs.at(-1);
    await open();
    assert.ok(first.removed);
    dialogs.at(-1).close(); // native dialog close, including Escape
    await open();
    assert.deepEqual(triggers(), shortcuts);
    assert.deepEqual(mounts.slice(start), Array(3).fill(['a','board']));
    publish([panel.id === 'solo' ? {...owner, enabled:false} : {...owner, projectResources:[]}]);
    assert.ok(dialogs.at(-1).removed);
    assert.deepEqual(disposed.slice(retired), Array(3).fill(['a','board']));
  }
});

test('dialog mounts the selected id and disposes on replacement, disable or project removal', async () => {
  const {El} = uiHarness;
  class Node extends El {
    showModal() { this.open = true; }
    close() { this.open = false; this.dispatchEvent({type:'close'}); }
    getClientRects() { return [{}]; }
  }
  const doc = {body:new Node(), createElement:() => new Node(), getElementById:() => null};
  const mounted = [], disposed = [];
  const modules = Object.fromEntries(['network-settings','thinking-control','toast','project-status','store','session-manager','extensions/feature-state'].map(name => ['./'+name+'.js', {}]));
  modules['../vendor/signals-core.js'] = {signal:uiHarness.signal};
  modules['./i18n.js'] = {t:k => k};
  modules['./extensions/resource-view.js'] = {mountResource:(_, feature, id, {projectId}) => {
    mounted.push([feature.pluginId,id,projectId]); return () => disposed.push(id);
  }};
  const e = harness.env({globals:{document:doc}, modules});
  const {open, publish, select} = e.load('web/js/projects.js', `export {openProjectProgress as open, publishGroups as publish};
    export function select(features) { progressSelection = selectProjectProgress(features); syncProjectProgress(); }`);
  const project = {id:'p', name:'Project'};
  const choose = id => select([{id:'provider',pluginId:'owner',scope:'application',state:'active',enabled:true,projectResources:[{id,placement}]}]);
  const tick = () => new Promise(resolve => setImmediate(resolve));
  publish([project]); choose('first'); open('p', new Node()); await tick();
  choose('first'); assert.deepEqual(disposed, []);
  choose('second'); assert.deepEqual(disposed, ['first']);
  open('p', new Node()); await tick(); select([]);
  choose('third'); open('p', new Node()); await tick(); publish([]);
  assert.deepEqual(disposed, ['first','second','third']);
  publish([project]); open('p', new Node()); select([]); await tick(); // retired before lazy import resolved
  assert.deepEqual(mounted, ['first','second','third'].map(id => ['owner',id,'p']));
});

test('installed strict-manifest plugin publishes its desktop placement and retires it on disable', async () => {
  const f = await fixture.setup();
  try {
    assert.deepEqual(f.feature.projectResources, [{id: legacyId, placement}]);
    assert.equal((await f.api(`/api/extensions/${f.feature.id}/enabled`, {enabled:false})).status, 200);
    const catalog = (await f.api('/api/extensions')).value.features;
    assert.deepEqual(catalog.find(x => x.id === f.feature.id).projectResources, []);
    assert.equal(selectProjectProgress(catalog), undefined);
  } finally { await f.hub.shutdown(); }
});

test('explicit placement wins deterministically; only exact legacy declarations get fallback', () => {
  const registry = new FeatureRegistry([]);
  const panel = {id:'continuation', title:'Progress', components:[{type:'resource', id:legacyId}]};
  const legacy = {id:'a', pluginId:'a', name:'A', scope:'application', state:'active', enabled:true, ui:{version:1, panels:[panel]}};
  const choose = (...features) => {
    registry.apply({version:1, features});
    return selectProjectProgress(registry.snapshot().features);
  };
  assert.equal(choose(legacy)?.resourceId, legacyId);
  assert.equal(choose({...legacy, projectResources:[{id:legacyId}]})?.resourceId, legacyId);
  for (const projectResources of [[], null, [{id:'other'}], [{id:legacyId, placement:'unknown'}]]) {
    assert.equal(choose({...legacy, projectResources}), undefined);
  }
  assert.equal(choose({...legacy, ui:{version:1, panels:[{...panel, components:[...panel.components,{type:'text',text:'more'}]}]}}), undefined);
  const typed = {...legacy, id:'b', pluginId:'b', ui:undefined, projectResources:[{id:'z', placement},{id:'board', placement}]};
  const other = {...typed, id:'c', pluginId:'c'};
  for (const order of [[other, typed, legacy], [legacy, typed, other]]) {
    const selected = choose(...order);
    assert.equal(selected.feature.id, 'b'); assert.equal(selected.resourceId, 'board');
  }
  assert.equal(choose({...typed, enabled:false}, legacy).feature.id, 'a');
  const snapshot = registry.snapshot(); snapshot.features[0].projectResources[0].id = 'changed';
  assert.equal(registry.snapshot().features[0].projectResources[0].id, 'z');
});
