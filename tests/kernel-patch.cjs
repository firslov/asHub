const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { apply } = require('../scripts/patch-agent-sh.cjs');
const { apply: applyHunks } = require('../scripts/patch-kernel-hunks.cjs');
const patch = require('../scripts/patches/codex-windows-login.json');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-kernel-patch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const file of patch.files) {
    const target = path.join(root, file.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `// unrelated code\n${file.before}\n`);
  }
  return root;
}
test('patch updates source and compiled runtime, preserving unrelated code and remaining idempotent', t => {
  const root = fixture(t);
  assert.equal(apply(root), 2);
  for (const file of patch.files) assert.equal(fs.readFileSync(path.join(root, file.path), 'utf8'), `// unrelated code\n${file.after}\n`);
  assert.equal(apply(root), 0);
});
test('unknown runtime fails before modifying the source', t => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, patch.files[1].path), 'unknown upstream code');
  assert.throws(() => apply(root), /review the kernel update/);
  assert.equal(fs.readFileSync(path.join(root, patch.files[0].path), 'utf8'), `// unrelated code\n${patch.files[0].before}\n`);
});
test('Codex matching accepts a previous string or the first present array entry', t => {
  const root = fixture(t);
  const files = [
    { path: patch.files[0].path, before: 'stock', after: 'current', previous: 'old' },
    { path: patch.files[1].path, before: 'stock', after: 'current', previous: ['missing', 'old', 'legacy'] },
  ];
  const [source, runtime] = files.map(file => path.join(root, file.path));
  fs.writeFileSync(source, 'old');
  fs.writeFileSync(runtime, 'old old legacy');
  assert.throws(() => apply(root, { files }, 'custom label'), /Cannot apply custom label patch to .*; review the kernel update/);
  assert.equal(fs.readFileSync(source, 'utf8'), 'old');
  fs.writeFileSync(runtime, 'old legacy');
  assert.equal(apply(root, { files }), 2);
  assert.equal(fs.readFileSync(source, 'utf8'), 'current');
  assert.equal(fs.readFileSync(runtime, 'utf8'), 'current legacy');
  assert.equal(apply(root, { files }), 0);
});
test('partial prior patch can be completed safely', t => {
  const root = fixture(t);
  const file = patch.files[0];
  fs.writeFileSync(path.join(root, file.path), file.after);
  assert.equal(apply(root), 1);
  assert.equal(apply(root), 0);
});

test('shell patch rolls back the source when publishing the runtime fails', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-shell-patch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const spec = require('../scripts/patches/shell-exit-cleanup.json');
  const originals = spec.files.map(({ path: relative, hunks }) => {
    const file = path.join(root, relative);
    const source = hunks.map(({ before }) => before).join('\n// unrelated code\n');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
    return { file, source };
  });
  assertPublicationRollback(originals, () => applyHunks(root, spec, 'Shell exit cleanup'));
});

test('Codex Windows login patch rolls back the source when publishing the runtime fails', t => {
  const root = fixture(t);
  const originals = patch.files.map(({ path: relative }) => {
    const file = path.join(root, relative);
    return { file, source: fs.readFileSync(file, 'utf8') };
  });
  assertPublicationRollback(originals, () => apply(root));
});

test('committed patches report leftover staging without failing the install', t => {
  const root = fixture(t);
  const cleanup = fs.rmSync;
  const warn = console.warn;
  const diagnostics = [];
  let blocked;
  fs.rmSync = (dir, ...args) => {
    if (path.basename(dir).startsWith('.kernel-patch-') && (!blocked || blocked === dir)) {
      blocked = dir;
      throw Object.assign(new Error('injected cleanup EACCES'), { code: 'EACCES' });
    }
    return cleanup(dir, ...args);
  };
  console.warn = message => diagnostics.push(message);
  try {
    assert.equal(apply(root), patch.files.length);
    assert.equal(apply(root), 0);
  } finally {
    fs.rmSync = cleanup;
    console.warn = warn;
  }
  for (const file of patch.files) assert.equal(fs.readFileSync(path.join(root, file.path), 'utf8'), `// unrelated code\n${file.after}\n`);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0], /applied.*clean/i);
  assert(diagnostics[0].includes(blocked), 'reports the exact leftover directory');
  assert(fs.existsSync(path.join(blocked, 'original')));
});

function assertPublicationRollback(originals, applyPatch) {
  const runtime = originals.at(-1).file;
  const resolvedRuntime = fs.realpathSync(runtime);
  const denied = Object.assign(new Error('injected runtime EACCES'), { code: 'EACCES' });
  const write = fs.writeFileSync;
  const rename = fs.renameSync;
  // Fail publication of the last file, whether done by direct write or rename.
  fs.writeFileSync = (file, ...args) => {
    if (file === runtime) throw denied;
    return write(file, ...args);
  };
  fs.renameSync = (from, to) => {
    if (to === resolvedRuntime) {
      const first = originals[0];
      assert.notEqual(fs.readFileSync(first.file, 'utf8'), first.source, 'source was already published');
      throw denied;
    }
    return rename(from, to);
  };
  try {
    assert.throws(applyPatch, error => error === denied);
  } finally {
    fs.writeFileSync = write;
    fs.renameSync = rename;
  }
  for (const { file, source } of originals) {
    assert.equal(fs.readFileSync(file, 'utf8'), source, `${file} must be unchanged`);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
  }
  assert.equal(applyPatch(), originals.length);
  assert.equal(applyPatch(), 0);
}

test('subagent retry patch validates every target before writing and is idempotent', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-kernel-retry-patch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const spec = require('../scripts/patches/subagent-request-retry.json');
  const originals = spec.files.map(({ path: relative, hunks }) => {
    const file = path.join(root, relative);
    const source = hunks.map(({ before }) => before).join('\n// unrelated code\n');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
    return { file, source };
  });
  const last = originals.at(-1);
  fs.writeFileSync(last.file, 'unknown upstream code');
  const retryPatch = () => applyHunks(root, spec, 'subagent request retry');
  assert.throws(retryPatch, /review the kernel update/);
  for (const { file, source } of originals.slice(0, -1)) assert.equal(fs.readFileSync(file, 'utf8'), source);
  fs.writeFileSync(last.file, last.source);
  assert.equal(retryPatch(), originals.length);
  assert.equal(retryPatch(), 0);
});
