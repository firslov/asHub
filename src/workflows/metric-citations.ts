import { readFileSync } from 'node:fs';
import { PYTHON_INPUT_LIMIT, PYTHON_SOURCE_LIMIT, workflowKeys, workflowRecord, workflowText } from './python-runner.js';

export const METRIC_PRESET = 'metric-citations-v1';
const ASSET = new URL('./metric-citations.py', import.meta.url);
const MAX_ITEMS = 4;
const MODEL_MAX = 256;
const LABEL_MAX = 256;
const MODEL_PATTERN = '^[A-Za-z0-9][A-Za-z0-9_./:@+-]*$';
const modelPattern = new RegExp(MODEL_PATTERN, 'u');
const model = (v: unknown): v is string => workflowText(v, MODEL_MAX) && !/\s/u.test(v) && modelPattern.test(v);
const plain = (v: unknown): v is string => workflowText(v, PYTHON_INPUT_LIMIT) && !/[\p{Cc}\p{Cf}]/u.test(v.replace(/[\t\r\n]/gu, ''));
const label = (v: unknown): v is string => workflowText(v, LABEL_MAX) && !!v && v.trim() === v &&
  !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(v);

export const metricWorkflowProperties = {
  preset: { type: 'string', const: METRIC_PRESET, description: 'Check an exact numeric citation in explicitly supplied text, not the meaning or reliability of the source.' },
  models: { type: 'object', additionalProperties: false, required: ['first'], properties: {
    first: { type: 'string', maxLength: MODEL_MAX, pattern: MODEL_PATTERN },
    escalation: { type: 'string', maxLength: MODEL_MAX, pattern: MODEL_PATTERN,
      description: 'Optional second model. Used only if an otherwise well-formed first answer disagrees with the source.' },
  } },
  items: { type: 'array', minItems: 1, maxItems: MAX_ITEMS,
    description: 'Include every metric requested for verification, even if its evidence is missing. Unique IDs; combined runner JSON must fit in 2048 UTF-8 bytes.',
    items: { type: 'object', additionalProperties: false, required: ['id', 'metric', 'source'], properties: {
      id: { type: 'string', minLength: 1, maxLength: LABEL_MAX },
      metric: { type: 'string', minLength: 1, maxLength: LABEL_MAX, pattern: '^[^:：\\r\\n]+$' },
      source: { type: 'string', maxLength: PYTHON_INPUT_LIMIT,
        description: 'Verbatim supplied evidence (metric: decimal unit). Use an empty string if no evidence was supplied for this metric; it stays unverified with zero model calls.' },
    } },
  },
  instructions: { type: 'string', maxLength: PYTHON_INPUT_LIMIT,
    description: 'Optional text-only child guidance. Cannot change the verification rule.' },
};

type MetricItem = { id: string; metric: string; source: string };

export function prepareMetricWorkflow(args: unknown): {
  input: string; models: { first: string; escalation?: string }; instructions?: string;
} {
  if (!workflowRecord(args) || !(workflowKeys(args, 'preset', 'models', 'items') ||
      workflowKeys(args, 'preset', 'models', 'items', 'instructions')) || args.preset !== METRIC_PRESET)
    throw Error('Invalid metric citations workflow arguments.');
  const { models, items, instructions } = args;
  if (!workflowRecord(models) || !(workflowKeys(models, 'first') || workflowKeys(models, 'first', 'escalation')) ||
      !model(models.first) || (Object.hasOwn(models, 'escalation') && !model(models.escalation)))
    throw Error('Invalid metric citations workflow models.');
  const escalation = Object.hasOwn(models, 'escalation') ? models.escalation as string : undefined;
  if (escalation === models.first) throw Error('Metric citations escalation must use a different model.');
  if (Object.hasOwn(args, 'instructions') && !plain(instructions)) throw Error('Invalid metric citations workflow instructions.');
  if (!Array.isArray(items) || items.length < 1 || items.length > MAX_ITEMS) throw Error('Expected one to four metric citation items.');
  const ids = new Set<string>();
  const normalized: MetricItem[] = [];
  for (const item of items) {
    if (!workflowRecord(item) || !workflowKeys(item, 'id', 'metric', 'source') || !label(item.id) ||
        !label(item.metric) || /[:：]/u.test(item.metric) || !plain(item.source)) throw Error('Invalid metric citation item.');
    if (ids.has(item.id)) throw Error('Duplicate metric citation item ID.');
    ids.add(item.id);
    normalized.push({ id: item.id, metric: item.metric, source: item.source });
  }
  const input = JSON.stringify({ items: normalized, canEscalate: escalation !== undefined });
  if (!workflowText(input, PYTHON_INPUT_LIMIT)) throw Error('Metric citation items exceed the 2048-byte workflow input limit.');
  return { input, models: { first: models.first, ...(escalation === undefined ? {} : { escalation }) },
    ...(typeof instructions === 'string' ? { instructions } : {}) };
}

export function loadMetricWorkflow(): Buffer {
  const source = readFileSync(ASSET);
  if (!source.length || source.length > PYTHON_SOURCE_LIMIT) throw Error('Invalid bundled metric citations workflow.');
  return source;
}
