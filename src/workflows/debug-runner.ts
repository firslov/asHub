import { spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface DebugWorkflowInput { goal: string; scopes: string[]; maxRounds: number }
export interface DebugWorkflowStage { id: string; phase: 'scan' | 'verify' | 'fix' | 'test'; round: number; input: unknown }
export interface DebugWorkflowResult { status: 'clean' | 'unresolved'; rounds: number; reason?: string }
interface Hooks {
  stage(request: DebugWorkflowStage, signal: AbortSignal): Promise<unknown>;
  onProgress?(text: string): void;
}
interface Options {
  signal: AbortSignal;
  completed?: Record<string, unknown>;
  onCheckpoint?(id: string, value: unknown): void;
}

// Frame limit agrees with the bundled Python script, including the newline.
const FRAME = 128 * 1024, TOTAL = 8 * 1024 * 1024, STDERR = 64 * 1024;
const STAGES = 128, PARALLEL = 4, RUNS = 2;
const STAGE_MS = 5 * 60_000, RUN_MS = 30 * 60_000;
const SCRIPT = fileURLToPath(new URL('./debug-workflow.py', import.meta.url));
const PYTHON = '/usr/bin/python3'; // Never resolve Python against the caller's PATH or cwd.
const PHASES = new Set(['scan', 'verify', 'fix', 'test']);
const ID = /^[1-3]:(?:scan|verify|fix|test):(?:0|[1-9][0-9]{0,2})$/;
const LEGACY_VERIFY_ID = /^[1-3]:verify:[0-9]{1,2}$/;
const BATCH_VERIFY_ID = /^[1-3]:verify:1[0-9]{2}$/; // The bundled script starts batches at index 100.
let running = 0;

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const fields = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max && !!v.trim();
const roundNumber = (v: unknown, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= max;
const serial = (phase: DebugWorkflowStage['phase']) => phase === 'fix' || phase === 'test';
const protocol = () => new Error('Invalid debug workflow protocol.');
const cancelled = () => Object.assign(new Error('Debug workflow cancelled.'), { name: 'AbortError' });

function encode(value: unknown): string {
  let units = 0;
  const line = JSON.stringify(value, (key, item: unknown) => {
    const type = typeof item;
    // A missing result is not a receipt. Reject silently lossy JSON values as well.
    if (type === 'undefined' || type === 'function' || type === 'symbol' || type === 'bigint' ||
        (typeof item === 'number' && !Number.isFinite(item))) throw protocol();
    units += 1 + key.length + (typeof item === 'string' ? item.length : 0);
    if (units >= FRAME) throw protocol();
    return item;
  }) + '\n';
  if (Buffer.byteLength(line) > FRAME) throw protocol();
  return line;
}

function prepare(input: DebugWorkflowInput, completed?: Record<string, unknown>) {
  if (!input || !text(input.goal, 4096) || !Array.isArray(input.scopes) || input.scopes.length < 1 || input.scopes.length > 4 ||
      !Array.from(input.scopes).every(s => text(s, 1024)) || !roundNumber(input.maxRounds, 3)) throw new Error('Invalid debug workflow input.');
  const scopes = input.scopes.map(s => s.trim());
  if (new Set(scopes).size !== scopes.length) throw new Error('Invalid debug workflow input.');
  let legacyVerify = false, batchVerify = false;
  const cached = new Map<string, string>();
  if (completed !== undefined) {
    if (!record(completed)) throw new Error('Invalid debug workflow checkpoint.');
    let size = 0;
    try {
      for (const id in completed) {
        if (!Object.hasOwn(completed, id)) continue;
        if (!ID.test(id) || cached.size >= STAGES) throw protocol();
        if (id.includes(':verify:')) {
          if (LEGACY_VERIFY_ID.test(id)) legacyVerify = true;
          else if (BATCH_VERIFY_ID.test(id)) batchVerify = true;
          else throw protocol();
          if (legacyVerify && batchVerify) throw protocol();
        }
        const frame = encode({ kind: 'result', id, value: completed[id] });
        size += Buffer.byteLength(frame);
        if (size > TOTAL) throw protocol();
        cached.set(id, frame);
      }
    } catch { throw new Error('Invalid or oversized debug workflow checkpoint.'); }
  }
  // Keep the entire old schedule when replaying old verification receipts:
  // fix IDs depend on the original ordering of verified candidates.
  const start = encode({ kind: 'start', input: { goal: input.goal.trim(), scopes, maxRounds: input.maxRounds },
    ...(legacyVerify ? { legacyVerify } : {}) });
  return { start, cached, legacyVerify, maxRounds: input.maxRounds };
}

/** Orchestrate only the bundled QA template. The caller owns approval, the
 * meaning of receipts, and propagating this signal into the actual stage work. */
export async function runDebugWorkflow(input: DebugWorkflowInput, hooks: Hooks, options: Options): Promise<DebugWorkflowResult> {
  if (options.signal.aborted) throw cancelled();
  if (process.platform !== 'darwin' && process.platform !== 'linux') throw new Error('Debug workflow requires system Python 3 on macOS or Linux.');
  if (running >= RUNS) throw new Error('Too many active debug workflows.');
  const { start, cached, legacyVerify, maxRounds } = prepare(input, options.completed);
  try { if (!lstatSync(SCRIPT).isFile()) throw protocol(); }
  catch { throw new Error('Bundled debug workflow script is missing.'); }
  if (options.signal.aborted) throw cancelled();
  running++;
  try {
    return await new Promise<DebugWorkflowResult>((resolve, reject) => {
      const child = spawn(PYTHON, ['-I', '-u', '-S', '-X', 'utf8', SCRIPT], {
        cwd: dirname(SCRIPT), shell: false, detached: true,
        env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const stageSignal = new AbortController();
      const seen = new Set<string>();
      const pending = new Map<string, { phase: DebugWorkflowStage['phase']; timer: ReturnType<typeof setTimeout> }>();
      const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      let failure: Error | undefined, done: DebugWorkflowResult | undefined, closed = false;
      let remainder: Buffer = Buffer.alloc(0), received = 0, sent = 0, stderr = 0, latestRound = 0;
      const fail = (error: Error) => {
        if (failure) return;
        failure = error;
        clearTimeout(deadline);
        for (const slot of pending.values()) clearTimeout(slot.timer);
        pending.clear();
        stageSignal.abort(error);
        child.stdin.destroy();
        // A detached POSIX process group contains this fixed interpreter and
        // any descendants. Do not wait for the peer to honor stdin or SIGTERM.
        if (!closed && child.pid) {
          try { process.kill(-child.pid, 'SIGKILL'); }
          catch { child.kill('SIGKILL'); }
        }
      };
      const abort = () => fail(cancelled());
      const deadline = setTimeout(() => fail(new Error('Debug workflow timed out.')), RUN_MS);
      options.signal.addEventListener('abort', abort, { once: true });
      const send = (frame: string) => {
        sent += Buffer.byteLength(frame);
        if (sent > TOTAL) throw new Error('Debug workflow input exceeded its byte limit.');
        child.stdin.write(frame, 'utf8');
      };
      const handle = (line: Buffer) => {
        if (done) throw protocol();
        const frame: unknown = JSON.parse(utf8.decode(line), (_key, value: unknown) => {
          if (typeof value === 'number' && !Number.isFinite(value)) throw protocol();
          return value;
        });
        if (!record(frame)) throw protocol();
        if (frame.kind === 'done') {
          if (!fields(frame, ['kind', 'result']) || !record(frame.result) || pending.size) throw protocol();
          const { status, rounds, reason } = frame.result;
          if (!fields(frame.result, reason === undefined ? ['status', 'rounds'] : ['status', 'rounds', 'reason']) ||
              (status !== 'clean' && status !== 'unresolved') || !roundNumber(rounds, maxRounds) || rounds !== latestRound ||
              (reason !== undefined && !text(reason, 512))) throw protocol();
          done = { status, rounds, ...(reason !== undefined ? { reason } : {}) };
          child.stdin.end();
          return;
        }
        const { kind, id, round } = frame;
        if (kind !== 'stage' || !fields(frame, ['kind', 'id', 'phase', 'round', 'input']) || typeof id !== 'string' || !ID.test(id) ||
            typeof frame.phase !== 'string' || !PHASES.has(frame.phase) || !roundNumber(round, maxRounds) ||
            !id.startsWith(`${round}:${frame.phase}:`) || round < latestRound || round > latestRound + 1 ||
            (round !== latestRound && pending.size) || seen.has(id) || seen.size >= STAGES) throw protocol();
        const phase = frame.phase as DebugWorkflowStage['phase'];
        if (phase === 'verify' && !(legacyVerify ? LEGACY_VERIFY_ID : BATCH_VERIFY_ID).test(id)) throw protocol();
        if (pending.size >= PARALLEL || (serial(phase) && pending.size) ||
            [...pending.values()].some(slot => serial(slot.phase))) throw protocol();
        latestRound = round;
        seen.add(id);
        const stageError = () => new Error(`Debug workflow ${phase} stage failed in round ${round}.`);
        const timer = setTimeout(() => fail(new Error(`Debug workflow ${phase} stage timed out in round ${round}.`)), STAGE_MS);
        pending.set(id, { phase, timer });
        // Dispatch after parsing the current chunk: if it contains a protocol
        // violation, no newly queued callback from that chunk can start.
        void Promise.resolve().then(async () => {
          if (failure) return;
          hooks.onProgress?.(`Round ${round}: ${phase}`);
          if (failure) return;
          let reply = cached.get(id);
          if (reply === undefined) {
            const value = await hooks.stage({ id, phase, round, input: frame.input }, stageSignal.signal);
            if (failure) return;
            reply = encode({ kind: 'result', id, value });
            try { await options.onCheckpoint?.(id, value); }
            catch { fail(new Error(`Debug workflow ${phase} checkpoint failed in round ${round}.`)); return; }
            if (failure) return;
          }
          try { send(reply); }
          catch { fail(new Error('Could not send the debug workflow receipt within its byte limit.')); return; }
          clearTimeout(timer);
          pending.delete(id);
        }).catch(() => fail(stageError()));
      };
      child.stdout.on('data', (chunk: Buffer) => {
        if (failure) return;
        received += chunk.length;
        if (received > TOTAL) { fail(new Error('Debug workflow output exceeded its byte limit.')); return; }
        try {
          for (let start = 0; start < chunk.length;) {
            const newline = chunk.indexOf(10, start);
            const end = newline < 0 ? chunk.length : newline;
            const part = chunk.subarray(start, end);
            if (part.length + remainder.length >= FRAME) throw protocol();
            const line = remainder.length ? Buffer.concat([remainder, part]) : part;
            if (newline < 0) { remainder = line; break; }
            remainder = Buffer.alloc(0);
            handle(line);
            start = newline + 1;
          }
        } catch { fail(protocol()); }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.length;
        if (stderr > STDERR) fail(new Error('Debug workflow diagnostic output exceeded its byte limit.'));
      });
      child.once('error', (e: NodeJS.ErrnoException) => fail(new Error(e.code === 'ENOENT'
        ? 'System Python 3 is missing. Install /usr/bin/python3 to use the debug workflow.'
        : 'Could not launch system Python 3 for the debug workflow.')));
      for (const pipe of [child.stdin, child.stdout, child.stderr]) {
        pipe.on('error', () => fail(new Error('Debug workflow stream failed.')));
      }
      child.once('close', (code, signal) => {
        closed = true;
        options.signal.removeEventListener('abort', abort);
        clearTimeout(deadline);
        if (!failure && (code !== 0 || signal || !done || pending.size || remainder.length)) {
          fail(new Error(code !== 0 || signal ? 'Bundled debug workflow exited unsuccessfully.' : 'Bundled debug workflow did not finish its protocol.'));
        }
        if (failure) reject(failure);
        else resolve(done!);
      });
      if (options.signal.aborted) abort();
      else {
        try { send(start); }
        catch { fail(new Error('Could not start the debug workflow exchange.')); }
      }
    });
  } finally { running--; }
}
