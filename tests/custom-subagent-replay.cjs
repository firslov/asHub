const { env } = require('./harness.cjs');
const assert = require('node:assert/strict');
const test = require('node:test');

const frame = (name, payload) => `event: ${name}\ndata: ${JSON.stringify({ meta: { name }, payload })}\n\n`;

test('only custom run launches get replay and cancellation ownership', () => {
  const { recoverSubagentReplay, subagentReplayState } = env().load('src/history/replay-frame.ts');
  const frames = [frame('agent:query', { entryId: 'turn' }),
    frame('agent:tool-started', { name: 'subagent_custom', toolCallId: 'list', rawInput: { action: 'list' } }),
    frame('agent:tool-started', { name: 'subagent_custom', toolCallId: 'run', rawInput: { action: 'run', task: '  Inspect entry.' } }),
    frame('subagent:started', { toolCallId: 'run', subagentId: 'child', task: 'Inspect entry.', type: 'custom', label: '释文核对员' }),
    frame('agent:tool-started', { name: 'subagent_custom', toolCallId: 'queued', rawInput: { action: 'run', task: 'Another entry.' } }),
  ];
  const active = subagentReplayState(frames).active('turn', 'run', 'subagent_custom', '  Inspect entry.');
  assert.equal(active?.label, '释文核对员');
  assert.equal(subagentReplayState(frames).active('other-turn', 'run', 'subagent_custom', '  Inspect entry.'), undefined);
  const recover = recoverSubagentReplay(frames);
  assert.equal(recover.children.length, 2);
  assert.equal(recover.children[0].toolCallId, 'run');
  assert.equal(recover.children[1].toolCallId, 'queued');
  frames.push(frame('subagent:done', { toolCallId: 'run', subagentId: 'child', resumable: true }));
  assert.equal(recoverSubagentReplay(frames).children.length, 1);
  assert.match(frames.at(-1), /"resumable":false/);
  assert.equal(subagentReplayState(frames).outcome('turn', 'run').subagentOutcome, true);
});
