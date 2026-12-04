import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const p1 = 'live completion followed by stored segment renders exactly once';
const p3 = 'the latest device refresh clears only its own warning after recovery';
const p5 = 'open records are not regrouped while the user is reading them';
function fixture(t, tests, { legacyMain = false } = {}) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'probe executor '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'benchmarks/team-acceptance/probes.mjs');
  for (const folder of ['benchmarks/team-acceptance', 'remote/public', 'tests/fixtures']) {
    mkdirSync(join(dir, folder), { recursive: true });
  }
  const source = readFileSync(new URL('./probes.mjs', import.meta.url), 'utf8');
  writeFileSync(script, (legacyMain ? 'delete import.meta.main;\n' : '') + source);
  writeFileSync(join(dir, 'remote/public/index.html'), '<!doctype html>');
  writeFileSync(join(dir, 'tests/fixtures/conversation-events.cjs'), '');
  writeFileSync(join(dir, 'remote/render-test.mjs'), `import test from 'node:test';\nimport assert from 'node:assert/strict';\n${tests}`);
  const cli = (entry, ids) => spawnSync(process.execPath, [entry, 'reference', ...ids], {
    cwd: dir, encoding: 'utf8', timeout: 15000,
  });
  return { dir, script, cli, load: () => import(pathToFileURL(script).href) };
}

for (const legacyMain of [false, true]) {
  test(`direct and symlink CLI invocations emit only the selected receipt${legacyMain ? ' without import.meta.main' : ''}`, t => {
    const { dir, script, cli } = fixture(t, `test(${JSON.stringify(p1)}, () => {});`, { legacyMain });
    const check = entry => {
      const child = cli(entry, ['P1', 'P7']);
      assert.equal(child.status, 0, child.error?.message || child.stderr);
      assert.equal(child.stderr, '');
      assert.equal(child.stdout.trim(), '{"P1":"pass","P7":"not_run"}');
    };
    check(script);
    const alias = join(dir, 'run-probes.mjs');
    try { symlinkSync(script, alias, 'file'); }
    catch (error) {
      if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) { t.skip('Windows file symlinks unavailable'); return; }
      throw error;
    }
    check(alias);
  });
}

test('inside a Node test worker only the selected assertions are executed and reported', async t => {
  const { load } = fixture(t, `
    test(${JSON.stringify(p1)}, () => {});
    test(${JSON.stringify(p3)}, () => { throw Error('An unselected test must not execute'); });
    test(${JSON.stringify(p5)}, () => assert.equal(1, 2));
  `);
  const { runProbes } = await load();
  const results = await runProbes(['P5', 'P7', 'P1'], { variant: 'reference' });
  assert.deepEqual(Object.entries(results), [['P5', 'fail'], ['P7', 'not_run'], ['P1', 'pass']]);
});

for (const [label, body, error] of [
  ['selected skip', `test.skip(${JSON.stringify(p1)}, () => {});`, /skipped or non-assertion/],
  ['selected TODO', `test.todo(${JSON.stringify(p1)}, () => {});`, /skipped or non-assertion/],
  ['non-assertion test failure', `test(${JSON.stringify(p1)}, () => { throw Error('fixture setup unavailable'); });`, /skipped or non-assertion/],
  ['module initialization error', `throw Error('fixture failed to initialize');`, /non-assertion|runner exit/],
  ['missing selected test', `test(${JSON.stringify(p3)}, () => {});`, /Missing probe result|Unexpected, duplicate, skipped or non-assertion probe result/],
]) {
  test(`${label} never emits a partial CLI receipt`, async t => {
    const { script, cli, load } = fixture(t, body);
    const { runProbes } = await load();
    await assert.rejects(runProbes(['P7', 'P1'], { variant: 'reference' }), error);
    const child = cli(script, ['P7', 'P1']);
    assert.equal(child.status, 1, child.error?.message || child.stderr);
    assert.equal(child.stdout, '');
    assert.match(child.stderr, error);
  });
}
