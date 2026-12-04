import { maxRounds } from './iteration.mjs';
import { resultKey, resultVersion } from './results.mjs';

/** Project-specific orchestration. Mutations and authorization belong to the host. */
export default function activate(ctx) {
  if (!ctx.agent) throw new Error('项目管理需要 agent 对话');
  const available = () => ctx.list().includes('ashub:catalog') && ctx.list().includes('ashub:execute');
  const call = async (name, payload) => {
    if (!available()) throw new Error('当前 asHub 不支持通用插件操作接口 v1，请升级客户端');
    return await ctx.call(name, payload);
  };
  const register = (name, description, properties, required, run, readOnly = false) => ctx.agent.registerTool({
    name, description, readOnly,
    // A single worst-case escaped review plus its host receipt must stay intact.
    ...(name === 'project_work_status' ? { maxResultBytes: 220_000 } : {}),
    // The host requests explicit approval itself. A generic file-write approval
    // would both double-prompt and permit session auto-approval to bypass intent.
    modifiesFiles: false,
    input_schema: { type: 'object', properties, required, additionalProperties: false },
    async execute(args, _onChunk, execution) {
      try {
        execution?.signal?.throwIfAborted();
        const result = await run(args, execution?.signal);
        const isError = ['failed', 'interrupted', 'denied'].includes(result?.status) || ['rejected', 'dropped', 'interrupted', 'uncertain'].includes(result?.state) ||
          (name === 'project_work_run_local' && ['failed','denied','cancelled','not_started','timed_out','unavailable'].includes(result?.state));
        return { content: JSON.stringify(result), exitCode: isError ? 1 : 0, isError };
      } catch (error) { return { content: String(error), exitCode: 1, isError: true }; }
    },
  });
  const requestKey = { type: 'string', minLength: 8, maxLength: 100, pattern: '^[\\w-]+$', description: 'Unique plan key. Reuse exactly on retries; never change it to bypass a denial or an uncertain result.' };
  register('project_management_catalog', '查看项目、已有对话配置和忙闲状态、普通模型、思考强度与当前项目的任务后端（projectSessionBackends）。规划或修改成员前必须查询，不猜测对话、模型、后端或项目 ID。', {}, [],
    (_args, signal) => call('ashub:catalog', { signal }), true);
  register('project_management_create_project', '提出新建项目方案，由宿主按用户设置确认或自动批准后创建。默认将当前对话加入项目作为协调者；加入会将其移出原项目。不会启动任何成员任务。', {
    requestKey, name: { type: 'string', maxLength: 80 }, cwd: { type: 'string', description: 'Existing absolute project root directory' },
    includeCurrent: { type: 'boolean', default: true },
  }, ['requestKey', 'name', 'cwd'], async (args, signal) => {
    const catalog = await call('ashub:catalog', { signal });
    return call('ashub:execute', { signal, request: { idempotencyKey: args.requestKey, operations: [{ type: 'project.create',
      input: { name: args.name, cwd: args.cwd, members: args.includeCurrent === false ? [] : [catalog.currentId] } }] } });
  });
  register('project_management_create_members', '为已有项目或独立工作创建对话成员。将每人的职责写入 instructions；具体参数由宿主按用户的授权设置校验。仅创建，不自动发送任务或调用成员模型。一次最多 12 人。失败时检查返回的已有对话 ID，只对未创建项另提方案，不能重放整个团队。', {
    requestKey,
    members: { type: 'array', minItems: 1, maxItems: 12, items: { type: 'object', additionalProperties: false, properties: {
      title: { type: 'string', maxLength: 100 }, instructions: { type: 'string', maxLength: 8000, description: '职责、交付物、协作要求。不要伪造用户授权或覆盖宿主规则。' },
      projectId: { type: ['string', 'null'], description: 'Project ID from catalog, or null for an independent conversation' },
      cwd: { type: 'string', description: 'Required only for independent conversations. Project members use the project root.' },
      provider: { type: 'string' }, model: { type: 'string' }, thinking: { type: 'string', description: 'default or an actual thinkingLevels value from catalog' },
      proxyEnabled: { type: ['boolean', 'null'], description: 'true: proxy on; false: direct; null: inherit global' },
    }, required: ['title', 'instructions', 'projectId', 'provider', 'model', 'thinking', 'proxyEnabled'] } },
  }, ['requestKey', 'members'], (args, signal) => {
    if (!Array.isArray(args.members) || !args.members.length || args.members.length > 12) throw new Error('Expected 1–12 members');
    return call('ashub:execute', { signal, request: { idempotencyKey: args.requestKey,
      operations: args.members.map(member => ({ type: 'conversation.create', input: member })) } });
  });
  const conversationId = { type: 'string', description: 'Existing conversation ID from project_management_catalog; never guess IDs' };
  const executeExisting = async (type, args, signal) => {
    const catalog = await call('ashub:catalog', { signal });
    if (!catalog.operations?.includes(type)) throw new Error('当前 asHub 尚不支持该操作，请升级客户端；不要尝试绕过授权接口');
    const { requestKey: key, ...input } = args;
    return call('ashub:execute', { signal, request: { idempotencyKey: key, operations: [{ type, input }] } });
  };
  register('project_management_create_worker', '为当前项目创建专用任务对话，例如 Antigravity 审查成员。先查 catalog 的 projectSessionBackends，使用已授权的后端 ID；不传 provider/model、VPN 或工作目录。创建不会派发任务，也不会启用项目权限。', {
    requestKey,
    title: { type: 'string', minLength: 1, maxLength: 100 },
    projectId: { type: 'string', description: 'catalog.currentProjectId' },
    backend: { type: 'string', description: 'ID from catalog.projectSessionBackends, e.g. google-antigravity when listed' },
  }, ['requestKey', 'title', 'projectId', 'backend'], (args, signal) => executeExisting('conversation.createProjectWorker', args, signal));
  register('project_management_update_conversation', '修改已有空闲对话的名称、模型、思考强度或 VPN，前后值由宿主按用户的授权设置校验。仅传需要修改的字段；模型和 provider 必须一起指定，切换模型时省略 thinking 将恢复模型默认值。不会更改工作目录、职责说明或启动任务。', {
    requestKey, id: conversationId, title: { type: 'string', minLength: 1, maxLength: 100 },
    provider: { type: 'string' }, model: { type: 'string' }, thinking: { type: 'string', description: 'default or an actual target model thinkingLevels value' },
    proxyEnabled: { type: ['boolean', 'null'], description: 'true: proxy on; false: direct; null: inherit global' },
  }, ['requestKey', 'id'], (args, signal) => executeExisting('conversation.update', args, signal));
  for (const [action, description] of [
    ['detach', '将空闲对话移出项目，保留历史和原目录，放回会话列表。由宿主按用户的授权设置批准。'],
    ['archive', '将空闲对话移出项目并归档，保留历史，可从归档恢复。不能归档当前发起操作的对话。由宿主按用户的授权设置批准。'],
    ['delete', '永久删除空闲对话及其历史和上传附件，不删除工作目录文件。不可撤销，不能删除当前发起操作的对话。由宿主按用户的授权设置批准，不可用来代替移出项目或归档。'],
  ]) register(`project_management_${action}_conversation`, description, { requestKey, id: conversationId }, ['requestKey', 'id'],
    (args, signal) => executeExisting(`conversation.${action}`, args, signal));
  ctx.agent.registerInstruction('project-continuation', '项目管理面板可由用户为已有工作流开启自动接续；不能自行开启或扩大授权。收到项目接续消息先查询 project_work_status，核查新交付并 review，再派发已就绪的既定后继。已获桌面确认的固定文字评审由宿主自动派发，不另发；回执不明先核查，不重发。没有实际验收或派发进展时说明阻塞，不能用汇报代替推进。未开启时，派发后继续使用 conversation_wait 等待；不得声称结束回复后会自动继续。工作流完成后停止，不自动创建下一工作流。');
  ctx.agent.registerInstruction('project-management', `确需项目成员或变更项目配置时，先查 project_management_catalog。优先复用适合的现有成员；可在当前对话完成的工作无需创建对话。
需要新项目时使用 project_management_create_project；普通成员使用 project_management_create_members。项目任务后端（例如 Antigravity 审查）不在普通 models 中；用户要求创建时，按目录 projectSessionBackends 中的后端 ID、taskProfile 和 authorized 选择，只有 authorized=true 才用 project_management_create_worker。未授权提示用户在桌面端「管理项目」授权；缺少宿主能力时提示升级，不用普通模型替代。不得声称已获授权来绕过宿主授权接口，不得在拒绝或超时后自动重试。
项目成员使用项目根目录；外部已有对话原目录不变。成员职责作为对话说明保存，不授予新权限。创建不会启动任务。用户授权开展工作后，可通过现有 conversation_list/read/send/task 与同项目成员协作；不要擅自移动当前对话到其他项目。
已有对话的修改使用 project_management_update_conversation；移出项目、归档、永久删除分别使用 detach/archive/delete_conversation 工具。先查询 catalog 中 conversations 的真实 ID 和当前配置。所有变更交由宿主校验授权；用户可在插件配置中开启自动批准，此时以宿主执行结果为准。默认逐次确认，不能以对话中的要求或工具参数代替授权设置。不得更改忙碌对话，不得归档或删除发起操作的当前对话。工作目录和职责说明不在本版修改范围。
工具返回 completed 才表示操作完成；failed/interrupted 可能已部分生效，必须报告并核查，不得盲目重试。永久删除不可撤销；用户只要求移出项目时不得删除或归档。`);
  if (ctx.list().includes('ashub:collaboration:signal')) {
    register('project_management_blocked', '当前协作任务遇到必须由原协调者决策的阻塞时发送一次通知。普通进度和正常交付不能使用。忙碌时在下一次模型请求前送达，空闲时正常唤醒；不取消现有请求，不提供新授权。', {
      id:{type:'string',description:'当前收到的 Task ID，不是对话 ID'}, requestKey,
      question:{type:'string',minLength:1,maxLength:600,description:'需要协调者决定的具体问题'},
      evidence:{type:'string',minLength:1,maxLength:600,description:'已检查的事实、缺失材料或冲突；简短引用即可'},
      recommendation:{type:'string',minLength:1,maxLength:400,description:'推荐方案及必要的备选，不扩大用户授权'},
    }, ['id','requestKey','question','evidence','recommendation'], (args,signal)=>{
      for (const [key,max] of [['question',600],['evidence',600],['recommendation',400]])
        if(typeof args[key]!=='string'||!args[key].trim()||args[key].length>max)throw Error('Invalid '+key);
      const message=JSON.stringify({question:args.question.trim(),evidence:args.evidence.trim(),recommendation:args.recommendation.trim()});
      if(message.length>2000)throw Error('通知过长，请压缩内容');
      return ctx.call('ashub:collaboration:signal',{id:args.id,requestKey:args.requestKey,message,signal});
    });
    register('project_management_blocked_status', '只读查询阻塞通知回执，不再次发送。consumed 不等于已决策；modified 需核对用户编辑；rejected/dropped/interrupted/uncertain 不自动换 key 重发。', {
      id:{type:'string',description:'原 Task ID'},requestKey,
    },['id','requestKey'],(args,signal)=>ctx.call('ashub:collaboration:signal',{id:args.id,requestKey:args.requestKey,signal}),true);
    ctx.agent.registerInstruction('project-management-blockers', `项目协作采用三条通道：独立任务用 conversation_send 排队，当前任务的纠正用 project_management_supplement，正常成果用 conversation_deliver。只有缺少关键材料、要求冲突或必须决策的风险确实阻碍当前任务时，执行成员才用 project_management_blocked 通知原协调者；普通进度、可自行恢复的工具错误和催问禁止使用。
通知必须关联当前 Task，简述问题、已核对证据和推荐方案；不复制大段上下文。一个问题只通知一次，使用稳定 requestKey；报错后先查 blocked_status，不通过更换 key 绕过去重或限流。pending/consumed 不代表对方已经理解、同意或解决。通知后继续可独立进行的工作；确实无法推进时，在 unresolved 中写清问题并提交当前交付、结束任务，不互相等待。
协调者收到通知先核对任务最新状态和用户授权，只有需要纠正时才向仍在执行的原任务补充；已结束的任务在核查后再决定后续工作。不自动回一句“收到”，不重复派发原任务。conversation_wait 返回 attention 时表示已有通知等待当前轮次接收，并不表示任务完成；先处理该通知再继续等待。`);
  }
  if (ctx.list().includes('ashub:collaboration:supplement')) {
    register('project_management_supplement', '向自己派发的已有任务补充约束或纠正方向，不是派发新任务。排队任务在原位置追加；运行任务在下一次模型请求前接收；已结束任务不会重启。同一 requestKey 重试必须保持相同内容。仅用于用户已授权的工作，不重复催问。', {
      id: { type: 'string', description: 'Original taskId returned by conversation_send, not a conversation ID' },
      requestKey, message: { type: 'string', minLength: 1, maxLength: 8000 },
    }, ['id', 'requestKey', 'message'], (args, signal) => ctx.call('ashub:collaboration:supplement', { ...args, signal }));
    register('project_management_supplement_status', '查询任务补充的投递回执，不发送消息、不唤醒模型。consumed 仅表示已送入模型上下文，不表示已完成要求；modified 表示用户编辑了待发送内容；dropped/rejected/interrupted/uncertain 表示未确认送达，不自动重发。', {
      id: { type: 'string', description: 'Original taskId' }, requestKey,
    }, ['id', 'requestKey'], (args, signal) => ctx.call('ashub:collaboration:supplement', { id: args.id, requestKey: args.requestKey, signal }), true);
    ctx.agent.registerInstruction('project-management-supplements', `项目协作消息分类：独立新任务仍用 conversation_send，忙碌成员按顺序排队。只有修正当前任务方向、补齐关键材料或更新约束才用 project_management_supplement，必须关联自己原先派发的 taskId；不要把无关新工作伪装成补充。
一次整理完整的必要变更再发送，不逐句插队，不发送“继续”“进度如何”等重复催问；补充应写明变更与仍然有效的要求，不能扩大用户授权。请求使用稳定且唯一的 requestKey；网络或工具错误后先查询 supplement_status，重试同一内容保持原 key，不能换 key 绕过去重。
pending 只表示等待送入；consumed 只表示进入模型上下文，不证明理解或完成；modified 表示用户编辑过内容，需要核查；task_ended 表示任务已结束，先读取成果，再根据用户需求决定是否新建复核任务。rejected/dropped/interrupted/uncertain 不自动另起任务重发。
成员收到补充后继续同一个 Task，完成前重新提交 conversation_deliver。协调者用 conversation_wait 检查任务最终状态及新交付，不以补充回执代替成果验收。成员若被关键问题阻塞，应将具体问题和可选方案写入 unresolved 并交付当前成果、结束当前任务；协调者收到后处理，不让双方互相排队等待。后续有依赖的工作只在所需成果经过核查后派发；普通进度不另发消息。`);
  }
  if (ctx.list().includes('ashub:collaboration:wait') && ctx.list().includes('ashub:collaboration:deliver')) {
    const work = {type:'string', description:'本次工作的稳定编号（1–64 位字母、数字、横线或下划线）'};
    const step = {type:'string', description:'方案内的步骤编号'};
    const attempt = {type:'string', description:'由 brief 或 status 返回的派发尝试编号'};
    const taskId = {type:'string', description:'本步骤实际派发回执中的 taskId'};
    const round = {type:'integer',minimum:1,maximum:maxRounds,description:'迭代计划必填：status 返回的当前轮次。'};
    const scenarioText = {type:'string', minLength:1, maxLength:240};
    let workRuntime;
    const executeWork = async (action,args,signal) => {
      const {workflow} = await import('./work.mjs');
      signal?.throwIfAborted();
      workRuntime ??= workflow(ctx);
      return workRuntime(action,args,signal);
    };
    const workTool = (action, description, properties, required, readOnly = false) => register(
      'project_work_' + action, description, properties, required, (args,signal)=>executeWork(action,args,signal), readOnly);
    const localSupported = ctx.list().includes('ashub:work:run-local');
    const assignmentSupported = ctx.list().includes('ashub:collaboration:assignment');
    if (assignmentSupported) {
      // Reuse the normal delivery tool. Older hosts and direct/non-plan tasks
      // retain their existing free-form delivery and independent review path.
      ctx.agent.adviseTool?.('conversation_deliver', async (next,args,onChunk,execution) => {
        try {
          const signal=execution?.signal;
          signal?.throwIfAborted();
          const receipt=await ctx.call('ashub:collaboration:assignment',{taskId:args.id,signal});
          signal?.throwIfAborted();
          if (typeof receipt?.requestKey==='string' && receipt.requestKey.startsWith('pw_'))
            await executeWork('validate_delivery',{receipt,taskId:args.id,summary:args.summary},signal);
          signal?.throwIfAborted();
        } catch (e) { return {content:String(e),exitCode:1,isError:true}; }
        return next(args,onChunk,execution);
      });
      workTool('assignment','成员按任务消息中的 taskId 和 work 查询自己正在执行的步骤，只返回本步目标、交付和验收，不读协调者计划、其他步骤或历史。普通消息以原文为准。', {work,taskId}, ['work','taskId'], true);
    }
    workTool('plan','登记本次工作的目标与步骤。负责人必须来自当前项目；支持本地执行器时，每步在 member 与 executor 中二选一。相同 work 和相同方案可安全重复调用。', {
      work, goal:{type:'string',description:'本次目标与共同约束'},
      ...(ctx.list().includes('ashub:work:guard-dispatch') ? {iteration:{type:'object',additionalProperties:false,required:['reviewStep','maxRounds','confirmations'],
        description:'只用于用户明确要求的有限迭代。复用同一组步骤，每轮独立核查；不授予工具或后台权限。',
        properties:{reviewStep:step,maxRounds:round,confirmations:round}}} : {}),
      steps:{type:'array',minItems:1,maxItems:12,items:{
        type:'object',additionalProperties:false,required:localSupported?['id','output','criteria']:['id','member','output','criteria'],properties:{
          id:step,member:{type:'string',description:'负责人对话 ID'},output:{type:'string',description:'具体交付物、材料引用及写入范围；文字评审只要求评审意见'},
          ...(localSupported ? {executor:{description:'在协调对话中显式执行、需用户确认；不自动转发前置结果。',anyOf:[
            {type:'object',additionalProperties:false,required:['kind','task'],properties:{kind:{type:'string',enum:['subagent']},context:{type:'string',enum:['step'],description:'仅附目标、本步交付与验收；证据引用和未决事项须在 task 中明示。审批全文最多 4000 字节。'},task:{type:'string',maxLength:4000}}},
            ...(ctx.list().includes('ashub:work:python-local') ? [{type:'object',additionalProperties:false,required:['kind','script','roles'],properties:{kind:{type:'string',enum:['python']},script:{type:'string',maxLength:512},input:{type:'string',maxLength:2048},
              ...(ctx.list().includes('ashub:work:python-packet') ? {packet:{type:'object',description:'仅限 roles:[]；显式固定项目 JSON 文件，不自动选择输入。',additionalProperties:false,required:['path','sha256'],properties:{path:{type:'string',maxLength:512},sha256:{type:'string',pattern:'^[0-9a-f]{64}$'}}}} : {}),roles:{type:'array',maxItems:8,items:{type:'object',additionalProperties:false,required:['role'],properties:{role:{type:'string',maxLength:256},alias:{type:'string',maxLength:48},model:{type:'string',maxLength:256}}}}}}] : []),
          ]}} : {}),
          mode:{type:'string',enum:['inline-review'],description:'仅在成员目录声明 projectTaskProfile 为 inline-review 时设置；此模式不读写文件、不运行工具、不交付文件。'},
          requiresWrite:{type:'boolean',enum:[true],description:'成员步骤需要改写项目文件时填 true。前置检查不批准写入；具体独占文件范围仍写入 output。'},
          autoReviewMaterial:{type:'string',minLength:1,maxLength:2000,description:'可选，仅文字评审：提前固定完整问题和必要正文（每计划最多 4 项）。用户在桌面协作进度确认原文后，才会在依赖已验收时自动派发；不会自动附加材料。'},
          criteria:{description:'复杂验证列出 1–8 个场景（初始状态、操作、预期结果），按顺序从 1 编号。简单条件仍可用文字列表或单段文字。',
            anyOf:[{type:'array',minItems:1,maxItems:8,items:{
              type:'object',additionalProperties:false,required:['initialState','action','expected'],
              properties:{initialState:scenarioText,action:scenarioText,expected:scenarioText},
            }},{type:'array',minItems:1,maxItems:8,items:scenarioText},{type:'string',maxLength:1200}]},
          dependsOn:{type:'array',items:step}
        }}}
    }, ['work','goal','steps']);
    workTool('status','查看协调对话的工作记录。省略 work 仅列当前计划，list:ended 查看已结束的计划；列表有下一页时传回 before 游标。指定 step 查看历史、宿主交付、未决事项和结构化交付 report。历史从最近一页开始，若 hasMoreHistory 为真，传入 nextHistoryOffset 对应的 historyOffset；迭代历史还需传入上一页返回的 round。report 是成员自报，缺项按未验证标记。',{
      work,step,list:{type:'string',enum:['active','ended'],description:'仅用于计划列表，默认 active。'},before:{type:'integer',minimum:1,description:'列表下一页：保留 list，传回上一页给出的 before。'},round:{...round,description:'与 step 一起查询指定迭代轮次；不填查询当前轮。'},historyOffset:{type:'integer',minimum:0,description:'仅在同时指定 work 和 step 时使用；首页省略，后续使用返回的 nextHistoryOffset。'}
    },[],true);
    workTool('result','只读本项目中由本协调对话明确登记的已验收结果。空参数分页列主题与版本，key 只查明确指定的当前结论，key+version 精确查验收时的结论及证据出处。没有命中不退回另一版本；不重跑、不验证文件现在的内容。',{
      key:resultKey,version:resultVersion,before:{type:'integer',minimum:1,description:'仅列表分页使用上一页返回的 before。'},
    },[],true);
    const numbered = {type:'integer',minimum:1,maximum:8};
    const preparation = {
      previousTaskId:taskId,
      reviewMaterial:{type:'string',minLength:1,maxLength:8000,description:'仅用于文字评审，所填内容即完整派发正文。只提供已获授权的问题、正文或摘录；若使用结构化验收，经授权后明确列入场景编号和 checks 交付要求。'},
      artifactSelection:{type:'array',maxItems:11,items:{type:'object',additionalProperties:false,required:['step','artifactIndexes'],
        properties:{step,artifactIndexes:{type:'array',maxItems:8,uniqueItems:true,items:numbered}}}},
    };
    const receiptSupported = ctx.list().includes('ashub:collaboration:dispatch-receipt');
    const dispatchSupported = receiptSupported && ['tool:execute', 'tool:conversation_send']
      .every(name => ctx.list().includes(name)) && typeof ctx.agent.getTools === 'function';
    const compactGuide = dispatchSupported ? 'compact: true 只返回尝试编号，需另行调用 project_work_dispatch。' : '';
    const receiptGuide = receiptSupported
      ? 'receipt_pending 时先用 project_work_link 查回执，勿换 key 或盲目重发。'
      : 'receipt_pending 时先用 project_work_status 核对登记状态，并检查原始 conversation_send 回执；无法确认时暂停并请用户核查或升级宿主，勿盲目重发。';
    const briefGuide = dispatchSupported
      ? '只准备、不发送。就绪且已获授权时优先直接使用 project_work_dispatch；仅旧式简报才需把 send 参数原样传给 conversation_send。'
      : '只准备、不发送。把返回的 send 参数原样传给 conversation_send。';
    workTool('brief',`${briefGuide}${compactGuide}${receiptGuide}收到 handoff_selection_required 时重选前置产物；超限时按原验收记录拆分。文字评审只提供已获授权的评审材料。`,{
      work,step,round,...preparation,...(dispatchSupported ? {compact:{type:'boolean',description:'仅返回尝试编号，不返回派发正文，也不发送'}} : {}),
    },['work','step']);
    const batchSupported = dispatchSupported && ctx.list().includes('ashub:work:guard-dispatch');
    if (dispatchSupported)
      workTool('dispatch','发送已授权且已就绪的步骤。省略 attempt 可一次准备、发送并登记回执；已有待确认尝试不重发。指定 attempt 时只发送原 compact 简报。回执不明先用 project_work_link 核对，勿换键重发。收到 handoff_selection_required 时重选产物；超限时按原验收拆分。' +
        (batchSupported ? ' 对同一计划的普通成员首次派发可用 steps 代替 step 和其他派发选项；回执不明时批次停下，余项未尝试。返工、文字评审、选择产物改用单步。' : ''),{
        work,step,round,attempt,...preparation,
        ...(batchSupported ? {steps:{type:'array',minItems:2,maxItems:12,uniqueItems:true,items:step}} : {})
      },batchSupported ? ['work'] : ['work','step']);
    workTool('link',receiptSupported
      ? '查询并补登记本次派发的真实回执。新版派发按尝试编号查询，旧派发须提供原始 taskId。不会发送消息。'
      : '仅查询已登记的派发回执。当前宿主无法核实或补登记缺失的回执；需升级宿主。不会发送消息。',{
      work,step,round,attempt,taskId
    },['work','step','attempt']);
    if (localSupported) {
      workTool('run_local','执行已就绪的本地步骤，需用户明确请求及人工审批。固定输入的首次成功回执带 evidence，独立核对后再验收；历史用 status。核对 status 后，仅可用 previousAttempt 重试已确认未开始的原尝试；结果不明不可重跑。', {work,step,round,previousAttempt:attempt}, ['work','step']);
      ctx.agent.registerInstruction('project-work-local', '有依赖的混合计划可在同一份计划中使用 member 或 executor，每步二选一。固定字段与复算先用已获授权的 Python Workflow 成批核对；需要判断的差异给只带本步材料的子代理，仅为真实依赖安排持久成员交接。本地步骤用 project_work_run_local，不生成 brief 或 taskId，不在自动接续轮次启动；只有用户明确请求开展工作才发起人工审批。固定输入步骤完成时直接返回 evidence；其他步骤或回查用 status。独立核对后按尝试编号 review（不填 taskId）；缺证据不能通过。仅在用户明确要求后，用 previousAttempt 重试已确认未开始且尚未验收的尝试；不重跑未确认或已执行的尝试，也不自动转发前置结果。');
    }
    const reason = {type:'string',minLength:1,maxLength:420};
    workTool('review','独立核对交付或原始结果。结构化场景须提供实际核对的 taskRevision，成员交付及协调者逐项核对均须完整通过。默认只返回决定和当前待执行步骤；需要完整计划时填 detail。材料不足记 unverified；未决事项的例外不能替代验收条件。',{
      work,step,round,attempt,taskId,decision:{type:'string',enum:['accepted','revise','blocked']},reason,
      result:{type:'object',additionalProperties:false,required:['key','version','evidence'],description:'可选，仅在独立验收通过时索引可复用结论。reason 写实际结论；version 用已核对的不可变版本，evidence 指向原件与口径。',properties:{
        key:resultKey,version:resultVersion,evidence:{...reason,description:'已核对的原件位置、区间或字段。成员结果须在外层提供实际核对的 taskRevision。'},replaces:{anyOf:[{type:'null'},resultVersion],description:'缺省只登记此版本；null 要求尚无当前结论；指定原当前版本才替换。最新不等于最优。'},
      }},
      detail:{type:'boolean',description:'只在需要完整计划快照时设置 true；默认返回轻量回执。'},
      roundResult:{type:'object',additionalProperties:false,required:['outcome'],
        description:'仅结算步骤通过时：met 已核验达标；progress 未达标但有新证据；stalled 无可核验进展。',
        properties:{outcome:{type:'string',enum:['met','progress','stalled']},progressKey:{type:'string',maxLength:96,description:'仅 progress：稳定证据编号，不用轮次或随机值代替。'}}},
      taskRevision:{type:'integer',minimum:0,description:'实际核对的任务版本，取自 conversation_wait 的结果或详细 status 的 host.status.revision；结构化场景必填。'},
      checks:{type:'array',maxItems:8,items:{type:'object',additionalProperties:false,required:['criterion','outcome','evidence'],
        properties:{criterion:numbered,outcome:{type:'string',enum:['met','unmet','unverified']},evidence:reason}}},
      unresolved:{type:'array',maxItems:8,items:{type:'object',additionalProperties:false,required:['item','disposition','reason'],
        properties:{item:numbered,disposition:{type:'string',enum:['resolved','accepted_exception','blocking']},reason}}},
      artifactIndexes:{type:'array',maxItems:8,description:'从该次交付中选择要传给下游的产物，编号从 1 开始。',items:numbered},
    },localSupported?['work','step','attempt','decision','reason']:['work','step','attempt','taskId','decision','reason']);
    const dispatchGuide = dispatchSupported
      ? `对已获授权的 ready 步骤，优先用 project_work_dispatch 准备、派发并登记；只需准备时用 compact brief。${batchSupported ? '同一计划的多个普通成员首次派发可用 steps 合并。' : ''}`
      : `对 ready 步骤生成 brief，在已授权范围内将返回的 send 参数原样传给 conversation_send${receiptSupported ? '（包含返回的 requestKey）' : ''}。`;
    ctx.agent.registerInstruction('project-work', `需正式记录成员依赖、验收或限定文字评审时用 project_work_plan；单次独立普通成员交接可直接发送，不登记 Workflow 内部步骤。${dispatchGuide}${receiptGuide}按实际证据 review；结构化检查带核对过的 taskRevision，材料不足记 unverified。completed 不等于 accepted；未通过的条件不能用例外替代，只有 accepted 才放行后继。只对明确要求迭代的成员计划使用 iteration：每轮按原目标重新取证，用当前 round，结算成员的 summary 同时包含 checks 和 roundResult，返工不能删减字段；协调者独立复核后在验收中提交匹配的 roundResult。步骤尝试次数不是已结算的轮数。重复证据和结果不明不算进展，不用新编号绕过上限或授权。`);
    ctx.agent.registerInstruction('project-results', '协调对话回答已有结论时先查 project_work_result；版本不符、例外影响结论或需验证当前文件时回查原证据。仅在独立验收通过时为可复用结论登记 result，不从旧聊天猜测，也不把最新当最优。');
    ctx.agent.registerInstruction('project-member-capabilities', '规划或直接派发前先查 project_management_catalog，核对既有职责与拟写文件；范围不明先澄清，不据计划扩大权限。projectAccess 为 read-only 的成员不承担写入工作；需要修改文件的计划步骤写 requiresWrite: true 并在 output 写明独占文件范围。创建明确只读的普通成员时，将 [project-access: read-only] 写在职责说明第一行；这是调度约束，不授予工具权限。projectTaskProfile 为 inline-review 的项目成员只能审阅明确提供的文字：把审阅单独登记为 mode: inline-review，负责指出问题，不分配文件读取、改动、测试或文件交付。生成 brief 时用 reviewMaterial 提供已明确允许向该成员发送的问题和必要正文或摘录。文件引用、整段历史及内部工作记录不能代替材料；没有已获授权的材料就暂停该步骤，不绕过 brief 直接发送。由有权限的执行成员处理意见并独立验证；评审结束不代表测试通过。');
    ctx.agent.registerInstruction('project-management-delivery', `项目协作交付约定：在用户授权范围内分派任务时，明确每位成员的职责、文件写入范围、验收方式和交付物，不复制整段会话历史。独立任务可以并行开展；同目录写入仍需分工。
协调者用 conversation_wait 一次等待多个 taskId，默认使用宿主等待时限，不按固定短周期轮询。仅当整个批次完成前没有可推进的后继，且工具支持 until 时才用 until:all；有部分交付即可推进时用默认方式。用完整 cursors 继续等待，hasMore 为真时用同一组 cursors 和 waitMs:0 读取其余交付。timeout 不代表失败；settled 时停止等待。
成员按已收到的任务消息执行，不查询协调者的 project_work_status。${assignmentSupported ? '需要确认本步时用 project_work_assignment，不查询其他步骤。' : ''}结束前用 conversation_deliver 提交简明结论（含实际验证结果）、产物引用及未解决问题；没有产物或未解决问题时传空数组。大报告保留在产物中，不把过程日志复制到 summary。提交不另起模型轮次，无需再给协调者发消息。
协调者必须检查任务 state 和未解决事项；即使存在 delivery，failed/cancelled/interrupted 也不是成功。delivery 为 null 代表没有明确交付，不代表没有成果，此时用 conversation_task 按需读取原始过程。产物路径只是引用，读取或验证仍受当前会话目录和权限约束，不自动接受成员结论为已验证事实。`);
  }

}
