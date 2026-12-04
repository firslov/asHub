import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ToolDefinition } from 'agent-sh';
import type { ApprovalPreview } from '../host-operations.js';
import { SubagentBudget } from '../subagent-usage.js';
import { PYTHON_BATCH_LIMIT, PYTHON_CALL_LIMIT, PYTHON_INPUT_LIMIT, PYTHON_PACKET_LIMIT, PYTHON_SOURCE_LIMIT, roleName, runPythonWorkflow,
  darwinPythonWorkflowLauncher, isPythonWorkflowTimeout, PythonSetupError, workflowRecord, workflowText,
  type PythonChildReceipt, type PythonWorkflowLauncher } from './python-runner.js';
import { METRIC_PRESET, metricWorkflowProperties, prepareMetricWorkflow, loadMetricWorkflow } from './metric-citations.js';
import { EVIDENCE_PRESET, checksSchema, packetSchema, packetRef, prepareEvidenceWorkflow, loadEvidenceWorkflow, validateEvidenceResult } from './evidence-check.js';

export const METRIC_CHILD_LIMITS = Object.freeze({ maxIterations: 1, budgetTokens: 1024 });
const METRIC_INPUT_TOKENS = 16_384;
const WORKFLOW_TIMEOUT_MS = 5 * 60_000;
type MetricPlan = ReturnType<typeof prepareMetricWorkflow>;
export type MetricAlias = 'first' | 'escalation';

/** Internal callbacks supplied by the bridge, never by workflow arguments. */
export type PythonWorkflowExecutionContext = NonNullable<Parameters<ToolDefinition['execute']>[2]> & {
  onDispatch?: () => void;
  reportNotStarted?: (code: string) => void;
};

export type PythonWorkflowRole = Readonly<{ id: string; name: string; model: string; fingerprint: string }>;
export interface PythonWorkflowResolver {
  resolve(role: string, model?: string): PythonWorkflowRole;
  /** Trusted bridge: atomically verify the exact role/fingerprint/model at dispatch.
   * Run a fresh text-only child with no tools (including workflow, shell, network,
   * or writes), no inherited/resumable history, and cooperative cancellation.
   * Return 'failed' only for an ordinary child failure; throw on policy or budget stops. */
  runChild(role: PythonWorkflowRole, task: string, signal: AbortSignal,
    validate: (signal: AbortSignal) => Promise<void>, budget: SubagentBudget,
    validateDispatch: (signal: AbortSignal) => void): Promise<unknown>;
}
export interface PythonWorkflowHost extends PythonWorkflowResolver {
  session: string;
  cwd(): string;
  model(): string;
  catalog(signal: AbortSignal): Promise<unknown>;
  approve(preview: ApprovalPreview, signal: AbortSignal): Promise<boolean>;
  mayInvoke(): boolean;
  mayInvokePreset?(): boolean;
  /** Bind text-only role definitions within this invocation, never in the saved directory. */
  bindMetric?(plan: Readonly<MetricPlan>, onModelDispatch: () => void): Readonly<PythonWorkflowResolver>;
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

// Callers validate the relative name and upper bound for this specific surface.
// Capture by descriptor, then check it still denotes the same project entry.
function captureBytes(root: string, relative: string, limit: number, min: number) {
  function statPath() {
    const parts = relative.split('/');
    let absolute = root, stat!: fs.BigIntStats;
    for (const [index, part] of parts.entries()) {
      absolute = path.join(absolute, part);
      stat = fs.lstatSync(absolute, { bigint: true });
      if (!(index === parts.length - 1 ? stat.isFile() && stat.nlink === 1n : stat.isDirectory()))
        throw Error('Expected a regular project file without links.');
    }
    if (fs.realpathSync(absolute) !== absolute || stat.size < BigInt(min) || stat.size > BigInt(limit))
      throw Error('Invalid or oversized project file.');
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
  return { source, hash: createHash('sha256').update(source).digest('hex'), version: before.version };
}
function capture(root: string, script: string) {
  const captured = captureBytes(root, script, PYTHON_SOURCE_LIMIT, 1);
  const text = captured.source.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(captured.source) || /[\p{Cc}\p{Cf}]/u.test(text.replace(/[\t\r\n]/gu, '')))
    throw Error('Expected reviewable UTF-8 Python source.');
  return { ...captured, text };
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
    description: 'Run one manually approved, isolated Python workflow on macOS. Use evidence-check-v1 with packet+checks for exact JSON field checks (zero model calls). For project-specific calculation use script+roles:[]+packet; main(input, packet) receives captured text, never a path. For text citation review use metric-citations-v1 with items+models. Otherwise script+roles may use bounded run/run_many. Do not mix modes. No ambient files, shell, network or resume.',
    input_schema: { type: 'object', additionalProperties: false, properties: {
      ...metricWorkflowProperties,
      preset: { type: 'string', enum: [EVIDENCE_PRESET, METRIC_PRESET] }, packet: packetSchema, checks: checksSchema,
      script: { type: 'string', maxLength: 512 }, input: { type: 'string', maxLength: PYTHON_INPUT_LIMIT },
      roles: { type: 'array', maxItems: PYTHON_CALL_LIMIT, items: { type: 'object', additionalProperties: false,
        required: ['role'], properties: { role: { type: 'string', maxLength: 256 }, alias: { type: 'string', maxLength: 48 },
          model: { type: 'string', maxLength: 256 } } } },
    } },
    async execute(args, _onChunk, context?: PythonWorkflowExecutionContext) {
      let owned: AbortController | undefined, signal: AbortSignal | undefined;
      let dispatched = false, metric = false, preset = false, modelDispatched = false, measuredBudget: SubagentBudget | undefined;
      const invocationGuard = (s: AbortSignal) => {
        guard(s);
        if (preset && host.mayInvokePreset?.() !== true) throw Error('This preset is only available to the foreground project conversation.');
      };
      const execution = () => metric ? { execution: modelDispatched ? 'unknown' : 'not_started' } : {};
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
        signal = AbortSignal.any([owned.signal, AbortSignal.timeout(WORKFLOW_TIMEOUT_MS), ...(context?.signal ? [context.signal] : [])]);
        preset = Object.hasOwn(args, 'preset');
        metric = preset && args.preset !== EVIDENCE_PRESET;
        invocationGuard(signal);
        const evidence = preset && !metric ? prepareEvidenceWorkflow(args) : undefined;
        const packet = evidence?.ref ?? (!preset && Object.hasOwn(args, 'packet') ? packetRef(args.packet) : undefined);
        const requested = new Map<string, { role: string; model?: string }>();
        let plan: MetricPlan | undefined, projectScript: string | undefined, input: unknown;
        let itemCount = 0;
        if (evidence) input = evidence.input;
        else if (metric) {
          if (args.preset !== METRIC_PRESET || Object.keys(args).some(k => !['preset', 'items', 'models', 'instructions'].includes(k)))
            throw Error('Invalid preset arguments; do not mix a preset with a project script or saved roles.');
          plan = prepareMetricWorkflow(args);
          itemCount = (args.items as unknown[]).length; // validated by the fixed preset parser
          if (!modelName(plan.models.first) || (plan.models.escalation !== undefined && !modelName(plan.models.escalation)))
            throw Error('Invalid preset model.');
          requested.set('first', { role: 'first', model: plan.models.first });
          if (plan.models.escalation !== undefined) requested.set('escalation', { role: 'escalation', model: plan.models.escalation });
          input = plan.input;
        } else {
          const { script, roles } = args;
          if (Object.keys(args).some(k => !['script', 'roles', 'input', 'packet'].includes(k)) || !scriptName(script) ||
              !Array.isArray(roles) || roles.length > PYTHON_CALL_LIMIT || (packet && roles.length !== 0)) throw Error('Invalid Python workflow arguments; a packet requires roles: [].');
          projectScript = script;
          input = Object.hasOwn(args, 'input') ? args.input : '';
          for (const entry of roles) {
            if (!workflowRecord(entry) || Object.keys(entry).some(k => !['role', 'alias', 'model'].includes(k)) ||
                !Object.hasOwn(entry, 'role') || !identity(entry.role) || entry.role.trim() !== entry.role ||
                (Object.hasOwn(entry, 'model') && !modelName(entry.model))) throw Error('Invalid Python workflow role.');
            const alias = Object.hasOwn(entry, 'alias') ? entry.alias : entry.role;
            if (!roleName(alias) || requested.has(alias)) throw Error('Invalid or duplicate Python workflow role alias.');
            requested.set(alias, { role: entry.role, model: entry.model as string | undefined });
          }
        }
        if (!workflowText(input, PYTHON_INPUT_LIMIT)) throw Error('Invalid Python workflow input.');
        const scope = await snapshot(signal);
        invocationGuard(signal);
        const resolver = plan ? host.bindMetric?.(plan, () => { modelDispatched = true; }) : host;
        if (!resolver) throw Error('Preset unavailable for this caller.');
        await launcher.preflight(signal);
        invocationGuard(signal);
        const captureRoles = () => Array.from(requested, ([alias, lookup]) => {
          const resolved = resolver.resolve(lookup.role, lookup.model);
          if (!resolved) throw Error('Saved workflow role unavailable.');
          const { id, name, model, fingerprint } = resolved;
          if (![id, name, model, fingerprint].every(identity)) throw Error('Invalid saved workflow role.');
          return [alias, Object.freeze({ id, name, model, fingerprint })] as const;
        });
        if (JSON.stringify(scope) !== JSON.stringify(await snapshot(signal))) throw Error('Python workflow context changed.');
        function captureSource() {
          if (!plan && !evidence) return capture(scope.root, projectScript!);
          const source = evidence ? loadEvidenceWorkflow() : loadMetricWorkflow();
          return { source, hash: createHash('sha256').update(source).digest('hex'), version: evidence ? EVIDENCE_PRESET : METRIC_PRESET, text: undefined };
        }
        const approvedSource = captureSource();
        const bindings = captureRoles();
        const boundRoles = new Map(bindings);
        const binding = JSON.stringify(bindings);
        const maxMetricCalls = itemCount * bindings.length;
        const localBinding = JSON.stringify({ root: scope.root, key: scope.key, model: scope.model });
        function validateDispatch(s: AbortSignal) {
          invocationGuard(s);
          if (JSON.stringify(local()) !== localBinding) throw Error('Approved project or model changed.');
          const current = captureSource();
          if (current.hash !== approvedSource.hash || current.version !== approvedSource.version) throw Error('Approved Python script changed.');
          if (JSON.stringify(captureRoles()) !== binding) throw Error('Approved saved role or effective model changed.');
        }
        async function validate(s: AbortSignal) {
          if (JSON.stringify(scope) !== JSON.stringify(await snapshot(s))) throw Error('Approved project or model changed.');
          validateDispatch(s);
        }
        const preview: ApprovalPreview = packet ? { manualOnly: true, scope: 'once', title: evidence ? '核对固定证据 / Check pinned evidence' : '运行固定输入复算 / Compute on pinned input',
          description: evidence ? 'Compare only the listed fields locally. No model calls. The result includes check IDs and statuses, not file contents. A match does not accept the work.'
            : 'The approved script can read this single captured packet in memory and return up to 2 KiB to the calling conversation. No model calls, filesystem tools, shell or network.',
          items: [{ title: 'One-run scope', fields: [
            { label: 'Project', value: scope.project }, { label: 'Directory', value: scope.root },
            { label: 'Packet', value: packet.path }, { label: 'Expected SHA-256', value: packet.sha256 },
            { label: 'Runner', value: evidence ? EVIDENCE_PRESET : projectScript! }, { label: 'Runner SHA-256', value: approvedSource.hash },
            ...(approvedSource.text === undefined ? [] : [{ label: 'Source (UTF-8)', value: approvedSource.text }]),
            { label: evidence ? 'Exact checks' : 'Input (JSON string)', value: evidence ? evidence.input : JSON.stringify(input) },
          ] }],
        } : plan ? { manualOnly: true, scope: 'once', title: 'Check metric citations',
          description: 'Run the bundled evidence check once. The listed models may receive only the supplied evidence text and temporary instructions. No saved roles, tools, file access, or resume.',
          items: [{ title: 'Exact evidence check', fields: [
            { label: 'Preset', value: METRIC_PRESET }, { label: 'Project', value: scope.project }, { label: 'Directory', value: scope.root },
            { label: 'Session model', value: scope.model }, { label: 'Runner SHA-256', value: approvedSource.hash },
            { label: 'Input (JSON string)', value: JSON.stringify(input) },
            { label: 'Temporary instructions (JSON string)', value: JSON.stringify(plan.instructions ?? '') },
            { label: 'Per-item limits', value: `${bindings.length} sequential model call(s) maximum; ${METRIC_CHILD_LIMITS.maxIterations} iteration and ${METRIC_CHILD_LIMITS.budgetTokens} output tokens per child.` },
            { label: 'Total limits', value: `${itemCount} item(s), ${maxMetricCalls} model requests, ${METRIC_INPUT_TOKENS} input tokens, ${maxMetricCalls * METRIC_CHILD_LIMITS.budgetTokens} output tokens and ${WORKFLOW_TIMEOUT_MS / 60_000} minutes maximum.` },
          ] }, { title: 'One-time model bindings', fields: bindings.map(([alias, role]) => ({ label: alias,
            value: JSON.stringify({ model: role.model, binding: role.fingerprint }) })) }],
        } : { manualOnly: true, scope: 'once', title: 'Run Python workflow',
          description: `Run only the captured source, with up to ${PYTHON_CALL_LIMIT} total calls to the listed fresh text-only roles (${PYTHON_BATCH_LIMIT} in parallel per batch). The listed child models receive task text supplied by the script. No shell, network, project writes, or resume.`,
          items: [{ title: 'Exact workflow', fields: [
            { label: 'Project', value: scope.project }, { label: 'Directory', value: scope.root }, { label: 'Session model', value: scope.model },
            { label: 'Script', value: projectScript! }, { label: 'SHA-256', value: approvedSource.hash },
            { label: 'Source (UTF-8)', value: approvedSource.text! }, { label: 'Input (JSON string)', value: JSON.stringify(input) },
          ] }, { title: 'Saved role bindings', fields: bindings.length ? bindings.map(([alias, role]) => ({ label: alias,
            value: JSON.stringify({ requestedRole: requested.get(alias)!.role, requestedModel: requested.get(alias)!.model ?? null,
              id: role.id, name: role.name, model: role.model }) })) : [{ label: 'Roles', value: '(none)' }] }],
        };
        invocationGuard(signal);
        const approved = await host.approve(preview, signal);
        invocationGuard(signal);
        if (approved !== true) {
          early('denied');
          return reply({ state: 'denied', ...execution() }, true);
        }
        await validate(signal);
        invocationGuard(signal);
        if (packet) {
          // Only the reference is shown before approval. A digest mismatch must
          // not substitute new input, return file contents or trigger a model call.
          const captured = captureBytes(scope.root, packet.path, PYTHON_PACKET_LIMIT, 0);
          if (captured.hash !== packet.sha256) throw Error('Evidence packet does not match its approved SHA-256.');
          if (!Buffer.from(captured.source.toString('utf8')).equals(captured.source)) throw Error('Expected a UTF-8 evidence packet.');
          dispatched = true;
          context?.onDispatch?.();
          const value = await runPythonWorkflow(launcher, approvedSource.source, input, async () => { throw Error('No model calls in packet mode.'); }, signal, captured.source);
          await validate(signal);
          const current = captureBytes(scope.root, packet.path, PYTHON_PACKET_LIMIT, 0);
          if (current.version !== captured.version || current.hash !== captured.hash) throw Error('Evidence packet changed during execution.');
          return reply({ state: 'completed', packet: { ...packet, bytes: captured.source.length }, modelCalls: 0,
            result: evidence ? validateEvidenceResult(value, evidence.ids) : value });
        }
        const budget = measuredBudget = plan
          ? new SubagentBudget(maxMetricCalls, METRIC_INPUT_TOKENS, WORKFLOW_TIMEOUT_MS, maxMetricCalls * METRIC_CHILD_LIMITS.budgetTokens)
          : new SubagentBudget();
        let firstCalls = 0, canEscalate = false;
        dispatched = true;
        context?.onDispatch?.();
        const result = await runPythonWorkflow(launcher, approvedSource.source, input, async (calls, parallel, s) => {
          // Reject the whole batch before dispatch if even one alias is invalid.
          const roles = calls.map(({ role: alias }) => {
            const role = boundRoles.get(alias);
            if (!role) throw Error('Python called an undeclared role.');
            return role;
          });
          if (plan) {
            // The bundled runner uses single-element batches so an ordinary
            // provider failure is a typed receipt, not authorization to escalate.
            if (!parallel || calls.length !== 1) throw Error('Unexpected preset role batch.');
            if (calls[0]?.role === 'first' && firstCalls < itemCount) {
              firstCalls++;
              canEscalate = boundRoles.has('escalation');
            } else if (calls[0]?.role === 'escalation' && canEscalate) {
              canEscalate = false;
            } else throw Error('Unexpected preset role or call order.');
          }
          budget.check();
          await validate(s);
          const group = new AbortController();
          const childSignal = AbortSignal.any([s, group.signal]);
          const pending = calls.map(async ({ task }, index): Promise<PythonChildReceipt> => {
            invocationGuard(childSignal);
            const child = await resolver.runChild(roles[index], task, childSignal, validate, budget, validateDispatch);
            invocationGuard(childSignal);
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
          return reply({ state: 'timed_out', error: 'Python workflow timed out.', ...execution(), ...measuredUsage() }, true);
        }
        if (signal?.aborted) {
          early('cancelled');
          return reply({ state: 'cancelled', ...execution(), ...measuredUsage() }, true);
        }
        early(error instanceof ProjectRootError ? 'project_root' : 'failed');
        return reply({ state: 'failed', error: error instanceof Error ? error.message.slice(0, 512) : 'Python workflow failed.', ...execution(), ...measuredUsage(),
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
