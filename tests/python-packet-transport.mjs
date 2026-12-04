import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';

const output = mkdtempSync(path.join(tmpdir(), 'python-packet-'));
after(() => rmSync(output, { recursive: true, force: true }));
execFileSync(process.execPath, [createRequire(import.meta.url).resolve('typescript/bin/tsc'), '--ignoreConfig',
  '--outDir', output, '--module', 'ES2022', '--moduleResolution', 'bundler', '--target', 'ES2022', '--strict',
  '--skipLibCheck', '--types', 'node', 'src/workflows/python-runner.ts'], { cwd: new URL('..', import.meta.url) });
writeFileSync(path.join(output, 'package.json'), '{"type":"module"}');
copyFileSync(new URL('../src/workflows/python-workflow.py', import.meta.url), path.join(output, 'python-workflow.py'));
const { runPythonWorkflow, PYTHON_PACKET_LIMIT, darwinPythonWorkflowLauncher } = await import(pathToFileURL(path.join(output, 'python-runner.js')));
const run = (launcher, packet, source = 'pass') => runPythonWorkflow(launcher, Buffer.from(source), 'in',
  () => assert.fail('unexpected role dispatch'), new AbortController().signal, packet);

test('invalid UTF-8 and oversize packets fail before launch', async () => {
  for (const packet of [Buffer.from([0xed, 0xa0, 0x80]), Buffer.alloc(PYTHON_PACKET_LIMIT + 1)]) {
    await assert.rejects(run({ launch: () => assert.fail('unexpected launch') }, packet), /Invalid or oversized/);
  }
});

test('host rejects forged RPC frames and oversized results even for an empty packet', async () => {
  const call = { id: 1, role: 'editor', task: 'private' };
  for (const msg of [{ kind: 'call', ...call }, { kind: 'batch', calls: [call] }, { kind: 'done', result: 'é'.repeat(1024) }]) {
    let closed = 0;
    const launcher = { async launch() { return { async send() {}, async receive() { return JSON.stringify(msg) + '\n'; },
      async close() { closed++; } }; } };
    await assert.rejects(run(launcher, Buffer.alloc(0)), { message: 'Invalid or oversized Python workflow frame.' });
    assert.equal(closed, 1);
  }
});

test('real sandbox reassembles exact captured text and enforces packet result boundary', { skip: process.platform !== 'darwin' }, async () => {
  const prefix = '\uFEFF' + 'x'.repeat(12 * 1024 - 4);
  const suffix = '💡\0\n';
  const packet = Buffer.from((prefix + suffix).padEnd(PYTHON_PACKET_LIMIT - 4, ' '));
  assert.equal(packet.length, PYTHON_PACKET_LIMIT);
  const pending = run(darwinPythonWorkflowLauncher, packet, `def main(input, packet):
    return [input, packet[0], packet[${prefix.length}:${prefix.length + 3}], len(packet.encode('utf-8'))]
`);
  packet.fill(0xff);
  assert.deepEqual(await pending, ['in', '\uFEFF', suffix, PYTHON_PACKET_LIMIT]);
  for (const n of [1023, 1024]) {
    const result = run(darwinPythonWorkflowLauncher, Buffer.alloc(0), `def main(i,p): return 'é' * ${n}`);
    if (n === 1023) assert.equal(await result, 'é'.repeat(n));
    else await assert.rejects(result, /exited unsuccessfully/);
  }
});
