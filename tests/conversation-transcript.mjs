import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionStore } from "../dist/history/session-store.js";
import { emptyMemory } from "../dist/history/context-memory.js";
import { desktopHistory, historyPage } from "../dist/history/desktop-history.js";

const event = (name, payload = {}) => `id: fixture\ndata: ${JSON.stringify({meta:{name},payload})}\n\n`;
const nameOf = frame => /^id: fixture\ndata: \{"meta":\{"name":"([^"]+)"/.exec(frame)?.[1];
const markerFrame = id => event('hub:compaction-marker', {checkpointId:id});

test('bounded replay preserves checkpoints across a tool-only gap, but not across older turns, prose or branch resets', () => {
  const older = markerFrame('unrelated'), first = markerFrame('first'), second = markerFrame('second');
  const hugeTool = event('agent:tool-completed', {text: '😀'.repeat(9600)});
  const budgetCases = [Array(10).fill(hugeTool), Array(350).fill(event('agent:tool-started')), [event('agent:tool-completed', {text:'x'.repeat(50_000)})]];
  for (const tools of budgetCases) {
    for (const boundary of ['agent:query', 'agent:response-segment', 'agent:processing-done', 'hub:branch-switched']) {
      const replay = desktopHistory([older, event(boundary, {text:'visible prose'}), first, ...tools, second], nameOf);
      assert.deepEqual(replay.frames.filter(frame => nameOf(frame) === 'hub:compaction-marker'), [first, second]);
      const allTools = replay.frames.filter(frame => nameOf(frame).startsWith('agent:tool-'));
      assert(Buffer.byteLength(allTools.join('')) <= 256 * 1024);
    }
  }
  assert.deepEqual(desktopHistory([first, event('agent:response-segment', {text:' \n'}), ...budgetCases[0], second], nameOf)
    .frames.filter(f => nameOf(f) === 'hub:compaction-marker'), [first, second]);
  assert.deepEqual(desktopHistory([first, event('agent:response-done', {response:'answer'}), ...budgetCases[0], second], nameOf)
    .frames.filter(f => nameOf(f) === 'hub:compaction-marker'), [second]);
  const many = Array.from({length:30}, (_, i) => markerFrame(`cp-${i}`));
  const bounded = desktopHistory([...many, ...Array(12).fill(many.at(-1)), ...budgetCases[1]], nameOf);
  assert.deepEqual(bounded.frames.slice(0, 8), many.slice(-8));
  const changed = event('hub:compaction-marker', {checkpointId:'first', evictedCount:99});
  const withNewTurn = desktopHistory([first, changed, ...budgetCases[1], second, event('agent:processing-done'), event('agent:query')], nameOf);
  assert.deepEqual(withNewTurn.frames.filter(f => nameOf(f) === 'hub:compaction-marker'), [first, second]);
});

test('replay emits a presentation gap if the original boundary is stripped or moved to history', async t => {
  const index = fixture(t).store;
  const [promptId, replyId] = await index.appendMessages([user('answer'), reply('answer')]);
  const first = markerFrame('first'), second = markerFrame('second');
  const prose = event('agent:response-segment', {text:'answer', entryId:replyId});
  const get = (frames, view) => desktopHistory(frames, nameOf, view).frames.map(nameOf);
  assert.deepEqual(get([first, prose, second, event('agent:query')]),
    ['hub:compaction-marker', 'agent:response-segment', 'hub:compaction-marker', 'agent:query']);
  assert.deepEqual(get([first, prose, second], index.getTranscript()),
    ['hub:compaction-marker', 'hub:compaction-gap', 'hub:compaction-marker']);
  for (const entryId of [undefined, promptId]) {
    assert.deepEqual(get([first, event('agent:response-segment', {text:'answer', entryId}), second], index.getTranscript()),
      ['hub:compaction-marker', 'agent:response-segment', 'hub:compaction-marker']);
  }
});

test('matching starts at the durable user ID and keeps a not-yet-journaled response tail', async t => {
  const { store } = fixture(t);
  const [old, oldReply, current, prefix] = await store.appendMessages([user('same'), reply('answer'), user('same'), reply('answer')]);
  const tail = event('agent:response-segment', {text:' plus live tail'});
  const unknown = event('agent:query', {query:'same'});
  const unbound = event('agent:response-segment', {text:'answer'});
  const frames = [event('agent:query',{query:'same',entryId:old}), unbound, event('agent:processing-done'),
    unknown, unbound, event('agent:processing-done'),
    event('agent:query',{query:'same',queryId:'current'}), event('agent:query-tagged',{queryId:'current', entryId:current}), unbound, tail];
  const replay = desktopHistory(frames, nameOf, store.getTranscript(), true);
  assert.deepEqual(replay.metadata.context.map(row => row.id), [old, oldReply, current, prefix]);
  assert.deepEqual(replay.frames.filter(f => nameOf(f) === 'agent:query'), [unknown]);
  assert.deepEqual(replay.frames.filter(f => nameOf(f) === 'agent:response-segment'), [unbound, tail]);
  assert.equal(replay.seal, false);
});

test('a tool-only replay cut does not duplicate an already-saved reply or swallow an unfinished tail', async t => {
  const { store } = fixture(t);
  const [question, answer] = await store.appendMessages([user('repeat'), reply('saved prefix')]);
  const query = event('agent:query', { queryId:'original', query:'repeat', entryId:question });
  const duplicate = event('agent:response-segment', { text:'saved prefix' });
  const pending = event('agent:response-segment', { text:'unfinished tail' });
  const tools = Array.from({length:400}, (_, i) => event('agent:tool-started', {toolCallId:`tool-${i}`}));
  const replay = frames => desktopHistory(frames, nameOf, store.getTranscript(), true);
  const selected = replay([query, event('agent:processing-start'), ...tools, duplicate, pending]);
  assert.deepEqual(selected.metadata.context.map(row => row.id), [question, answer]);
  assert.deepEqual(selected.frames.filter(frame => nameOf(frame) === 'agent:response-segment'), [pending]);
  assert(!selected.frames.includes(query), 'proof must not widen the wire window');
  const legacy = event('agent:query', {query:'repeat', queryId:'original'});
  const tag = event('agent:query-tagged', {queryId:'original', entryId:question});
  for (const frames of [[legacy, tag, ...tools], [legacy, ...tools, tag]]) {
    assert.deepEqual(replay([...frames, duplicate, pending]).frames.filter(frame => nameOf(frame) === 'agent:response-segment'), [pending]);
  }
  const prior = event('agent:response-segment', {text:'already omitted prose'});
  const terminal = event('agent:processing-done');
  const unverified = event('agent:query', {query:'repeat'});
  for (const barrier of [prior, terminal, unverified]) {
    assert(replay([query, barrier, ...tools, duplicate]).frames.includes(duplicate), 'an ambiguous cut must keep unverified prose');
  }
});

test('long reply previews end at a paragraph outside fences without changing the original', async t => {
  const { store } = fixture(t);
  const preview = '完整段落'.repeat(320) + '\r\n\r\n';
  const markdown = preview + '~~~js\r\n' + 'a'.repeat(250) + '\r\n\r\n' + '末尾'.repeat(600) + '\r\n~~~';
  const fallback = 'x'.repeat(2047) + '🌿' + '其余'.repeat(6000);
  const [paragraphId, fallbackId, userId] = await store.appendMessages([reply(markdown), reply(fallback), user(markdown)]);
  const index = store.getTranscript();
  const rows = desktopHistory([], nameOf, index).metadata.context;
  assert.deepEqual(rows.map(item => item.id), [paragraphId, fallbackId, userId]);
  assert.equal(rows[0].text, preview);
  assert.equal(rows[1].text, 'x'.repeat(2047));
  assert.equal(rows[2].text.length, 2048, 'plain user text keeps the fixed cap');
  for (const [row, expected] of rows.map((row, i) => [row, [markdown, fallback, markdown][i]])) {
    let value = row.text;
    let more = row.more;
    while (more) {
      const part = historyPage(index, more, true);
      assert(part && part.text && part.more !== more);
      value += part.text; more = part.more;
    }
    assert.equal(value, expected);
  }
});

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "ashub-transcript-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file = join(cwd, "journal.jsonl");
  const store = new SessionStore(file, { create: { cwd, sessionId: "root" } });
  return { store, reopen: () => new SessionStore(file, { readOnly: true }) };
}
const user = (content, meta) => ({ role: "user", content, meta });
const reply = content => ({ role: "assistant", content });
const marker = id => user("synthetic summary", { ashubCheckpoint: id, hubPlaceholder: true });

function assertTranscript(view, expected) {
  const actual = [];
  // Bound traversal so a broken/cyclic predecessor chain fails promptly.
  let id = view.latest;
  for (let i = 0; id !== undefined && i <= expected.length; i++) {
    actual.push(id);
    assert.equal(view.entry(id)?.id, id);
    id = view.before(id);
  }
  assert.equal(id, undefined);
  assert.deepEqual(actual.reverse(), expected);
  for (const [role, latest] of [["user", view.latestUser], ["assistant", view.latestAssistant]]) {
    assert.equal(latest, expected.findLast(id => view.entry(id).role === role));
  }
}

async function compact(store, firstKeptId) {
  return store.appendCompaction(firstKeptId, 100, {
    version: 1, sourceLeaf: store.getActiveLeaf(), mode: "fallback", memory: emptyMemory(),
    diagnostics: { target: 50, estimatedAfter: 50, elapsedMs: 0, inputTokens: 100, omittedRecords: 0 },
  });
}

test("visible text navigation is transparent to compaction and preserves raw content", async t => {
  const { store, reopen } = fixture(t);
  const empty = store.getTranscript();
  assertTranscript(empty, []);
  const multimodal = [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }, { type: "text", text: "caption" }];
  const [q, a, , , , , , , photo, caption] = await store.appendMessages([
    user("first"), reply("answer"), { role: "system", content: "system" },
    user("[Project skills available: internal]"), user("placeholder", { hubPlaceholder: true }),
    reply("\n  "), { role: "assistant", tool_calls: [{ id: "tool" }] },
    reply([{ type: "thinking", text: "private" }, { type: "text", text: "hidden", thought: true }]),
    user(multimodal.slice(0, 1)), user(multimodal),
    user("<dynamic_context>internal</dynamic_context>"), { role: "tool", content: "result" },
  ]);
  const before = store.getTranscript();
  assert.equal(before.scope, empty.scope);
  assertTranscript(empty, []);
  assertTranscript(before, [q, a, photo, caption]);
  const image = desktopHistory([], nameOf, before).metadata.context.find(row => row.id === photo);
  assert.equal(image.text, '');
  assert.equal(image.images.length, 1);
  assert.deepEqual(historyPage(before, image.images[0], true), {image:{mimeType:'image/png', data:'AA=='}, more:null});
  assert.equal(historyPage(before, image.images[0], false), undefined);
  assert.equal(historyPage(empty, image.images[0].replace('.i.0.', '.i.1.'), true), undefined);
  const entry = before.entry(caption);
  assert.deepEqual(entry, { id: caption, role: "user", content: multimodal });
  entry.content[1].text = "mutated";
  assert.deepEqual(before.entry(caption).content, multimodal);
  await compact(store, caption);
  const after = store.getTranscript();
  assert.equal(after.scope, before.scope);
  assertTranscript(after, [q, a, photo, caption]);
  assertTranscript(reopen().getTranscript(), [q, a, photo, caption]);
});

test("drop inherits only the checkpoint's source prefix, including nested drops", async t => {
  const { store, reopen } = fixture(t);
  const [q, a, cut, dropped] = await store.appendMessages([user("original"), reply("early"), user("cut"), reply("drop me")]);
  const checkpoint = await compact(store, cut);
  const original = store.getTranscript();
  const [, retained, fresh] = await store.appendMessages([marker(checkpoint), user("cut"), reply("new")], store.getRootId());
  const firstDrop = store.getTranscript();
  assert.notEqual(firstDrop.scope, original.scope);
  assertTranscript(firstDrop, [q, a, retained, fresh]);
  assertTranscript(original, [q, a, cut, dropped]);
  const nested = await compact(store, fresh);
  const [, next] = await store.appendMessages([marker(nested), user("next")], store.getRootId());
  const secondDrop = store.getTranscript();
  assert.notEqual(secondDrop.scope, firstDrop.scope);
  const expected = [q, a, retained, next];
  assert.deepEqual(store.getHistoryEntries().map(e => e.id), expected);
  assertTranscript(secondDrop, expected);
  assertTranscript(reopen().getTranscript(), expected);
  assertTranscript(firstDrop, [q, a, retained, fresh]);
  const [, newest] = await store.appendMessages([user("replacement placeholder", { hubPlaceholder: true }), reply("without summary")], store.getRootId());
  assertTranscript(store.getTranscript(), [newest]);
});

test("overlapping non-leading legacy markers deduplicate without rewriting old links", async t => {
  const { store, reopen } = fixture(t);
  const [q, a, cut] = await store.appendMessages([user("original"), reply("early"), user("cut")]);
  const checkpoint = await compact(store, cut);
  const old = store.getTranscript();
  const [fork] = await store.appendMessages([reply("fork"), marker(checkpoint)], q);
  const expected = [q, fork, a];
  assert.deepEqual(store.getHistoryEntries().map(e => e.id), expected);
  assertTranscript(store.getTranscript(), expected);
  assertTranscript(reopen().getTranscript(), expected);
  assertTranscript(old, [q, a, cut]);
});

test("cursor scopes survive linear appends but not rewinds, forks, or reopen", async t => {
  const { store, reopen } = fixture(t);
  const [q, a] = await store.appendMessages([user("question"), reply("answer")]);
  const original = store.getTranscript();
  const [extra] = await store.appendMessages([user("follow-up")], a);
  const extended = store.getTranscript();
  assert.equal(extended.scope, original.scope);
  assert.equal(extended.before(a), original.before(a));
  assertTranscript(original, [q, a]);
  assertTranscript(extended, [q, a, extra]);
  store.setActiveLeaf(q);
  const rewind = store.getTranscript();
  assert.notEqual(rewind.scope, original.scope);
  assertTranscript(rewind, [q]);
  const [fork] = await store.appendMessages([reply("different answer")]);
  const branched = store.getTranscript();
  assert.equal(branched.scope, rewind.scope);
  assertTranscript(branched, [q, fork]);
  store.setActiveLeaf(extra);
  assert.notEqual(store.getTranscript().scope, extended.scope);
  assert.notEqual(store.getTranscript().scope, branched.scope);
  assert.notEqual(reopen().getTranscript().scope, store.getTranscript().scope);
  assertTranscript(store.getTranscript(), [q, a, extra]);
});

test('journal tool history stays lazy, pageable, and branch scoped through compaction and reopen', async t => {
  const { store, reopen } = fixture(t);
  const long = 'start ' + '🧪'.repeat(5000) + ' tail';
  const pairs = Array.from({length:14}, (_, i) => [
    { role:'assistant', tool_calls:[{id:'reused-local-id', function:{name:`tool_${i}`, arguments:i === 0 ? long : '{}'}}] },
    { role:'tool', tool_call_id:'reused-local-id', content:i === 0 ? long : i === 1 ? [{type:'image_url', image_url:{url:'data:image/png;base64,AAAA'}}, {type:'text',text:'image output'}] : `result ${i}` },
  ]).flat();
  const [q, ...ids] = await store.appendMessages([user('prepare'), ...pairs, reply('finished'), ...Array.from({length:30}, (_,i)=>reply(`new ${i}`))]);
  const answer = ids[pairs.length];
  const open = index => {
    let token = desktopHistory([], nameOf, index).metadata.before, found;
    while (token) {
      const p = historyPage(index, token, false);
      found ??= p.messages.find(m=>m.id===answer)?.activity;
      token = p.before;
    }
    assert.equal(found.count,14);
    const newest = historyPage(index, found.cursor, true);
    assert.equal(newest.records.length, 12);
    assert.equal(newest.records.at(-1).name, 'tool_13');
    const older = historyPage(index,newest.more,true);
    assert.equal(older.more,null);
    assert.equal(older.records[0].name,'tool_0');
    assert.equal(older.records[1].imagesOmitted, 1);
    assert.equal(older.records[1].output.text, 'image output');
    assert(!JSON.stringify(older).includes('base64'));
    for (const part of [older.records[0].input, older.records[0].output]) {
      let text=part.text, next=part.more;
      while (next) { const p=historyPage(index,next,true);text+=p.text;next=p.more; }
      assert.equal(text,long);
      assert.equal(historyPage(index,part.more,false),undefined);
    }
    return found.cursor;
  };
  const key = open(store.getTranscript());
  await compact(store, ids.at(-4));
  assert.equal(open(store.getTranscript()),key,'ordinary compaction preserves cursors');
  const restored = reopen().getTranscript();
  assert.equal(historyPage(restored,key,true),undefined,'cursors expire on reopen');
  assert.notEqual(open(restored),key);
  store.setActiveLeaf(q);
  const index = store.getTranscript();
  assert.equal(historyPage(index,key,true),undefined,'discarded branch tool cursors are not reusable');
  assert(!desktopHistory([],nameOf,index).metadata.context[0].activity);
});

test('a proved replay overlap takes the durable route; live, unbound and different tool output still replays', async t => {
  const { store } = fixture(t);
  const call = {id:'scoped-call', function:{name:'read_file', arguments:'{"path":"fixture.txt"}'}};
  const [question] = await store.appendMessages([user('read this'), {role:'assistant',tool_calls:[call]},
    {role:'tool',tool_call_id:call.id,content:'fixture result'}, reply('done')]);
  const query = event('agent:query', {entryId:question, query:'read this'});
  const diagnostic = [event('agent:tool-started',{name:'read_file',toolCallId:call.id}),
    event('agent:tool-output-chunk',{toolCallId:call.id,text:'fixture result'}),
    event('agent:tool-completed',{toolCallId:call.id,rawOutput:'fixture result',exitCode:0})];
  const terminal = event('agent:processing-done');
  const index = store.getTranscript();
  const closed = desktopHistory([query,...diagnostic,terminal], nameOf,index);
  assert.equal(closed.frames.filter(f => nameOf(f).startsWith('agent:tool-')).length, 0);
  assert.equal(historyPage(index,closed.metadata.context.at(-1).activity.cursor,true).records[0].output.text,'fixture result');
  const stop = event('agent:cancelled');
  const pending = event('agent:tool-started',{name:'read_file',toolCallId:'unfinished'});
  const interrupted = desktopHistory([query,...diagnostic,pending,stop,terminal],nameOf,index);
  assert.deepEqual(interrupted.frames.filter(f=>nameOf(f).startsWith('agent:tool-')),[pending], 'stopping must not replay already-journaled successful calls twice');
  assert(interrupted.frames.includes(stop) && interrupted.frames.includes(terminal));
  assert.equal(historyPage(index,interrupted.metadata.context.at(-1).activity.cursor,true).records.length,1);
  for(const args of [
    [[query,...diagnostic],true], [[event('agent:query',{query:'read this'}),...diagnostic,terminal],false],
    [[query,...diagnostic.slice(0,-1),event('agent:tool-completed',{toolCallId:call.id,rawOutput:'changed',exitCode:0}),terminal],false],
    [[query,diagnostic[0],...diagnostic,terminal],false],
    [[query,...diagnostic.slice(0,-1),event('agent:tool-completed',{toolCallId:call.id,rawOutput:'fixture result',cancelled:true,exitCode:0}),stop,terminal],false],
    [[query,...diagnostic.slice(0,-1),event('agent:tool-completed',{toolCallId:call.id,rawOutput:'fixture result',exitCode:1}),stop,terminal],false],
  ]) assert(desktopHistory(args[0],nameOf,index,args[1]).frames.includes(diagnostic[0]));
});

test("sparse journal navigation needs no branch traversal after hydration or append", async t => {
  const { store, reopen } = fixture(t);
  const tool = { role: "tool", content: "result" };
  const [q, a] = await store.appendMessages([user("question"), reply("answer"), ...Array(20_000).fill(tool)]);
  const loaded = reopen();
  for (const current of [store, loaded]) {
    current.getBranch = current.getHistoryEntries = current.getAllEntries = () => assert.fail("journal scan during navigation");
    assertTranscript(current.getTranscript(), [q, a]);
  }
  const [next] = await store.appendMessages([reply([{ text: "legacy untyped text" }])]);
  assertTranscript(store.getTranscript(), [q, a, next]);
});
