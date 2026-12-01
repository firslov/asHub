import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { validWriteDirectory, writeDutyConflict } from './work.mjs';

function availableWorkflowMember(member) {
  if (member.backendUnavailable) return false;
  if (member.projectTaskProfile === 'inline-review') return member.projectWorker === true && member.projectTaskAuthorized === true;
  return !member.projectWorker && !member.readOnlyContext && (!member.kind || member.kind === 'agent');
}

const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const terminal = x => ['completed','failed','cancelled','interrupted'].includes(x);
const action = (id,label,values={}) => ({id,label,values});
const pageSize = 100;
const finished = plan => plan.steps.every(s=>s.attempts.at(-1)?.review?.decision==='accepted');
const enabledFirst = (a,b) => Number(!!b?.enabled)-Number(!!a?.enabled);
const labels = {off:'自动接续未开启',waiting:'等待成员交付',ready:'待协调验收',queued:'等待协调者空闲',running:'正在协调处理',paused:'已暂停',blocked:'等待你的决定',completed:'已完成',stalled:'无进展，已暂停',error:'接续异常，已暂停'};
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
    this.db.exec('PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS work (project TEXT, owner TEXT, name TEXT, data TEXT NOT NULL, PRIMARY KEY(project,owner,name)); CREATE TABLE IF NOT EXISTS continuation (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  }
  records() { return this.db.prepare('SELECT data FROM continuation').all().map(r=>JSON.parse(r.data)); }
  save(r) { this.db.prepare('INSERT INTO continuation VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data WHERE data<>excluded.data').run(r.id,JSON.stringify(r)); }
  works() {
    const snapshot=this.s.host.snapshot(), groups=new Map(snapshot.projects.map(p=>[p.id,p])), sessions=new Map(snapshot.sessions.map(s=>[s.instanceId,s]));
    return this.db.prepare('SELECT project,owner,name,data FROM work ORDER BY rowid DESC').all().flatMap(row=>{
      const project=groups.get(row.project),owner=sessions.get(row.owner);
      if(!project?.sessionIds.includes(row.owner)||!owner||owner.kind!=='agent'||owner.readOnlyContext||owner.projectWorker)return [];
      const plan=JSON.parse(row.data),id=hash([row.project,row.owner,row.name]);
      const membersValid=plan.steps.every(s=>{
        if(s.executor)return true;
        const member=sessions.get(s.member);
        return project.sessionIds.includes(s.member)&&member&&availableWorkflowMember(member)&&
          (s.mode!=='inline-review'||member.projectTaskProfile==='inline-review');
      });
      const writeScopeValid=plan.steps.every(s=>s.attempts.at(-1)?.review?.decision==='accepted'||
        (!writeDutyConflict(s,sessions.get(s.member),project.cwd,plan.spec.writeRoot)&&
          (!s.writePaths?.length||validWriteDirectory(project.cwd,sessions.get(s.member)?.cwd,plan.spec.writeRoot))));
      return [{...row,plan,id,ownerInfo:owner,projectName:project.name,membersValid,writeScopeValid,
        busyMembers:new Set(plan.steps.map(s=>s.member).filter(id=>sessions.get(id)?.isProcessing))}];
    });
  }
  inspect(w) {
    const hasTask=w.plan.steps.some(s=>s.attempts.at(-1)?.taskId);
    const tasks=new Map(hasTask?this.s.collaboration.snapshot(w.owner).map(t=>[t.id,t]):[]);
    const steps=w.plan.steps.map(s=>{const a=s.attempts.at(-1);const t=a?.taskId?tasks.get(a.taskId):undefined;return {id:s.id,member:s.member,local:s.executor?.kind,dependsOn:s.dependsOn,attempt:a?.id,taskId:a?.taskId,review:a?.review?.decision,taskState:t?.state,revision:t?.revision};});
    const mismatch=steps.some(s=>s.taskId&&!s.review&&!tasks.has(s.taskId));
    const blocked=steps.some(s=>s.review==='blocked');
    const ready=steps.filter(s=>!s.local&&(!s.attempt||s.review==='revise')).filter(s=>s.dependsOn.every(id=>steps.find(p=>p.id===id)?.review==='accepted'));
    const review=steps.filter(s=>!s.local&&!s.review&&terminal(s.taskState));
    const unknown=steps.some(s=>!s.local&&s.attempt&&!s.taskId&&!(this.reviewInFlight?.work===w.id&&this.reviewInFlight.step===s.id));
    return {fingerprint:hash(steps),steps,ready,review,finished:finished(w.plan),blocked:blocked||mismatch||unknown};
  }
  autoReviews(w) {
    if (typeof this.s.collaboration.dispatchInlineReview !== 'function') return [];
    return (w.plan.spec.steps ?? []).filter(s => s.mode === 'inline-review' && typeof s.autoReviewMaterial === 'string')
      .filter(s => !w.plan.steps.find(step => step.id === s.id)?.attempts.length)
      .map(s => ({ step: s.id, recipientId: s.member, requestKey: hash(['inline-review',w.id,s.id]), message: s.autoReviewMaterial }));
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
    const row=lookup(),plan=JSON.parse(row.data),s=reviewStep(plan);
    if(s.attempts.length||hash(plan.spec)!==r.spec)return;
    s.attempts.push({id:request.requestKey,requestKey:request.requestKey,message:request.message,reviewOnly:true,autoReview:true});
    store(row,plan);
    const before=()=>{
      if(this.stopped||this.fault)throw Error('自动接续已停止');
      const live=this.records().find(item=>item.id===r.id);
      if(!live?.enabled||live.epoch!==r.epoch)throw Error('自动接续授权已变化');
      const p=JSON.parse(lookup().data),s=reviewStep(p),a=s?.attempts.at(-1);
      if(hash(p.spec)!==r.spec||s?.member!==request.recipientId||a?.id!==request.requestKey||
          a.message!==request.message||a.taskId||!s.dependsOn.every(id=>p.steps.find(d=>d.id===id)?.attempts.at(-1)?.review?.decision==='accepted'))
        throw Error('评审范围、派发记录或前置验收已变化');
    };
    this.reviewInFlight={work:w.id,step};
    void Promise.resolve().then(async()=>{
      before();
      const receipt=await this.s.collaboration.dispatchInlineReview({owner:w.owner,projectId:w.project,grantId:r.grantId,...request,before});
      if(this.stopped)return;
      if(receipt?.recipientId!==request.recipientId||receipt.requestKey!==request.requestKey||typeof receipt.taskId!=='string'||
          receipt.messageDigest!==createHash('sha256').update(request.message).digest('hex'))throw Error('评审派发未确认');
      const row=lookup(),p=JSON.parse(row.data),a=reviewStep(p)?.attempts.at(-1);
      if(a?.id!==request.requestKey||a.message!==request.message||(a.taskId&&a.taskId!==receipt.taskId))throw Error('评审派发记录已变化');
      if(!a.taskId){a.taskId=receipt.taskId;store(row,p);}
    }).catch(()=>{
      if(this.stopped||this.fault)return;
      try {
        const live=this.records().find(item=>item.id===r.id);
        if(live?.enabled&&live.epoch===r.epoch)this.pause(live,'blocked','自动评审派发未确认；请核对原回执，不会自动重发');
      } catch(error){this.suspendAll(error);}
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
  }
  tick(includeView=false) {
    if(this.stopped||this.fault)return;
    try {
      const records=this.records();
      // A periodic tick with no continuation records does not need to parse any plan.
      // Paused records still reconcile old grants, and the activity list keeps
      // its existing paused rows when there are records to display.
      const works=new Map((includeView||records.length?this.works():[]).map(w=>[w.id,w]));
      for(const r of records) {
        if(!r.enabled) {this.revoke(r);continue;} // Reconcile older partial pause commits on startup.
        const w=works.get(r.id);
        if(!w||!w.membersValid||hash(w.plan.spec)!==r.spec) {this.pause(r,'blocked','项目、成员或任务范围已变化，请重新确认');continue;}
        if(!w.writeScopeValid) {this.pause(r,'blocked','项目根目录或成员工作目录已变化，请重新确认写入范围');continue;}
        const grant=this.s.messages.authorization(r.grantId);
        if(!grant||grant.revoked) {this.pause(r,'paused','授权已撤销，或用户已停止协调对话');continue;}
        const current=this.inspect(w);
        if(r.pending) {
          if(r.pending.submitting) {
            this.pause(r,'error','接续提交未确认，请核对协调对话后手动恢复');continue;
          }
          let receipt=this.s.messages.lookup(r.pending.key);
          // The exact submission is persisted before calling the host. Recovery may
          // retry only this same key and payload; a running/uncertain turn is never replayed.
          if(!receipt) {
            if(grant.expiresAt<=this.now()||grant.used>=grant.maxRuns||r.pending.request.expiresAt<=this.now()) {
              this.pause(r,'paused','待发送通知或接续授权已到期，请核查后恢复');continue;
            }
            if(current.fingerprint!==r.pending.fingerprint) {r.pending=null;this.save(r);continue;}
            receipt=this.submit(r);
            if(!receipt)continue;
          }
          if(receipt.state==='queued'&&!r.pending.superseded&&(current.fingerprint!==r.pending.fingerprint||current.blocked||current.finished)) {
            // Record our cancellation intent before cancelling in the host store.
            // A restart can then distinguish supersession from an external stop.
            r.pending.superseded=true;this.save(r);
          }
          if(r.pending.superseded&&['queued','cancelled'].includes(receipt.state)) {
            if(receipt.state==='queued')this.s.messages.cancel(r.pending.key);
            r.pending=null;r.observed=null;this.save(r);continue;
          }
          if(['queued','running'].includes(receipt.state)) {
            r.state=receipt.state;this.save(r);continue;
          }
          if(receipt.state!=='completed') {this.pause(r,'error','接续未确认完成，请查看协调对话后手动恢复');continue;}
          // Keep the completed receipt durable until its progress decision is saved.
          const before=r.pending.fingerprint;r.pending=null;
          if(current.fingerprint===before) {this.pause(r,'stalled','协调轮次结束，但没有验收、返工或派发进展');continue;}
        }
        if(current.finished) {this.pause(r,'completed','本工作流全部步骤已验收');continue;}
        if(current.blocked) {this.pause(r,'blocked','存在明确阻塞、成员回执缺失或派发结果待确认');continue;}
        if(grant.expiresAt<=this.now()||grant.used>=grant.maxRuns) {this.pause(r,'paused','本次接续授权已到期或达到次数上限');continue;}
        const automatic=this.autoReviews(w).filter(s=>r.autoKeys?.includes(s.requestKey)&&current.ready.some(step=>step.id===s.step));
        const candidate=automatic.find(s=>!w.busyMembers.has(s.recipientId));
        if(candidate&&!this.reviewInFlight){this.startReview(w,r,candidate);continue;}
        const manualReady=current.ready.filter(s=>!automatic.some(a=>a.step===s.id));
        if(!manualReady.length&&!current.review.length) {r.state='waiting';r.observed=null;this.save(r);continue;}
        r.state='ready';
        if(w.ownerInfo.isProcessing) {r.observed=null;this.save(r);continue;}
        if(r.observed!==current.fingerprint) {r.observed=current.fingerprint;r.observedAt=this.now();this.save(r);continue;}
        if(this.now()-r.observedAt<this.delay||this.now()-(r.lastAt??0)<30000) {this.save(r);continue;}
        const key=`continue:${r.id}:${r.epoch}:${++r.seq}`;
        const changes=`${current.review.length} 项待验收（${[...new Set(current.review.map(s=>s.taskState))].join(',')||'无'}），${manualReady.length} 项 ready；详细任务与回执请查询工作流`;
        const request={grantId:r.grantId,key,values:{changes},expiresAt:this.now()+86400000};
        r.pending={key,request,fingerprint:current.fingerprint};r.lastAt=this.now();r.state='queued';this.save(r);
        this.submit(r);
      }
      this.publish(works,records);
      return {works,records};
    } catch(e) {this.suspendAll(e);}
  }
  publish(works,records) {
    this.s.activities?.replace(records.filter(r=>works.has(r.id)).sort(enabledFirst).slice(0,100).map(r=>({id:r.id,projectId:works.get(r.id).project,sessionId:works.get(r.id).owner,state:r.state,label:`${works.get(r.id).name} · ${labels[r.state]??r.state}`})));
  }
  view(requestedPage=0,{projectId,locale}={}) {
    const snapshot=this.tick(true),records=new Map((snapshot?.records??this.records()).map(r=>[r.id,r]));
    const works=(snapshot?[...snapshot.works.values()]:this.works()).filter(w=>!projectId||w.project===projectId).sort((a,b)=>enabledFirst(records.get(a.id),records.get(b.id)));
    if(projectId&&!works.length)return {refresh:true,actions:[],rows:[],note:locale==='en'
      ? 'No collaboration plans for this project yet. A plan will appear here once the coordinating conversation registers it.'
      : '这个项目还没有协作计划。协调对话登记计划后，进度会显示在这里。'};
    const pages=Math.max(1,Math.ceil(works.length/pageSize));
    const page=Number.isSafeInteger(requestedPage)?Math.min(pages-1,Math.max(0,requestedPage)):0;
    const actions=[];
    if(page>0)actions.push(action('page','上一页',{page:String(page-1)}));
    if(page+1<pages)actions.push(action('page','下一页',{page:String(page+1)}));
    const note=this.fault?'自动接续已停止：'+this.fault:'开启后，成员交付时唤起协调对话验收，不改变工具权限。';
    // Background reads return page one. Freeze later pages so cancellation can
    // restore the renderer's cached page without the next poll replacing it.
    return {refresh:page===0,actions,note:pages>1?`${note} · 第 ${page+1}/${pages} 页`:note,rows:works.slice(page*pageSize,(page+1)*pageSize).map(w=>{
      const r=records.get(w.id),state=r?.state??'off';
      const values={id:w.id,epoch:r?.epoch??'',page:String(page)};
      const rowActions=r?.enabled?[action('pause','暂停接续',values)]:w.membersValid&&w.writeScopeValid&&!finished(w.plan)?[action('enable',state==='off'?'开启自动接续':'恢复接续',values)]:[];
      const detail=!w.membersValid?'当前有成员不可用或文字评审未授权':!w.writeScopeValid?'项目根目录或成员工作目录已变化，请重新确认写入范围':r?.reason||w.plan.goal;
      const localSteps=projectId?localProgress(w.plan):[];
      let status=labels[state]??state;
      if(projectId&&(state==='off'||(state==='waiting'&&localSteps.length))){
        const progress=this.inspect(w);
        status=progress.finished?'已完成':!w.membersValid||!w.writeScopeValid||progress.blocked?'等待处理':
          progress.review.length?'待协调验收':progress.ready.length?'待派发':localSteps[0]?.status??'等待成员交付';
      }
      const owner=w.ownerInfo.title||w.owner;
      const localDetail=localSteps.map(s=>s.status===status?s.hint:`${s.status}：${s.hint}`);
      return {rowId:w.id,title:w.name,conversationId:w.owner,status,detail:[projectId?owner:`${w.projectName} · ${owner}`,detail,...localDetail].join('\n'),actions:rowActions,
        ...(projectId&&rowActions.length?{primaryAction:rowActions[0].id}:{})};
    })};
  }
  prepare(actionId,input,scope={}) {
    const page=Number(input.page);
    const view=context=>this.view(page,{...context,projectId:scope.projectId});
    if(actionId==='page')return {execute:(_grant,context)=>view(context)};
    if(this.fault||this.stopped)throw Error('接续服务不可用');
    const check=()=>{
      const w=this.works().find(w=>w.id===input.id&&(!scope.projectId||w.project===scope.projectId)),r=this.records().find(r=>r.id===input.id);
      if(!w||(r?.epoch??'')!==input.epoch||(actionId==='pause'?!r?.enabled:!w.membersValid))throw Error('工作或配置已变化，请刷新');
      if(actionId==='enable'&&!w.writeScopeValid)throw Error('项目根目录或成员工作目录已变化，请重新确认写入范围');
      return {w,r};
    };
    const {w}=check();
    if(actionId==='pause')return {execute:(_grant,context)=>{const {r}=check();this.pause(r,'paused','用户暂停自动接续；当前执行不会被强行中断');return view(context);}};
    if(actionId!=='enable')throw Error('不支持的操作');
    if(finished(w.plan))throw Error('本工作流已全部验收，无需接续');
    const spec=hash(w.plan.spec);
    const selected=this.autoReviews(w);
    const reviews=selected.map(({step:_step,...review})=>review);
    const keys=selected.map(r=>r.requestKey);
    const grant={...(reviews.length?{inlineReviews:reviews}:{}),targetId:w.owner,projectId:w.project,label:`项目接续 · ${w.name}`,template:`工作流 ${w.name} 有待处理状态。先用 project_work_status 核对最新状态，仅推进用户已授权的本工作流。读取实际成果后 review；完成回复不等于验收。失败或不确定结果先核查，不重复运行；存在必须由用户决定的阻塞时记录 blocked 并停止。不要扩大目标或自动新建工作流。\n变化提示（以工具读取为准）：\n{{changes}}`,variables:['changes'],minIntervalMs:30000,maxRuns:64,expiresAt:this.now()+7*86400000,pauseOnStop:true,recoverQueued:true};
    return {authorization:grant,preview:{title:'开启项目自动接续',fields:[{label:'工作目标',value:w.plan.goal},{label:'接续方式',value:'只在协调对话空闲时处理新交付或就绪步骤；最多64次，7天有效。无进展、运行异常或用户停止时暂停。不自动批准工具操作。'},
      ...(reviews.length?[{label:'自动派发文字评审',value:`依赖验收后直接向已授权的文字评审成员发送下列 ${reviews.length} 项原文，每项只发一次；不追加文件、历史或交付物，不自动验收。`}]:[])]},execute:(grantId,context)=>{
      const latest=check();if(hash(latest.w.plan.spec)!==spec||(keys.length&&hash(this.autoReviews(latest.w).map(r=>r.requestKey))!==hash(keys)))throw Error('工作范围或文字评审步骤已变化，请重新确认');
      if(finished(latest.w.plan))throw Error('本工作流已全部验收，无需接续');
      if(latest.r?.pending&&this.s.messages.lookup(latest.r.pending.key)?.state==='running')throw Error('上一轮接续尚在运行，请稍后恢复');
      if(latest.r)this.s.messages.revoke(latest.r.grantId);
      this.save({id:w.id,spec,enabled:true,grantId,epoch:randomUUID(),seq:0,state:'ready',reason:'',pending:null,autoKeys:keys});return view(context);
    }};
  }
  start() {
    this.dispose=this.s.collaboration.subscribe(()=>this.tick());
    this.timer=setInterval(()=>this.tick(),2000);this.timer.unref?.();this.tick();
  }
  stop() {if(this.stopped)return;this.stopped=true;clearInterval(this.timer);this.dispose?.();this.db.close();}
}
export default function activate(ctx) {
  const runtime=new Continuation(ctx.services);
  // Preserve the original resource for older clients and existing references.
  const legacy=ctx.services.interactions.register('continuation',{view:()=>runtime.view(),prepare:(a,v)=>runtime.prepare(a,v)});
  const progress=ctx.services.interactions.register('ashub-project-progress',{
    projectScoped:true,view:context=>runtime.view(0,context),prepare:(a,v,context)=>runtime.prepare(a,v,context),
  });
  ctx.onDispose(()=>{progress();legacy();runtime.stop();});runtime.start();
}
