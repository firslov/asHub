import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const names = new Map(Object.entries({
  P1: 'live completion followed by stored segment renders exactly once',
  P2: 'actual Hub replay after a mid-turn client connection renders one complete reply',
  P3: 'the latest device refresh clears only its own warning after recovery',
  P4: 'superseded device refresh failures cannot show a stale warning after recovery',
  P5: 'open records are not regrouped while the user is reading them',
  P6: 'finished record grouping preserves text, plan, approval and user-message boundaries',
  P7: null,
  // Independent calibration only; not in the menu or budget presented to the models.
  'stored-control': 'reopening after that turn finishes renders the same complete stored reply',
}));

function replaceOnce(source, anchor, replacement) {
  if (!source.includes(anchor) || source.indexOf(anchor) !== source.lastIndexOf(anchor)) {
    throw Error('Synthetic fault anchor missing or ambiguous');
  }
  return source.replace(anchor, replacement);
}

function stage(dir, variant) {
  const copy = path => copyFileSync(join(root, path), join(dir, path));
  mkdirSync(join(dir, 'remote/public'), { recursive: true });
  mkdirSync(join(dir, 'dist/remote'), { recursive: true });
  // No links into the working tree (and no Windows symlink privileges).
  // The replay harness reads the original Hub from the explicitly pinned root.
  mkdirSync(join(dir, 'tests/fixtures'), { recursive: true });
  writeFileSync(join(dir, 'dist/package.json'), '{"type":"module"}');
  writeFileSync(join(dir, 'dist/remote/replay.js'), `export * from ${JSON.stringify(pathToFileURL(join(root, 'dist/remote/replay.js')).href)};`);
  // Invoke the real fixture in its own package so its harness resolves the
  // project's installed dependencies (not node_modules under the temp dir).
  writeFileSync(join(dir, 'remote/replay-fixture.cjs'), `require(${JSON.stringify(join(root,'remote/replay-fixture.cjs'))});`);
  copy('tests/fixtures/conversation-events.cjs');
  copy('remote/render-test.mjs');
  copy('remote/public/index.html');
  const html = readFileSync(join(dir, 'remote/public/index.html'), 'utf8');
  for (const [, src] of html.matchAll(/<script\b[^>]*src=["']([^"']+)["']/g)) {
    if (!/^\.\/(?:[\w-]+\/)*[\w.-]+\.js$/.test(src)) throw Error('Unexpected render script path');
    mkdirSync(dirname(join(dir, 'remote/public', src)), { recursive: true });
    copy(`remote/public/${src}`);
  }
  if (variant === 'sample') {
    const app = join(dir, 'remote/public/app.js');
    let source = replaceOnce(readFileSync(app, 'utf8'),
      "else if (name === 'agent:response-done') renderReply();",
      "else if (name === 'agent:response-done') { if (!liveSegment) chunk(p.response || ''); renderReply(); }");
    source = replaceOnce(source, '!members.length || node.open || !members.every(quiet)',
      '!members.length || !members.every(quiet)');
    writeFileSync(app, source);
  }
}

// Node test reporter: emit only structured outcomes, never assertion text or fixture output.
export default async function* report(events) {
  for await (const { type, data } of events) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const error = data.details.error;
    const verdict = type === 'test:pass' ? 'pass'
      : error?.failureType === 'testCodeFailure' && error.cause?.code === 'ERR_ASSERTION' ? 'fail' : null;
    yield JSON.stringify([data.file, data.name, data.nesting === 0 && !data.skip && !data.todo && verdict]) + '\n';
  }
}

export async function runProbes(ids, { variant = 'sample' } = {}) {
  if (!['sample', 'reference'].includes(variant)) throw Error('Unknown probe variant');
  if (!Array.isArray(ids) || ids.some(id => !names.has(id)) || new Set(ids).size !== ids.length) {
    throw Error('Expected distinct known probe IDs');
  }
  const selected = new Map(ids.filter(id => id !== 'P7').map(id => [names.get(id), id]));
  const results = {};
  if (ids.includes('P7')) results.P7 = 'not_run';
  if (!selected.size) return results;

  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'team-probes-'));
  try {
    stage(dir, variant);
    const file = join(dir, 'remote/render-test.mjs');
    const patterns = [...selected.keys()].map(name => `--test-name-pattern=^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
    // This is an independent runner. With its caller's worker marker Node
    // suppresses nested test discovery and can exit 0 without any test events.
    const env = { ...process.env, ASHUB_TEST_ROOT: root }; delete env.NODE_TEST_CONTEXT;
    const child = spawnSync(process.execPath, ['--test', `--test-reporter=${import.meta.url}`, ...patterns, file],
      { cwd: dir, env, encoding: 'utf8', timeout: 60000 });
    if (child.error || child.signal) throw Error('Probe runner did not complete');
    for (const line of child.stdout.trim().split('\n').filter(Boolean)) {
      const [source, name, verdict] = JSON.parse(line);
      const id = selected.get(name);
      if (source !== file || !id || id in results || !['pass', 'fail'].includes(verdict)) {
        throw Error('Unexpected, duplicate, skipped or non-assertion probe result');
      }
      results[id] = verdict;
    }
    if (child.status !== Number(Object.values(results).includes('fail'))) throw Error('Unexpected runner exit');
    if (Object.keys(results).length !== ids.length) throw Error('Missing probe result');
    return Object.fromEntries(ids.map(id => [id, results[id]]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function isCliEntry() {
  if (typeof import.meta.main === 'boolean') return import.meta.main;
  // Node 22.12 lacks import.meta.main. The module loader follows symlinks,
  // but argv retains the path that the caller supplied.
  if (!process.argv[1]) return false;
  const entry = resolve(process.argv[1]);
  if (import.meta.url === pathToFileURL(entry).href) return true;
  try { return fileURLToPath(import.meta.url) === realpathSync(entry); }
  catch { return false; }
}

if (isCliEntry()) {
  const [variant, ...ids] = process.argv.slice(2);
  try {
    if (!variant || !ids.length) throw Error('Specify reference|sample and at least one probe');
    console.log(JSON.stringify(await runProbes(ids, { variant })));
  } catch (error) { console.error(`No probe verdict: ${error.message}`); process.exitCode = 1; }
}
