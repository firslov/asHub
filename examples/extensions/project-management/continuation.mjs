import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ensurePlanTables, isUnguardedWorkDispatching, isWorkDispatching, isWorkLocalRunning, recordDispatchTask, validWriteDirectory, verifiedDispatchTask, writeDutyConflict } from './work.mjs';
import { currentRound, iterationTerminal, iterationView, planEndState as endState } from './iteration.mjs';

function availableWorkflowMember(member) {
  if (member.backendUnavailable) return false;
  if (member.projectTaskProfile === 'inline-review') return member.projectWorker === true && member.projectTaskAuthorized === true;
  return !member.projectWorker && !member.readOnlyContext && (!member.kind || member.kind === 'agent');
}

const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const terminal = x => ['completed','failed','cancelled','interrupted'].includes(x);
const action = (id,label,values={}) => ({id,label,values});
const pageSize = 100;
function limitReason(iteration) {
  const cap=iteration.limit;
  if(cap?.kind==='attempts')return `第 ${iteration.round} 轮 · ${cap.step} 步骤已用尽 ${cap.max} 次尝试`;
  if(cap?.kind==='rounds')return `已结算 ${cap.used}/${cap.max} 轮，已达轮次上限`;
  return labels.limited;
}
const roundSummary = i => `第 ${i.round} 轮 · 已结算 ${i.settledRounds}/${i.maxRounds} 轮 · 连续达标 ${i.streak}/${i.confirmations}`;
const enabledFirst = (a,b) => Number(!!b?.enabled)-Number(!!a?.enabled);
const labels = {off:'自动接续未开启',unknown:'接续状态暂不可用',waiting:'等待成员交付',ready:'待协调验收',queued:'等待协调者空闲',running:'正在协调处理',
  dispatching:'正在派发',prepared:'简报已准备，待派发',paused:'已暂停',blocked:'自动接续已暂停',completed:'已完成',
  stalled:'无进展，已暂停',limited:'已达上限，目标未达成',error:'接续异常，已暂停'};
// A historical stop does not describe an actionable plan's current outcome.
const liveState = record => !record?'off':['completed','limited'].includes(record.state)?'paused':record.state;
// Completion without a structured member delivery can still be independently
// reviewed (for example, against a normal text reply); it is not acceptance.
const reviewable = task => task?.state==='completed'&&task.receiptPersisted!==false;
function continuationStatus(record,outcome) {
  if(!record)return '未开启';
  if(record.state==='unknown')return '状态暂不可用';
  if(!record.enabled)return outcome?'已停止':'已暂停';
  return ['queued','running'].includes(record.state)?`已开启 · ${labels[record.state]}`:'已开启';
}
function taskStatus(w, progress, localSteps) {
  // Ended rows use the durable outcome instead of inspecting live tasks.
  if(!w.membersValid||!w.writeScopeValid)return '工作范围待核对';
  if(progress.problem?.status==='验收阻塞')return progress.problem.status;
  if(progress.dispatching)return labels.dispatching;
  if(progress.running)return '成员正在执行';
  if(progress.queued)return '成员任务排队中';
  if(progress.review?.some(s=>s.reviewable))return '待协调验收';
  if(progress.review?.length)return '任务结果待核对';
  if(progress.ready.length)return '待派发';
  if(progress.prepared)return labels.prepared;
  return progress.problem?.status??localSteps[0]?.status??'等待成员交付';
}
// This resource reads durable plans, not the work tool's in-memory runner.
// An attempt without a receipt may still be running, or may have been interrupted.
const localStatuses = {
  ready:['本地步骤待手动执行','由用户明确请求后，在协调对话中运行。'],
  unconfirmed:['本地执行未确认','在协调对话中核查原尝试，不要重跑。'],
  completed:['本地步骤待验收','在协调对话中核查结果并按尝试编号验收。'],
  not_started:['本地步骤未开始','可在协调对话中由用户明确请求重试，仍需原有审批。'],
  denied:['本地执行审批未通过','核查原审批；不要重跑此尝试。'],
  unavailable:['本地执行不可用','在协调对话中检查宿主能力与项目配置。'],
  cancelled:['本地执行已取消','核查原尝试与可能的部分结果，不要重跑。'],
  failed:['本地执行失败','在协调对话中检查失败回执和可能的部分结果，不要重跑。'],
  timed_out:['本地执行超时','在协调对话中核查超时回执和可能的部分结果，不要重跑此尝试。'],
  revise:['本地步骤需返工','查看验收意见，在协调对话中确认后续安排。'],
  blocked:['本地步骤待决定','查看验收意见，在协调对话中确认如何解除阻塞。'],
};
function localProgress(plan) {
  return plan.steps.flatMap(step=>{
    if(!step.executor||!step.dependsOn.every(id=>plan.steps.find(s=>s.id===id)?.attempts.at(-1)?.review?.decision==='accepted'))return [];
    const attempt=step.attempts.at(-1), decision=attempt?.review?.decision;
    if(decision==='accepted')return [];
    const state=decision??(!attempt?'ready':attempt.localReceipt?.state);
    const [status,hint]=Object.hasOwn(localStatuses,state)?localStatuses[state]:localStatuses.unconfirmed;
    return [{status:`${status} · ${step.id}`,hint}];
  });
}
export class Continuation {
  constructor(services,{now=Date.now,delay=10000}={}) {
    this.s=services;this.now=now;this.delay=delay;this.stopped=false;this.fault=null;this.reviewInFlight=null;
    fs.mkdirSync(services.dataDirectory,{recursive:true,mode:0o700});
    this.db=new DatabaseSync(path.join(services.dataDirectory,'work.sqlite'));
    this.db.exec('PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS continuation (id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, attempt TEXT NOT NULL)');
    ensurePlanTables(this.db);
    // Observe work changes only (including writes from older plugin connections).
    // Continuation checkpoints and receipts must not invalidate work projections.
    this.db.exec(`CREATE TABLE IF NOT EXISTS work_poll_revision (id INTEGER PRIMARY KEY, content INTEGER NOT NULL, membership INTEGER NOT NULL);
      INSERT OR IGNORE INTO work_poll_revision VALUES(1,0,0);
      CREATE TRIGGER IF NOT EXISTS work_poll_insert AFTER INSERT ON work BEGIN
        UPDATE work_poll_revision SET content=content+1,membership=membership+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS work_poll_delete AFTER DELETE ON work BEGIN
        UPDATE work_poll_revision SET content=content+1,membership=membership+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS work_poll_update AFTER UPDATE ON work WHEN old.data<>new.data OR old.project<>new.project OR old.owner<>new.owner OR old.name<>new.name BEGIN
        UPDATE work_poll_revision SET content=content+1,
          membership=membership+(old.project<>new.project OR old.owner<>new.owner OR old.name<>new.name) WHERE id=1; END;`);
  }
  records(monitoredOnly=false) {
    const filter=monitoredOnly?" WHERE json_extract(data,'$.retired') IS NOT 1 OR json_extract(data,'$.enabled')=1":'';
    return this.db.prepare('SELECT data FROM continuation'+filter).all().map(r=>JSON.parse(r.data));
  }
  save(r) { this.db.prepare('INSERT INTO continuation VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data WHERE data<>excluded.data').run(r.id,JSON.stringify(r)); }
  visibleContinuation(r) {
    if(!r?.enabled)return r;
    try {
      const grant=this.s.messages.authorization(r.grantId);
      return !grant||grant.revoked?{...r,enabled:false,state:'paused'}:r;
    } catch {return {...r,enabled:false,state:'unknown'};}
  }
  row(row) {return {...row,id:hash([row.project,row.owner,row.name]),plan:JSON.parse(row.data)};}
  ledgerRows() {
    const {content}=this.db.prepare('SELECT content FROM work_poll_revision WHERE id=1').get();
    if(!this.db.isTransaction&&this.ledger?.content===content)return this.ledger;
    // SQL screens out both unstarted and reviewed history before deserializing.
    // endState remains the authority for iteration attempt caps.
    const started=this.db.prepare(`SELECT project,owner,name,data FROM work AS w
      WHERE coalesce(json_extract(w.data,'$.iteration.state'),'active')='active'
      AND EXISTS (SELECT 1 FROM json_each(w.data,'$.steps') AS s
        WHERE json_type(s.value,'$.attempts[#-1]')='object' AND json_extract(s.value,'$.attempts[#-1].review') IS NULL)
      ORDER BY rowid DESC`).all().map(row=>this.row(row)).filter(w=>!endState(w.plan));
    const ledger={content,started};
    if(!this.db.isTransaction)this.ledger=ledger;
    return ledger;
  }
  trackedRows(tracked) {
    if(!tracked.size)return [];
    const {membership}=this.db.prepare('SELECT membership FROM work_poll_revision WHERE id=1').get();
    if(this.catalog?.membership!==membership) {
      const scopes=new Map(this.db.prepare('SELECT project,owner,name FROM work').all().map(r=>
        [hash([r.project,r.owner,r.name]),[r.project,r.owner,r.name]]));
      this.catalog={membership,scopes};
    }
    const get=this.db.prepare('SELECT project,owner,name,data FROM work WHERE project=? AND owner=? AND name=?');
    return [...tracked].flatMap(id=>{const scope=this.catalog.scopes.get(id),row=scope&&get.get(...scope);return row?[this.row(row)]:[];});
  }
  works(include,snapshot=this.s.host.snapshot(),rows=this.db.prepare('SELECT project,owner,name,data FROM work ORDER BY rowid DESC').all()) {
    const groups=new Map(snapshot.projects.map(p=>[p.id,p])), sessions=new Map(snapshot.sessions.map(s=>[s.instanceId,s]));
    return rows.flatMap(row=>{
      const project=groups.get(row.project),owner=sessions.get(row.owner);
      if(!project?.sessionIds.includes(row.owner)||!owner||owner.kind!=='agent'||owner.readOnlyContext||owner.projectWorker)return [];
      const id=row.id??hash([row.project,row.owner,row.name]);
      if(include&&!include(id,row.project))return [];
      const plan=row.plan??JSON.parse(row.data);
      const membersValid=plan.steps.every(s=>{
        if(s.executor)return true;
        const member=sessions.get(s.member);
        return project.sessionIds.includes(s.member)&&member&&availableWorkflowMember(member)&&
          (s.mode!=='inline-review'||member.projectTaskProfile==='inline-review')&&
          (!plan.iteration||(s.mode==='inline-review')===(member.projectTaskProfile==='inline-review'));
      });
      const writeScopeValid=plan.steps.every(s=>s.attempts.at(-1)?.review?.decision==='accepted'||
        (!writeDutyConflict(s,sessions.get(s.member),project.cwd,plan.spec.writeRoot)&&
          (!s.writePaths?.length||validWriteDirectory(project.cwd,sessions.get(s.member)?.cwd,plan.spec.writeRoot))));
      return [{...row,plan,id,ownerInfo:owner,projectName:project.name,membersValid,writeScopeValid,
        busyMembers:new Set(plan.steps.map(s=>s.member).filter(id=>sessions.get(id)?.isProcessing))}];
    });
  }
  attachDispatch(w, step, attempt, receipt) {
    const taskId=verifiedDispatchTask(step,attempt,receipt);
    if(!taskId)return false;
    const db=this.db,scope=[w.project,w.owner,w.name];
    db.exec('BEGIN IMMEDIATE');
    try {
      const row=db.prepare('SELECT data FROM work WHERE project=? AND owner=? AND name=?').get(...scope);
      const plan=row&&JSON.parse(row.data),s=plan?.steps.find(s=>s.id===step.id),a=s?.attempts.at(-1);
      const matches=s&&!s.executor&&plan.generation===w.plan.generation&&currentRound(plan)===currentRound(w.plan)&&hash(plan.spec)===hash(w.plan.spec)&&
        s.member===step.member&&a?.id===attempt.id&&a.requestKey===attempt.requestKey;
      let attached=false;
      if(matches&&a.taskId) attached=a.taskId===taskId;
      else if(matches&&!a.review&&a.message===attempt.message&&recordDispatchTask(db,a,taskId)) {
        db.prepare('UPDATE work SET data=? WHERE project=? AND owner=? AND name=?').run(JSON.stringify(plan),...scope);
        attached=true;
      }
      db.exec('COMMIT');
      if(attached){w.plan=plan;w.data=JSON.stringify(plan);}
      return attached;
    } catch(error) {db.exec('ROLLBACK');throw error;}
  }
  dispatchProgress(w,step,attempt,recover=true) {
    const live=isWorkDispatching(attempt.id)||
      (this.reviewInFlight?.work===w.id&&this.reviewInFlight.attempt===attempt.id);
    const lookup=this.s.collaboration.lookupDispatchReceipt;
    if(attempt.requestKey&&lookup&&w.membersValid&&!this.fault) {
      const result=lookup({owner:w.owner,projectId:w.project,requestKey:attempt.requestKey});
      if(result.state==='accepted') {
        const {receipt}=result;
        if(receipt?.sourceId===w.owner&&receipt.projectId===w.project) {
          if(!recover)return verifiedDispatchTask(step,attempt,receipt)?'dispatching':'mismatch';
          if(this.attachDispatch(w,step,attempt,receipt))return 'bound';
        }
        return 'mismatch';
      }
      if(result.state==='unavailable')return 'unavailable';
      if(result.state==='dispatching')return 'dispatching';
    }
    if(live)return 'dispatching';
    if(attempt.dispatchPhase==='prepared')return 'prepared';
    return 'unconfirmed';
  }
  inspect(w, taskSnapshots=new Map(), recover=true) {
    const dispatches=new Map();
    for(const s of w.plan.steps) {
      const a=s.attempts.at(-1);
      if(!s.executor&&a&&!a.taskId&&!a.review)dispatches.set(s.id,this.dispatchProgress(w,s,a,recover));
    }
    const hasTask=w.plan.steps.some(s=>s.attempts.at(-1)?.taskId&&!s.attempts.at(-1).review);
    if(hasTask&&!taskSnapshots.has(w.owner))taskSnapshots.set(w.owner,new Map(this.s.collaboration.snapshot(w.owner).map(t=>[t.id,t])));
    const tasks=hasTask?taskSnapshots.get(w.owner):undefined;
    const steps=w.plan.steps.map(s=>{
      const a=s.attempts.at(-1),t=a?.taskId?tasks?.get(a.taskId):undefined;
      const task=t?.sourceId===w.owner&&t?.recipientId===s.member?t:undefined;
      return {id:s.id,member:s.member,local:s.executor?.kind,dependsOn:s.dependsOn,attempt:a?.id,taskId:a?.taskId,
        review:a?.review?.decision,taskState:task?.state,revision:task?.revision,reviewable:reviewable(task)};
    });
    const blocked=steps.find(s=>s.review==='blocked');
    const missing=steps.find(s=>s.taskId&&!s.review&&!s.taskState);
    const unconfirmed=steps.find(s=>!s.taskId&&['unavailable','unconfirmed','mismatch'].includes(dispatches.get(s.id)));
    const problem=blocked?{status:'验收阻塞',reason:`步骤 ${blocked.id} 的验收标记为阻塞，请查看验收意见`}
      :missing?{status:'回执待核对',reason:`步骤 ${missing.id} 的已登记回执不可用，请核对原任务`}
      :unconfirmed?{status:'派发待核对',reason:`步骤 ${unconfirmed.id} 的派发${dispatches.get(unconfirmed.id)==='unavailable'?'回执不可读取':dispatches.get(unconfirmed.id)==='mismatch'?'回执不匹配':'结果未确认'}；请核对原回执，不会自动重发`}:null;
    const ready=steps.filter(s=>!s.local&&(!s.attempt||s.review==='revise')).filter(s=>s.dependsOn.every(id=>steps.find(p=>p.id===id)?.review==='accepted'));
    const review=steps.filter(s=>!s.local&&!s.review&&terminal(s.taskState));
    // Preparing or looking up a dispatch does not make transient host changes
    // a new coordination checkpoint. The bound task changes the fingerprint.
    const checkpoint=steps.map(({reviewable:_reviewable,...step})=>step);
    const fingerprint=w.plan.iteration ? hash([currentRound(w.plan),iterationTerminal(w.plan),
      checkpoint.map(({revision:_revision,taskState,...step})=>({...step,terminalState:terminal(taskState)?taskState:undefined}))]) : hash(checkpoint);
    return {fingerprint,ready,review,problem,
      dispatching:steps.some(s=>!s.taskId&&dispatches.get(s.id)==='dispatching'),
      prepared:steps.some(s=>!s.taskId&&dispatches.get(s.id)==='prepared'),
      running:steps.some(s=>!s.review&&s.taskState==='running'),
      queued:steps.some(s=>!s.review&&s.taskState==='queued')};
  }
  autoReviews(w) {
    if (typeof this.s.collaboration.dispatchInlineReview !== 'function') return [];
    return (w.plan.spec.steps ?? []).filter(s => s.mode === 'inline-review' && typeof s.autoReviewMaterial === 'string')
      .filter(s => !w.plan.steps.find(step => step.id === s.id)?.attempts.length)
      .map(s => ({ step: s.id, recipientId: s.member,
        requestKey: hash(['inline-review',w.id,s.id,...(w.plan.generation?[w.plan.generation]:[])]), message: s.autoReviewMaterial }));
  }
  startReview(w,r,review) {
    const {step, ...request}=review;
    const lookup=()=>this.db.prepare('SELECT data FROM work WHERE project=? AND owner=? AND name=?').get(w.project,w.owner,w.name);
    const store=(row,plan)=>{
      const saved=this.db.prepare('UPDATE work SET data=? WHERE project=? AND owner=? AND name=? AND data=?')
        .run(JSON.stringify(plan),w.project,w.owner,w.name,row.data);
      if(saved.changes!==1)throw Error('协作计划已变化');
    };
    const reviewStep=plan=>plan.steps.find(s=>s.id===step);
    // Persist the original dispatch intent before calling the host. A restart
    // treats an unlinked attempt as uncertain; only receipt lookup may follow.
    const row=lookup(),plan=row&&JSON.parse(row.data),s=plan&&reviewStep(plan);
    if(!s||plan.generation!==w.plan.generation||s.attempts.length||hash(plan.spec)!==r.spec)return;
    const attempt={id:request.requestKey,requestKey:request.requestKey,message:request.message,dispatchPhase:'started',reviewOnly:true,autoReview:true};
    s.attempts.push(attempt);
    store(row,plan);
    w.plan=plan;w.data=JSON.stringify(plan);w.progress=undefined;
    const before=()=>{
      if(this.stopped||this.fault)throw Error('自动接续已停止');
      const live=this.records().find(item=>item.id===r.id);
      if(!live?.enabled||live.epoch!==r.epoch)throw Error('自动接续授权已变化');
      const p=JSON.parse(lookup().data),s=reviewStep(p),a=s?.attempts.at(-1);
      if(hash(p.spec)!==r.spec||s?.member!==request.recipientId||a?.id!==request.requestKey||
          a.message!==request.message||a.taskId||!s.dependsOn.every(id=>p.steps.find(d=>d.id===id)?.attempts.at(-1)?.review?.decision==='accepted'))
        throw Error('评审范围、派发记录或前置验收已变化');
    };
    this.reviewInFlight={work:w.id,attempt:attempt.id};
    void Promise.resolve().then(async()=>{
      before();
      const receipt=await this.s.collaboration.dispatchInlineReview({owner:w.owner,projectId:w.project,grantId:r.grantId,...request,before});
      if(this.stopped||this.fault)return;
      // Older hosts omit the two scope fields here; their authorized send is
      // already scope-bound. Background lookup always requires both fields.
      if((receipt?.sourceId===undefined||receipt.sourceId===w.owner)&&
        (receipt?.projectId===undefined||receipt.projectId===w.project))this.attachDispatch(w,s,attempt,receipt);
    }).catch(()=>{
      // A thrown result can still have a durable receipt; inspect the original
      // dispatch after this flight ends. Never invoke the send again here.
    }).finally(()=>{this.reviewInFlight=null;if(!this.stopped)this.tick();});
  }
  revoke(r) {
    const grant=this.s.messages.authorization(r.grantId);
    if(grant&&!grant.revoked)this.s.messages.revoke(r.grantId);
  }
  pause(r,state,reason) {
    // Revoke admission before persisting the paused UI state. A crash between
    // these stores must leave either a revoked grant or a durable pause, never
    // a recoverable queued notice with no remaining owner to cancel it.
    this.revoke(r);
    r.enabled=false;r.state=state;r.reason=reason;r.epoch=randomUUID();this.save(r);
  }
  submit(r) {
    // A crash after crossing into the host must not look like an unstarted intent.
    r.pending.submitting=true;this.save(r);
    let receipt;
    try {
      receipt=this.s.messages.submit(r.pending.request);
    } catch (error) {
      if(error?.code!=='EXTENSION_MESSAGE_REJECTED')throw error;
      this.pause(r,'error','本工作流的接续通知未受理，请核对后恢复');
      return null;
    }
    delete r.pending.submitting;this.save(r);
    return receipt;
  }
  suspendAll(error) {
    this.fault=String(error);
    try{this.s.messages.suspendAdmission?.();}catch{}
    let active=[];
    try {
      active=this.records().filter(r=>r.enabled);
      this.db.exec('BEGIN IMMEDIATE');
      try {
        for(const r of active)this.save({...r,enabled:false,state:'error',reason:'接续服务异常，请核对后手动恢复',epoch:randomUUID()});
        this.db.exec('COMMIT');
      } catch (e) {this.db.exec('ROLLBACK');throw e;}
    } catch { /* When this store is unavailable, still try to revoke host admission. */ }
    for(const r of active)try{this.revoke(r);}catch{}
    // Do not leave pre-fault notifications advertising work we can no longer verify.
    try{this.s.activities?.replace([]);}catch{}
  }
  tick(includeView=false,projectId) {
    if(this.stopped||this.fault)return;
    try {
      const records=this.records(!includeView);
      // Stop monitoring genuinely terminal work after its grant is revoked.
      // Historical records remain readable; missing markers on old records
      // reconcile once. A paused but actionable plan is still monitored.
      const tracked=new Set(records.filter(r=>!r.retired||r.enabled).map(r=>r.id));
      const host=includeView||tracked.size?this.s.host.snapshot():undefined;
      const include=(id,project)=>tracked.has(id)||(includeView&&(!projectId||project===projectId));
      const works=new Map((host?this.works(include,host,includeView?undefined:this.trackedRows(tracked)):[]).map(w=>[w.id,w]));
      const taskSnapshots=new Map();
      for(const r of records) {
        const w=works.get(r.id);
        if(!r.enabled) {
          if(!r.retired) {
            this.revoke(r); // Older partial pause commits must still revoke admission first.
            if(w&&endState(w.plan)) {r.retired=true;this.save(r);}
          }
          continue;
        }
        if(!w||!w.membersValid||hash(w.plan.spec)!==r.spec) {this.pause(r,'blocked','项目、成员或任务范围已变化，请重新确认');continue;}
        if(!w.writeScopeValid) {this.pause(r,'blocked','项目根目录或成员工作目录已变化，请重新确认写入范围');continue;}
        const grant=this.s.messages.authorization(r.grantId);
        if(!grant||grant.revoked) {this.pause(r,'paused','授权已撤销，或用户已停止协调对话');continue;}
        const ended=endState(w.plan);
        if(ended) {
          const reason=ended==='limited'?limitReason(iterationView(w.plan)):ended==='stalled'?'本轮没有可核验的新进展，不再自动接续':
            w.plan.iteration?'全部必需条件已按设定次数验收通过':'本工作流全部步骤已验收';
          r.retired=true;this.pause(r,ended,reason);continue;
        }
        const current=w.progress=this.inspect(w,taskSnapshots);
        if(current.problem) {this.pause(r,'blocked',current.problem.reason);continue;}
        if(r.pending) {
          if(r.pending.submitting) {
            this.pause(r,'error','接续提交未确认，请核对协调对话后手动恢复');continue;
          }
          let receipt=this.s.messages.lookup(r.pending.key);
          const obsolete=current.fingerprint!==r.pending.fingerprint||current.dispatching;
          // The exact submission is persisted before calling the host. Recovery may
          // retry only this same key and payload; a running/uncertain turn is never replayed.
          if(!receipt) {
            if(grant.expiresAt<=this.now()||grant.used>=grant.maxRuns||r.pending.request.expiresAt<=this.now()) {
              this.pause(r,'paused','待发送通知或接续授权已到期，请核查后恢复');continue;
            }
            if(obsolete||r.pending.superseded) {r.pending=null;r.observed=null;this.save(r);continue;}
            receipt=this.submit(r);
            if(!receipt)continue;
          }
          if(receipt.state==='queued'&&!r.pending.superseded&&obsolete) {
            // Record our cancellation intent before cancelling in the host store.
            // A restart can then distinguish supersession from an external stop.
            r.pending.superseded=true;this.save(r);
          }
          if(r.pending.superseded&&['queued','cancelled'].includes(receipt.state)) {
            if(receipt.state==='queued')this.s.messages.cancel(r.pending.key);
            r.pending=null;r.observed=null;r.state=current.dispatching?'dispatching':'waiting';this.save(r);continue;
          }
          if(['queued','running'].includes(receipt.state)) {
            r.state=receipt.state;this.save(r);continue;
          }
          if(receipt.state!=='completed') {this.pause(r,'error','接续未确认完成，请查看协调对话后手动恢复');continue;}
          // Keep the completed receipt durable until its progress decision is saved.
          if(current.fingerprint===r.pending.fingerprint) {
            if(current.dispatching) {r.state='dispatching';this.save(r);continue;}
            r.pending=null;this.pause(r,'stalled','协调轮次结束，但没有验收、返工或派发进展');continue;
          }
          r.pending=null;
        }
        if(grant.expiresAt<=this.now()||grant.used>=grant.maxRuns) {this.pause(r,'paused','本次接续授权已到期或达到次数上限');continue;}
        if(current.dispatching) {r.state='dispatching';r.observed=null;this.save(r);continue;}
        const automatic=this.autoReviews(w).filter(s=>r.autoKeys?.includes(s.requestKey)&&current.ready.some(step=>step.id===s.step));
        const candidate=automatic.find(s=>!w.busyMembers.has(s.recipientId));
        if(candidate&&!this.reviewInFlight){this.startReview(w,r,candidate);continue;}
        const manualReady=current.ready.filter(s=>!automatic.some(a=>a.step===s.id));
        if(!manualReady.length&&!current.review.length) {r.state=current.prepared?'prepared':'waiting';r.observed=null;this.save(r);continue;}
        r.state='ready';
        if(w.ownerInfo.isProcessing) {r.observed=null;this.save(r);continue;}
        if(r.observed!==current.fingerprint) {r.observed=current.fingerprint;r.observedAt=this.now();this.save(r);continue;}
        if(this.now()-r.observedAt<this.delay||this.now()-(r.lastAt??0)<30000) {this.save(r);continue;}
        const key=`continue:${r.id}:${r.epoch}:${++r.seq}`;
        const round=currentRound(w.plan);
        const changes=`${round===undefined?'':`第 ${round} 轮；`}${current.review.length} 项待验收（${[...new Set(current.review.map(s=>s.taskState))].join(',')||'无'}），${manualReady.length} 项 ready；详细任务与回执请查询工作流`;
        const request={grantId:r.grantId,key,values:{changes},expiresAt:this.now()+86400000};
        r.pending={key,request,fingerprint:current.fingerprint};r.lastAt=this.now();r.state='queued';this.save(r);
        this.submit(r);
      }
      // Read-only progress publication must not revoke otherwise valid grants.
      try {this.publish(works,records,taskSnapshots,host);this.progressError=null;}
      catch(error) {
        if(this.progressError!==String(error))console.warn('Project workflow progress unavailable:',String(error));
        this.progressError=String(error);
        try{this.s.activities?.replace([]);}catch{/* Optional hint service unavailable. */}
      }
      return {works,records,taskSnapshots,host};
    } catch(e) {this.suspendAll(e);}
  }
  workflowFacts(works,taskSnapshots=new Map(),requestOwnerOnly=false) {
    const scoped=new Map(),facts=new Map();
    for(const w of works) {
      if(endState(w.plan))continue;
      const attempts=w.plan.steps.flatMap(step=>{const a=step.attempts.at(-1);return a&&!a.review?[{step,a}]:[];});
      if(!attempts.length)continue;
      const group=JSON.stringify([w.project,w.owner]);
      if(!scoped.has(group)) {
        let tasks=taskSnapshots.get(w.owner),requests=[];
        try {
          if(!tasks){tasks=new Map(this.s.collaboration.snapshot(w.owner).map(t=>[t.id,t]));taskSnapshots.set(w.owner,tasks);}
        } catch {tasks=new Map();}
        try {requests=this.s.collaboration.workflowRequests?.({projectId:w.project,owner:w.owner})??[];} catch {/* Optional host fact is temporarily unavailable. */}
        if(!Array.isArray(requests))requests=[];
        scoped.set(group,{tasks,requests});
      }
      const {tasks,requests}=scoped.get(group);
      let running=false,request;
      for(const {step,a} of attempts) {
        let taskId=a.taskId;
        if(!taskId&&!step.executor&&a.requestKey)try {
          const found=this.s.collaboration.lookupDispatchReceipt?.({projectId:w.project,owner:w.owner,requestKey:a.requestKey});
          if(found?.state==='accepted'&&found.receipt?.sourceId===w.owner&&found.receipt.projectId===w.project)
            taskId=verifiedDispatchTask(step,a,found.receipt);
        } catch {/* An unbound attempt by itself is not evidence of running work. */}
        const task=taskId?tasks.get(taskId):undefined;
        const owned=task?.sourceId===w.owner&&task?.recipientId===step.member;
        const local=!!step.executor;
        const activeTask=owned&&task.state==='running';
        if(local?(isWorkLocalRunning(a.id)||a.localReceipt?.state==='completed'):
          (owned&&(['queued','running'].includes(task.state)||(task.state==='completed'&&task.receiptPersisted!==false))))running=true;
        const matching=requests.filter(r=>r&&typeof r.requestId==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(r.requestId)&&
          typeof r.conversationId==='string'&&/^[-a-zA-Z0-9]{1,100}$/.test(r.conversationId)&&(!requestOwnerOnly||r.conversationId===w.owner)&&
          Number.isFinite(r.expiresAt)&&r.expiresAt>this.now()&&(local?
            r.attemptId===a.id&&!r.taskId&&!a.localReceipt&&r.conversationId===w.owner:
            activeTask&&r.taskId===taskId&&!r.attemptId&&r.conversationId===step.member));
        for(const r of matching)if(!request||r.expiresAt<request.expiresAt||
            (r.expiresAt===request.expiresAt&&r.requestId<request.requestId))request=r;
      }
      if(request||running)facts.set(w.id,{request,running:!request&&running});
    }
    return facts;
  }
  publish(works,records,taskSnapshots=new Map(),snapshot) {
    if(!this.s.activities)return;
    const legacy=records.filter(r=>works.has(r.id)&&!endState(works.get(r.id).plan)).sort(enabledFirst).map(r=>{
      const w=works.get(r.id),state=liveState(r);
      return {id:r.id,projectId:w.project,sessionId:w.owner,state,label:`${w.name} · ${labels[state]??state}`};
    });
    const candidates=this.ledgerRows().started;
    const active=candidates.length?this.works(undefined,snapshot,candidates):[];
    const facts=this.workflowFacts(active,taskSnapshots),groups=new Map();
    for(const w of active) {
      const f=facts.get(w.id);if(!f)continue;
      const id=hash(['workflow-progress',w.project,w.owner]);
      if(!groups.has(id))groups.set(id,{id,projectId:w.project,sessionId:w.owner,running:0,confirmation:0,sessions:new Map()});
      const g=groups.get(id);
      if(f.request){g.confirmation++;const id=f.request.conversationId;g.sessions.set(id,(g.sessions.get(id)??0)+1);}
      else if(f.running)g.running++;
    }
    const summaries=[...groups.values()].sort((a,b)=>Number(!!b.confirmation)-Number(!!a.confirmation)).map(({running,confirmation,sessions,...g})=>
      ({...g,label:'工作流',state:confirmation?'confirmation':'running',progress:{resourceId:'ashub-project-progress',running,confirmation,
        ...(confirmation?{approvalSessions:[...sessions].map(([sessionId,count])=>({sessionId,count}))}:{})}}));
    this.s.activities.replace([...summaries,...legacy].slice(0,100));
  }
  planPage(all,records,requestedPage,history,facts=new Map()) {
    const active=[],ended=[];
    for(const w of all)(endState(w.plan)?ended:active).push(w);
    const works=history?ended:active.sort((a,b)=>Number(!!facts.get(b.id)?.request)-Number(!!facts.get(a.id)?.request)||enabledFirst(records.get(a.id),records.get(b.id)));
    const pages=Math.max(1,Math.ceil(works.length/pageSize));
    const page=Number.isSafeInteger(requestedPage)?Math.min(pages-1,Math.max(0,requestedPage)):0;
    return {active,ended,pages,page,rows:works.slice(page*pageSize,(page+1)*pageSize)};
  }
  selectionKey(w,r) {
    // Historical attempts and host tasks outlive this ledger. The plan's stored
    // revision changes in the same transaction as its archived rounds.
    return hash([w.id,w.data,r??null]);
  }
  assertDeleteReady(w) {
    // A legacy direct send has no last-moment admission check at the host.
    // Once it returns, deleting the ledger need not wait for the member task.
    if(w.plan.steps.some(s=>s.attempts.some(a=>isUnguardedWorkDispatching(a.id))))
      throw Error(`计划 ${w.name} 的旧式派发正在提交；请在派发返回后刷新再删除。`);
  }
  prepareDelete(input,scope) {
    const projectId=scope.projectId;
    if(!projectId||!input||Object.keys(input).some(k=>!['page','list','keys'].includes(k))||
        typeof input.page!=='string'||!/^\d{1,9}$/.test(input.page)||!['history','current'].includes(input.list)||
        !Array.isArray(input.keys)||!input.keys.length||input.keys.length>pageSize||
        Array.from(input.keys).some(k=>typeof k!=='string'||!/^[a-f0-9]{64}$/.test(k))||new Set(input.keys).size!==input.keys.length)
      throw Error('请在桌面项目进度中选择当前页可删除的计划');
    const history=input.list==='history',page=Number(input.page),keys=[...input.keys];
    const eligible=()=>{
      if(this.stopped)throw Error('计划账本暂不可用');
      const records=new Map(this.records().map(r=>[r.id,r]));
      const all=this.works((_id,p)=>p===projectId);
      const view=this.planPage(all,records,page,history,history||this.fault?undefined:this.workflowFacts(all));
      const byKey=new Map(view.rows.map(w=>{const record=records.get(w.id);return [this.selectionKey(w,record),{...w,record}];}));
      return keys.map(key=>{
        const w=byKey.get(key);
        if(!w)throw Error('所选计划已变化或不再可删除，请刷新后重新选择');
        return w;
      });
    };
    const selected=eligible();
    selected.forEach(w=>this.assertDeleteReady(w));
    return {preview:{title:`永久删除 ${selected.length} 个协作计划`,fields:[
      {label:'项目',value:selected[0].projectName},
      {label:'计划 · 协调对话',value:selected.map(w=>`${w.name} · ${w.ownerInfo.title ? `${w.ownerInfo.title}（${w.owner}）` : w.owner}`).join('\n')},
      {label:'影响',value:'永久删除所选计划、轮次、验收记录及其结论索引，不可撤销。会撤销这些计划的自动接续并停止待发的接续通知；不会取消已开始的任务，不会删除对话、文件或任务回执。'},
    ]},execute:(_grant,context)=>{
      if(context?.projectId!==projectId)throw Error('项目范围已变化，请重新确认');
      this.db.exec('BEGIN IMMEDIATE');
      let result, revoked=false;
      try {
        const delWork=this.db.prepare('DELETE FROM work WHERE project=? AND owner=? AND name=? AND data=?');
        const delRounds=this.db.prepare('DELETE FROM work_rounds WHERE project=? AND owner=? AND name=?');
        const delContinuation=this.db.prepare('DELETE FROM continuation WHERE id=?');
        const current=eligible();
        current.forEach(w=>this.assertDeleteReady(w));
        const grants=[];
        for(const {record:r} of current)if(r) {
          if(typeof r.grantId!=='string'||!r.grantId)throw Error('无法确认本计划的接续授权；整批未删除。');
          try {
            const grant=this.s.messages.authorization(r.grantId);
            if(grant&&grant.revoked!==true)grants.push(r.grantId);
          } catch {throw Error('无法读取接续授权；整批未删除。');}
        }
        // Revoke durably before deleting the only record of the grant. If the
        // process stops or SQL rolls back, already revoked grants stay revoked;
        // the normal scheduler reconciles those plans without replaying them.
        for(const grant of new Set(grants))try {
          this.s.messages.revoke(grant);
          if(this.s.messages.authorization(grant)?.revoked!==true)throw Error('Revocation unconfirmed');
          revoked=true;
        } catch {throw Error('接续授权撤销未确认，整批未删除；部分接续可能已停止，请刷新后核对。');}
        for(const w of current) {
          const tuple=[w.project,w.owner,w.name];
          delRounds.run(...tuple);delContinuation.run(w.id);
          if(delWork.run(...tuple,w.data).changes!==1)throw Error('计划已变化，请重新确认');
        }
        result=this.view(page,{...scope,...context,projectId},history,true);
        this.db.exec('COMMIT');
      } catch(error) {
        this.db.exec('ROLLBACK');
        if(revoked)throw Error(`计划删除未提交；已撤销的接续保持停止。${String(error?.message??error)}`);
        throw error;
      }
      if(!this.fault)try {
        const works=new Map(this.works().map(w=>[w.id,w]));
        this.publish(works,this.records());
      } catch {/* The next poll reconciles derived activity hints. */}
      // SQLite data_version only tracks other connections' writes.
      this.mobileVersion=undefined;
      try{this.syncMobileResources();}catch{/* Optional discovery is retried by the regular poll. */}
      return result;
    }};
  }
  view(requestedPage=0,{projectId,locale}={},history=false,passive=false) {
    const snapshot=passive?undefined:this.tick(true,projectId), scoped=(_id,p)=>!projectId||p===projectId;
    let records,all,projectName;
    try {
      records=new Map((snapshot?.records??this.records()).map(r=>[r.id,r]));
      const host=snapshot?.host??this.s.host.snapshot();
      all=snapshot?[...snapshot.works.values()].filter(w=>scoped(w.id,w.project)):this.works(scoped,host);
      projectName=host.projects.find(p=>p.id===projectId)?.name;
    } catch(error) {
      if(!this.fault)throw error;
      return {refresh:true,actions:[],rows:[],note:'自动接续已停止：'+this.fault};
    }
    // No filters remain after the last record is deleted. Return to the live
    // project list so the next registered plan appears without reopening it.
    if(history===null)history=all.length>0&&all.every(w=>endState(w.plan));
    if(projectId&&!all.length)history=false;
    const taskSnapshots=snapshot?.taskSnapshots??new Map();
    const facts=projectId&&!history&&!this.fault?this.workflowFacts(all,taskSnapshots):new Map();
    const {active,ended,pages,page,rows}=this.planPage(all,records,requestedPage,history,facts);
    const actions=[],nav=(id,label,p)=>action(id,label,{page:String(p),...(history?{list:'history'}:{})});
    if(page>0)actions.push(nav('page-prev','上一页',page-1));
    if(page+1<pages)actions.push(nav('page-next','下一页',page+1));
    if(history)actions.push(action('page-current','返回当前计划',{page:'0'}));
    else if(ended.length)actions.push(action('page-history',`已结束（${ended.length}）`,{page:'0'}));
    let note='开启后，有待验收交付或就绪步骤时唤起协调对话，不改变工具权限。';
    if(projectId&&rows.length)note='';
    else if(history)note=`已结束（${ended.length}）`;
    else if(!active.length&&ended.length)note='当前没有进行中的协作计划。';
    else if(projectId&&!all.length)note=locale==='en'
      ? 'No collaboration plans for this project yet. A plan will appear here once the coordinating conversation registers it.'
      : '这个项目还没有协作计划。协调对话登记计划后，进度会显示在这里。';
    if(this.fault)note='自动接续已停止：'+this.fault;
    // Polls request the default view. Freeze history (including page zero) as well as later active pages.
    const viewRows=rows.map(w=>{
      const stored=records.get(w.id),r=this.visibleContinuation(stored),iteration=iterationView(w.plan),outcome=endState(w.plan),state=outcome??liveState(r);
      const values={id:w.id,epoch:stored?.epoch??'',page:String(page)};
      const scopeIssue=!w.membersValid?'当前有成员不可用或文字评审未授权':!w.writeScopeValid?'项目根目录或成员工作目录已变化，请重新确认写入范围':undefined;
      const localSteps=projectId&&!outcome?localProgress(w.plan):[];
      let progress=w.progress;
      if(!progress&&!outcome&&!this.fault&&(projectId||!scopeIssue)) {
        try {progress=this.inspect(w,taskSnapshots,!passive);}
        catch {progress={ready:[],review:[],problem:{status:'回执待核对',reason:'任务状态暂不可读取'}};}
      }
      const selectionKey=projectId ? this.selectionKey(w,stored) : undefined;
      const rowActions=this.fault||outcome||r?.state==='unknown'?[]:r?.enabled?[action('pause','暂停接续',values)]:
        !scopeIssue&&!progress?.problem?[action('enable',state==='off'?'开启自动接续':'恢复接续',values)]:[];
      const request=facts.get(w.id)?.request;
      let status=request?(locale==='en'?'Needs your confirmation':'待你确认'):outcome==='limited'?limitReason(iteration):outcome==='stalled'?'迭代已停止，无新进展':
        projectId&&progress?taskStatus(w,progress,localSteps):labels[state]??state;
      const owner=w.ownerInfo.title||w.owner;
      const localDetail=localSteps.map(s=>s.status===status?s.hint:`${s.status}：${s.hint}`);
      const rounds=iteration ? [roundSummary(iteration),
        ...(outcome==='limited'?[status]:[]),
        ...iteration.history.slice(-3).reverse().map(round=>`第 ${round.round} 轮：${round.repeated?'重复证据':{met:'已达标',progress:'有新进展',stalled:'无进展'}[round.outcome]}`)] : [];
      const problem=scopeIssue??progress?.problem?.reason;
      // Keep the historical reason in the ledger, but do not ask the user to
      // resolve a blocker that has already cleared.
      const previousReason=r?.state==='blocked'?null:r?.reason;
      const prior=previousReason&&previousReason!==problem?`上次接续：${previousReason}`:null;
      const approvalNote=request?(locale==='en'?'A linked workflow step is waiting for your approval. Open the original request to review.':'关联步骤正在等待你的批准，请打开原请求核对。'):null;
      const pendingReview=progress?.review?.filter(s=>s.reviewable).length??0;
      const reviewDetail=pendingReview&&status!=='待协调验收'?`${pendingReview} 项待协调验收`:null;
      const detail=projectId?[w.plan.goal,approvalNote,`协调对话：${owner} · 自动接续：${continuationStatus(r,outcome)}`,problem,prior,reviewDetail,...rounds,...localDetail]
        :[`${w.projectName} · ${owner}`,w.plan.goal,problem??previousReason,...rounds];
      if(iteration && state==='off' && !projectId) status=`第 ${iteration.round} 轮 · ${status}`;
      return {rowId:w.id,title:w.name,conversationId:request?.conversationId??w.owner,status,detail:detail.filter(Boolean).join('\n'),actions:rowActions,
        ...(request?{approvalRequestId:request.requestId}:{}),
        ...(selectionKey?{selectionKey}:{}),...(projectId&&rowActions.length?{primaryAction:rowActions[0].id}:{})};
    });
    return {refresh:!history&&page===0,actions,note:[note,pages>1?`第 ${page+1}/${pages} 页`:''].filter(Boolean).join(' · '),rows:viewRows,
      ...(projectId?{title:locale==='en'?'Workflows':'工作流',...(projectName?{subtitle:projectName}:{})}:{}),
      ...(projectId&&all.length?{filters:[
        {action:'page-current',label:locale==='en'?'Current':'当前计划',count:active.length,active:!history},
        {action:'page-history',label:locale==='en'?'Ended':'已结束',count:ended.length,active:history},
      ]}:{}),
      ...(viewRows.some(row=>row.selectionKey)?{selection:{action:'delete-plans',values:{page:String(page),list:history?'history':'current'}}}:{})};
  }
  prepare(actionId,input,scope={}) {
    if(actionId==='delete-plans')return this.prepareDelete(input,scope);
    const page=Number(input.page);
    const inHistory=actionId==='page-history'||(['page-prev','page-next'].includes(actionId)&&input.list==='history');
    const view=context=>this.view(page,{...scope,...context,projectId:scope.projectId},inHistory,true);
    // Keep 'page' for already-rendered legacy panels.
    if(['page','page-prev','page-next','page-history','page-current'].includes(actionId))return {execute:(_grant,context)=>view(context)};
    const check=()=>{
      if(this.fault||this.stopped)throw Error('接续服务不可用');
      const works=this.works(),records=this.records();
      const w=works.find(w=>w.id===input.id&&(!scope.projectId||w.project===scope.projectId)),r=records.find(r=>r.id===input.id);
      if(!w||(r?.epoch??'')!==input.epoch||(actionId==='pause'?!r?.enabled:!w.membersValid))throw Error('工作或配置已变化，请刷新');
      if(actionId==='enable') {
        if(!w.writeScopeValid)throw Error('项目根目录或成员工作目录已变化，请重新确认写入范围');
        const ended=endState(w.plan);
        if(ended==='completed')throw Error('本工作流已全部验收，无需接续');
        if(ended)throw Error('迭代已停止，不能恢复原计划的自动接续');
        const {problem}=this.inspect(w);
        if(problem)throw Error(problem.reason);
        const enabled=new Set(records.filter(r=>r.enabled).map(r=>r.id));
        if(works.some(other=>other.owner===w.owner&&other.id!==w.id&&enabled.has(other.id)&&(other.plan.iteration||w.plan.iteration)))
          throw Error('同一协调对话已经有自动接续的计划，请先暂停原计划');
      }
      return {w,r};
    };
    const {w}=check();
    if(actionId==='pause')return {execute:(_grant,context)=>{const {r}=check();this.pause(r,'paused','用户暂停自动接续；当前执行不会被强行中断');return view(context);}};
    if(actionId!=='enable')throw Error('不支持的操作');
    const spec=hash(w.plan.spec),generation=w.plan.generation;
    const selected=this.autoReviews(w);
    const reviews=selected.map(({step:_step,...review})=>review);
    const keys=selected.map(r=>r.requestKey);
    const grant={...(reviews.length?{inlineReviews:reviews}:{}),targetId:w.owner,projectId:w.project,label:`项目接续 · ${w.name}`,template:`工作流 ${w.name} 有待处理状态。先用 project_work_status 核对最新状态，仅推进用户已授权的本工作流。读取实际成果后 review；完成回复不等于验收。失败或不确定结果先核查，不重复运行；存在必须由用户决定的阻塞时记录 blocked 并停止。不要扩大目标或自动新建工作流。\n变化提示（以工具读取为准）：\n{{changes}}`,variables:['changes'],minIntervalMs:30000,maxRuns:64,expiresAt:this.now()+7*86400000,pauseOnStop:true,recoverQueued:true};
    return {authorization:grant,preview:{title:'开启项目自动接续',fields:[{label:'工作目标',value:w.plan.goal},{label:'接续方式',value:'只在协调对话空闲时处理新交付或就绪步骤；最多64次，7天有效。无进展、运行异常或用户停止时暂停。不自动批准工具操作。'},
      ...(reviews.length?[{label:'自动派发文字评审',value:`依赖验收后直接向已授权的文字评审成员发送下列 ${reviews.length} 项原文，每项只发一次；不追加文件、历史或交付物，不自动验收。`}]:[])]},execute:(grantId,context)=>{
      const latest=check();if(latest.w.plan.generation!==generation||hash(latest.w.plan.spec)!==spec||(keys.length&&hash(this.autoReviews(latest.w).map(r=>r.requestKey))!==hash(keys)))throw Error('工作范围或文字评审步骤已变化，请重新确认');
      if(latest.r?.pending&&this.s.messages.lookup(latest.r.pending.key)?.state==='running')throw Error('上一轮接续尚在运行，请稍后恢复');
      if(latest.r)this.s.messages.revoke(latest.r.grantId);
      this.save({id:w.id,spec,enabled:true,grantId,epoch:randomUUID(),seq:0,state:'ready',reason:'',pending:null,autoKeys:keys});
      this.tick(); // An explicitly approved enable action, not a panel read.
      return view(context);
    }};
  }
  // Mobile sees only a shared coordinator's ledger summary, never the desktop
  // control panel. Reading this projection must not tick the scheduler, recover
  // receipts, or expose goals, review text, paths or grants.
  mobileProgress(project,owner,list='current',page=0) {
    if(!this.mobileOwner(project,owner))throw Error('该项目协调对话已不可用');
    if(!['current','ended'].includes(list)||!Number.isSafeInteger(page)||page<0)throw Error('无效的进度页');
    const limit=24, selected=[];let current=0,ended=0;
    const automation=this.fault?null:this.db.prepare("SELECT json_extract(data,'$.enabled') AS enabled,json_extract(data,'$.state') AS state,json_extract(data,'$.grantId') AS grantId FROM continuation WHERE id=?");
    // Some supported Electron releases predate StatementSync.iterate().
    const query=this.db.prepare('SELECT rowid,name,data FROM work WHERE project=? AND owner=? AND rowid<? ORDER BY rowid DESC LIMIT 24');
    function *records(){let before=Number.MAX_SAFE_INTEGER;for(;;){const rows=query.all(project,owner,before);yield*rows;if(rows.length<limit)return;before=rows.at(-1).rowid;}}
    for(const r of records()) {
      const p=JSON.parse(r.data),outcome=endState(p),index=outcome?ended++:current++;
      if(!!outcome!==(list==='ended')||Math.floor(index/limit)!==page)continue;
      const i=iterationView(p), decisions=p.steps.map(s=>s.attempts.at(-1)?.review?.decision);
      const id=hash([project,owner,r.name]);
      // This resource is shared only as its coordinator. Do not infer sharing
      // of a member from project membership or emit any approval identifiers.
      const grant=outcome?null:this.visibleContinuation(automation?.get(id));
      selected.push({work:{id,project,owner,plan:p},row:{title:r.name,status:outcome==='limited'?limitReason(i):
        outcome==='stalled'?'迭代已停止，无新进展':outcome==='completed'?'已完成':decisions.includes('blocked')?'验收阻塞':decisions.includes('revise')?'等待返工':'当前计划',
        detail:[i&&roundSummary(i),`已验收步骤 ${decisions.filter(x=>x==='accepted').length}/${p.steps.length}`,!outcome&&`自动接续：${this.fault?'不可用':continuationStatus(grant)}`].filter(Boolean).join('\n'),actions:[]}});
    }
    const count=list==='ended'?ended:current, nav=(label,target,p=0)=>action('browse',label,{list:target,page:String(p)});
    const actions=[list==='ended'?nav(`返回当前（${current}）`,'current'):nav(`已结束（${ended}）`,'ended')];
    if(page>0)actions.push(nav('上一页',list,Math.min(page-1,Math.max(0,Math.ceil(count/limit)-1))));
    if((page+1)*limit<count)actions.push(nav('下一页',list,page+1));
    actions.push(nav('刷新',list,page));
    const facts=this.fault?new Map():this.workflowFacts(selected.map(({work})=>work),new Map(),true);
    const rows=selected.map(({work,row})=>{
      const fact=facts.get(work.id);
      if(fact?.request?.conversationId===owner)row.status='需在桌面确认';
      else if(fact?.running&&row.status==='当前计划')row.status='进行中';
      return row;
    });
    return {refresh:false,title:'工作流',note:`${list==='ended'?'已结束':'当前计划'} · ${count} 项`+(selected.length?'':count?' · 此页已变化':' · 暂无记录')+(this.fault?' · 自动接续不可用，仅可查看进度':''),rows,actions};
  }
  mobileOwner(project,owner) {
    // The scheduler can stop while the durable ledger remains readable.
    // Keep the live project/owner check independent of automation state.
    if(this.stopped)return null;
    const snapshot=this.s.host.snapshot();
    return snapshot.projects.some(p=>p.id===project&&p.sessionIds.includes(owner))&&snapshot.sessions.some(s=>s.instanceId===owner&&s.kind==='agent'&&!s.readOnlyContext&&!s.projectWorker)?owner:null;
  }
  syncMobileResources() {
    if(!this.s.interactions||this.stopped)return;
    // Plans are created by other SQLite connections. Idle polling only reads
    // data_version; the discovery query uses the (project,owner,name) index.
    const version=this.db.prepare('PRAGMA data_version').get().data_version;
    if(this.mobileVersion===version)return;
    const live=new Set(); this.mobileResources??=new Map();
    for(const {project,owner} of this.db.prepare('SELECT DISTINCT project,owner FROM work').all()) {
      const id=`progress-${project}-${owner}`;
      if(!/^[a-z0-9-]{1,80}$/.test(id)||!/^[a-f0-9]{4,32}$/.test(owner))continue;
      live.add(id);if(this.mobileResources.has(id))continue;
      this.mobileResources.set(id,this.s.interactions.register(id,{
        remote:{conversationId:()=>this.mobileOwner(project,owner),actions:['browse'],placement:{kind:'project-progress',projectId:project}},
        view:()=>this.mobileProgress(project,owner),
        prepare:(a,v)=>{if(a!=='browse'||!v||Object.keys(v).some(k=>!['page','list'].includes(k))||!['current','ended'].includes(v.list)||typeof v.page!=='string'||!/^\d{1,9}$/.test(v.page))throw Error('仅支持浏览进度');return {execute:()=>this.mobileProgress(project,owner,v.list,Number(v.page))};},
      }));
    }
    for(const [id,dispose] of this.mobileResources)if(!live.has(id)){dispose();this.mobileResources.delete(id);}
    this.mobileVersion=version;
  }
  start() {
    this.dispose=this.s.collaboration.subscribe(()=>this.tick());
    const poll=()=>{
      this.tick();
      // Discovery is optional: failure must not crash the host or stop desktop work.
      try {this.syncMobileResources();this.mobileError=null;} catch(e) {
        if(this.mobileError!==String(e))console.warn('Project progress discovery unavailable:',String(e));
        this.mobileError=String(e);
      }
    };
    this.timer=setInterval(poll,2000);this.timer.unref?.();poll();
  }
  stop() {if(this.stopped)return;this.stopped=true;clearInterval(this.timer);this.dispose?.();for(const dispose of this.mobileResources?.values()??[])dispose();this.db.close();}
}
export default function activate(ctx) {
  const runtime=new Continuation(ctx.services);
  // Preserve the original resource for older clients and existing references.
  const legacy=ctx.services.interactions.register('continuation',{view:()=>runtime.view(0,{},false,true),prepare:(a,v)=>runtime.prepare(a,v)});
  const progress=ctx.services.interactions.register('ashub-project-progress',{
    projectScoped:true,placement:'project-progress',view:context=>runtime.view(0,context,context?.projectId?null:false,true),prepare:(a,v,context)=>runtime.prepare(a,v,context),
  });
  ctx.onDispose(()=>{progress();legacy();runtime.stop();});runtime.start();
}
