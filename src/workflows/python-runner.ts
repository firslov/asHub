import { isUtf8 } from 'node:buffer';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

export const PYTHON_SOURCE_LIMIT = 8 * 1024;
export const PYTHON_INPUT_LIMIT = 2 * 1024;
export const PYTHON_TASK_LIMIT = 4 * 1024;
export const PYTHON_FRAME_LIMIT = 32 * 1024;
export const PYTHON_PACKET_LIMIT = 64 * 1024;
const PACKET_CHUNK = 12 * 1024;
const PACKET_RESULT_LIMIT = 2048;
export const PYTHON_CALL_LIMIT = 8;
export const PYTHON_BATCH_LIMIT = 3;

export type PythonWorkflowCall = Readonly<{ id: number; role: string; task: string }>;
export type PythonChildReceipt = { status: 'completed'; result: unknown } | { status: 'failed'; error: 'child_failed' };

/** Trusted launcher boundary, not a tool argument. Launcher owns bounded pipe
 * buffering, process/resource isolation, and termination/reaping. receive()
 * yields one whole UTF-8 JSON line or null ONLY after a clean exit. */
export interface PythonWorkflowTransport {
  /** Aborts on process/pipe failure so a pending child call is stopped too. */
  signal?: AbortSignal;
  send(line: string): Promise<void>;
  receive(): Promise<string | null>;
  close(): Promise<void>;
}
export interface PythonWorkflowLauncher {
  preflight(signal: AbortSignal): Promise<void>;
  launch(signal: AbortSignal): Promise<PythonWorkflowTransport>;
}

const BOOTSTRAP = new URL('./python-workflow.py', import.meta.url);
const READY = '{"kind":"ready","version":2}\n';
const STARTUP_MS = 6_000;
const PROCESS_MS = 5 * 60_000;
const STDERR_LIMIT = 16 * 1024;
const STDOUT_LIMIT = (PYTHON_CALL_LIMIT + 2) * PYTHON_FRAME_LIMIT;

async function launchDarwinPython(signal: AbortSignal): Promise<PythonWorkflowTransport> {
  signal.throwIfAborted();
  if (process.platform !== 'darwin') throw Error('Isolated Python workflows are only available on macOS.');
  // This asset belongs to the application, not the project. Passing only the
  // bundled bootstrap with -c avoids an open script descriptor in the worker.
  let bootstrap: string;
  try { bootstrap = readFileSync(BOOTSTRAP, 'utf8'); }
  catch { throw Error('Bundled Python workflow bootstrap is unavailable.'); }
  if (!bootstrap || Buffer.byteLength(bootstrap) > 16 * 1024) throw Error('Invalid bundled Python workflow bootstrap.');
  const child = spawn('/usr/bin/python3', ['-I', '-u', '-S', '-X', 'utf8', '-c', bootstrap], {
    cwd: '/', shell: false, env: { LANG: 'C', LC_ALL: 'C' }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const failure = new AbortController();
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const lines: string[] = [];
  let tail: Buffer = Buffer.alloc(0);
  let stdout = 0, stderr = 0, frames = 0;
  let stopping = false, ended = false, last: string | undefined;
  let wake: (() => void) | undefined;
  const notify = () => { const resolve = wake; wake = undefined; resolve?.(); };
  const kill = () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); };
  const fail = (error: unknown) => {
    if (stopping || failure.signal.aborted) return;
    failure.abort(error);
    kill();
    notify();
  };
  const abort = () => fail(signal.reason);
  const deadline = setTimeout(() => fail(new DOMException('Isolated Python workflow timed out.', 'TimeoutError')), PROCESS_MS);
  deadline.unref();
  const ioError = () => fail(Error('Isolated Python workflow process or pipe failed.'));
  child.on('error', ioError);
  child.stdin.on('error', ioError);
  child.stdout.on('error', ioError);
  child.stderr.on('error', ioError);
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.length;
    if (stderr > STDERR_LIMIT) fail(Error('Python workflow diagnostic output exceeded its limit.'));
  });
  child.stdout.on('data', (chunk: Buffer) => {
    if (stopping || failure.signal.aborted) return;
    stdout += chunk.length;
    if (stdout > STDOUT_LIMIT) { fail(protocol()); return; }
    tail = Buffer.concat([tail, chunk]);
    try {
      let newline: number;
      while ((newline = tail.indexOf(10)) !== -1) {
        if (newline + 1 > PYTHON_FRAME_LIMIT || ++frames > PYTHON_CALL_LIMIT + 2) throw protocol();
        last = utf8.decode(tail.subarray(0, newline + 1));
        lines.push(last);
        tail = tail.subarray(newline + 1);
      }
      if (tail.length >= PYTHON_FRAME_LIMIT) throw protocol();
      notify();
    } catch { fail(protocol()); }
  });
  const reaped = new Promise<void>(resolve => child.once('close', (code, termination) => {
    clearTimeout(deadline);
    signal.removeEventListener('abort', abort);
    ended = true;
    if (!stopping && !failure.signal.aborted) {
      try {
        if (code !== 0 || termination) throw Error('Isolated Python workflow exited unsuccessfully.');
        if (tail.length) throw protocol();
        const terminal = decode(last);
        if (terminal.kind !== 'done' && !setupDiagnostic(terminal)) throw protocol();
      } catch (error) { fail(error); }
    }
    notify();
    resolve();
  }));
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  const transport: PythonWorkflowTransport = {
    signal: failure.signal,
    async send(line) {
      failure.signal.throwIfAborted();
      if (stopping || ended || Buffer.byteLength(line) > PYTHON_FRAME_LIMIT) throw protocol();
      await new Promise<void>((resolve, reject) => child.stdin.write(line, 'utf8', error => error ? reject(error) : resolve()));
    },
    async receive() {
      while (!lines.length && !ended && !stopping && !failure.signal.aborted) {
        await new Promise<void>(resolve => { wake = resolve; });
      }
      failure.signal.throwIfAborted();
      if (stopping) throw Error('Isolated Python workflow was stopped.');
      return lines.shift() ?? null;
    },
    async close() {
      stopping = true;
      notify();
      kill();
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      await reaped;
    },
  };
  try {
    // The bootstrap writes this exact frame only after installing the hard
    // limits and kernel policy. No project bytes cross stdin before this.
    if (await pipe(AbortSignal.any([signal, failure.signal, AbortSignal.timeout(STARTUP_MS)]), () => transport.receive()) !== READY)
      throw protocol();
    signal.throwIfAborted();
    failure.signal.throwIfAborted();
    return transport;
  } catch (error) {
    await transport.close();
    signal.throwIfAborted();
    if (isPythonWorkflowTimeout(error)) throw error;
    throw Error('Isolated Python workflow bootstrap did not establish containment.');
  }
}

export const darwinPythonWorkflowLauncher: PythonWorkflowLauncher = Object.freeze({
  async preflight(signal: AbortSignal) {
    const transport = await launchDarwinPython(signal);
    await transport.close();
    signal.throwIfAborted();
  },
  launch: launchDarwinPython,
});

export const workflowRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
export const workflowKeys = (v: Record<string, unknown>, ...keys: string[]) =>
  Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
export const roleName = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,47}$/u.test(v) && !/\s/u.test(v);
export const workflowText = (v: unknown, max: number): v is string =>
  typeof v === 'string' && Buffer.byteLength(v) <= max && !v.includes('\0') && Buffer.from(v).toString('utf8') === v;

export const isPythonWorkflowTimeout = (reason: unknown): boolean => reason instanceof DOMException && reason.name === 'TimeoutError';

const protocol = () => Error('Invalid or oversized Python workflow frame.');
export class PythonSetupError extends Error {
  constructor(readonly code: 'missing_main' | 'syntax_error', readonly line?: number) {
    super(code === 'missing_main' ? 'Define main(input).' : line === undefined ? 'Python syntax error.' : `Python syntax error on line ${line}.`);
  }
}
function setupDiagnostic(message: Record<string, unknown>): PythonSetupError | undefined {
  if (message.kind !== 'setup_error') return;
  if (message.code === 'missing_main' && workflowKeys(message, 'kind', 'code')) return new PythonSetupError('missing_main');
  if (message.code === 'syntax_error') {
    if (workflowKeys(message, 'kind', 'code')) return new PythonSetupError('syntax_error');
    const line = message.line;
    if (workflowKeys(message, 'kind', 'code', 'line') && typeof line === 'number' &&
        Number.isInteger(line) && line >= 1 && line <= PYTHON_SOURCE_LIMIT + 1) return new PythonSetupError('syntax_error', line);
  }
}
function frame(value: unknown) {
  // Limit traversal as well as the resulting wire size. Reject lossy JSON.
  let units = 0;
  const json = JSON.stringify(value, (key, item: unknown) => {
    units += 1 + key.length + (typeof item === 'string' ? item.length : 0);
    if (units >= PYTHON_FRAME_LIMIT || ['undefined', 'function', 'symbol', 'bigint'].includes(typeof item) ||
        (typeof item === 'number' && !Number.isFinite(item))) throw protocol();
    return item;
  });
  const line = json + '\n';
  if (Buffer.byteLength(line) > PYTHON_FRAME_LIMIT) throw protocol();
  return line;
}

function decode(line: unknown) {
  if (typeof line !== 'string' || line.length > PYTHON_FRAME_LIMIT || Buffer.byteLength(line) > PYTHON_FRAME_LIMIT ||
      !line.endsWith('\n') || line.indexOf('\n') !== line.length - 1) throw protocol();
  let message: unknown;
  try { message = JSON.parse(line); } catch { throw protocol(); }
  if (!workflowRecord(message)) throw protocol();
  return message;
}

// Release a blocked pipe read/write on cancellation. The launcher must also
// terminate the isolated process (close is called on abort, even during RPC).
async function pipe<T>(signal: AbortSignal, start: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let stop!: () => void;
  const aborted = new Promise<never>((_, reject) => { stop = () => reject(signal.reason); });
  signal.addEventListener('abort', stop, { once: true });
  try { return await Promise.race([aborted, start()]); }
  finally { signal.removeEventListener('abort', stop); }
}

function decodeCall(value: unknown, id: number): PythonWorkflowCall {
  if (id > PYTHON_CALL_LIMIT || !workflowRecord(value) || !workflowKeys(value, 'id', 'role', 'task') ||
      value.id !== id || !roleName(value.role) || !workflowText(value.task, PYTHON_TASK_LIMIT) || !value.task.trim()) throw protocol();
  return { id, role: value.role, task: value.task };
}

export async function runPythonWorkflow(launcher: PythonWorkflowLauncher, source: Buffer, input: string,
  dispatch: (calls: PythonWorkflowCall[], parallel: boolean, signal: AbortSignal) => Promise<PythonChildReceipt[]>,
  parentSignal: AbortSignal, packet?: Buffer): Promise<unknown> {
  parentSignal.throwIfAborted();
  if (!source.length || source.length > PYTHON_SOURCE_LIMIT || !workflowText(input, PYTHON_INPUT_LIMIT)) throw protocol();
  // Snapshot before the first await so validation and transmission use identical bytes.
  if (packet !== undefined && (!Buffer.isBuffer(packet) || packet.length > PYTHON_PACKET_LIMIT)) throw protocol();
  const captured = packet === undefined ? undefined : Buffer.from(packet);
  if (captured && !isUtf8(captured)) throw protocol();
  const transport = await launcher.launch(parentSignal);
  const signal = transport.signal ? AbortSignal.any([parentSignal, transport.signal]) : parentSignal;
  let cleanup: Promise<void> | undefined;
  const stop = () => {
    cleanup ??= Promise.resolve().then(() => transport.close());
    void cleanup.catch(() => {});
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    await pipe(signal, () => transport.send(frame({ kind: 'start', source: source.toString('base64'), input,
      ...(captured === undefined ? {} : { packetBytes: captured.length }) })));
    if (captured) {
      for (let offset = 0; offset < captured.length; offset += PACKET_CHUNK) {
        const data = captured.subarray(offset, offset + PACKET_CHUNK).toString('base64');
        await pipe(signal, () => transport.send(frame({ kind: 'packet', data })));
      }
    }
    let id = 1;
    for (;;) {
      const message = decode(await pipe(signal, () => transport.receive()));
      signal.throwIfAborted();
      if (message.kind === 'done' && workflowKeys(message, 'kind', 'result')) {
        const serialized = frame(message.result); // Reject non-finite and oversized values.
        if (captured && Buffer.byteLength(serialized) - 1 > PACKET_RESULT_LIMIT) throw protocol(); // Exclude LF.
        const value = JSON.parse(serialized);
        if (await pipe(signal, () => transport.receive()) !== null) throw protocol();
        signal.throwIfAborted();
        return value;
      }
      if (message.kind === 'setup_error') {
        const diagnostic = setupDiagnostic(message);
        if (!diagnostic || (message.code === 'syntax_error' && id !== 1) ||
            await pipe(signal, () => transport.receive()) !== null) throw protocol();
        signal.throwIfAborted();
        throw diagnostic;
      }
      if (captured) throw protocol(); // Worker-controlled stdout can bypass the Python helpers.
      let calls: PythonWorkflowCall[];
      const parallel = message.kind === 'batch';
      if (parallel && workflowKeys(message, 'kind', 'calls') && Array.isArray(message.calls) &&
          message.calls.length >= 1 && message.calls.length <= PYTHON_BATCH_LIMIT) {
        calls = message.calls.map((call, offset) => decodeCall(call, id + offset));
      } else if (message.kind === 'call' && workflowKeys(message, 'kind', 'id', 'role', 'task')) {
        calls = [decodeCall({ id: message.id, role: message.role, task: message.task }, id)];
      } else throw protocol();
      const receipts = await dispatch(calls, parallel, signal);
      signal.throwIfAborted();
      // Check the whole batch before writing any receipt. Separate frames keep
      // the per-result size limit identical to a serial call.
      const responses = calls.map(({ id }, index) => frame({ kind: 'result', id, result: receipts[index] }));
      for (const response of responses) await pipe(signal, () => transport.send(response));
      id += calls.length;
    }
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
    await cleanup;
  }
}
