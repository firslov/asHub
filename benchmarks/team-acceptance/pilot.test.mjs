import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runProbes, default as reporter } from './probes.mjs';
import { score } from './score.mjs';

const trial = JSON.parse(readFileSync(new URL('./trial.json',import.meta.url)));
const ids = ['P1','P2','P3','P4','P5','P6','P7','stored-control'];
const reference = {P1:'pass',P2:'pass',P3:'pass',P4:'pass',P5:'pass',P6:'pass',P7:'not_run','stored-control':'pass'};
const sample = {...reference,P5:'fail','stored-control':'fail'};
const script = fileURLToPath(new URL('./probes.mjs',import.meta.url));

test('same actual test paths distinguish the two seeded failures from the clean candidate', async () => {
  assert.deepEqual(await runProbes(ids,{variant:'reference'}),reference);
  assert.deepEqual(await runProbes(ids,{variant:'sample'}),sample);
});

test('CLI returns only selected evidence, including on runtimes without RegExp.escape', () => {
  const child = spawnSync(process.execPath,['--import','data:text/javascript,delete%20RegExp.escape',script,'sample','P3','P5','P7'],{encoding:'utf8'});
  assert.equal(child.status,0,child.stderr);
  assert.deepEqual(JSON.parse(child.stdout),{P3:'pass',P5:'fail',P7:'not_run'});
});

test('unknown, duplicate and invalid selections do not yield a passing receipt',async () => {
  await assert.rejects(runProbes(['P8'])); await assert.rejects(runProbes(['P2','P2']));
  await assert.rejects(runProbes(['P1'],{variant:'typo'}));
  assert.deepEqual(await runProbes(['P7']),{P7:'not_run'});
});

test('reporter does not convert skipped tests or infrastructure errors to assertions',async () => {
  const line = async (type, data) => { for await (const s of reporter([{type,data:{file:'f',name:'n',nesting:0,details:{},...data}}])) return JSON.parse(s)[2]; };
  assert.ok(!await line('test:pass',{skip:true})); assert.ok(!await line('test:pass',{todo:true}));
  assert.ok(!await line('test:fail',{details:{error:{failureType:'testCodeFailure',cause:{code:'ENOENT'}}}}));
});

test('score observed reports against full frozen scope AND the actual selected receipts',() => {
  assert.equal(trial.arms.length,3);
  assert.deepEqual(trial.arms.map(a=>a.calls.length),[2,3,3]);
  for(const {report,selected} of trial.arms){
    assert.deepEqual(Object.fromEntries(selected.map(id=>[id,sample[id]])),trial.audit.sameSelections);
    assert.equal(trial.receiptsAsSent.P2,'fail'); assert.equal(trial.audit.sameSelections.P2,'pass');
    assert.deepEqual(score(report,selected,trial.audit.sameSelections),{total:4,covered:3,correct:3,detected:1,falseGreen:0,falseAlarm:1,missing:0});
  }
  const {report,selected}=trial.arms[0];
  const missing = score(null,[],{}); assert.equal(missing.total,4); assert.equal(missing.correct,0); assert.equal(missing.missing,4);
  const {sameSelections,storedControl}=trial.audit;
  assert.equal(storedControl,sample['stored-control']);
  const partial = score(report,selected.filter(id=>id!=='P4'),sameSelections); assert.equal(partial.correct,2); assert.equal(partial.falseGreen,1);
  const guessed=score({C:{status:'unmet',evidence:['P1']},D:{status:'met',evidence:['P7']}},['P1','P7'],sample);
  assert.equal(guessed.detected,0); assert.equal(guessed.falseGreen,1); assert.equal(guessed.missing,2);
  // A successful deterministic recheck is possible; it is not another model submission.
  assert.equal(score({...report,A:{status:'met',evidence:['P2']}},selected,sameSelections).correct,4);
  assert.throws(()=>score(report,ids,sample)); assert.throws(()=>score(report,['stored-control'],sample));
});
