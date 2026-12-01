import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ToolDefinition } from 'agent-sh';
import type { ApprovalPreview } from '../host-operations.js';
import { SubagentBudget } from '../subagent-usage.js';
import { PYTHON_BATCH_LIMIT, PYTHON_CALL_LIMIT, PYTHON_INPUT_LIMIT, PYTHON_SOURCE_LIMIT, roleName, runPythonWorkflow,
  darwinPythonWorkflowLauncher, isPythonWorkflowTimeout, PythonSetupError, workflowRecord, workflowText,
  type PythonChildReceipt, type PythonWorkflowLauncher } from './python-runner.js';

/** Internal callbacks supplied by the bridge, never by workflow arguments. */
export type PythonWorkflowExecutionContext = NonNullable<Parameters<ToolDefinition['execute']>[2]> & {
  onDispatch?: () => void;
  reportNotStarted?: (code: string) => void;
};

export type PythonWorkflowRole = Readonly<{ id: string; name: string; model: string; fingerprint: string }>;
export interface PythonWorkflowHost {
  session: string;
  cwd(): string;
  model(): string;
  catalog(signal: AbortSignal): Promise<unknown>;
  approve(preview: ApprovalPreview, signal: AbortSignal): Promise<boolean>;
  mayInvoke(): boolean;
  resolve(role: string, model?: string): PythonWorkflowRole;
  /** Trusted bridge: atomically verify the exact role/fingerprint/model at dispatch.
   * Run a fresh text-only child with no tools (including workflow, shell, network,
   * or writes), no inherited/resumable history, and cooperative cancellation.
   * Return 'failed' only for an ordinary child failure; throw on policy or budget stops. */
  runChild(role: PythonWorkflowRole, task: string, signal: AbortSignal,
    validate: (signal: AbortSignal) => Promise<void>, budget: SubagentBudget,
    validateDispatch: (signal: AbortSignal) => void): Promise<unknown>;
}

const identity = (v: unknown): v is string => workflowText(v, 256) && !!v.trim() && !/[\p{Cc}\p{Cf}]/u.test(v);
const modelName = (v: unknown): v is string => identity(v) && /^[A-Za-z0-9][A-Za-z0-9_./:@+-]*$/u.test(v);
const scriptName = (v: unknown): v is string => typeof v === 'string' && v.length <= 512 && v.endsWith('.py') &&
  v.split('/').every(p => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/u.test(p) && !/\s/u.test(p) && p !== 'node_modules');
const fileVersion = (s: fs.BigIntStats) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

class ProjectRootError extends Error {
  constructor() { super('Current session must be at its active project root.'); }
}

function directory(name: string) {
  const root = fs.realpathSync(name);
  const s = fs.statSync(root, { bigint: true });
  if (!s.isDirectory()) throw Error('Project root unavailable.');
  return { root, key: `${s.dev}:${s.ino}` };
}

function capture(root: string, script: string) {
  function statPath() {
    const parts = script.split('/');
    let absolute = root, stat!: fs.BigIntStats;
    for (const [index, part] of parts.entries()) {
      absolute = path.join(absolute, part);
      stat = fs.lstatSync(absolute, { bigint: true });
      if (!(index === parts.length - 1 ? stat.isFile() && stat.nlink === 1n : stat.isDirectory()))
        throw Error('Expected a regular project script without links.');
    }
    if (fs.realpathSync(absolute) !== absolute || stat.size < 1n || stat.size > BigInt(PYTHON_SOURCE_LIMIT))
      throw Error('Invalid or oversized project script.');
    return { absolute, version: fileVersion(stat), size: Number(stat.size) };
  }
  const before = statPath();
  const fd = fs.openSync(before.absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let source: Buffer;
  try {
    const match = () => {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || fileVersion(stat) !== before.version) throw Error('Project script changed.');
    };
    match();
    source = Buffer.alloc(before.size);
    for (let offset = 0; offset < source.length;) {
      const length = fs.readSync(fd, source, offset, source.length - offset, offset);
      if (length === 0) throw Error('Project script changed.');
      offset += length;
    }
    match();
    if (statPath().version !== before.version) throw Error('Project script changed.');
  } finally { fs.closeSync(fd); }
  const text = source.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(source) || /[\p{Cc}\p{Cf}]/u.test(text.replace(/[\t\r\n]/gu, '')))
    throw Error('Expected reviewable UTF-8 Python source.');
  return { source, text, hash: createHash('sha256').update(source).digest('hex'), version: before.version };
}

/** One optional instance per ordinary bridge. No history, retry, or resume.
 * Launcher injection is for trusted host/test code only. */
export function createPythonWorkflowTool(host: PythonWorkflowHost, launcher: PythonWorkflowLauncher = darwinPythonWorkflowLauncher) {
  const session = host.session;
  let active: AbortController | undefined;
  let closed = false;
  const guard = (signal: AbortSignal) => {
    signal.throwIfAborted();
    if (closed || host.session !== session || !host.mayInvoke()) throw Error('Python workflow unavailable for this caller.');
  };
  const local = () => {
    const cwd = host.cwd(), model = host.model();
    if (!path.isAbsolute(cwd) || !identity(model)) throw Error('Invalid workflow directory or model.');
    return { ...directory(cwd), model };
  };
  async function snapshot(signal: AbortSignal) {
    guard(signal);
    const first = local();
    // Stop waiting on cancellation without cancelling a shared catalog refresh.
    let onAbort!: () => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    const catalog = await Promise.race([aborted, Promise.resolve().then(() => {
      signal.throwIfAborted();
      return host.catalog(signal);
    })]).finally(() => signal.removeEventListener('abort', onAbort));
    guard(signal);
    const current = local();
    if (!workflowRecord(catalog) || catalog.currentId !== session || !identity(catalog.currentProjectId) ||
        !Array.isArray(catalog.projects)) throw new ProjectRootError();
    if (JSON.stringify(first) !== JSON.stringify(current)) throw Error('Python workflow context changed.');
    const project = catalog.currentProjectId;
    const group = catalog.projects.find(p => workflowRecord(p) && p.id === project);
    if (!group || !Array.isArray(group.sessionIds) || !group.sessionIds.includes(session) ||
        typeof group.cwd !== 'string' || !path.isAbsolute(group.cwd)) throw new ProjectRootError();
    const root = directory(group.cwd);
    if (root.root !== current.root || root.key !== current.key) throw new ProjectRootError();
    return { ...current, project };
  }
  const reply = (value: unknown, isError = false) => ({ content: JSON.stringify(value), exitCode: isError ? 1 : 0, isError });
  const tool = {
    name: 'workflow_python',
    description: 'Run a project-relative Python script under one-time manual approval and macOS isolation. Define main(input); use run(alias, task) or run_many([(alias, task), ...]) for up to 3 independent calls in parallel to declared fresh text-only saved roles. An ASCII alias is required for a saved role name or ID that is not already a valid alias. No resume, project writes, shell, or network.',
    input_schema: { type: 'object', additionalProperties: false, required: ['script', 'roles'], properties: {
      script: { type: 'string', maxLength: 512 }, input: { type: 'string', maxLength: PYTHON_INPUT_LIMIT },
      roles: { type: 'array', maxItems: PYTHON_CALL_LIMIT, items: { type: 'object', additionalProperties: false,
        required: ['role'], properties: { role: { type: 'string', maxLength: 256 }, alias: { type: 'string', maxLength: 48 },
          model: { type: 'string', maxLength: 256 } } } },
    } },
    async execute(args, _onChunk, context?: PythonWorkflowExecutionContext) {
      let owned: AbortController | undefined, signal: AbortSignal | undefined;
      let dispatched = false, measuredBudget: SubagentBudget | undefined;
      const measuredUsage = () => {
        const usage = measuredBudget?.snapshot();
        return usage?.requests ? { usage } : {};
      };
      const early = (code: string) => {
        if (dispatched) return;
        try { context?.reportNotStarted?.(code); }
        catch { /* Preserve the tool result if the observer fails. */ }
      };
      try {
        if (active) throw Error('A Python workflow is already active.');
        owned = active = new AbortController();
        signal = AbortSignal.any([owned.signal, AbortSignal.timeout(5 * 60_000), ...(context?.signal ? [context.signal] : [])]);
        guard(signal);
        const { script, roles } = args;
        const input = Object.hasOwn(args, 'input') ? args.input : '';
        if (Object.keys(args).some(k => !['script', 'roles', 'input'].includes(k)) || !scriptName(script) ||
            !workflowText(input, PYTHON_INPUT_LIMIT) || !Array.isArray(roles) || roles.length > PYTHON_CALL_LIMIT)
          throw Error('Invalid Python workflow arguments.');
        const requested = new Map<string, { role: string; model?: string }>();
        for (const entry of roles) {
          if (!workflowRecord(entry) || Object.keys(entry).some(k => !['role', 'alias', 'model'].includes(k)) ||
              !Object.hasOwn(entry, 'role') || !identity(entry.role) || entry.role.trim() !== entry.role ||
              (Object.hasOwn(entry, 'model') && !modelName(entry.model))) throw Error('Invalid Python workflow role.');
          const alias = Object.hasOwn(entry, 'alias') ? entry.alias : entry.role;
          if (!roleName(alias) || requested.has(alias)) throw Error('Invalid or duplicate Python workflow role alias.');
          requested.set(alias, { role: entry.role, model: entry.model as string | undefined });
        }
        const scope = await snapshot(signal);
        await launcher.preflight(signal);
        guard(signal);
        const captureRoles = () => Array.from(requested, ([alias, lookup]) => {
          const resolved = host.resolve(lookup.role, lookup.model);
          if (!resolved) throw Error('Saved workflow role unavailable.');
          const { id, name, model, fingerprint } = resolved;
          if (![id, name, model, fingerprint].every(identity)) throw Error('Invalid saved workflow role.');
          return [alias, Object.freeze({ id, name, model, fingerprint })] as const;
        });
        if (JSON.stringify(scope) !== JSON.stringify(await snapshot(signal))) throw Error('Python workflow context changed.');
        const approvedScript = script;
        const approvedSource = capture(scope.root, approvedScript);
        const bindings = captureRoles();
        const boundRoles = new Map(bindings);
        const binding = JSON.stringify(bindings);
        const localBinding = JSON.stringify({ root: scope.root, key: scope.key, model: scope.model });
        function validateDispatch(s: AbortSignal) {
          guard(s);
          if (JSON.stringify(local()) !== localBinding) throw Error('Approved project or model changed.');
          const current = capture(scope.root, approvedScript);
          if (current.hash !== approvedSource.hash || current.version !== approvedSource.version) throw Error('Approved Python script changed.');
          if (JSON.stringify(captureRoles()) !== binding) throw Error('Approved saved role or effective model changed.');
        }
        async function validate(s: AbortSignal) {
          if (JSON.stringify(scope) !== JSON.stringify(await snapshot(s))) throw Error('Approved project or model changed.');
          validateDispatch(s);
        }
        const preview: ApprovalPreview = { manualOnly: true, scope: 'once', title: 'Run Python workflow',
          description: `Run only the captured source, with up to ${PYTHON_CALL_LIMIT} total calls to the listed fresh text-only roles (${PYTHON_BATCH_LIMIT} in parallel per batch). The listed child models receive task text supplied by the script. No shell, network, project writes, or resume.`,
          items: [{ title: 'Exact workflow', fields: [
            { label: 'Project', value: scope.project }, { label: 'Directory', value: scope.root }, { label: 'Session model', value: scope.model },
            { label: 'Script', value: script }, { label: 'SHA-256', value: approvedSource.hash },
            { label: 'Source (UTF-8)', value: approvedSource.text }, { label: 'Input (JSON string)', value: JSON.stringify(input) },
          ] }, { title: 'Saved role bindings', fields: bindings.length ? bindings.map(([alias, role]) => ({ label: alias,
            value: JSON.stringify({ requestedRole: requested.get(alias)!.role, requestedModel: requested.get(alias)!.model ?? null,
              id: role.id, name: role.name, model: role.model }) })) : [{ label: 'Roles', value: '(none)' }] }],
        };
        guard(signal);
        const approved = await host.approve(preview, signal);
        guard(signal);
        if (approved !== true) {
          early('denied');
          return reply({ state: 'denied' }, true);
        }
        await validate(signal);
        guard(signal);
        const budget = measuredBudget = new SubagentBudget();
        dispatched = true;
        context?.onDispatch?.();
        const result = await runPythonWorkflow(launcher, approvedSource.source, input, async (calls, parallel, s) => {
          // Reject the whole batch before dispatch if even one alias is invalid.
          const roles = calls.map(({ role: alias }) => {
            const role = boundRoles.get(alias);
            if (!role) throw Error('Python called an undeclared role.');
            return role;
          });
          budget.check();
          await validate(s);
          const group = new AbortController();
          const childSignal = AbortSignal.any([s, group.signal]);
          const pending = calls.map(async ({ task }, index): Promise<PythonChildReceipt> => {
            guard(childSignal);
            const child = await host.runChild(roles[index], task, childSignal, validate, budget, validateDispatch);
            guard(childSignal);
            // Forward only the public receipt, never diagnostics, history or handles.
            if (workflowRecord(child) && child.status === 'completed') {
              if (!Object.hasOwn(child, 'result')) throw Error('Invalid Python workflow child receipt.');
              return { status: 'completed', result: child.result };
            }
            if (parallel && workflowRecord(child) && child.status === 'failed') return { status: 'failed', error: 'child_failed' };
            throw Error('Python workflow child did not complete successfully.');
          });
          try { return await Promise.all(pending); }
          catch (error) {
            group.abort();
            await Promise.allSettled(pending);
            throw error;
          }
        }, signal);
        await validate(signal);
        return reply({ state: 'completed', result, ...measuredUsage() });
      } catch (error) {
        if (isPythonWorkflowTimeout(signal?.aborted ? signal.reason : error)) {
          early('timed_out');
          return reply({ state: 'timed_out', error: 'Python workflow timed out.', ...measuredUsage() }, true);
        }
        if (signal?.aborted) {
          early('cancelled');
          return reply({ state: 'cancelled', ...measuredUsage() }, true);
        }
        early(error instanceof ProjectRootError ? 'project_root' : 'failed');
        return reply({ state: 'failed', error: error instanceof Error ? error.message.slice(0, 512) : 'Python workflow failed.', ...measuredUsage(),
          ...(error instanceof PythonSetupError ? {diagnostic:{code:error.code, ...(error.line === undefined ? {} : {line:error.line})}} : {}),
        }, true);
      } finally {
        if (owned && active === owned) active = undefined;
      }
    },
  } satisfies ToolDefinition;
  const cancel = () => { active?.abort(); };
  return { tool, cancel, close: () => { closed = true; cancel(); } };
}
