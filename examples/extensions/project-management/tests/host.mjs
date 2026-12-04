// ASHUB_TEST_ROOT points to a built desktop checkout. All state stays in a temporary profile.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import activate from "../index.mjs";

for (const [label, receipt, numbered] of [
  ["legacy host", false, false],
  ["receipt-only host", true, false],
  ["numbered-dispatch host", true, true],
]) {
  test(`${label} advertises only supported dispatch and recovery`, () => {
    const tools = new Map(), instructions = new Map();
    const handlers = ["ashub:collaboration:wait", "ashub:collaboration:deliver",
      ...(receipt ? ["ashub:collaboration:dispatch-receipt"] : []),
      ...(numbered ? ["tool:execute", "tool:conversation_send"] : []),
    ];
    activate({
      list: () => handlers,
      agent: {
        registerTool: tool => tools.set(tool.name, tool),
        registerInstruction: (name, text) => instructions.set(name, text),
        getTools: () => [...tools.values()],
      },
    });
    const brief = tools.get("project_work_brief");
    const guide = instructions.get("project-work");
    assert.match(brief.description, /conversation_send/);
    assert.equal(tools.has("project_work_dispatch"), numbered);
    assert.equal(Object.hasOwn(brief.input_schema.properties, "compact"), numbered);
    assert.equal(brief.description.includes("project_work_dispatch"), numbered);
    assert.equal(guide.includes("project_work_dispatch"), numbered);
    const link = tools.get("project_work_link");
    if (!receipt) assert.match(link.description, /无法核实或补登记.*升级宿主/);
    for (const text of [guide, brief.description]) {
      assert.match(text, /receipt_pending.*勿.*重发/);
      assert.equal(text.includes("project_work_link"), receipt);
      if (!receipt) assert.match(text, /project_work_status.*原始 conversation_send 回执/);
    }
    assert.equal(guide.includes("requestKey"), receipt && !numbered);
  });
}

test("step history offset is optional and uses the returned cursor", () => {
  let status;
  activate({
    list: () => ["ashub:collaboration:wait", "ashub:collaboration:deliver"],
    agent: {
      registerTool: tool => { if (tool.name === "project_work_status") status = tool; },
      registerInstruction() {},
    },
  });
  const { properties, required } = status.input_schema;
  assert.equal(properties.historyOffset.type, "integer");
  assert.equal(properties.historyOffset.minimum, 0);
  assert(!required.includes("historyOffset"));
  assert.match(status.description, /nextHistoryOffset/);
});

const root = process.env.ASHUB_TEST_ROOT;
test(
  "real session plugin loader, kernel send events, host receipts and coordinator restart",
  { skip: !root },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ashub-work-host-"));
    process.env.AGENT_SH_HOME = dir;
    const load = (p) => import(pathToFileURL(path.join(root, p)).href);
    const require = createRequire(path.join(root, "package.json"));
    const pkg = (id) => import(pathToFileURL(require.resolve(id)).href);
    const { createCore } = await pkg("agent-sh"),
      { activateAgent } = await pkg("agent-sh/agent");
    const { PluginRuntime, preparePluginRegistrations } = await load(
      "dist/plugin-runtime.js",
    );
    const { conversationTools } = await load("dist/conversation-tools.js");
    const { createConversationAccess } = await load(
      "dist/services/conversation-service.js",
    );
    const { CollaborationTasks } = await load("dist/collaboration.js");
    const tasks = new CollaborationTasks(path.join(dir, "tasks"));
    const sessions = new Map(
      ["lead", "member"].map((id) => [
        id,
        { id, title: id, kind: "agent", cwd: dir, bridge: {} },
      ]),
    );
    const projects = {
      list: () => [{ id: "p", name: "demo", sessionIds: [...sessions.keys()] }],
    };
    let sent = 0;
    const makeAccess = actor => createConversationAccess(actor, {
      sessions,
      projects,
      tasks,
      submitQuery: async (s, q, i, p, admit, id) => {
        admit();
        tasks.start(id);
        sent++;
        return { accepted: true };
      },
    });
    const access = makeAccess('lead');
    const file = path.join(dir, "settings.json"),
      dest = path.join(dir, "extensions", "ashub-project-management");
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(file, "{}");
    for (const name of [
      "index.mjs",
      "work.mjs",
      "iteration.mjs",
      "results.mjs",
      "continuation.mjs",
      "package.json",
      "ashub-plugin.json",
    ])
      fs.copyFileSync(
        fileURLToPath(new URL("../" + name, import.meta.url)),
        path.join(dest, name),
      );
    const runtimes = [];
    async function open(actor='lead') {
      const access=makeAccess(actor);
      const core = createCore({ provider: "fixture", model: "demo" }),
        ctx = core.extensionContext({ quit() {} });
      preparePluginRegistrations(ctx);
      activateAgent(ctx);
      preparePluginRegistrations(ctx);
      core.handlers.define("ashub:catalog", () => ({
        currentId: actor,
        currentProjectId: "p",
        conversations: [...sessions.keys()].map((id) => ({
          id,
          projectId: "p",
        })),
      }));
      core.handlers.define("ashub:execute", () => {
        throw Error("unexpected mutation");
      });
      core.handlers.define("ashub:collaboration:wait", (p) =>
        access.waitTasks(p.targets, p.waitMs, p.signal),
      );
      core.handlers.define("ashub:collaboration:dispatch-receipt", (p) =>
        access.dispatchReceipt(p, p.signal),
      );
      core.handlers.define('ashub:collaboration:assignment', p=>access.assignmentReceipt(p.taskId,p.signal));
      core.handlers.define("ashub:collaboration:deliver", () => {});
      for (const tool of conversationTools(access))
        ctx.agent.registerTool(tool);
      const runtime = new PluginRuntime(file);
      runtimes.push(() => {
        runtime.close();
        core.kill();
      });
      await runtime.load(ctx);
      let start;
      ctx.bus.on("agent:register-backend", (b) => {
        if (b.name === "ash") start = b.start;
      });
      ctx.agent.providers.register({
        id: "fixture",
        apiKey: "fixture-only",
        baseURL: "http://127.0.0.1:1/v1",
        models: ["demo"],
        defaultModel: "demo",
      });
      ctx.bus.emit("core:extensions-loaded", { names: [] });
      assert(start, "fixture backend registered");
      await start();
      return async (name, args) => {
        const tool = ctx.agent.getTools().find((t) => t.name === name);
        assert(tool, name);
        const result = await core.handlers.call("tool:execute", {
          name,
          id: crypto.randomUUID(),
          args,
          tool,
          signal: new AbortController().signal,
        });
        assert(!result.isError, result.content);
        return JSON.parse(result.content);
      };
    }
    try {
      const run = await open(),
        base = { work: "real", step: "a" };
      await run("project_work_plan", {
        work: "real",
        goal: "check",
        steps: [
          {
            id: "a",
            member: "member",
            output: "output.md",
            criteria: "verified",
          },
        ],
      });
      const b = await run("project_work_brief", base);
      assert.equal(b.send.requestKey, b.attempt);
      const { taskId } = await run("conversation_send", b.send);
      assert.equal(
        (await run("project_work_status", base)).step.taskId,
        taskId,
      );
      tasks.deliver(taskId, "member", {
        summary: "checked",
        artifacts: [{ label: "report", path: "output.md" }],
        unresolved: [],
      });
      tasks.finish(taskId, "completed");
      runtimes.pop()();
      const fresh = await open();
      const checked = (await fresh('project_work_status',base)).host;
      assert.equal(checked.result.delivery.artifacts[0].path,'output.md');
      assert.equal(
        (
          await fresh("project_work_review", {
            ...base,
            attempt: b.attempt,
            taskId,
            decision: "accepted",
            reason: "Checked output.md", taskRevision:checked.status.revision,
            result: {key:'build-tests',version:'commit-fixture',evidence:'output.md#verified',replaces:null},
          })
        ).decision,
        "accepted",
      );
      const indexed = await fresh('project_work_result',{key:'build-tests',version:'commit-fixture'});
      assert.equal(indexed.source.taskId,taskId);
      assert.equal(indexed.conclusion,'Checked output.md');
      assert.equal(indexed.evidence,'output.md#verified');
      assert.equal((await (await open('member'))('project_work_result',{key:'build-tests'})).state,'not_found');
      assert.equal(sent, 1);
      await fresh("project_work_plan", {
        work: "recover", goal: "recover missed event",
        steps: [{ id: "a", member: "member", output: "output.md", criteria: ["verified"] }],
      });
      const pending = await fresh("project_work_brief", { ...base, work: "recover" });
      // Send through the host without a kernel event to emulate a response lost during restart.
      const recovered = await access.send(pending.send.id, pending.send.message, undefined, pending.send.requestKey);
      assert.equal((await fresh("project_work_status", { ...base, work: "recover" })).step.state, "receipt_pending");
      assert.deepEqual(await fresh("project_work_link", { ...base, work: "recover", attempt: pending.attempt }), { taskId: recovered.taskId });
      assert.equal((await fresh("conversation_send", pending.send)).taskId, recovered.taskId);
      assert.equal(sent, 2);
      await fresh("project_work_plan", {
        work: "compact", goal: "Only the recipient needs to see this text", steps: [
          { id: "a", member: "member", output: "output.md", criteria: "verified" },
        ],
      });
      const compactBase = { ...base, work: "compact" };
      const brief = await fresh("project_work_brief", { ...compactBase, compact: true });
      assert.deepEqual(Object.keys(brief), ["attempt"]);
      assert.equal(sent, 2);
      const unrecovered = await fresh("project_work_link", { ...compactBase, attempt: brief.attempt });
      assert.equal(unrecovered.state, "receipt_pending");
      const sendByRef = { ...compactBase, attempt: brief.attempt };
      const receipt = await fresh("project_work_dispatch", sendByRef);
      assert.equal(tasks.get(receipt.taskId).dispatch.requestKey, brief.attempt);
      assert.match(tasks.get(receipt.taskId).message, /Only the recipient needs to see this text/);
      assert.deepEqual(await fresh("project_work_dispatch", sendByRef), receipt);
      assert.equal(sent, 3);
      await fresh("project_work_plan", {
        work: "one-call", goal: "One dispatch attempt", steps: [
          { id: "a", member: "member", output: "a.md", criteria: "verified" },
          { id: "b", member: "member", output: "b.md", criteria: "verified", dependsOn: ["a"] },
        ],
      });
      const oneCall = { ...base, work: "one-call" };
      await assert.rejects(fresh("project_work_dispatch", { ...oneCall, step: "b" }), /前置步骤尚未验收/);
      const oneReceipt = await fresh("project_work_dispatch", oneCall);
      assert.equal(tasks.get(oneReceipt.taskId).dispatch.requestKey, oneReceipt.attempt);
      assert(!JSON.stringify(oneReceipt).includes("b.md"));
      const duplicate = await fresh("project_work_dispatch", oneCall);
      assert.equal(duplicate.taskId, oneReceipt.taskId);
      assert.equal(sent, 4);
      // Real registered kernel tool (not a direct call to the validator). The
      // host never sees a malformed structured delivery, including on restart.
      await fresh('project_work_plan',{work:'wire',goal:'wire check',steps:[{id:'a',member:'member',output:'fixture observation',criteria:[{initialState:'ready',action:'observe',expected:'report'}]}]});
      const {taskId:wire}=await fresh('project_work_dispatch',{work:'wire',step:'a'});
      const recipient=await open('member'),pack=summary=>({id:wire,summary,artifacts:[],unresolved:[]});
      await assert.rejects(recipient('conversation_deliver',pack('plain')),/尚未提交.*JSON/);
      assert.equal(tasks.get(wire).delivery,undefined);
      const summary=JSON.stringify({checks:[{criterion:1,observation:'incomplete input',outcome:'unverified',evidence:''}]});
      assert.equal((await recipient('conversation_deliver',pack(summary))).submitted,true);
      assert.equal(tasks.get(wire).delivery.summary,summary);tasks.finish(wire,'completed');
      const standalone=await access.send('member','independent plain text');
      const plain=await recipient('conversation_deliver',{...pack('free-form report'),id:standalone.taskId});
      assert.equal(plain.submitted,true);
    } finally {
      for (const stop of runtimes) stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
