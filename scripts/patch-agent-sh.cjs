#!/usr/bin/env node
// Apply the compatibility deltas still needed with the pinned kernel release.
const fs = require('node:fs');
const path = require('node:path');
const hunks = require('./patch-kernel-hunks.cjs');
const patch = require('./patches/codex-windows-login.json');
const contextBudget = require('./patches/ashub-context-budget.json');
// Match complete earlier hunks when updating an already patched install.
function contextBudgetWithPrevious() {
  return { files: contextBudget.files.map(entry => ({ ...entry, hunks: entry.hunks.map(hunk => {
    const previous = hunk.after.replace(/^ +(?:const recoveringOverflow = preparedRetry !== undefined;|if \(recoveringOverflow\) throw e;)\n/gm, '');
    if (previous !== hunk.after) return { ...hunk, previous };
    if (!hunk.after.includes('private prepareModelRequest(') && !hunk.after.includes('    prepareModelRequest(systemPrompt, dynamicContext) {')) return hunk;
    const typed = entry.path.endsWith('.ts');
    const after = hunk.after
      .replace(typed ? 'maxTokens: number):' : 'contextBudget(messages, tools, maxTokens)',
        typed ? 'maxTokens: number, availableTools?: ToolDefinition[]):' : 'contextBudget(messages, tools, maxTokens, availableTools)')
      .replace('messages, tools, maxTokens, modelMaxTokens:', 'messages, tools, availableTools, baseURL: this.activeEndpoint?.baseURL, maxTokens, modelMaxTokens:')
      .replace(/^( +)const rawMessages = \[/m, (_, space) => `${space}const history = this.conversation.forLLM();\n${space}const projected = this.handlers.hasBase?.("conversation:request-history")\n${space}  ? this.handlers.call("conversation:request-history", history, toolView) : history;\n${space}const rawMessages = [`)
      .replace('wrapTrailingWithDynamicContext(this.conversation.forLLM(),', 'wrapTrailingWithDynamicContext(projected,')
      .replace('this.contextBudget(messages, apiTools, requestParams.max_tokens)', 'this.contextBudget(messages, apiTools, requestParams.max_tokens, toolView)');
    return { ...hunk, previous: hunk.after, after };
  }) })) };
}
function apply(root = path.resolve(__dirname, '../node_modules/agent-sh'), spec = patch, label = 'Codex Windows login') {
  // Validate every target before touching any file. Unknown upstream code must
  // fail the build instead of silently shipping an unpatched authentication path.
  const updates = spec.files.map(({ path: relative, before, after, previous }) => {
    const file = path.join(root, relative);
    const source = fs.readFileSync(file, 'utf8');
    if (source.split(after).length === 2 && !source.includes(before)) return null;
    const candidates = Array.isArray(previous) ? previous : previous ? [previous] : [];
    const from = candidates.find(version => source.includes(version)) ?? before;
    if (source.split(from).length !== 2 || source.includes(after)) {
      throw new Error(`Cannot apply ${label} patch to ${relative}; review the kernel update.`);
    }
    return { file, source: source.replace(from, after) };
  }).filter(Boolean);
  return hunks.publishUpdates(updates, label);
}
function applyAll(project = path.resolve(__dirname, '..'), kernel = path.join(project, 'node_modules/agent-sh')) {
  return require('./patch-integration-kernel.cjs').configure(project, kernel, () => {
    const count = apply(kernel);
    hunks.apply(kernel, require('./patches/provider-refresh.json'), 'provider refresh');
    hunks.apply(kernel, require('./patches/provider-admission.json'), 'provider admission');
    hunks.apply(kernel, require('./patches/provider-request-body.json'), 'provider request body refresh');
    hunks.apply(kernel, require('./patches/openrouter-catalog-lifecycle.json'), 'OpenRouter catalog lifecycle');
    hunks.apply(kernel, require('./patches/codex-summary-boundaries.json'), 'Codex summary boundaries');
    hunks.apply(kernel, require('./patches/subagent-request-retry.json'), 'subagent request retry');
    hunks.apply(kernel, require('./patches/model-stream-retry-owner.json'), 'model stream retry owner');
    hunks.apply(kernel, require('./patches/tool-cancel-settlement.json'), 'tool cancel settlement');
    hunks.apply(kernel, contextBudgetWithPrevious(), 'asHub native context budget');
    hunks.apply(kernel, require('./patches/shell-exit-cleanup.json'), 'Shell exit cleanup');
    return count;
  });
}
module.exports = { apply, applyAll };
if (require.main === module) {
  const count = applyAll();
  console.log(`Codex Windows login patch: ${count ? 'applied' : 'verified'}`);
}
