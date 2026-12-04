import fs from "node:fs";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { ensureResultIndex, indexAcceptedReview, queryResult, reviewedResult } from './results.mjs';
import { assertIterationActive, assertIterationRound, currentRound, iterationLimit, iterationTerminal, iterationView, planEndState, normalizeIteration, normalizeRoundResult, roundResult as parseRoundResult, settleRound } from "./iteration.mjs";

function text(value, limit, label) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > limit ||
    value.includes("\0")
  )
    throw Error("无效字段：" + label);
  return value.trim();
}
export function validWriteDirectory(projectRoot, memberCwd, registeredRoot) {
  return !!projectRoot && !!memberCwd && path.relative(projectRoot, memberCwd) === '' &&
    (!registeredRoot || path.relative(registeredRoot, projectRoot) === '');
}
function key(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(value))
    throw Error("工作和步骤编号限 1–64 位字母、数字、横线或下划线");
  return value;
}
const scenarioFields = ["initialState", "action", "expected"];
const isStructured = (criteria) => Array.isArray(criteria) && typeof criteria[0] === "object";
const checkOutcomes = ["met", "unmet", "unverified"];
// A scoped lookup hint, not a credential. The active recipient, sender, attempt
// and host receipt must still match. Fits the host's 100-character key limit.
const reportKey = (work,id) => `pw_${work}_${id.replaceAll('-','')}`;
const reportWork = key => typeof key === 'string' && /^pw_([A-Za-z0-9_-]{1,64})_[a-f0-9]{32}$/u.exec(key)?.[1];
const reportFields = settles => settles ? ['checks','roundResult'] : ['checks'];
function normalizeCriteria(input) {
  if (!Array.isArray(input)) return text(input, 1200, "criteria");
  if (!input.length || input.length > 8) throw Error("验收条件须为 1–8 项");
  const structured = isStructured(input);
  const criteria = Array.from(input, (value) => {
    if (!structured) return text(value, 240, "criterion");
    if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some((name) => !scenarioFields.includes(name)))
      throw Error("结构化条件须统一提供 initialState、action、expected");
    return Object.fromEntries(scenarioFields.map((name) => [name, text(value[name], 240, name)]));
  });
  const keys = structured ? criteria.map((criterion) => JSON.stringify(criterion)) : criteria;
  const characters = structured ? criteria.flatMap((criterion) => Object.values(criterion)) : criteria;
  if (characters.join("\n").length > 1200 || new Set(keys).size !== criteria.length)
    throw Error("验收条件须互不重复，合计最多 1200 字符");
  return criteria;
}
function compileLocal(goal, {id, output, criteria, executor}) {
  if (executor.kind !== 'subagent' || executor.context !== 'step') return executor;
  const task = '证据缺失时标为 unverified。\n' + JSON.stringify({goal, id, output, criteria, task:executor.task});
  if (Buffer.byteLength(task) > 4000) throw Error('本地步骤上下文超过 4000 字节');
  return {kind:'subagent', task};
}
function localExecutor(raw, allowPacket) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('无效的本地执行器');
  if (raw.kind === 'subagent' && Object.keys(raw).every(k=>['kind','task','context'].includes(k))) {
    const scoped = Object.hasOwn(raw, 'context');
    if (scoped && raw.context !== 'step') throw Error('无效字段：executor.context');
    const task = text(raw.task, 4000, 'executor.task');
    if (Buffer.byteLength(task) > 4000) throw Error('本地任务超过 4000 字节');
    return { kind: raw.kind, task, ...(scoped ? {context:'step'} : {}) };
  }
  if (raw.kind !== 'python' || Object.keys(raw).some(k=>!['kind','script','input','roles','packet'].includes(k)) ||
      !Array.isArray(raw.roles) || raw.roles.length > 8) throw Error('无效的 Python 执行器');
  const script = text(raw.script,512,'executor.script');
  if (!script.endsWith('.py') || !script.split('/').every(p=>/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(p) && p !== 'node_modules'))
    throw Error('需提供项目相对的 Python 脚本路径');
  const roles = raw.roles.map(r => {
    if (!r || typeof r !== 'object' || Array.isArray(r) || Object.keys(r).some(k=>!['role','alias','model'].includes(k))) throw Error('无效的 Python 角色');
    return { role: text(r.role,256,'role'), ...(Object.hasOwn(r,'alias') ? {alias:text(r.alias,48,'alias')} : {}),
      ...(Object.hasOwn(r,'model') ? {model:text(r.model,256,'model')} : {}) };
  });
  const input = Object.hasOwn(raw,'input') ? raw.input : '';
  if (typeof input !== 'string' || Buffer.byteLength(input) > 2048 || input.includes('\0')) throw Error('无效的 Python 输入');
  if (Object.hasOwn(raw, 'packet')) {
    const p = raw.packet;
    if (!allowPacket || roles.length || !p || typeof p !== 'object' || Array.isArray(p) ||
        Object.keys(p).some(k=>!['path','sha256'].includes(k)) || typeof p.path !== 'string' || p.path.length > 512 ||
        !p.path.endsWith('.json') || !p.path.split('/').every(s=>s && !/[^A-Za-z0-9_.-]/.test(s) && /^[A-Za-z0-9_]/.test(s) && s !== 'node_modules') ||
        typeof p.sha256 !== 'string' || p.sha256.length !== 64 || /[^0-9a-f]/.test(p.sha256)) throw Error('不支持或无效的 Python packet');
    return {kind:raw.kind, script, input, roles, packet:{path:p.path, sha256:p.sha256}};
  }
  return { kind: raw.kind, script, input, roles };
}
export function writeDutyConflict(step, member, root, registeredRoot) {
  if (!step.requiresWrite) return;
  if (member?.projectAccess === 'read-only' || member?.projectTaskProfile === inlineReview || member?.readOnlyContext)
    return `${step.id}：该成员当前仅可只读，不能承担写入步骤`;
  if (!validWriteDirectory(root, member?.cwd, registeredRoot))
    return `${step.id}：写入步骤需要与已登记项目根目录一致的成员工作目录`;
}
function checkWriteDuty(...args) {
  const conflict = writeDutyConflict(...args);
  if (conflict) throw Error(conflict);
}
export function normalizePlan(args, members, allowLocal = false, projectRoot, allowPacket = false) {
  const goal = text(args.goal, 800, "goal");
  if (
    !Array.isArray(args.steps) ||
    !args.steps.length ||
    args.steps.length > 12
  )
    throw Error("一次工作包含 1–12 个步骤");
  let autoReviews = 0;
  const steps = args.steps.map((s) => {
    const local = Object.hasOwn(s, 'executor');
    if (local ? !allowLocal || ['mode','member','autoReviewMaterial'].some(k=>Object.hasOwn(s,k)) || isStructured(s.criteria)
      : !members.has(s.member)) throw Error(local ? '本地步骤不能同时指定成员、文字评审模式或结构化验收场景' : '负责人必须是同项目的其他活动成员');
    const deps = s.dependsOn ?? [];
    if (
      !Array.isArray(deps) ||
      deps.length > 11 ||
      new Set(deps).size !== deps.length
    )
      throw Error("依赖列表无效");
    if (s.mode !== undefined && s.mode !== "inline-review") throw Error("无效字段：mode");
    if (s.requiresWrite !== undefined && (s.requiresWrite !== true || local || s.mode === inlineReview))
      throw Error('requiresWrite 仅适用于需写入的普通成员步骤');
    const material = Object.hasOwn(s, "autoReviewMaterial") ? text(s.autoReviewMaterial, 2000, "autoReviewMaterial") : undefined;
    if (material !== undefined && (s.mode !== inlineReview || ++autoReviews > 4))
      throw Error("自动派发仅适用于文字评审，每份计划最多 4 项");
    const step = {
      ...(material === undefined ? {} : { autoReviewMaterial: material }),
      id: key(s.id),
      ...(local ? { executor: localExecutor(s.executor, allowPacket) } : { member: s.member }),
      ...(s.mode ? { mode: s.mode } : {}),
      ...(s.requiresWrite ? { requiresWrite: true } : {}),
      output: text(s.output, 1200, "output"),
      criteria: normalizeCriteria(s.criteria),
      dependsOn: deps.map(key).sort(),
    };
    if (local) compileLocal(goal, step); // Validate the exact approval text before storing the plan.
    return step;
  });
  const known = new Set(steps.map((s) => s.id));
  if (
    known.size !== steps.length ||
    steps.some((s) => s.dependsOn.some((d) => !known.has(d)))
  )
    throw Error("步骤重复或依赖不存在");
  const ordered = new Set();
  for (let i = 0; i < steps.length; i++)
    for (const s of steps)
      if (s.dependsOn.every((d) => ordered.has(d))) ordered.add(s.id);
  if (ordered.size !== steps.length) throw Error("步骤依赖成环");
  const iteration = normalizeIteration(args.iteration, steps, isStructured);
  return { goal, ...(steps.some(step => step.requiresWrite) && projectRoot ? { writeRoot: projectRoot } : {}),
    ...(iteration ? { iteration } : {}), steps };
}

export function ensurePlanTables(conn) {
  conn.exec('CREATE TABLE IF NOT EXISTS work (project TEXT, owner TEXT, name TEXT, data TEXT NOT NULL, PRIMARY KEY(project,owner,name))');
  conn.exec('CREATE TABLE IF NOT EXISTS work_rounds (project TEXT, owner TEXT, name TEXT, round INTEGER, data TEXT NOT NULL, PRIMARY KEY(project,owner,name,round))');
  ensureResultIndex(conn);
}

export function recordPlan(conn, scope, spec, members) {
  const existing = conn.prepare("SELECT data FROM work WHERE project=? AND owner=? AND name=?").get(...scope);
  if (existing) {
    const plan = JSON.parse(existing.data);
    if (JSON.stringify(plan.spec) !== JSON.stringify(spec)) throw Error("工作编号已被另一方案使用");
    return snapshot(plan);
  }
  for (const step of spec.steps) {
    if (step.executor) continue;
    const member = members.get(step.member);
    checkWriteDuty(step, member, spec.writeRoot);
    const reviewOnly = member.projectTaskProfile === inlineReview;
    if (reviewOnly !== (step.mode === inlineReview))
      throw Error(`${step.id}：${reviewOnly ? '该成员仅审阅提供的文字，请改为 inline-review 步骤；文件操作、测试和文件交付须另行分配' : '该成员未声明 inline-review 能力'}`);
  }
  const plan = { generation: randomUUID(), spec, goal: spec.goal, steps: spec.steps.map(s => ({ ...s, attempts: [] })),
    ...(spec.iteration ? { iteration: { round:1, streak:0, state:'active', history:[] } } : {}) };
  conn.prepare("INSERT INTO work VALUES(?,?,?,?)").run(...scope, JSON.stringify(plan));
  return snapshot(plan);
}

// On released hosts the managed installation lives in <profile>/extensions/<package>.
// Match the host's path-scoped identity so upgrading the host retains the same ledger.
export function directory(ctx) {
  if (ctx.services?.dataDirectory) return ctx.services.dataDirectory;
  const entry = fileURLToPath(new URL("./index.mjs", import.meta.url));
  const extensions = path.dirname(path.dirname(entry));
  if (path.basename(extensions) !== "extensions")
    throw Error(
      "此宿主请通过插件菜单安装到当前配置目录，或升级至支持 plugin-data 的宿主",
    );
  const identity = createHash("sha256")
    .update(entry)
    .digest("hex")
    .slice(0, 24);
  return path.join(
    path.dirname(extensions),
    "hub-sessions",
    "plugin-data",
    identity,
  );
}
const latest = (step) => step.attempts.at(-1);
const decision = (step) => latest(step)?.review?.decision;
function waiting(plan, step) {
  return step.dependsOn.filter(
    (id) => decision(plan.steps.find((s) => s.id === id)) !== "accepted",
  );
}
const dispatchLimit = 8000;
const handoffSummaryReserve = 128;
const inlineReview = "inline-review";
const artifactLine = ({ label, path }) => "产物引用（核对访问权限与当前版本）：" + JSON.stringify({ label, path });
function handoffArtifacts(plan, step, requested) {
  const available = new Map(step.dependsOn.map((dependency) => [
    dependency, latest(plan.steps.find((item) => item.id === dependency)).review.artifacts ?? [],
  ]));
  const selected = new Map(available);
  if (requested === undefined) return { available, selected };
  if (!Array.isArray(requested) || requested.length > available.size) throw Error("无效字段：artifactSelection");
  const sources = new Set();
  for (const row of requested) {
    const artifacts = available.get(row?.step);
    const ids = row?.artifactIndexes;
    if (!artifacts || sources.has(row.step) || !Array.isArray(ids) || new Set(ids).size !== ids.length ||
      ids.some((id) => !artifacts.some((artifact) => artifact.index === id)))
      throw Error("只能选择本步骤前置验收中已登记的产物编号");
    sources.add(row.step);
    selected.set(row.step, artifacts.filter((artifact) => ids.includes(artifact.index)));
  }
  return { available, selected };
}
function briefParts(work, plan, step, id, previousAttempt, selected) {
  const structured = isStructured(step.criteria);
  const previousReview = previousAttempt?.review;
  const criteria = Array.isArray(step.criteria)
    ? step.criteria.map((criterion, i) => {
      const label = structured
        ? "初始状态：" + JSON.stringify(criterion.initialState) + " · 操作：" + JSON.stringify(criterion.action) +
          " · 预期结果：" + JSON.stringify(criterion.expected)
        : criterion;
      return (i + 1) + ". " + label;
    }).join("\n")
    : step.criteria;
  const lines = [
    "[项目协作 " + work + "/" + step.id + " · " + id + "]",
    "目标：" + plan.goal,
    ...(plan.iteration ? [`轮次：${currentRound(plan)}（本轮证据须重新核对，不复用上一轮回执）`] : []),
    "交付：" + step.output,
    "验收：" + (structured ? "\n" : "") + criteria,
  ];
  if (previousReview) {
    lines.push("仅处理上一轮缺口：" + previousReview.reason);
    if (structured) {
      const checks = previousReview.checks ?? [];
      lines.push("上一轮任务：" + previousAttempt.taskId + " · 任务版本 " + previousReview.taskRevision);
      for (const { criterion, outcome, evidence } of checks)
        lines.push("上一轮核对 " + criterion + "（" + outcome + "）：" + JSON.stringify(evidence));
      const confirmed = new Set(checks.filter((item) => item.outcome === "met").map((item) => item.criterion));
      const remaining = step.criteria.map((_, i) => i + 1).filter((index) => !confirmed.has(index));
      if (remaining.length) lines.push("上一轮未通过或未验证的编号：" + remaining.join("、"));
      lines.push("返工沿用原条件及编号，仍提交各项结果。旧证据仅供参考，改动影响已核对项时须重验；需要核对原回复时，用 conversation_task 读取上一轮任务。");
    }
  }
  // Rework notes above describe evidence gaps; prose cannot change the wire contract.
  if (structured) {
    const settles = plan.spec.iteration?.reviewStep === step.id;
    const example = {checks:[{criterion:1,observation:'实际观察',outcome:'unverified',evidence:''}],
      ...(settles ? {roundResult:{outcome:'stalled'}} : {})};
    lines.push(`本步固定交付格式（返工不改变字段）：conversation_deliver.summary 为 JSON，顶层只含 ${reportFields(settles).join('、')}。结构示例，结果勿照抄：${JSON.stringify(example)}`,
      '按原编号逐项提交。符合预期用 met，不符合用 unmet，材料不足用 unverified（说明缺失，evidence 可留空）。较长证据放在 artifacts，summary 最多 2000 字符。');
    if (settles) lines.push('roundResult.outcome：目标已独立核验达标用 met；未达标但有新证据用 progress 并给稳定的 ASCII progressKey（不是轮号、时间或随机值）；无新进展用 stalled。checks 通过不等于目标达成。格式有误须在当前任务内修正后再结束，不另派任务。');
  }
  const summaries = [];
  let artifactChars = 0;
  for (const dependency of step.dependsOn) {
    const attempt = latest(plan.steps.find((item) => item.id === dependency));
    const review = attempt?.review;
    lines.push("已验收输入：" + dependency);
    if (attempt.taskId) lines.push("来源任务：" + attempt.taskId +
      (review.taskRevision === undefined ? "" : " · 任务版本 " + review.taskRevision));
    for (const artifact of selected.get(dependency)) {
      const line = artifactLine(artifact);
      lines.push(line);
      artifactChars += line.length + 1;
    }
    const exceptions = (review.unresolved ?? []).filter((item) => item.disposition === "accepted_exception")
      .map(({ issue, reason }) => JSON.stringify({ issue, reason }));
    if (exceptions.length) lines.push("已接受的例外：" + exceptions.join("；"));
    summaries.push({ dependency, reason: review.reason });
  }
  return { base: lines.join("\n"), summaries, artifactChars };
}
function formatBrief({ base, summaries }) {
  if (!summaries.length) return base;
  const conclusions = summaries.map(({ dependency, reason }) => ({
    prefix: dependency + " 验收结论：",
    reason,
  }));
  const remaining = dispatchLimit - base.length;
  const full = conclusions.map(({ prefix, reason }) => "\n" + prefix + reason).join("");
  if (full.length <= remaining) return base + full;
  const space = Math.floor(remaining / conclusions.length);
  return base + conclusions.map(({ prefix, reason }) => {
    const available = space - prefix.length - 1;
    if (available < 2) return "";
    const excerpt = reason.length <= available ? reason : reason.slice(0, available - 1).toWellFormed() + "…";
    return "\n" + prefix + excerpt;
  }).join("");
}
function indexed(items, size, indexOf, label) {
  if (items === undefined) return [];
  if (!Array.isArray(items) || items.length > size) throw Error("无效字段：" + label);
  const indexes = new Set();
  for (const item of items) {
    const index = indexOf(item);
    if (!Number.isInteger(index) || index < 1 || index > size || indexes.has(index))
      throw Error("无效或重复的编号：" + label);
    indexes.add(index);
  }
  return [...items].sort((a, b) => indexOf(a) - indexOf(b));
}
function structuredDelivery(delivery, size, closesRound = false) {
  const checks = Array.from({ length: size }, (_, i) => ({
    criterion: i + 1, outcome: "unverified", observation: "", evidence: "",
  }));
  if (!delivery) return { state: "missing", checks };
  let report;
  const invalid = issue => ({state:'invalid',checks,issue});
  try { report = JSON.parse(text(delivery.summary, 2000, 'summary')); }
  catch { return invalid('summary 必须是 2000 字符以内的单个 JSON 对象'); }
  const fields = reportFields(closesRound);
  if (!report || !Array.isArray(report.checks)) return invalid('缺少 checks 数组');
  if (Object.keys(report).some(k => !fields.includes(k))) return invalid(`顶层字段只允许 ${fields.join('、')}`);
  try {
    const submitted = indexed(report.checks, size, (item) => item?.criterion, "summary.checks").map((item) => {
      if (Object.keys(item).some((name) => !["criterion", "observation", "outcome", "evidence"].includes(name)) ||
        !checkOutcomes.includes(item.outcome)) throw Error('checks 项须按原编号提交 criterion、observation、outcome、evidence');
      return {
        criterion: item.criterion,
        outcome: item.outcome,
        observation: text(item.observation, 2000, "observation"),
        evidence: item.outcome === "unverified" && item.evidence === "" ? "" : text(item.evidence, 2000, "evidence"),
      };
    });
    for (const item of submitted) checks[item.criterion - 1] = item;
    // Keep actual check observations even when the separate settlement field
    // is malformed; none of these facts alone can advance the round.
    if (closesRound && !Object.hasOwn(report, 'roundResult')) return invalid('本步结算必须同时提交 checks 和 roundResult，缺少 roundResult');
    const roundResult = closesRound ? parseRoundResult(report.roundResult) : undefined;
    return { state: submitted.length === size ? "complete" : "incomplete", checks, ...(roundResult ? { roundResult } : {}) };
  } catch (error) {
    return invalid(error instanceof Error ? error.message : '检查项格式无效');
  }
}
function reviewEvidence(step, args, host, roundResult) {
  const accepted = args.decision === "accepted";
  const delivery = host.result?.delivery;
  if (host.status.deliverySubmitted && !delivery) throw Error("交付详情暂不可用，请重新核对任务");
  const criteria = Array.isArray(step.criteria) ? step.criteria : [step.criteria];
  const issues = delivery?.unresolved ?? [];
  const artifacts = delivery?.artifacts ?? [];
  const checks = indexed(args.checks, criteria.length, (item) => item?.criterion, "checks").map((item) => {
    if (!checkOutcomes.includes(item.outcome)) throw Error("无效的条件核对结果");
    return { criterion: item.criterion, outcome: item.outcome, evidence: text(item.evidence, 420, "evidence") };
  });
  if (accepted && (Array.isArray(step.criteria) || checks.length) &&
    (checks.length !== criteria.length || checks.some((item) => item.outcome !== "met")))
    throw Error("通过前必须逐项满足验收条件并记录证据");
  if (accepted && isStructured(step.criteria)) {
    const report = structuredDelivery(delivery, criteria.length, !!roundResult);
    if (report.state !== "complete" || report.checks.some((item) => item.outcome !== "met"))
      throw Error('结构化交付仍有未通过或未验证的条件：' + (report.issue ?? '请核对实际观察和证据'));
    if (roundResult && JSON.stringify(report.roundResult) !== JSON.stringify(roundResult))
      throw Error('轮次结论与已核对交付不一致；请复核证据，不能以模型自报替代');
  }
  const unresolved = indexed(args.unresolved, issues.length, (item) => item?.item, "unresolved").map((item) => {
    if (!["resolved", "accepted_exception", "blocking"].includes(item.disposition)) throw Error("无效的未决事项处理决定");
    return { item: item.item, issue: issues[item.item - 1], disposition: item.disposition, reason: text(item.reason, 420, "reason") };
  });
  if (accepted && (unresolved.length !== issues.length || unresolved.some((item) => item.disposition === "blocking")))
    throw Error("通过前必须逐项处理未决事项；仍阻塞的事项不能通过");
  const selected = indexed(args.artifactIndexes, artifacts.length, (index) => index, "artifactIndexes")
    .map((index) => ({ index, label: artifacts[index - 1].label, path: artifacts[index - 1].path }));
  if (selected.length && !accepted) throw Error("只有通过的交付可以向下游传递产物");
  return {
    ...(Number.isSafeInteger(host.status.revision) ? { taskRevision: host.status.revision } : {}),
    ...(checks.length ? { checks } : {}),
    ...(unresolved.length ? { unresolved } : {}),
    ...(selected.length ? { artifacts: selected } : {}),
  };
}
const earlyLocalReasons = new Map(Object.entries({
  unavailable:'当前宿主的 Python 执行器不可用。', cancelled:'启动前已取消。', denied:'未批准本次执行。',
  timed_out:'启动前等待超时。', preflight:'启动前校验未通过。', failed:'请检查项目目录、脚本、角色及运行环境。',
  project_root:'请在项目根目录的协调对话中执行。',
}));
function localDiagnostic(value) {
  if (value?.code === 'missing_main') return {code:value.code};
  if (value?.code === 'syntax_error') return {code:value.code,
    ...(Number.isInteger(value.line) && value.line >= 1 && value.line <= 65537 ? {line:value.line} : {})};
}
const localSnapshotState = attempt => !attempt.localReceipt ? 'local_unconfirmed' :
  attempt.localReceipt.state === 'completed' ? 'awaiting_review' : `local_${attempt.localReceipt.state}`;
function reviewTiming(attempt, hostTiming) {
  const timing = { ...hostTiming };
  if (Number.isFinite(attempt?.reviewedAt)) {
    timing.reviewedAt = attempt.reviewedAt;
    const readyAt = timing.finishedAt ?? timing.returnedAt;
    if (Number.isFinite(readyAt) && timing.reviewedAt >= readyAt) timing.reviewWaitMs = timing.reviewedAt - readyAt;
  }
  return Object.keys(timing).length ? timing : undefined;
}
// Return the decision and current ready frontier, not the plan or evidence
// again. Keep full details in status (including when an exact review is retried).
function reviewResult(plan, step, attempt, args) {
  if (args.detail === true) return snapshot(plan);
  const policy = plan.iteration, terminal = iterationTerminal(plan);
  const ready = terminal ? [] : plan.steps.filter(s => !latest(s) && !waiting(plan, s).length);
  return {
    step, attempt: attempt.id, decision: attempt.review.decision,
    ...(attempt.taskId ? { taskId: attempt.taskId } : {}),
    ...(policy ? { reviewedRound: args.round, round: policy.round, iterationState: terminal ?? 'active', streak: policy.streak } : {}),
    ...(terminal === 'limited' ? {limit:iterationLimit(plan),settledRounds:policy.history.length} : {}),
    completed: policy ? terminal === 'completed' : plan.steps.every(s => decision(s) === 'accepted'),
    ready: ready.map(s => ({step:s.id, ...(s.executor ? {executor:s.executor.kind} : s.mode ? {mode:s.mode} : {})})),
  };
}
function snapshot(plan) {
  const iteration = iterationView(plan);
  return {
    goal: plan.goal,
    ...(iteration ? { iteration } : {}),
    steps: plan.steps.map((step) => {
      const attempt = latest(step),
        needs = waiting(plan, step);
      return {
        id: step.id,
        ...(step.executor ? { executor: step.executor.kind } : { member: step.member }),
        ...(step.mode ? { mode: step.mode } : {}),
        output: step.output,
        criteria: step.criteria,
        dependsOn: step.dependsOn,
        state:
          decision(step) ??
          (step.executor && attempt ? localSnapshotState(attempt) : attempt?.taskId
            ? "dispatched"
            : attempt
              ? "receipt_pending"
              : needs.length
                ? "waiting"
                : "ready"),
        ...(needs.length ? { waitingFor: needs } : {}),
        ...(attempt
          ? {
              attempt: attempt.id,
              taskId: attempt.taskId,
              review: attempt.review && { decision: attempt.review.decision, reason: attempt.review.reason },
            }
          : {}),
      };
    }),
  };
}
export function canDispatchBrief(ctx) {
  const handlers = ctx.list?.() ?? [];
  return handlers.includes("ashub:collaboration:dispatch-receipt") &&
    handlers.includes("tool:execute") && handlers.includes("tool:conversation_send") &&
    typeof ctx.agent?.getTools === "function";
}

// Activations sharing the ledger must agree on which attempts are still in flight.
// Attempts use random UUIDs, so independent projects/ledgers cannot conflict.
const activeLocal = new Set();
export const isWorkLocalRunning = id => activeLocal.has(id);
const activeDispatches = new Map(), unguardedDispatches = new Map();
export const isWorkDispatching = id => activeDispatches.has(id);
export const isUnguardedWorkDispatching = id => unguardedDispatches.has(id);
function beginWorkDispatch(id, unguarded = false) {
  const maps = unguarded ? [activeDispatches, unguardedDispatches] : [activeDispatches];
  for (const map of maps) map.set(id, (map.get(id) ?? 0) + 1);
  return () => {
    for (const map of maps) {
      const remaining = map.get(id) - 1;
      if (remaining) map.set(id, remaining);
      else map.delete(id);
    }
  };
}

// Call within the work ledger transaction. A host task may belong to only one
// attempt, even if the session tool and the background reconciler see it together.
export function recordDispatchTask(conn, attempt, taskId) {
  if (attempt.taskId && attempt.taskId !== taskId) return false;
  const prior = conn.prepare('SELECT attempt FROM receipts WHERE id=?').get(taskId);
  if (prior && prior.attempt !== attempt.id) return false;
  conn.prepare('INSERT OR IGNORE INTO receipts VALUES(?,?)').run(taskId, attempt.id);
  attempt.taskId = taskId;
  delete attempt.message;
  delete attempt.dispatchPhase;
  return true;
}

export function verifiedDispatchTask(step, attempt, receipt, expectedTaskId) {
  if (!attempt.message || !receipt || receipt.recipientId !== step.member ||
      (expectedTaskId !== undefined && receipt.taskId !== expectedTaskId) || receipt.requestKey !== attempt.requestKey ||
      receipt.messageDigest !== createHash('sha256').update(attempt.message).digest('hex')) return null;
  const id = receipt.taskId;
  return typeof id === 'string' && id.length <= 160 && id.length > 0 && id.trim() === id && !id.includes('\0') ? id : null;
}

export function workflow(ctx) {
  const lifetime = new AbortController();
  const handlers = ctx.list?.() ?? [];
  const canVerifyDispatch = handlers.includes("ashub:collaboration:dispatch-receipt");
  const canGuardDispatch = handlers.includes('ashub:work:guard-dispatch') && canDispatchBrief(ctx);
  const canRunLocal = handlers.includes('ashub:work:run-local');
  const allowPacket = handlers.includes('ashub:work:python-packet');
  const supportsLocal = async kind => canRunLocal && (kind === 'subagent' ||
    (kind === 'python' && handlers.includes('ashub:work:python-local') && await ctx.call('ashub:work:python-local') === true));
  let db,
    closed = false;
  function storage() {
    if (closed) throw Error("插件已停用");
    if (db) return db;
    const dir = directory(ctx);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const opened = new DatabaseSync(path.join(dir, "work.sqlite"));
    try {
      opened.exec('PRAGMA busy_timeout=3000');
      ensurePlanTables(opened);
      opened.exec('CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, attempt TEXT NOT NULL)');
      db = opened;
    } catch (e) {
      opened.close();
      throw e;
    }
    return db;
  }
  ctx.onDispose?.(() => {
    closed = true;
    lifetime.abort();
    db?.close();
    db = undefined;
  });
  function transaction(fn) {
    const conn = storage();
    conn.exec("BEGIN IMMEDIATE");
    try {
      const result = fn(conn);
      conn.exec("COMMIT");
      return result;
    } catch (e) {
      conn.exec("ROLLBACK");
      throw e;
    }
  }
  function load(conn, scope) {
    const row = conn
      .prepare("SELECT data FROM work WHERE project=? AND owner=? AND name=?")
      .get(...scope);
    return row && JSON.parse(row.data);
  }
  class PlanChanged extends Error {
    constructor() { super('计划已变化，请重新查看当前记录'); }
  }
  function assertPlanGeneration(plan, generation) {
    // Legacy plans have no generation. A newly registered plan always does,
    // even when its name, steps and text match the deleted plan exactly.
    if (!plan || plan.generation !== generation) throw new PlanChanged();
  }
  function save(conn, scope, plan) {
    conn
      .prepare(
        "INSERT INTO work VALUES(?,?,?,?) ON CONFLICT(project,owner,name) DO UPDATE SET data=excluded.data",
      )
      .run(...scope, JSON.stringify(plan));
  }
  function getStep(plan, id) {
    const s = plan?.steps.find((s) => s.id === id);
    if (!s) throw Error("工作或步骤不存在");
    return s;
  }
  function attach(scope, stepId, attemptId, taskId) {
    return transaction((conn) => {
      const plan = load(conn, scope),
        attempt = latest(getStep(plan, stepId));
      if (!attempt || attempt.id !== attemptId || (attempt.taskId && attempt.taskId !== taskId))
        throw Error("派发尝试已变化，请查看当前记录");
      if (!recordDispatchTask(conn, attempt, taskId)) throw Error("回执已绑定其他步骤");
      save(conn, scope, plan);
      return { taskId };
    });
  }
  function markDispatchStarted(scope, stepId, attemptId) {
    transaction((conn) => {
      const plan = load(conn, scope), attempt = latest(getStep(plan, stepId));
      if (attempt?.id === attemptId && !attempt.taskId && attempt.dispatchPhase !== 'started') {
        attempt.dispatchPhase = 'started';
        save(conn, scope, plan);
      }
    });
  }
  // Observe only exact briefs issued by this coordinator activation, including recipient.
  const briefs = new Map(),
    calls = new Map();
  const clearCalls = () => { for (const { finish } of calls.values()) finish(); calls.clear(); };
  ctx.onDispose?.(clearCalls);
  ctx.bus.on('agent:processing-done', clearCalls);
  const briefKey = (requestKey, message) => requestKey ? `key:${requestKey}` : `message:${message}`;
  const issuedBrief = args => {
    const issued=briefs.get(briefKey(args?.requestKey,args?.message));
    return issued&&args.id===issued.member&&args.requestKey===issued.requestKey&&args.message===issued.message ? issued : undefined;
  };
  function liveBrief(issued) {
    try {
      const plan=load(storage(),issued.scope), step=plan?.steps.find(s=>s.id===issued.step), a=step&&latest(step);
      return !!plan&&plan.generation===issued.generation&&a?.id===issued.id;
    } catch {return false;}
  }
  // Older direct sends have no host admission callback. Reject deleted briefs
  // we issued, and keep confirmation from crossing one already being admitted.
  ctx.agent?.adviseTool?.('conversation_send', async (next,args,onChunk,execution)=>{
    const issued=issuedBrief(args);
    if(!issued)return next(args,onChunk,execution);
    if(!liveBrief(issued))return {content:'计划已删除或变化；不会发送旧简报。',exitCode:1,isError:true};
    const finish=beginWorkDispatch(issued.id,true);
    try{return await next(args,onChunk,execution);}finally{finish();}
  });
  ctx.bus.on("agent:tool-started", (event) => {
    if (event.name !== "conversation_send" || !event.toolCallId) return;
    const issued = issuedBrief(event.rawInput);
    if (issued && liveBrief(issued) && !calls.has(event.toolCallId)) {
      calls.set(event.toolCallId, { issued, finish: beginWorkDispatch(issued.id, true) });
      try { markDispatchStarted(issued.scope, issued.step, issued.id); } catch { /* Receipt lookup is still authoritative. */ }
    }
  });
  ctx.bus.on("agent:tool-completed", (event) => {
    const call = calls.get(event.toolCallId);
    if (!call) return;
    calls.delete(event.toolCallId);
    call.finish();
    if (event.exitCode !== 0) return;
    const { issued } = call;
    try {
      const receipt = JSON.parse(event.rawOutput);
      if (
        receipt.recipientId !== issued.member ||
        typeof receipt.taskId !== "string" ||
        !receipt.taskId
      )
        return;
      attach(issued.scope, issued.step, issued.id, receipt.taskId);
      briefs.delete(briefKey(issued.requestKey, issued.message));
    } catch {
      /* Keep receipt_pending. The original send receipt can be linked explicitly. */
    }
  });
  async function context(signal, scopeOnly = false) {
    const c = await ctx.call("ashub:catalog", scopeOnly ? {view:'scope',signal} : {signal});
    signal?.throwIfAborted();
    if (!c.currentProjectId || !c.currentId)
      throw Error("请在项目内的协调对话中使用协作工作记录");
    const identity = {owner:c.currentId,project:c.currentProjectId};
    if (scopeOnly) return identity; // Older catalogs ignore the view; never enumerate their roster for a lookup.
    return {
      ...identity,
      projectRoot: c.projects?.find(p => p.id === c.currentProjectId)?.cwd,
      members: new Map(
        c.conversations
          .filter((s) => s.projectId === c.currentProjectId && s.id !== c.currentId)
          .map((s) => [s.id, s]),
      ),
    };
  }
  async function lookupReceipt(attempt, taskId, signal) {
    return ctx.call("ashub:collaboration:dispatch-receipt", {
      ...(taskId ? { taskId } : { requestKey: attempt.requestKey }), signal,
    });
  }
  function bindReceipt(scope, step, attempt, receipt, taskId) {
    const verified = verifiedDispatchTask(step, attempt, receipt, taskId);
    if (!verified) throw Error("回执与本次派发不匹配");
    const result = attach(scope, step.id, attempt.id, verified);
    briefs.delete(briefKey(attempt.requestKey, attempt.message));
    return result;
  }
  async function hostTask(taskId, member, c, signal) {
    if (!c.members.has(member)) throw Error("成员已离开当前项目");
    const r = await ctx.call("ashub:collaboration:wait", {
      targets: [{ id: taskId }],
      waitMs: 0,
      signal,
    });
    signal?.throwIfAborted();
    const s = r.statuses?.find((s) => s.id === taskId);
    if (!s || s.sourceId !== c.owner || s.recipientId !== member)
      throw Error("回执与协调者或成员不匹配");
    return { status: s, result: r.results?.find((v) => v.id === taskId) };
  }
  return async function execute(action, args, signal, expectedScope) {
    const c = await context(signal, action === 'result');
    if (expectedScope) {
      if (c.project !== expectedScope.project || c.owner !== expectedScope.owner) throw Error("项目归属已变化");
      if (key(args.work) !== expectedScope.work) throw new PlanChanged();
    }
    if (action === 'result') {
      if (closed) throw Error('插件已停用');
      const read = handle => queryResult(handle,c.project,c.owner,args);
      if (db) return read(db);
      // A pure lookup must not create/migrate a profile. Do not mistake an I/O
      // failure for an empty index; older ledgers have no result table yet.
      const file = path.join(directory(ctx),'work.sqlite');
      if (!fs.statSync(file,{throwIfNoEntry:false})) return read(null);
      const opened = new DatabaseSync(file,{readOnly:true});
      try {
        opened.exec('PRAGMA busy_timeout=3000'); // Connection-local; does not mutate a legacy ledger.
        return read(opened.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='work_results'").get() ? opened : null);
      } finally { opened.close(); }
    }
    if (action === 'assignment' || action === 'validate_delivery') {
      if (!handlers.includes('ashub:collaboration:assignment')) throw Error('当前宿主不支持成员任务自查');
      const checking = action === 'validate_delivery', taskId = text(args.taskId, 160, 'taskId');
      const receipt = checking ? args.receipt : await ctx.call('ashub:collaboration:assignment', {taskId, signal});
      const work = checking ? reportWork(receipt?.requestKey) : key(args.work);
      if (!work && checking) return;
      signal?.throwIfAborted();
      if (!receipt || receipt.taskId !== taskId || receipt.projectId !== c.project || receipt.recipientId !== c.owner ||
          receipt.state !== 'running' || !c.members.has(receipt.sourceId)) throw Error('没有可读取的当前工作步骤');
      const plan = load(storage(), [c.project, receipt.sourceId, work]);
      // The recipient can start before the sender has linked the receipt. In
      // that interval require the exact host key, recipient and body digest.
      const matches = plan?.steps.filter(s => {
        if (s.executor || s.mode === inlineReview || s.member !== c.owner) return false;
        const a = latest(s);
        return a && !a.reviewOnly && (a.taskId ? a.taskId === taskId : verifiedDispatchTask(s, a, receipt, taskId) === taskId);
      }) ?? [];
      if (matches.length !== 1) return {state:'unavailable', note:'以任务消息中的说明为准；不要查询或等待协调者的计划账本。'};
      const s = matches[0], settles = plan.spec.iteration?.reviewStep === s.id;
      if (checking) {
        if (latest(s).requestKey !== receipt.requestKey || !isStructured(s.criteria)) return;
        const report = structuredDelivery({summary:args.summary},s.criteria.length,settles);
        if (report.state !== 'complete') throw Error(`交付尚未提交：${report.issue ?? '须按原编号提交全部检查项'}。请在当前 Task 内修正 summary 后再次交付，不要结束任务或重新派发。`);
        return;
      }
      return { work, taskId, step:s.id, attempt:latest(s).id, goal:plan.goal,
        output:s.output, criteria:s.criteria, ...(isStructured(s.criteria) ? {summaryFields:reportFields(settles)} : {}),
        ...(plan.iteration ? {round:currentRound(plan), settlesRound:settles} : {}) };
    }
    if (action === 'dispatch' && Object.hasOwn(args, 'steps')) {
      if (!canGuardDispatch) throw Error('宿主不支持受保护的批量派发');
      if (Object.keys(args).some(k => !['work','steps','round'].includes(k)) || !Array.isArray(args.steps) ||
          args.steps.length < 2 || args.steps.length > 12) throw Error('批量派发只接受 work、round 和 2–12 个步骤编号');
      const ids = Array.from(args.steps, key);
      if (new Set(ids).size !== ids.length) throw Error('批量派发步骤编号不可重复');
      const work = key(args.work), plan = load(storage(), [c.project, c.owner, work]);
      if (!plan) throw Error('工作不存在');
      assertIterationRound(plan, args.round); assertIterationActive(plan);
      for (const id of ids) {
        const s = getStep(plan, id);
        if (s.executor || s.mode === inlineReview || c.members.get(s.member)?.projectTaskProfile === inlineReview)
          throw Error('批量派发仅用于普通成员；本地执行或文字评审须单独处理');
      }
      const binding = { project:c.project, owner:c.owner, work, generation:plan.generation };
      const results = [];
      for (const id of ids) {
        signal?.throwIfAborted(); lifetime.signal.throwIfAborted();
        let r, replaced = false;
        try { r = await execute('dispatch', {work, step:id, round:args.round}, signal, binding); }
        catch (error) {
          signal?.throwIfAborted(); lifetime.signal.throwIfAborted();
          replaced = error instanceof PlanChanged;
          r = {state:'not_started', note:String(error?.message ?? error).slice(0, 240)};
        }
        results.push({ step:id, state:r.state ?? 'dispatched', ...(r.attempt ? {attempt:r.attempt} : {}),
          ...(r.taskId ? {taskId:r.taskId} : {}), ...(r.note && r.state !== 'dispatched' ? {note:r.note.slice(0, 240)} : {}) });
        // A replaced plan or uncertain admission leaves the unsent suffix explicit.
        if (replaced || r.state === 'receipt_pending') break;
      }
      return {work, ...(plan.iteration ? {round:args.round} : {}), results, notAttempted:ids.slice(results.length)};
    }
    if (action === "dispatch" && args.attempt === undefined) {
      if (!canDispatchBrief(ctx)) throw Error("宿主不支持按编号派发");
      const work = key(args.work), p = load(storage(), [c.project, c.owner, work]);
      if (expectedScope) assertPlanGeneration(p, expectedScope.generation);
      else if (!p) throw Error('工作不存在');
      const binding = { project:c.project, owner:c.owner, work, generation:p.generation };
      const prepared = await execute("brief", { ...args, compact: true }, signal, binding);
      // Only a newly prepared attempt may be sent automatically within this explicit dispatch call.
      // Pending/linked attempts, material selection, and dependency errors remain visible to the caller.
      if (!prepared.attempt || prepared.state) return prepared;
      try {
        return { attempt: prepared.attempt, ...await execute("dispatch", {
          work, step: args.step, attempt: prepared.attempt, round: args.round,
        }, signal, binding) };
      } catch {
        signal?.throwIfAborted();
        return { state: "receipt_pending", attempt: prepared.attempt,
          note: "宿主未确认派发，请用 project_work_link 核对回执，再决定是否继续原尝试。" };
      }
    }
    if (action === "dispatch" && [args.previousTaskId, args.reviewMaterial, args.artifactSelection].some(v => v !== undefined))
      throw Error("按编号派发只能使用已准备的原简报，不能替换交接材料");
    if (action === 'status' && !args.work) {
      if (args.step) throw Error('查询步骤必须指定 work');
      const kind=args.list??'active',before=args.before??Number.MAX_SAFE_INTEGER;
      if (!['active','ended'].includes(kind) || !Number.isSafeInteger(before) || before<1) throw Error('无效的计划列表或游标');
      const rows=storage().prepare('SELECT rowid,name,data FROM work WHERE project=? AND owner=? AND rowid<? ORDER BY rowid DESC LIMIT 50');
      const works=[]; let cursor=before,last;
      for (;;) {
        const page=rows.all(c.project,c.owner,cursor);
        for (const r of page) {
          if (!!planEndState(JSON.parse(r.data)) !== (kind==='ended')) continue;
          if (works.length===50) return {works,before:last};
          works.push(r.name); last=r.rowid;
        }
        if (page.length<50) return {works};
        cursor=page.at(-1).rowid;
      }
    }
    if (action==='status' && (args.list!==undefined || args.before!==undefined)) throw Error('列表选项仅用于未指定 work 时');
    const scope = [c.project, c.owner, key(args.work)];
    if (action === "plan") {
      const spec = normalizePlan(args, c.members, canRunLocal, c.projectRoot, allowPacket);
      if (spec.iteration && !canGuardDispatch) throw Error('当前宿主不支持受保护的迭代派发，请升级');
      const pythonSupported = !spec.steps.some(s=>s.executor?.kind==='python') || await supportsLocal('python');
      signal?.throwIfAborted();
      return transaction(conn => {
        if (!pythonSupported && !load(conn,scope)) throw Error('当前宿主不支持 Python 本地步骤');
        return recordPlan(conn, scope, spec, c.members);
      });
    }
    const conn = storage(), plan = load(conn, scope);
    if (expectedScope) assertPlanGeneration(plan, expectedScope.generation);
    else if (!plan) throw Error("工作不存在");
    if (action === "status") {
      const selectedRound= args.round ?? currentRound(plan);
      if (args.round !== undefined) {
        if (!plan.iteration || !args.step || !Number.isSafeInteger(selectedRound) || selectedRound < 1 || selectedRound > currentRound(plan))
          throw Error('请指定有效的迭代轮次和步骤');
        if (selectedRound !== currentRound(plan)) {
          const closed=conn.prepare('SELECT data FROM work_rounds WHERE project=? AND owner=? AND name=? AND round=?').get(...scope, selectedRound);
          if (!closed) throw Error('该历史轮次不可用');
          plan.steps=JSON.parse(closed.data);
        }
      }
      const view = snapshot(plan);
      // Read the active markers alongside the stored attempts, before any await.
      for (const item of view.steps) {
        if (item.state === 'local_unconfirmed' && activeLocal.has(item.attempt)) item.state = 'running_local';
      }
      for (const item of view.steps) {
        const member = c.members.get(item.member);
        if (item.executor) {
          if ((!allowPacket && getStep(plan,item.id).executor.packet) || !await supportsLocal(item.executor)) item.executorUnavailable = true;
        } else if (!member) item.memberUnavailable = true;
        else if (member.projectTaskProfile === inlineReview) item.projectTaskProfile = inlineReview;
      }
      async function inspect(action) {
        let value, error;
        try {
          value = await action();
        } catch (e) {
          error = String(e);
        }
        signal?.throwIfAborted();
        const now = await context(signal);
        if (now.owner !== c.owner || now.project !== c.project)
          throw Error("项目归属已变化");
        return { value, error, members: now.members };
      }
      if (args.step) {
        const step = getStep(plan, args.step),
          id = latest(step)?.taskId;
        const pending = latest(step);
        if (!plan.iteration && !id && pending?.message && !pending.compact)
          briefs.set(briefKey(pending.requestKey, pending.message), {
            scope,
            generation: plan.generation,
            step: step.id,
            member: step.member,
            id: pending.id,
            message: pending.message,
            requestKey: pending.requestKey,
          });
        if (plan.iteration && args.historyOffset !== undefined && args.round === undefined)
          throw Error('迭代历史分页必须传入上一页返回的 round');
        const offset = args.historyOffset ?? step.attempts.length;
        if (!Number.isSafeInteger(offset) || offset < 0) throw Error('历史偏移须为非负整数');
        const detail = { step: view.steps.find((s) => s.id === args.step), history: [], totalAttempts: step.attempts.length,
          ...(view.iteration ? { round: selectedRound } : {}),
          ...(pending?.memberReport ? { report: pending.memberReport } : {}) };
        if (step.executor && Number.isFinite(pending?.requestedAt)) {
          const {requestedAt, returnedAt} = pending;
          detail.timing = reviewTiming(pending, { requestedAt, returnedAt,
            ...(Number.isFinite(returnedAt) && returnedAt >= requestedAt ? { hostCallMs: returnedAt - requestedAt } : {}) });
        }
        if (id) {
          const result = await inspect(() =>
            hostTask(id, step.member, c, signal),
          );
          if (result.value && result.members.has(step.member)) {
            detail.host = result.value;
            detail.timing = reviewTiming(pending, result.value.status.timing);
            if (result.value.status.state === 'completed' && result.value.status.deliverySubmitted === false)
              detail.deliveryMissing = true;
            if (!detail.report && isStructured(step.criteria) && result.value.status.terminal)
              detail.report = structuredDelivery(result.value.result?.delivery, step.criteria.length, plan.spec.iteration?.reviewStep === step.id);
          } else detail.hostUnavailable = result.error ?? "成员已离开项目";
        }
        // Reserve space for the latest host receipt, including any copied report.
        // Page whole records rather than truncating evidence in the middle of JSON.
        let size = JSON.stringify(detail).length;
        let index = Math.min(offset, step.attempts.length) - 1;
        for (; index >= 0; --index) {
          const attempt = step.attempts[index];
          const { message, ...compact } = attempt;
          const record = plan.iteration || attempt.compact ? compact : attempt;
          const added = JSON.stringify(record).length + 1;
          if (detail.history.length && (size + added > 88_000 || detail.history.length >= 20)) break;
          size += added;
          detail.history.unshift(record);
        }
        detail.hasMoreHistory = index >= 0;
        // An upper bound from the beginning is stable if another attempt is appended.
        if (detail.hasMoreHistory) detail.nextHistoryOffset = index + 1;
        return detail;
      }
      const active = view.steps.filter(
        (s) => s.state === "dispatched" && c.members.has(s.member),
      );
      if (active.length) {
        const batch = await inspect(() =>
          ctx.call("ashub:collaboration:wait", {
            targets: active.map((s) => ({ id: s.taskId })),
            waitMs: 0,
            signal,
          }),
        );
        if (batch.error)
          view.hostUnavailable = "部分回执不可用，可按步骤查询：" + batch.error;
        for (const s of active) {
          const host =
            batch.members.has(s.member) &&
            batch.value?.statuses.find(
              (r) =>
                r.id === s.taskId &&
                r.sourceId === c.owner &&
                r.recipientId === s.member,
            );
          if (host) {
            s.hostState = host.state;
            if (host.terminal) s.state = "awaiting_review";
            if (host.state === 'completed' && host.deliverySubmitted === false) s.deliveryMissing = true;
          }
        }
      }
      return view;
    }
    assertIterationRound(plan, args.round);
    if (['brief','run_local','dispatch'].includes(action)) {
      assertIterationActive(plan);
      if (plan.iteration && (!canGuardDispatch || (action==='brief' && args.compact!==true)))
        throw Error('迭代计划请用 project_work_dispatch，或仅准备 compact 简报');
    }
    const step = getStep(plan, args.step);
    if (action === 'review' && args.detail !== undefined && typeof args.detail !== 'boolean') throw Error('detail 必须为布尔值');
    const roundResult = action === 'review' ? normalizeRoundResult(plan, step, args.decision, args.roundResult) : undefined;
    const publication = action === 'review' ? reviewedResult(args.result, args.decision) : {};
    if (step.executor) {
      if (action === 'run_local') {
        if (!canRunLocal || !signal) throw Error('本地步骤需要支持该能力的宿主和活动对话');
        const runSignal = AbortSignal.any([signal, lifetime.signal]);
        const supported = await supportsLocal(step.executor.kind);
        runSignal.throwIfAborted();
        const claim = transaction(conn => {
          const p = load(conn, scope);
          assertPlanGeneration(p, plan.generation);
          const s = getStep(p, step.id), last = latest(s);
          assertIterationRound(p, args.round);
          assertIterationActive(p);
          const retry = args.previousAttempt !== undefined;
          if (last && (!retry || last.id !== args.previousAttempt)) return { attempt: last.id,
            state: last.localReceipt?.state ?? (activeLocal.has(last.id) ? 'running_local' : 'local_unconfirmed'),
            ...(last.localReceipt?.reason ? {reason:last.localReceipt.reason, note:earlyLocalReasons.get(last.localReceipt.reason)} : {}),
            ...(last.localReceipt?.diagnostic ? {diagnostic:last.localReceipt.diagnostic} : {}) };
          if (retry && (!last || last.review || last.localReceipt?.state !== 'not_started'))
            throw Error('只能明确重试已确认未开始且尚未验收的本地尝试');
          if (waiting(p,s).length) throw Error('前置步骤尚未验收通过');
          if (!supported) throw Error('当前宿主不支持此本地执行器');
          const executor = s.executor.packet ? localExecutor(s.executor, allowPacket) : compileLocal(p.goal, s);
          const id = randomUUID();
          s.attempts.push({ id, requestedAt: Date.now() }); save(conn,scope,p);
          return { id, executor };
        });
        if (!claim.id) return claim;
        const id = claim.id;
        activeLocal.add(id);
        try {
          const value = await ctx.call('ashub:work:run-local', { project:c.project, attemptId:id, executor:claim.executor, signal:runSignal });
          const returnedAt = Date.now();
          const early = value?.state === 'not_started' && earlyLocalReasons.has(value.reason);
          if (!early) {
            // A trusted cancellation receipt has no result body. Verify its scope
            // separately from the cancelled run, but never outlive plugin disposal.
            const verification = value?.state === 'cancelled'
              ? AbortSignal.any([lifetime.signal, AbortSignal.timeout(5_000)]) : runSignal;
            verification.throwIfAborted();
            const current = await context(verification);
            if (current.project !== c.project || current.owner !== c.owner) throw Error('项目归属已变化');
          }
          if (!early && (!['completed','denied','cancelled','failed','unavailable','timed_out'].includes(value?.state) ||
              (value.state === 'completed' && !Object.hasOwn(value,'result')))) throw Error('本地回执无效');
          const diagnostic = claim.executor.kind === 'python' && value.state === 'failed' ? localDiagnostic(value.diagnostic) : undefined;
          const usage = !early && value.usage ? {usage:value.usage} : {};
          // A packet-backed run must identify exactly the artifact it actually checked.
          const pin = claim.executor.packet;
          if (pin && value.state === 'completed' && (value.packet?.path !== pin.path || value.packet?.sha256 !== pin.sha256 ||
              !Number.isSafeInteger(value.packet?.bytes) || value.packet.bytes < 0 || value.packet.bytes > 65536 || value.modelCalls !== 0 ||
              Buffer.byteLength(JSON.stringify(value.result)) > 2048))
            throw Error('固定输入回执未确认');
          const fixedInput = pin ? {packet:{...pin, bytes:value.packet?.bytes},modelCalls:0} : {};
          const receipt = value.state === 'completed' ? { state:value.state, result:value.result, ...usage, ...fixedInput }
            : early ? {state:value.state, reason:value.reason}
            : {state:value.state, ...usage, ...(diagnostic ? {diagnostic} : {})};
          if (Buffer.byteLength(JSON.stringify(receipt)) > 64 * 1024) throw Error('本地回执超出保存限制');
          const recorded=transaction(conn => {
            const p = load(conn,scope);
            if(!p||p.generation!==plan.generation)return false;
            const a = latest(getStep(p,step.id));
            if (a?.id !== id || a.localReceipt) throw Error('本地执行记录已变化');
            a.localReceipt=receipt; a.returnedAt=returnedAt; save(conn,scope,p);
            return true;
          });
          if(!recorded)return {attempt:id,state:receipt.state,planDeleted:true,receipt,
            note:'原计划已删除；这是本次已返回的执行回执，未写入计划账本。'};
          return { attempt:id, state:receipt.state, ...(early ? {reason:receipt.reason, note:earlyLocalReasons.get(receipt.reason)} : {}),
            ...(diagnostic ? {diagnostic} : {}),
            ...(pin && receipt.state === 'completed' ? {evidence:{...fixedInput,result:receipt.result}} : {}) };
        } catch {
          return { attempt:id, state:'local_unconfirmed', note:'本地回执未确认；请核查原尝试，不会自动重跑。' };
        } finally {activeLocal.delete(id);}
      }
      if (action !== 'review') throw Error('本地步骤用 project_work_run_local 执行，不生成成员派发回执');
      if (!['accepted','revise','blocked'].includes(args.decision) || ['taskId','taskRevision','unresolved','artifactIndexes'].some(k=>args[k]!==undefined))
        throw Error('本地步骤验收只需尝试编号、决定、理由及适用的逐项证据');
      return transaction(conn => {
        const p = load(conn,scope);
        assertPlanGeneration(p,plan.generation);
        const s = getStep(p,step.id), a = latest(s);
        if (!a || a.id !== args.attempt || activeLocal.has(a.id)) throw Error('本地步骤未结束或尝试编号错误');
        if (args.decision === 'accepted' && a.localReceipt?.state !== 'completed') throw Error('本地步骤未确认完成，不能验收通过');
        const review = { decision:args.decision, reason:text(args.reason,420,'reason'), ...reviewEvidence(s,args,{status:{}}), ...publication };
        if (a.review) {
          if (JSON.stringify(a.review) !== JSON.stringify(review)) throw Error('本轮验收已登记，请勿覆盖');
          return reviewResult(p, s.id, a, args);
        }
        a.review=review; a.reviewedAt=Date.now();
        indexAcceptedReview(conn,scope,s.id,a,p.iteration?.round);
        save(conn,scope,p);return reviewResult(p, s.id, a, args);
      });
    }
    if (action === 'run_local') throw Error('此步骤需要派发给项目成员');
    if (!c.members.has(step.member)) throw Error("成员已离开当前项目");
    if (action === "brief") {
      if (args.compact === true && !canDispatchBrief(ctx))
        throw Error("当前宿主不支持按编号派发，请省略 compact 并使用 conversation_send");
      return transaction((conn) => {
        const p = load(conn, scope);
        assertPlanGeneration(p, plan.generation);
        const s = getStep(p, args.step), last = latest(s);
        assertIterationRound(p, args.round);
        assertIterationActive(p);
        if (waiting(p, s).length) throw Error("前置步骤尚未验收通过");
        if (
          last &&
          (!last.review ||
            last.review.decision === "accepted" ||
            last.taskId !== args.previousTaskId)
        ) {
          return {
            state:
              decision(s) ?? (last.taskId ? "dispatched" : "receipt_pending"),
            attempt: last.id,
            taskId: last.taskId,
            note: "已有派发记录，请核对原回执；不自动重发。返工需明确传入上一轮 taskId。",
          };
        }
        if (!last && args.previousTaskId) throw Error("没有可返工的上一轮任务");
        const member = c.members.get(s.member);
        checkWriteDuty(s, member, c.projectRoot, p.spec.writeRoot);
        if (s.writePaths?.length && !validWriteDirectory(c.projectRoot, member.cwd, p.spec.writeRoot))
          throw Error("项目根目录或成员工作目录已变化，请重新确认写入范围后登记计划");
        const reviewOnly = member.projectTaskProfile === inlineReview;
        if ((s.mode === inlineReview && !reviewOnly) || (p.iteration && (s.mode === inlineReview) !== reviewOnly))
          throw Error("计划要求的成员能力当前不可用");
        if (!reviewOnly && args.reviewMaterial !== undefined) throw Error("该步骤不接收 reviewMaterial");
        if (reviewOnly && args.artifactSelection !== undefined) throw Error("文字评审不接收产物引用，请改用 reviewMaterial");
        if (reviewOnly && args.reviewMaterial === undefined) return {
          state: "review_material_required",
          note: "此成员只能评审明确允许发送的文字。请在 reviewMaterial 中提供评审问题和必要正文或摘录；文件路径、产物引用和历史不会自动交接。" +
            (isStructured(s.criteria) ? "如获授权，请在 reviewMaterial 中明确提供场景编号和提交 checks 报告的要求。" : ""),
        };
        if (reviewOnly && !canVerifyDispatch) throw Error("宿主无法验证文字评审的派发回执，请升级后重试");
        const id = randomUUID();
        let message, artifactSelection;
        if (reviewOnly) {
          // Only explicit review material may be sent. Keep all plan text and handoffs local.
          message = text(args.reviewMaterial, dispatchLimit, "reviewMaterial");
        } else {
          const { available, selected } = handoffArtifacts(p, s, args.artifactSelection);
          const parts = briefParts(scope[2], p, s, id, last, selected);
          const requiredCharacters = parts.base.length - parts.artifactChars;
          const remaining = dispatchLimit - requiredCharacters;
          if (remaining < 0) return {
            state: "handoff_capacity_exceeded",
            note: isStructured(s.criteria) && last?.review
              ? "步骤说明、上一轮证据或完整验收例外超出单条派发容量。请按原验收记录拆分后续工作，核对所需证据和例外。"
              : "步骤说明和完整验收例外已超出单条派发容量。请按原验收记录拆分后续工作，分批交接所需例外。",
            characterLimit: dispatchLimit,
            requiredCharacters,
          };
          const artifactBudget = Math.max(0, remaining - parts.summaries.length * handoffSummaryReserve);
          if (parts.artifactChars > artifactBudget) return {
            state: "handoff_selection_required",
            note: "所选产物超出交接可用容量。请在 artifactSelection 中减少或更换产物。",
            artifactBudget,
            selectedCharacters: parts.artifactChars,
            inputs: [...available].map(([step, artifacts]) => ({
              step,
              artifacts: artifacts.map((a) => ({ index: a.index, label: a.label, characters: artifactLine(a).length + 1,
                selected: selected.get(step).includes(a) })),
            })),
          };
          message = formatBrief(parts);
          if (args.artifactSelection !== undefined)
            artifactSelection = [...selected].map(([step, artifacts]) => ({ step, artifactIndexes: artifacts.map((artifact) => artifact.index) }));
        }
        const requestKey = !canVerifyDispatch ? undefined : !reviewOnly && isStructured(s.criteria) && handlers.includes('ashub:collaboration:assignment') ? reportKey(scope[2],id) : id;
        const compact = args.compact === true;
        s.attempts.push({ id, message, dispatchPhase: 'prepared', ...(requestKey ? { requestKey } : {}),
          ...(compact ? { compact, reviewOnly } : {}), ...(artifactSelection ? { artifactSelection } : {}) });
        save(conn, scope, p);
        if (compact) return { attempt: id };
        briefs.set(briefKey(requestKey, message), {
          scope,
          generation: p.generation,
          step: s.id,
          member: s.member,
          id,
          message,
          requestKey,
        });
        return { attempt: id, send: { id: s.member, message, ...(requestKey ? { requestKey } : {}) } };
      });
    }
    const attempt = latest(step);
    if (!attempt || attempt.id !== args.attempt)
      throw Error("派发尝试已变化，请查看当前记录");
    if (action === "dispatch") {
      if (!attempt.compact || (attempt.requestKey !== attempt.id && attempt.requestKey !== reportKey(scope[2],attempt.id)) || !canDispatchBrief(ctx))
        throw Error("该尝试不支持按编号派发");
      if (attempt.taskId) return { taskId: attempt.taskId };
      const dispatchSignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
      const refresh = async () => {
        const current = await context(dispatchSignal);
        const member = current.members.get(step.member);
        if (current.owner !== c.owner || current.project !== c.project || !member)
          throw Error("项目归属已变化");
        const p = load(storage(), scope);
        assertPlanGeneration(p, plan.generation);
        const s = getStep(p, step.id), a = latest(s);
        if (a?.id !== attempt.id || s.member !== step.member)
          throw Error("派发尝试已变化，请查看当前记录");
        return { p, s, a, member, current };
      };
      // A lost tool result (including cancellation) may still have admitted a task.
      // Recover by exact key before considering a new submission.
      const previous = await lookupReceipt(attempt, undefined, dispatchSignal);
      const { p, s, a, member, current } = await refresh();
      if (previous) return bindReceipt(scope, s, attempt, previous);
      if (a.taskId) return { taskId: a.taskId };
      assertIterationRound(p, args.round);
      assertIterationActive(p);
      if (a.message !== attempt.message || a.requestKey !== attempt.requestKey || waiting(p, s).length)
        throw Error("派发记录或前置验收已变化");
      if ((member.projectTaskProfile === inlineReview) !== a.reviewOnly)
        throw Error("成员的文字评审能力已变化，不能派发原简报");
      checkWriteDuty(s, member, current.projectRoot, p.spec.writeRoot);
      if (s.writePaths?.length && !validWriteDirectory(current.projectRoot, member.cwd, p.spec.writeRoot))
        throw Error("项目根目录或成员工作目录已变化，不能派发原简报");
      const tool = ctx.agent.getTools().find(t => t.name === "conversation_send");
      if (!tool) throw Error("宿主的 conversation_send 不可用");
      // Use the existing named tool pipeline, not tool.execute directly. Suppress
      // nested telemetry so the stored body is not printed back into the turn.
      const send = { id:s.member, message:a.message, requestKey:a.requestKey };
      markDispatchStarted(scope, s.id, a.id);
      const finish = beginWorkDispatch(a.id,!canGuardDispatch);
      try {
        const result = canGuardDispatch ? await ctx.call('ashub:work:guard-dispatch', {
          ...send, signal:dispatchSignal, before:(admission,external)=>{
            const live=load(storage(),scope);
            assertPlanGeneration(live,plan.generation);
            const currentStep=getStep(live,s.id), current=latest(currentStep);
            assertIterationRound(live,args.round);
            assertIterationActive(live);
            const matching = current?.id===a.id && current.requestKey===send.requestKey &&
              (current.taskId ? external && current.taskId===admission.taskId : current.message===send.message);
            const reviewOnly = admission.memberProfile === inlineReview;
            if (admission.projectId!==c.project || !matching || currentStep.member!==send.id || waiting(live,currentStep).length ||
                current.reviewOnly !== reviewOnly || (live.iteration && (currentStep.mode === inlineReview) !== reviewOnly))
              throw Error('派发尝试、成员能力或前置验收已变化');
            checkWriteDuty(currentStep,{cwd:admission.memberCwd,readOnlyContext:admission.readOnly},admission.projectRoot,live.spec.writeRoot);
            if (currentStep.writePaths?.length && !validWriteDirectory(admission.projectRoot, admission.memberCwd, live.spec.writeRoot))
              throw Error('项目根目录或成员工作目录已变化，不能派发原简报');
          },
        }) : await ctx.call("tool:execute", {
          name: tool.name, tool, id: randomUUID(), signal: dispatchSignal, telemetry: false, args:send,
        });
        dispatchSignal.throwIfAborted();
        if (result?.isError || result?.exitCode !== 0)
          throw Error("宿主未确认派发，请用 project_work_link 核对回执后再决定是否重试原尝试");
        const sent = JSON.parse(result.content);
        const taskId = text(sent.taskId, 160, "taskId");
        const receipt = await lookupReceipt(attempt, undefined, dispatchSignal);
        await refresh();
        if (!receipt) throw Error("未查到派发回执，请用 project_work_link 核对");
        return bindReceipt(scope, step, attempt, receipt, taskId);
      } finally { finish(); }
    }
    if (action === "link") {
      const taskId = args.taskId === undefined ? undefined : text(args.taskId, 160, "taskId");
      if (attempt.taskId) {
        if (taskId && attempt.taskId !== taskId) throw Error("派发尝试已绑定其他回执");
        return { taskId: attempt.taskId };
      }
      if (!canVerifyDispatch) throw Error("宿主暂不支持验证派发回执，请升级后补登记");
      if (!taskId && !attempt.requestKey) throw Error("旧派发需要提供原始 taskId");
      const receipt = await lookupReceipt(attempt, taskId, signal);
      signal?.throwIfAborted();
      const current = await context(signal);
      if (current.owner !== c.owner || current.project !== c.project || !current.members.has(step.member))
        throw Error("项目归属已变化");
      if (!receipt) return { state: "receipt_pending", note: "未查到已受理回执，请核对原始发送；未自动重发。" };
      return bindReceipt(scope, step, attempt, receipt, taskId);
    }
    const taskId = text(args.taskId, 160, "taskId");
    if (action === "review" && attempt.taskId !== taskId)
      throw Error("仅能验收本步骤已登记的回执");
    const host = await hostTask(taskId, step.member, c, signal);
    const current = await context(signal);
    if (
      current.owner !== c.owner ||
      current.project !== c.project ||
      !current.members.has(step.member)
    )
      throw Error("项目归属已变化");
    if (plan.iteration && args.decision==='accepted' &&
        ((step.mode===inlineReview) !== (current.members.get(step.member)?.projectTaskProfile===inlineReview)))
      throw Error('成员能力已变化，不能按原计划结算');
    if (
      !["accepted", "revise", "blocked"].includes(args.decision) ||
      !host.status.terminal
    )
      throw Error("须在任务结束后选择有效的验收决定");
    if (args.decision === "accepted" && host.status.state !== "completed")
      throw Error("失败、中断或取消的任务不能验收通过");
    if (args.decision === 'accepted' && host.status.receiptPersisted === false)
      throw Error('宿主尚未持久确认完成回执，不能验收通过');
    const coreReview = {
      decision: args.decision,
      reason: text(args.reason, 420, "reason"), ...publication,
    };
    return transaction((conn) => {
      const p = load(conn, scope);
      assertPlanGeneration(p,plan.generation);
      const a = latest(getStep(p, step.id));
      assertIterationRound(p, args.round);
      if (a?.id !== args.attempt || a.taskId !== taskId)
        throw Error("任务已变化，请重新核对");
      // Index only a member receipt version the coordinator actually checked,
      // including simple text criteria. Ordinary (non-indexed) legacy reviews keep their contract.
      if (publication.result && (!Number.isSafeInteger(args.taskRevision) || args.taskRevision < 0 || args.taskRevision !== host.status.revision))
        throw Error('登记成员结论索引需要实际核对的 taskRevision，请重新查询交付版本后验收');
      // Historical reviews remain immutable even if their evidence predates this format.
      if (a.review && JSON.stringify(a.review) === JSON.stringify(coreReview) &&
        args.checks === undefined && args.unresolved === undefined && args.artifactIndexes === undefined)
        return reviewResult(p, step.id, a, args);
      if (isStructured(step.criteria) &&
        (!Number.isSafeInteger(args.taskRevision) || args.taskRevision < 0 || args.taskRevision !== host.status.revision))
        throw Error("结构化验收需要实际核对的 taskRevision，请重新查询交付版本后验收");
      const review = { ...coreReview, ...reviewEvidence(step, args, host, roundResult), ...(roundResult ? { roundResult } : {}) };
      if (a.review) {
        if (JSON.stringify(a.review) === JSON.stringify(review)) return reviewResult(p, step.id, a, args);
        throw Error("本轮验收已登记，请勿覆盖");
      }
      a.review = review;
      a.reviewedAt = Date.now();
      if (p.iteration && review.decision==='accepted' && isStructured(step.criteria))
        a.memberReport=structuredDelivery(host.result?.delivery,step.criteria.length,!!roundResult);
      indexAcceptedReview(conn,scope,step.id,a,p.iteration?.round);
      const closed=settleRound(p, review, a);
      if (closed) conn.prepare('INSERT INTO work_rounds VALUES(?,?,?,?,?)').run(...scope,closed.round,JSON.stringify(closed.steps));
      save(conn, scope, p);
      return reviewResult(p, step.id, a, args);
    });
  };
}
