import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { openArtifact } from '../artifacts.js';
import { sharedActivities } from '../services/plugin-activities.js';
import { taskTerminal, type CollaborationTask } from '../collaboration.js';

type SharedSession = { instanceId: string; kind: string; cwd: string; projectWorker?: boolean; projectTaskProfile?: string };
type ProjectTaskRow = Omit<CollaborationTask, 'text' | 'query'> & { totalChars: number };
const ordinary = (s: SharedSession) => s.kind === 'agent' && s.projectWorker !== true;
const reviewer = (s: SharedSession) => s.projectWorker === true && s.projectTaskProfile === 'inline-review';

export interface SharingInput { roots: string[] }
type Grant = { pluginId: string; roots: string[] };
type SharingStatus = { available: boolean; enabled: boolean; status: string };
type SharingResource = { plugin: string; resource?: string };
export type ArchivedConversation = { id: string; title: string; cwd: string; startedAt: number; archivedAt: number };
export type ArchivedMessage = { role: 'user' | 'assistant'; text: string };
export type ResolveArchiveCwd = (cwd: string) => string | null;
type ArchivedConversations = {
    list(resolveCwd: ResolveArchiveCwd): ArchivedConversation[];
    read(id: string, resolveCwd: ResolveArchiveCwd): Promise<ArchivedMessage[]>;
};

// The relay caps UTF-8 frames at 6 MiB. A UTF-16 unit takes at most six
// bytes after JSON escaping; keep each page well under the cap even for
// control characters and leave room for the envelope. Never cut a pair.
const ARCHIVE_PART = 32 * 1024;
const ARCHIVE_PAGE = 12;
function archivedPage(messages: ArchivedMessage[], offset: number) {
    let skipped = 0;
    const page: ArchivedMessage[] = [];
    for (let i = messages.length - 1; i >= 0; i--) {
        const { role, text } = messages[i]!;
        for (let end = text.length; end > 0;) {
            if (page.length === ARCHIVE_PAGE) return { messages: page.reverse(), nextOffset: offset + page.length };
            let start = Math.max(0, end - ARCHIVE_PART);
            if (start > 0 && text.charCodeAt(start) >= 0xdc00 && text.charCodeAt(start) <= 0xdfff
                && text.charCodeAt(start - 1) >= 0xd800 && text.charCodeAt(start - 1) <= 0xdbff) start--;
            if (skipped < offset) skipped++;
            else page.push({ role, text: text.slice(start, end) });
            end = start;
        }
    }
    return { messages: page.reverse(), nextOffset: null };
}
const statusPriority = (status: SharingStatus) => !status.enabled ? 0 : status.status === 'online' ? 3 : status.status === 'connecting' ? 2 : 1;
const fail = (message: string, status = 403) => Object.assign(new Error(message), { status });
const sid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{4,32}$/.test(value);
/** Host-owned directory grants and a bounded conversation API. No accounts,
 * gateway addresses, sockets or device identities are known to this service. */
export class SharedConversations {
    private grants: Record<string, Grant> = {};
    private fault: unknown;
    private base = '';
    private statuses = new Map<string, { signal: AbortSignal; read: () => SharingStatus; resource?: string }>();
    private channels = new Map<string, Set<AbortController>>();
    constructor(private file: string, private token: string | undefined, private archives?: ArchivedConversations) {
        try {
            if (fs.existsSync(file)) this.grants = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (!this.grants || typeof this.grants !== 'object' || Array.isArray(this.grants)
                || Object.values(this.grants).some(g => !g || typeof g.pluginId !== 'string' || !Array.isArray(g.roots) || g.roots.some(r => typeof r !== 'string' || !path.isAbsolute(r)))) throw Error('Invalid sharing grants');
        } catch (e) { this.fault = e; this.grants = {}; }
    }
    start(port: number) { this.base = 'http://127.0.0.1:' + port; }
    private save() {
        if (this.fault) throw this.fault;
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.grants), { mode: 0o600, flush: true });
        fs.renameSync(this.file + '.tmp', this.file);
    }
    prepare(pluginId: string, input: SharingInput) {
        if (this.fault) throw this.fault;
        if (!input || Object.keys(input).some(k => k !== 'roots') || !Array.isArray(input.roots) || !input.roots.length || input.roots.length > 20) throw fail('请选择需要共享的目录', 400);
        const roots = [...new Set(input.roots.map(r => {
            if (typeof r !== 'string' || !path.isAbsolute(r)) throw fail('共享目录必须使用绝对路径', 400);
            const real = fs.realpathSync(r); if (!fs.statSync(real).isDirectory()) throw fail('共享目录不可用', 400); return real;
        }))];
        return { pluginId, roots, fields: [{ label: '允许访问本机', value: roots.join('\n') }, { label: '访问范围', value: '仅这些目录中的对话、消息、模型选择及成果文件；不开放本机设置、终端或持续授权。目录范围用于筛选对话，不是工具执行沙箱。' }] };
    }
    approve(pluginId: string, plan: ReturnType<SharedConversations['prepare']>) {
        if (plan.pluginId !== pluginId) throw fail('Sharing owner changed');
        const checked = this.prepare(pluginId, { roots: plan.roots });
        if (JSON.stringify(checked.roots) !== JSON.stringify(plan.roots)) throw fail('共享目录已变更，请重新确认');
        return this.importGrant(pluginId, plan.roots);
    }
    /** Migration-only: preserve the exact previously approved scope, including
     * temporarily unavailable directories. Never called by plugin services. */
    importGrant(pluginId: string, roots: string[]) {
        if (!roots.length || roots.some(r => typeof r !== 'string' || !path.isAbsolute(r))) throw fail('Invalid legacy sharing scope');
        const id = randomUUID(); this.grants[id] = { pluginId, roots: [...roots] };
        try { this.save(); } catch (e) { delete this.grants[id]; throw e; } return id;
    }
    revoke(pluginId: string, id: string) {
        if (this.grants[id]?.pluginId !== pluginId) return;
        const previous = this.grants[id]!; delete this.grants[id];
        try { this.save(); } catch (e) { this.grants[id] = previous; throw e; }
        for (const c of this.channels.get(id) || []) c.abort();
    }
    private selectStatus(preferred?: SharingStatus) {
        let best = preferred;
        let target: SharingResource | undefined;
        for (const [plugin, source] of this.statuses) {
            if (source.signal.aborted) continue;
            try {
                const status = source.read();
                if (status && (!best || statusPriority(status) > statusPriority(best))) {
                    best = status;
                    target = { plugin, resource: source.resource };
                }
            } catch { /* An unavailable publisher does not hide the other connections. */ }
        }
        return { status: best ?? { available: false, enabled: false, status: 'disabled' }, target };
    }
    status() { return this.selectStatus().status; }
    desktopStatus(preferred?: SharingStatus) {
        const { status, target } = this.selectStatus(preferred);
        return { ...status, target };
    }
    bind(pluginId: string, signal: AbortSignal) {
        return Object.freeze({
            scope: (id: string) => { signal.throwIfAborted(); const g = this.grants[id]; return g?.pluginId === pluginId ? [...g.roots] : null; },
            revoke: (id: string) => { signal.throwIfAborted(); this.revoke(pluginId, id); },
            registerStatus: (read: () => SharingStatus, resource?: string) => {
                signal.throwIfAborted();
                if (resource !== undefined && (typeof resource !== 'string' || !/^[a-z][a-z0-9-]{0,79}$/.test(resource))) throw Error('Invalid sharing resource');
                const item = { signal, read, resource }; this.statuses.set(pluginId, item);
                signal.addEventListener('abort', () => { if (this.statuses.get(pluginId) === item) this.statuses.delete(pluginId); }, { once: true });
            },
            open: (id: string) => this.open(pluginId, id, signal),
        });
    }
    private open(pluginId: string, id: string, owner: AbortSignal) {
        const grant = this.grants[id], controller = new AbortController();
        const current = () => { owner.throwIfAborted(); controller.signal.throwIfAborted(); if (!this.base || !grant || grant.pluginId !== pluginId || this.grants[id] !== grant) throw fail('本机会话访问授权已失效'); };
        current();
        const active = this.channels.get(id) || new Set<AbortController>(); active.add(controller); this.channels.set(id, active);
        const close = () => { controller.abort(); active.delete(controller); if (!active.size) this.channels.delete(id); owner.removeEventListener('abort', close); };
        owner.addEventListener('abort', close, { once: true });
        const inside = (cwd: string) => {
            try { const real = fs.realpathSync(cwd); return grant.roots.some(root => { const relative = path.relative(root, real); return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative); }); } catch { return false; }
        };
        const fetchLocal = async (route: string, body?: any, method = body === undefined ? 'GET' : 'POST', signal?: AbortSignal) => {
            current();
            const r = await fetch(this.base + route, { method, headers: { ...(this.token ? { Authorization: 'Bearer ' + this.token } : {}), 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.any([owner, controller.signal, signal || AbortSignal.timeout(/^\/[a-f0-9]{4,32}\/submit$/.test(route) ? 24 * 3600000 : 20000)]), redirect: 'error' });
            current(); return r;
        };
        const json = async (route: string, body?: any, method?: string) => { const r = await fetchLocal(route, body, method); const text = await r.text(); current(); if (!r.ok) throw fail(text.slice(0, 400), r.status); try { return JSON.parse(text); } catch { return { ok: true }; } };
        const scopedSessions = async () => (await json('/sessions') as SharedSession[]).filter(s => inside(s.cwd));
        const sessions = async () => (await scopedSessions()).filter(ordinary);
        // Reviewers share task receipts only, not their conversation or files.
        const taskScope = async (projectId: string) => {
            const project = (await json('/api/projects') as { id: string; sessionIds: string[] }[]).find(p => p.id === projectId);
            const members = new Set(project?.sessionIds);
            const scoped = (await scopedSessions()).filter(s => members.has(s.instanceId));
            return {
                agents: new Set(scoped.filter(ordinary).map(s => s.instanceId)),
                reviewers: new Set(scoped.filter(reviewer).map(s => s.instanceId)),
            };
        };
        const session = async (value: unknown) => { if (!sid(value)) throw fail('会话无效'); const s = (await sessions()).find((s: any) => s.instanceId === value); current(); if (!s) throw fail('会话不在授权目录内'); return s; };
        const groups = async () => { const ids = new Set((await sessions()).map((s: any) => s.instanceId)); return (await json('/api/projects')).map((p: any) => ({ id:p.id, name:p.name, sessionIds: p.sessionIds.filter((s: string) => ids.has(s)), pinnedSessionIds: (p.pinnedSessionIds || []).filter((s: string) => ids.has(s)), activities: sharedActivities(p.activities || [], new Set<string>(p.sessionIds.filter((id: string) => ids.has(id)))) })).filter((p: any) => p.sessionIds.length); };
        const request = async (route: string, body?: any, method = body === undefined ? 'GET' : 'POST') => {
            current(); if (typeof route !== 'string' || !route.startsWith('/') || route.startsWith('//') || route.includes('\\')) throw fail('Unsupported conversation route');
            const u = new URL(route, this.base), p = u.pathname;
            if (route === '/sessions' && method === 'GET') return sessions();
            if (route === '/sessions' && method === 'POST') {
                if (!body || body.kind !== 'agent' || typeof body.cwd !== 'string' || !grant.roots.includes(fs.realpathSync(body.cwd)) || Object.keys(body).some(k => !['cwd', 'kind'].includes(k))) throw fail('创建目录未授权');
                return json(route, { cwd: fs.realpathSync(body.cwd), kind: 'agent' });
            }
            if (route === '/api/models' && method === 'GET') return json(route);
            if (route === '/api/projects' && method === 'GET') return groups();
            if (p === '/api/projects/tasks' && method === 'GET') {
                const projectId = u.searchParams.get('projectId');
                if (!projectId) throw fail('项目未授权');
                const scope = await taskScope(projectId);
                if (!scope.agents.size) throw fail('项目未授权');
                const includeReviews = u.searchParams.get('reviewTasks') === '1';
                const visible = (s: typeof scope, t: ProjectTaskRow) => s.agents.has(t.sourceId) &&
                    (s.agents.has(t.recipientId) || (includeReviews && s.reviewers.has(t.recipientId) && (!t.dispatch || t.dispatch.projectId === projectId)));
                const query = new URLSearchParams({ projectId });
                const all = (await json('/api/projects/tasks?' + query) as ProjectTaskRow[]).filter(t => visible(scope, t));
                const task = u.searchParams.get('taskId');
                if (task === null) {
                    const latest = await taskScope(projectId);
                    return all.filter(t => visible(latest, t) && scope.reviewers.has(t.recipientId) === latest.reviewers.has(t.recipientId))
                        .map(t => scope.reviewers.has(t.recipientId)
                            ? { id: t.id, sourceId: t.sourceId, recipientId: t.recipientId, state: t.state, taskProfile: 'inline-review' }
                            : t);
                }
                const selected = all.find(t => t.id === task);
                if (!selected) throw fail('任务未授权');
                const offset = Number(u.searchParams.get('offset') ?? 0);
                if (!Number.isSafeInteger(offset) || offset < 0) throw fail('读取位置无效', 400);
                const review = scope.reviewers.has(selected.recipientId);
                query.set('taskId', task); query.set('offset', String(offset));
                if (review && offset !== 0) throw fail('评审结果不支持分页', 400);
                const result = review ? {
                    taskProfile: 'inline-review', state: selected.state, terminal: taskTerminal(selected.state),
                    ...(selected.state === 'completed' && selected.delivery ? {
                        review: { summary: selected.delivery.summary, unresolved: selected.delivery.unresolved },
                    } : {}),
                } : await json('/api/projects/tasks?' + query);
                const latest = await taskScope(projectId);
                if (!visible(latest, selected) || latest.reviewers.has(selected.recipientId) !== review) throw fail('任务授权已变更');
                return result;
            }
            if (['/api/plugin-conversations', '/api/plugin-resource-catalog'].includes(route) && method === 'GET') { const ids = new Set((await sessions()).map((s: any) => s.instanceId)); return (await json(route)).filter((e: any) => ids.has(e.sessionId)); }
            if (/^\/api\/plugin-resources\/[a-z0-9-]+\/[a-z0-9-]+$/.test(p) && ['GET','POST'].includes(method)) { await session(u.searchParams.get('remoteSession')); return json(route, body, method); }
            if (route === '/api/settings/network') {
                if (method === 'GET') { const policy = await json(route), ids = new Set((await sessions()).map((s: any) => s.instanceId)); return { proxyEnabled: policy.proxyEnabled, sessions: Object.fromEntries(Object.entries(policy.sessions || {}).filter(([s]) => ids.has(s))) }; }
                if (method === 'PUT' && body && Object.keys(body).every(k => ['session', 'enabled'].includes(k)) && (body.enabled === null || typeof body.enabled === 'boolean')) { await session(body.session); await json(route, body, method); return request(route); }
                throw fail('禁止修改全局网络设置');
            }
            if (route === '/api/permission/decide' && method === 'POST') {
                await session(body?.sessionId); if (!['approved','denied'].includes(body.outcome) || body.sessionWide !== false || body.onceOnly !== true) throw fail('仅支持单次授权');
                return json(route, { sessionId: body.sessionId, requestId: body.requestId, outcome: body.outcome, sessionWide: false, onceOnly: true });
            }
            const match = /^\/([a-f0-9]{4,32})(\/.*)$/.exec(p);
            if (!match) throw fail('Unsupported conversation route');
            await session(match[1]);
            if ((match[2] === '/composer-inputs' && method === 'GET') || (/^\/composer-inputs\/[a-f0-9]{32}\/[a-f0-9-]{36}$/.test(match[2]!) && ['GET','POST','DELETE'].includes(method))) return json(route, body, method);
            const allowed: Record<string, string[]> = { '/': ['DELETE'], '/submit': ['POST'], '/cancel': ['POST'], '/queue': ['GET'], '/queue/update': ['POST'], '/queue/withdraw': ['POST'], '/thinking': ['GET','POST'], '/model': ['PUT'] };
            if (method === 'GET' && /^\/image-resources\/[a-f0-9]{64}$/.test(match[2]!)) return json(route);
            if (!allowed[match[2]!]?.includes(method)) throw fail('Unsupported conversation operation');
            if (match[2] === '/submit' && (typeof body?.query !== 'string' || /^\s*[!/]/.test(body.query) || Object.keys(body).some(k => !['query','images','delivery'].includes(k)))) throw fail('仅允许普通对话消息');
            return json(route, body, method);
        };
        // Dedicated methods, deliberately not entries in the generic local route allowlist.
        const archives = this.archives;
        const resolveArchiveCwd: ResolveArchiveCwd = cwd => {
            current();
            try {
                if (!path.isAbsolute(cwd)) return null;
                const real = fs.realpathSync(cwd);
                if (!fs.statSync(real).isDirectory()) return null;
                const authorized = grant.roots.some(root => {
                    const relative = path.relative(root, real);
                    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return false;
                    // Do not follow an approved root that has since become a symlink.
                    try { return fs.realpathSync(root) === root && fs.statSync(root).isDirectory(); }
                    catch { return false; }
                });
                return authorized ? real : null;
            } catch { return null; }
        };
        return Object.freeze({
            roots: [...grant.roots], close, request,
            ...(archives && {
                archivedSessions: () => { current(); return archives.list(resolveArchiveCwd); },
                archivedHistory: async (id: string, offset: number) => {
                    current();
                    if (!sid(id) || !Number.isSafeInteger(offset) || offset < 0) throw fail('归档读取参数无效', 400);
                    const messages = await archives.read(id, resolveArchiveCwd);
                    current();
                    return archivedPage(messages, offset);
                },
            }),
            openArtifact: async (id: string, requested: string) => { const s = await session(id); const opened = await openArtifact(s.cwd, requested); try { current(); return opened; } catch (e) { await opened.file.close(); throw e; } },
            image: async (id: string, imageId: string) => { await session(id); if (!new RegExp(`^${id}_img_[a-z0-9]+_[a-z0-9]+$`).test(imageId)) throw fail('图片不属于此对话'); return fetchLocal('/api/uploads/' + imageId); },
            conversationHistory: async (id: string, mode: unknown, cursor: unknown) => {
                if ((mode !== 'before' && mode !== 'detail') || typeof cursor !== 'string' || cursor.length > 80 || !/^[A-Za-z0-9_.-]+$/.test(cursor))
                    throw fail('历史读取参数无效', 400);
                await session(id);
                const data = await json(`/${id}/conversation-history?` + new URLSearchParams({ [mode]: cursor }));
                await session(id);
                return data;
            },
            events: async (id: string, recent: boolean, signal: AbortSignal, paged = false) => {
                await session(id); const combined = AbortSignal.any([owner, controller.signal, signal]);
                const abort = new AbortController(), streamSignal = AbortSignal.any([combined, abort.signal]);
                const view = recent && paged ? ':recent&view=mobile-paged' : `:all${recent ? '&view=mobile' : ''}`;
                const response=await fetchLocal(`/events?subs=${id}${view}`, undefined, 'GET', streamSignal);
                if(!response.ok || !response.body) return response;
                const reader=response.body.getReader(), decoder=new TextDecoder(), encoder=new TextEncoder();let buffer='';
                const timer=setInterval(()=>{void session(id).catch(()=>abort.abort());},15000);
                const finish=()=>{clearInterval(timer);abort.abort();};
                const body=new ReadableStream<Uint8Array>({
                    async pull(output) {
                        try {
                            // A pending read will not pull again if this pull produces no chunk.
                            // Keep reading when a network chunk is partial or entirely filtered.
                            while (true) {
                                current(); streamSignal.throwIfAborted();
                                const {value,done}=await reader.read();
                                current(); streamSignal.throwIfAborted();
                                if(done){finish();output.close();return;}
                                buffer+=decoder.decode(value,{stream:true});if(buffer.length>6*1024*1024)throw fail('Event too large');
                                let end;let outgoing='';
                                while((end=buffer.indexOf('\n\n'))>=0){
                                    const frame=buffer.slice(0,end);buffer=buffer.slice(end+2);
                                    const data=frame.split('\n').find(l=>l.startsWith('data: '));
                                    if(data){const event=JSON.parse(data.slice(6)), name=event.meta?.name;
                                        if(event.meta?.source && event.meta.source!==id)continue;
                                        if(name==='shell:cwd-change'&&!inside(event.payload?.cwd||''))throw fail('Conversation moved outside sharing scope');
                                        if(['shell:pty-data','shell:output','pty:data','pty:resize'].includes(name)||name?.startsWith('terminal:'))continue;
                                    }
                                    outgoing+=frame+'\n\n';
                                }
                                if(outgoing){output.enqueue(encoder.encode(outgoing));return;}
                            }
                        }catch(e){finish();output.error(e);}
                    },cancel(){finish();void reader.cancel().catch(()=>{});},
                });
                return new Response(body,{status:response.status,headers:response.headers});
            },
        });
    }
}
