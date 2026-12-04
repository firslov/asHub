import { readFileSync } from 'node:fs';
import { PYTHON_INPUT_LIMIT, PYTHON_SOURCE_LIMIT, workflowKeys, workflowRecord, workflowText } from './python-runner.js';

export const EVIDENCE_PRESET = 'evidence-check-v1';
const hex = '^[0-9a-f]{64}$';
const idPattern = '^[A-Za-z0-9_-]{1,48}$';
const isId = new RegExp(idPattern, 'u');
const printable = (v: unknown, chars: number): v is string => typeof v === 'string' && v.length <= chars &&
  workflowText(v, 4 * chars) && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(v);
export type PacketRef = Readonly<{ path: string; sha256: string }>;
export const packetSchema = { type: 'object', additionalProperties: false, required: ['path', 'sha256'],
  description: 'Exact project-relative JSON artifact and its independently obtained SHA-256. Up to 64 KiB. Read only after manual approval; never sent as model input by the runner.',
  properties: { path: { type: 'string', maxLength: 512 }, sha256: { type: 'string', minLength: 64, maxLength: 64, pattern: hex } } };
export const checksSchema = { type: 'array', minItems: 1, maxItems: 8, description: 'Exact scalar equality checks on the pinned JSON. Missing/ambiguous evidence is unverified; not a semantic verdict.',
  items: { type: 'object', additionalProperties: false, required: ['id', 'path', 'equals'], properties: {
    id: { type: 'string', pattern: idPattern }, path: { type: 'array', minItems: 1, maxItems: 8,
      items: { anyOf: [{ type: 'string', maxLength: 64 }, { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }] } },
    equals: { anyOf: [{ type: 'string', maxLength: 128 }, { type: 'integer', minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER }, { type: 'boolean' }] },
  } } };
export function packetRef(raw: unknown): PacketRef {
  if (!workflowRecord(raw) || !workflowKeys(raw, 'path', 'sha256') || typeof raw.path !== 'string' || raw.path.length > 512 ||
      !raw.path.endsWith('.json') || !raw.path.split('/').every(s => /^[A-Za-z0-9_]/u.test(s) && !/[^A-Za-z0-9_.-]/u.test(s) && s !== 'node_modules') ||
      typeof raw.sha256 !== 'string' || raw.sha256.length !== 64 || /[^0-9a-f]/u.test(raw.sha256)) throw Error('Expected a project-relative .json packet and its lowercase SHA-256.');
  return { path: raw.path, sha256: raw.sha256 };
}
export function prepareEvidenceWorkflow(args: Record<string, unknown>) {
  if (!workflowKeys(args, 'preset', 'packet', 'checks') || args.preset !== EVIDENCE_PRESET || !Array.isArray(args.checks) ||
      !args.checks.length || args.checks.length > 8) throw Error('Evidence preset requires only packet and 1–8 exact checks.');
  const ref = packetRef(args.packet), ids = new Set<string>();
  const checks = Array.from(args.checks, (c: unknown) => {
    if (!workflowRecord(c) || !workflowKeys(c, 'id', 'path', 'equals') || !printable(c.id, 48) || !isId.test(c.id) || ids.has(c.id) ||
        !Array.isArray(c.path) || !c.path.length || c.path.length > 8 ||
        !Array.from(c.path).every(p => printable(p, 64) || (Number.isSafeInteger(p) && (p as number) >= 0)) ||
        !(printable(c.equals, 128) || Number.isSafeInteger(c.equals) || typeof c.equals === 'boolean')) throw Error('Invalid or duplicate evidence check.');
    ids.add(c.id);
    return { id: c.id, path: c.path, equals: c.equals };
  });
  const input = JSON.stringify({ checks });
  if (!workflowText(input, PYTHON_INPUT_LIMIT)) throw Error('Evidence checks exceed the 2048-byte workflow input limit.');
  return { ref, input, ids: [...ids] };
}
export function loadEvidenceWorkflow(): Buffer {
  const source = readFileSync(new URL('./evidence-check.py', import.meta.url));
  if (!source.length || source.length > PYTHON_SOURCE_LIMIT) throw Error('Invalid bundled evidence checker.');
  return source;
}
/** Trusted preset only: do not present a partial, malformed or unexpected result as a check receipt. */
export function validateEvidenceResult(value: unknown, ids: readonly string[]) {
  if (!workflowRecord(value) || !workflowKeys(value, 'outcome', 'checks') || !Array.isArray(value.checks) || value.checks.length !== ids.length || !ids.length)
    throw Error('Invalid evidence receipt.');
  const states = value.checks.map((row: unknown, i) => {
    if (!workflowRecord(row) || row.id !== ids[i] || !(row.state === 'unverified'
      ? workflowKeys(row, 'id', 'state', 'reason') && typeof row.reason === 'string' && ['unsupported_value', 'unresolved_path', 'invalid_packet'].includes(row.reason)
      : workflowKeys(row, 'id', 'state') && (row.state === 'matched' || row.state === 'mismatch'))) throw Error('Invalid evidence receipt.');
    return row.state;
  });
  if (value.outcome !== (states.includes('mismatch') ? 'mismatch' : states.includes('unverified') ? 'unverified' : 'matched')) throw Error('Inconsistent evidence receipt.');
  return value;
}
