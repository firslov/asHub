import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { getPluginConfig, savePluginConfig, pluginCatalog } from '../dist/plugins.js';

const namespace = 'desktop-control', a = 'org.example.A', b = 'org.example.B';
const initial = { enabled: true, allowedApps: [a, b], approvedApps: [a] };
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'extensions', 'fixture-plugin'), file = path.join(dir, 'settings.json');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture-plugin', version: '1.0.0' }));
  fs.writeFileSync(path.join(root, 'index.js'), '');
  fs.writeFileSync(path.join(root, 'ashub-plugin.json'), JSON.stringify({ schemaVersion: 1, id: 'fixture-plugin' }));
  const seed = config => fs.writeFileSync(file, JSON.stringify({ [namespace]: config }));
  seed(initial);
  const { id } = pluginCatalog(file).find(p => p.manifest?.id === 'fixture-plugin');
  const read = () => getPluginConfig(file, id, namespace);
  const save = (config, revision = read().revision) => savePluginConfig(file, id, namespace, config, revision);
  return { seed, read, save };
}

test('generic saves can narrow or revoke effective consent, never expand it', t => {
  const { seed, read, save } = fixture(t);
  const original = read();
  const kept = save({ enabled: true, allowedApps: [a], captureBackend: 'legacy' });
  assert.deepEqual(kept.config.approvedApps, [a]); // omission is not revocation
  assert.throws(() => save(initial, original.revision), /changed elsewhere/);
  assert.deepEqual(read(), kept);
  assert.deepEqual(save({ ...initial, approvedApps: [b, a] }).config.approvedApps, [a]);
  for (const change of [{ approvedApps: [] }, { approvedApps: null }, { enabled: false }, { allowedApps: [b] }, { allowedApps: [a, 7] }]) {
    seed(initial);
    assert.equal(save({ ...initial, ...change }).config.approvedApps, undefined);
    assert.equal(save(initial).config.approvedApps, undefined);
  }
});

test('repairing an invalid or inactive profile is not consent', t => {
  const { seed, save } = fixture(t);
  for (const old of [{ enabled: false }, { enabled: 1 }, { allowedApps: [a, 7] }, { allowedApps: [b] },
    { approvedApps: [a, null] }, { captureBackend: 'broken' }, { unrecognized: true }]) {
    seed({ ...initial, ...old });
    assert.equal(save(initial).config.approvedApps, undefined, JSON.stringify(old));
  }
});

test('an unknown field survives a save but the legacy profile cannot carry consent', t => {
  const { save } = fixture(t);
  assert.deepEqual(save({ ...initial, displayLabel: 'new' }).config,
    { enabled: true, allowedApps: [a, b], displayLabel: 'new' });
  assert.equal(save(initial).config.approvedApps, undefined);
});
