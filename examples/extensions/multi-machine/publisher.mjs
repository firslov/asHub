import { remoteTransport } from './transport.mjs';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, createHmac } from 'node:crypto';
const LIMIT = 6 * 1024 * 1024;
const error = (message, status = 400) => Object.assign(new Error(message), { status });
const idPattern = /^[0-9a-f]{4,32}$/;
const validProjectId = id => typeof id === 'string' && /^[a-zA-Z0-9-]{1,100}$/.test(id);
// null is an older/unplaced resource; undefined is an invalid explicit placement.
function placedProject(resource) {
    if (!Object.hasOwn(resource, 'placement')) return null;
    const hint = resource.placement;
    return hint?.kind === 'project-progress' && validProjectId(hint.projectId) ? hint.projectId : undefined;
}
export class DevicePublisher {
    opts;
    config = null;
    socket = null;
    timer;
    stopped = false;
    accepting = true;
    initialized = false;
    requests = new Set();
    subscriptions = new Set();
    requestBodies = new Set();
    connectionDeadline;
    generation = 0;
    attempts = 0;
    waitingForDevice = false;
    streams = new Map();
    entries = {};
    resourceViews = new Map();
    operations = new Map();
    validating = new Map();
    localUrl = '';
    connecting = false;
    statusText = 'disabled';
    lastError = '';
    journal;
    gateway;
    constructor(opts) {
        this.opts = opts;
        this.gateway = new URL(opts.gateway || process.env.ASHUB_REMOTE_URL || 'https://ashub.aihao.world/mobile/');
        if (this.gateway.protocol !== 'https:' && !(process.env.NODE_ENV === 'test' && this.gateway.hostname === '127.0.0.1'))
            throw Error('Remote gateway requires HTTPS');
        if (this.gateway.username || this.gateway.password || this.gateway.search || this.gateway.hash)
            throw Error('Invalid gateway URL');
        this.gateway.pathname = this.gateway.pathname.replace(/\/?$/, '/');
        this.journal = path.join(opts.dataDir, 'remote-requests.json');
    }
    start(port = 0) {
        if (!this.opts.access && (!Number.isInteger(port) || port < 1 || port > 65535))
            throw error('Invalid local port');
        const localUrl = this.opts.access ? 'scoped-host-channel' : `http://127.0.0.1:${port}`;
        // Repeated listening notifications must not reload pending receipts or
        // establish a second socket, including while an effect is in flight.
        if (this.initialized && this.accepting) {
            if (this.localUrl !== localUrl)
                throw error('移动访问已在其他本地端口启动', 409);
            return;
        }
        if (this.isBusy() || this.subscriptions.size)
            throw error('请等待移动访问请求完成后再启动', 409);
        this.localUrl = localUrl;
        try {
            if (!this.initialized) {
                const saved = this.opts.store?.read();
                this.config = saved ? JSON.parse(saved) : null;
                try {
                    this.entries = JSON.parse(fs.readFileSync(this.journal, 'utf8'));
                    for (const e of Object.values(this.entries))
                        if (e.state === 'pending')
                            e.state = 'unknown';
                    this.saveJournal();
                }
                catch (e) {
                    if (e.code !== 'ENOENT')
                        throw e;
                }
                this.initialized = true;
            }
            this.accepting = true;
            this.stopped = false;
            this.attempts = 0;
            this.statusText = 'disabled';
            this.lastError = '';
            if (this.opts.access)
                this.access = this.config?.enabled !== false && this.config?.grantId ? this.opts.access(this.config.grantId) : null;
            this.connect();
        }
        catch {
            this.statusText = 'error';
            this.lastError = '无法读取移动访问凭证或发送记录，请在桌面重新绑定';
        }
    }
    status() {
        return { available: !!this.opts.store, enabled: !!this.config && this.config.enabled !== false, status: this.statusText, error: this.lastError,
            username: this.config?.username, deviceName: this.config?.deviceName, roots: this.config?.roots || [], gateway: this.gateway.href };
    }
    close() {
        this.accepting = false;
        this.stopConnection();
        this.statusText = 'disabled';
        for (const req of this.requestBodies)
            req.destroy(error('移动访问请求已取消，请重试', 409));
    }
    stopConnection() {
        this.stopped = true;
        this.waitingForDevice = false;
        this.generation++;
        this.resourceViews.clear();
        clearTimeout(this.timer);
        clearTimeout(this.connectionDeadline);
        this.socket?.close();
        this.socket = null;
        for (const c of this.streams.values())
            c.abort();
        this.streams.clear();
    }
    isBusy() { return !!(this.requests.size || this.operations.size || this.validating.size || this.connecting); }
    /** Close admission before draining. Submitted effects finish and retain their
     * durable receipt; cancelling their HTTP request could hide an applied effect. */
    async drain() {
        while (this.requests.size || this.operations.size || this.subscriptions.size) {
            await Promise.allSettled([...this.requests, ...this.operations.values(), ...this.subscriptions]);
        }
    }
    track(pending, run) {
        let resolve;
        let reject;
        const task = new Promise((done, failed) => { resolve = done; reject = failed; });
        // Register admission before invoking any handler, including synchronous
        // injected transports that may inspect lifecycle state reentrantly.
        pending.add(task);
        void task.then(() => pending.delete(task), () => pending.delete(task));
        try {
            resolve(run());
        }
        catch (error) {
            reject(error);
        }
        return task;
    }
    saveJournal() {
        fs.mkdirSync(path.dirname(this.journal), { recursive: true, mode: 0o700 });
        const tmp = this.journal + '.tmp';
        const fd = fs.openSync(tmp, 'w', 0o600);
        try {
            fs.writeFileSync(fd, JSON.stringify(this.entries));
            fs.fsyncSync(fd);
        }
        finally {
            fs.closeSync(fd);
        }
        fs.renameSync(tmp, this.journal);
    }
    async configure(body, grantId) {
        if (!this.accepting || this.connecting || this.isBusy())
            throw error('请等待当前请求完成', 409);
        if (!this.opts.access || !this.opts.store)
            throw error('共享服务不可用');
        const access = this.opts.access(grantId), epoch = this.generation;
        this.connecting = true;
        try {
            const previous = this.config?.username === String(body.username || '').trim().toLowerCase() ? this.config : null;
            const r = await remoteTransport.fetch(new URL('api/device/enroll', this.gateway), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: body.username, password: body.password, create: body.create === true && !previous, deviceName: body.deviceName, ...(previous ? { deviceId: previous.deviceId, deviceToken: previous.deviceToken } : {}) }), signal: AbortSignal.timeout(25000), redirect: 'error' });
            const result = await r.json();
            if (!r.ok)
                throw error(result.error || '绑定失败', r.status);
            if (!this.accepting || epoch !== this.generation)
                throw error('绑定已取消', 409);
            if (result.protocol !== 1 || typeof result.deviceId !== 'string' || typeof result.deviceToken !== 'string' || typeof result.username !== 'string')
                throw error('网关协议不兼容');
            const config = { deviceId: result.deviceId, deviceToken: result.deviceToken, username: result.username, deviceName: String(body.deviceName || '我的电脑').slice(0, 80), roots: access.roots, grantId };
            this.opts.store.write(JSON.stringify(config));
            const old = this.config?.grantId;
            this.stopConnection();
            this.access?.close();
            this.config = config;
            this.access = access;
            this.stopped = false;
            this.attempts = 0;
            this.lastError = '';
            try{this.connect();}catch{this.statusText='error';this.lastError='连接暂时失败，请重新打开插件重试';}
            return { oldGrant: old, recovery: result.recovery };
        }
        catch (e) {
            if (this.access !== access)
                access.close();
            throw e;
        }
        finally {
            this.connecting = false;
        }
    }
    // Local scope changes use the existing device credential. The gateway does
    // not store directory grants; enrollment/password validation is for binding.
    updateRoots(grantId, expected) {
        if (!this.accepting || this.isBusy()) throw error('请等待当前请求完成', 409);
        if (!this.config || this.config !== expected || this.config.enabled === false || this.statusText === 'revoked')
            throw error('共享状态已变化，请重新核对', 409);
        if (!this.opts.access || !this.opts.store) throw error('共享服务不可用');
        const access = this.opts.access(grantId);
        try {
            const config = { ...this.config, roots: [...access.roots], grantId };
            this.opts.store.write(JSON.stringify(config));
            const oldGrant = this.config.grantId;
            this.stopConnection();
            this.access?.close();
            this.config = config;
            this.access = access;
            this.stopped = false;
            this.attempts = 0;
            this.lastError = '';
            try { this.connect(); } catch { this.statusText = 'error'; this.lastError = '连接暂时失败，请重新打开插件重试'; }
            return { oldGrant };
        } catch (e) {
            if (this.access !== access) access.close();
            throw e;
        }
    }
    disable() {
        if (this.isBusy())
            throw error('请等待当前请求完成', 409);
        const config = this.config ? { ...this.config, enabled: false } : null;
        this.opts.store?.write(config ? JSON.stringify(config) : null);
        this.config = config;
        this.stopConnection();
        this.access?.close();
        this.access = null;
        this.statusText = 'disabled';
        this.lastError = '';
    }
    connect() {
        if (this.opts.access && !this.access)
            return;
        if (this.stopped || !this.config || this.config.enabled === false || !this.localUrl)
            return;
        const epoch = this.generation, url = new URL('connect', this.gateway);
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        if (!this.waitingForDevice) this.statusText = 'connecting';
        const ws = remoteTransport.socket(url);
        this.socket = ws;
        const current = () => epoch === this.generation && this.socket === ws && !this.stopped;
        const deadline = this.connectionDeadline = setTimeout(() => ws.close(), 15000);
        ws.onopen = () => { if (current())
            this.send(ws, { type: 'hello', protocol: 1, deviceId: this.config?.deviceId, token: this.config?.deviceToken, replace: !this.waitingForDevice }); };
        ws.onerror = () => { if (current() && !this.waitingForDevice)
            this.lastError = '连接中断，正在自动重连'; };
        ws.onmessage = event => {
            if (!current())
                return;
            try {
                if (typeof event.data !== 'string' || event.data.length > LIMIT)
                    throw Error('Invalid payload');
                const m = JSON.parse(event.data);
                if (m.type === 'ready' && m.protocol === 1) {
                    clearTimeout(deadline);
                    this.waitingForDevice = false;
                    this.statusText = 'online';
                    this.lastError = '';
                    this.attempts = 0;
                }
                else if (m.type === 'request' && typeof m.id === 'string') {
                    void this.execute(m.op, m.args || {}).then(data => this.send(ws, { type: 'response', id: m.id, data }), e => this.send(ws, { type: 'response', id: m.id, status: e.status || 500, error: e.status ? e.message : '本地操作失败' }));
                }
                else if (m.type === 'subscribe')
                    void this.subscribe(ws, m.id, m.session, m.history === "recent", m.paged === true);
                else if (m.type === 'unsubscribe') {
                    this.streams.get(m.id)?.abort();
                    this.streams.delete(m.id);
                }
            }
            catch {
                ws.close(1008, 'invalid message');
            }
        };
        ws.onclose = e => {
            clearTimeout(deadline);
            if (!current())
                return;
            this.socket = null;
            for (const c of this.streams.values())
                c.abort();
            this.streams.clear();
            if (e.code === 4001) {
                this.generation++;
                this.stopped = true;
                this.statusText = 'revoked';
                this.lastError = '设备授权已撤销，请重新绑定';
                return;
            }
            if (e.code === 4002) {
                this.waitingForDevice = true;
                this.lastError = '同一设备的另一条连接已接替，空闲后自动恢复';
            }
            this.statusText = this.waitingForDevice ? 'replaced' : 'connecting';
            this.timer = setTimeout(() => this.connect(), Math.min(30000, 1000 * 2 ** Math.min(this.attempts++, 5)) + Math.random() * 1000);
        };
    }
    send(ws, value) {
        if (ws.readyState !== WebSocket.OPEN)
            return;
        if (ws.bufferedAmount > LIMIT * 2) {
            ws.close(1008, 'slow connection');
            return;
        }
        const data = JSON.stringify(value);
        if (data.length > LIMIT) {
            ws.close(1009, 'message too large');
            return;
        }
        ws.send(data);
    }
    headers() { return this.opts.localToken ? { Authorization: `Bearer ${this.opts.localToken}` } : {}; }
    async local(route, body, long = false, method = body === undefined ? 'GET' : 'POST') {
        if (this.opts.access) {
            if (!this.access)
                throw error('本机会话未授权', 403);
            return this.access.request(route, body, method);
        }
        const r = await fetch(this.localUrl + route, { method,
            headers: { ...this.headers(), 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            signal: AbortSignal.timeout(long ? 24 * 3600000 : 20000), redirect: 'error' });
        const text = await r.text();
        if (!r.ok)
            throw error(text.slice(0, 400), r.status);
        try {
            return JSON.parse(text);
        }
        catch {
            return { ok: true };
        }
    }
    inside(cwd) {
        try {
            const real = fs.realpathSync(cwd);
            return !!this.config?.roots.some(root => { const rel = path.relative(root, real); return !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel); });
        }
        catch {
            return false;
        }
    }
    async sessions() { const list = await this.local('/sessions'); return list.filter((s) => s.kind === 'agent' && this.inside(s.cwd)); }
    async session(id) {
        if (typeof id !== 'string' || !idPattern.test(id))
            throw error('会话无效');
        const s = (await this.sessions()).find((s) => s.instanceId === id);
        if (!s)
            throw error('该会话未授权移动访问', 403);
        return s;
    }
    projectId(root) {
        return createHmac('sha256', this.config.deviceToken).update(root).digest('hex');
    }
    current(epoch) {
        if (epoch !== this.generation || this.stopped || !this.config || this.config.enabled === false)
            throw error('移动访问授权已变更，请重新确认', 403);
    }
    async groups(epoch, withProgress = false) {
        // Optional discovery only. Views and browse actions still go through
        // the existing session-bound, before/after-checked resource channel.
        const catalog = withProgress && this.opts.access ? await this.local('/api/plugin-resource-catalog').catch(() => []) : [];
        const shared = new Map((await this.sessions()).map(s => [s.instanceId, s.projectId]));
        const groups = await this.local('/api/projects');
        this.current(epoch);
        const placed = new Map(), legacy = new Map(), summaryIds = new Map();
        for (const e of Array.isArray(catalog) ? catalog : []) {
            if (!shared.has(e?.sessionId)) continue;
            const {pluginId,resourceId,sessionId}=e;
            if (typeof pluginId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(pluginId) || typeof resourceId !== 'string' || !/^[a-z][a-z0-9-]{0,79}$/.test(resourceId)) continue;
            const source = {pluginId,resourceId,sessionId};
            let index = legacy, key = resourceId;
            const projectId = placedProject(e);
            if (projectId === undefined) continue;
            if (projectId !== null) {
                source.placement = {kind:'project-progress',projectId};
                if (typeof e.summaryResourceId === 'string') summaryIds.set(source,e.summaryResourceId);
                index = placed; key = projectId;
            } else if (!resourceId.startsWith('progress-')) continue;
            key = JSON.stringify([key, sessionId]);
            if (!index.has(key)) index.set(key, []);
            index.get(key).push(source);
        }
        return groups.map((p) => {
            const sessionIds = p.sessionIds.filter((id) => shared.has(id));
            const members = new Set(sessionIds);
            const progressSources = placed.size || legacy.size ? sessionIds.flatMap(s => {
                if (shared.get(s) !== undefined && shared.get(s) !== p.id) return [];
                return [...(placed.get(JSON.stringify([p.id,s])) || []), ...(legacy.get(JSON.stringify([`progress-${p.id}-${s}`,s])) || [])];
            }) : [];
            const hints = Array.isArray(p.activities) ? p.activities.filter(a => members.has(a?.sessionId) && (shared.get(a.sessionId) === undefined || shared.get(a.sessionId) === p.id)) : [];
            // A summary belongs to a particular resource AND coordinator. Never
            // forward labels, member IDs, request IDs or private decision totals.
            const sources = progressSources.map(source => {
                const board = summaryIds.get(source); if (!board) return source;
                const matches = hints.filter(a=>a.pluginId===source.pluginId && a.sessionId===source.sessionId && a.progress?.resourceId===board);
                if (matches.length !== 1) return source;
                const n=matches[0].progress, valid=v=>Number.isSafeInteger(v)&&v>=0&&v<=1_000_000;
                if (!valid(n.running) || !valid(n.confirmation)) return source;
                const confirmation=(Array.isArray(n.approvalSessions)?n.approvalSessions:[]).reduce((sum,b)=>sum+(b && members.has(b.sessionId) && (shared.get(b.sessionId)===undefined || shared.get(b.sessionId)===p.id) && valid(b.count)?b.count:0),0);
                return {...source, progress:{running:n.running,confirmation:confirmation<=n.confirmation?confirmation:0}};
            });
            return { id: p.id, name: p.name, sessionIds, ...(sources.length ? {progressSources:sources} : {}),
                pinnedSessionIds: (p.pinnedSessionIds ?? []).filter((id) => members.has(id)),
                ...(Array.isArray(p.activities) ? { activities: hints.filter(a=>!a.progress).map(a=>({id:a.id,sessionId:a.sessionId,label:a.label,state:a.state})) } : {}) };
        })
            .filter((p) => p.sessionIds.length);
    }
    async projectTasks(args, epoch) {
        // The scoped host has separate task and conversation visibility rules.
        // Keep the legacy fallback limited to the original agent-only scope.
        if (this.opts.access) {
            if (typeof args?.projectId !== 'string' || !args.projectId) throw error('项目无效');
            const query = new URLSearchParams({ projectId: args.projectId });
            if (args.includeReviews === true) query.set('reviewTasks', '1');
            if (args.taskId !== undefined) {
                if (typeof args.taskId !== 'string' || !args.taskId) throw error('协作任务无效');
                const offset = args.offset ?? 0;
                if (!Number.isSafeInteger(offset) || offset < 0) throw error('读取位置无效');
                query.set('taskId', args.taskId);
                query.set('offset', String(offset));
            }
            const result = await this.local('/api/projects/tasks?' + query);
            this.current(epoch);
            return result;
        }
        const group = (await this.groups(epoch)).find((p) => p.id === args.projectId);
        if (!group)
            throw error('项目未共享或已不存在', 403);
        const query = new URLSearchParams({ projectId: group.id });
        const tasks = (await this.local('/api/projects/tasks?' + query)).filter((t) => group.sessionIds.includes(t.sourceId) && group.sessionIds.includes(t.recipientId));
        let result = tasks;
        if (args.taskId !== undefined) {
            if (!tasks.some((t) => t.id === args.taskId))
                throw error('协作任务未共享或已不存在', 403);
            const offset = args.offset ?? 0;
            if (!Number.isSafeInteger(offset) || offset < 0)
                throw error('读取位置无效');
            query.set('taskId', args.taskId);
            query.set('offset', String(offset));
            result = await this.local('/api/projects/tasks?' + query);
        }
        // Authorization may change while an output page is being retrieved.
        const latest = (await this.groups(epoch)).find((p) => p.id === group.id);
        this.current(epoch);
        const allowed = (t) => latest?.sessionIds.includes(t.sourceId) && latest.sessionIds.includes(t.recipientId);
        if (args.taskId !== undefined) {
            if (!allowed(tasks.find((t) => t.id === args.taskId)))
                throw error('协作任务授权已变更', 403);
            return result;
        }
        return result.filter(allowed);
    }
    async artifact(args, session, epoch) {
        if (typeof args.path !== 'string' || args.path.length > 8192)
            throw error('文件路径无效');
        const offset = args.offset;
        if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0))
            throw error('读取位置无效');
        let opened;
        try {
            opened = this.opts.access ? await this.access.openArtifact(session.instanceId, args.path) : await this.opts.openArtifact(session.cwd, args.path);
            this.current(epoch);
            const { file, stat, candidate } = opened;
            const fingerprint = (st) => createHmac('sha256', this.config.deviceToken)
                .update(JSON.stringify([session.instanceId, candidate, st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs])).digest('hex');
            const version = fingerprint(stat);
            if (args.version !== undefined && args.version !== version)
                throw error('文件已更新，请重新下载', 409);
            if (offset === undefined)
                return { name: path.basename(candidate), size: stat.size, version };
            if (typeof args.version !== 'string' || offset > stat.size)
                throw error('文件下载参数无效');
            const bytes = Buffer.alloc(Math.min(256 * 1024, stat.size - offset));
            let used = 0;
            while (used < bytes.length) {
                const { bytesRead } = await file.read(bytes, used, bytes.length - used, offset + used);
                if (!bytesRead)
                    throw error('文件已更新，请重新下载', 409);
                used += bytesRead;
            }
            if (fingerprint(await file.stat()) !== version)
                throw error('文件已更新，请重新下载', 409);
            this.current(epoch);
            return { data: bytes.toString('base64'), nextOffset: offset + used, size: stat.size, version };
        }
        catch (e) {
            if (e.status)
                throw e;
            throw error('文件不存在或无法读取', 404);
        }
        finally {
            await opened?.file.close();
        }
    }
    execute(op, args) {
        return this.track(this.requests, () => this.executeRequest(op, args));
    }
    async executeRequest(op, args) {
        if (!this.config || this.config.enabled === false || this.stopped)
            throw error('移动访问已关闭', 403);
        const epoch = this.generation;
        const access = this.access;
        const archivedHistory = !!(this.opts.access && typeof access?.archivedSessions === 'function' && typeof access?.archivedHistory === 'function');
        const conversationHistory = !!(this.opts.access && typeof access?.conversationHistory === 'function');
        if (op === 'capabilities')
            return { composerInputs: true, projects: true, tasks: true, artifacts: true, imageResources: true, thinking: true, queue: true, steering: true, queueActions: true, sessionNetwork: true, sessionDelete: true, pluginResources: true, archivedHistory, conversationHistory };
        if (op === 'conversation-history') {
            if (!conversationHistory) throw error('该设备不支持聊天历史分页', 404);
            if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(k => !['session','mode','cursor'].includes(k)))
                throw error('历史读取参数无效');
            const data = await access.conversationHistory(args.session, args.mode, args.cursor);
            this.current(epoch);
            if (Buffer.byteLength(JSON.stringify(data)) > 256 * 1024) throw error('历史结果过大', 413);
            return data;
        }
        if (op === 'archived-sessions' || op === 'archived-history') {
            if (!archivedHistory) throw error('该设备不支持读取归档历史', 403);
            if (!args || typeof args !== 'object' || Array.isArray(args)) throw error('归档读取参数无效');
            const list = op === 'archived-sessions';
            if (Object.keys(args).some(k => list || (k !== 'session' && k !== 'offset'))) throw error('归档读取参数无效');
            const data = list ? await access.archivedSessions() : await access.archivedHistory(args.session, args.offset === undefined ? 0 : args.offset);
            this.current(epoch);
            // No silent catalog truncation or socket close on oversized results.
            if (Buffer.byteLength(JSON.stringify(data)) > LIMIT - 1024) throw error('归档结果过大，暂时无法读取', 413);
            return data;
        }
        if (op === 'composer-input') {
            const session = await this.session(args.session); this.current(epoch);
            let route = `/${session.instanceId}/composer-inputs`;
            if (args.action === 'list') return this.local(route);
            if (!['start','status','cancel'].includes(args.action) || !/^[a-f0-9]{32}$/.test(args.input || '') || !/^[a-f0-9-]{36}$/.test(args.requestId || '')) throw error('Invalid media request');
            route += `/${args.input}/${args.requestId}`;
            return this.local(route, args.action === 'start' ? {revision:args.revision, data:args.data, mimeType:args.mimeType} : undefined, false, {start:'POST',status:'GET',cancel:'DELETE'}[args.action]);
        }
        if (op === 'project-groups')
            return this.groups(epoch, args?.progress === true);
        if (op === 'project-tasks')
            return this.projectTasks(args, epoch);
        if (op === 'sessions') {
            const result = await this.sessions();
            this.current(epoch);
            return result;
        }
        if (op === 'projects')
            return this.config.roots.map(p => ({ id: this.projectId(p), name: path.basename(p) || p }));
        if (op === 'plugin-entries') {
            const list = await this.local('/api/plugin-conversations');
            this.current(epoch);
            const shared = await this.sessions();
            this.current(epoch);
            return list.filter((e) => e.sessionId && shared.some((s) => s.instanceId === e.sessionId)).map((e) => ({ pluginId: e.pluginId, key: e.key, label: e.label, resource: e.resource, ...(e.description ? { description: e.description } : {}), sessionId: e.sessionId }));
        }
        if (op === 'models')
            return this.local('/api/models');
        if (op === 'request-status') {
            if (typeof args.requestId !== 'string')
                throw error('请求 ID 无效');
            const key = this.config.deviceId + ':' + args.requestId;
            return this.entries[key] || { state: this.validating.has(key) ? 'pending' : 'missing' };
        }
        if (op === 'create') {
            const root = this.config.roots.find(p => this.projectId(p) === args.project);
            if (!root)
                throw error('项目授权已变更，请刷新项目列表后重试', 403);
            return this.once(args.requestId, op, { project: args.project }, () => this.local('/sessions', { cwd: root, kind: 'agent' }));
        }
        if (op === 'submit')
            return this.submit(args);
        if (op === 'session-delete') {
            if (args.confirm !== true || typeof args.session !== 'string' || !idPattern.test(args.session)
                || typeof args.requestId !== 'string' || !/^[a-zA-Z0-9-]{16,80}$/.test(args.requestId))
                throw error('请确认删除指定对话');
            const payload = { session: args.session, confirm: true };
            const remove = async () => {
                // Recheck after admission; revocation while lookup is pending cannot delete.
                const shared = await this.session(args.session);
                this.current(epoch);
                await this.local(`/${shared.instanceId}/`, undefined, true, 'DELETE');
                return { ok: true };
            };
            // A completed deletion is no longer in /sessions. Its durable receipt
            // must still be recoverable, including when the first response was lost.
            if (this.entries[this.config.deviceId + ':' + args.requestId])
                return this.once(args.requestId, op, payload, remove);
            await this.session(args.session);
            this.current(epoch);
            return this.once(args.requestId, op, payload, remove);
        }
        const session = await this.session(args.session);
        // Disabling or rebinding advances the generation while session lookup may be awaiting the Hub.
        if (epoch !== this.generation || this.stopped)
            throw error('移动访问授权已变更，请重新确认', 403);
        if (op === 'plugin-resource') {
            if (typeof args.pluginId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(args.pluginId) || typeof args.resourceId !== 'string' || !/^[a-z][a-z0-9-]{0,79}$/.test(args.resourceId))
                throw error('Invalid plugin resource');
            if (args.projectId !== undefined && !validProjectId(args.projectId)) throw error('Invalid project scope');
            const unavailable = () => error('Plugin resource unavailable', 403);
            const binding = async currentSession => {
                this.current(epoch);
                const catalog = await this.local('/api/plugin-resource-catalog');
                this.current(epoch);
                const resource = catalog.find(e => e.pluginId === args.pluginId && e.resourceId === args.resourceId && e.sessionId === session.instanceId);
                if (!resource) throw unavailable();
                const declared = placedProject(resource);
                if (declared === undefined) throw unavailable();
                const project = declared ?? args.projectId ?? null;
                if (project === null) return null; // A normal conversation resource has no project requirement.
                if (args.projectId !== undefined && args.projectId !== project || declared === null && args.resourceId !== `progress-${project}-${session.instanceId}`) throw unavailable();
                if (currentSession.projectId === undefined) {
                    // Older session catalogs only expose membership in their project groups.
                    const projects = await this.local('/api/projects'); this.current(epoch);
                    if (!projects.some(p => p.id === project && p.sessionIds.includes(session.instanceId))) throw unavailable();
                } else if (currentSession.projectId !== project) throw unavailable();
                return project;
            };
            const project = await binding(session);
            const check = async () => { if (await binding(await this.session(session.instanceId)) !== project) throw unavailable(); };
            if (project !== null && args.body !== undefined && (args.body?.action !== 'browse' || args.body.confirm)) throw error('协作进度仅支持浏览', 403);
            const route = `/api/plugin-resources/${args.pluginId}/${args.resourceId}?remoteSession=${session.instanceId}`;
            for (const [key, value] of this.resourceViews)
                if (value.expires < Date.now() || value.epoch !== epoch)
                    this.resourceViews.delete(key);
            if (args.receipt !== undefined) {
                const cached = this.resourceViews.get(this.config.deviceId + ':' + args.receipt);
                if (!cached || cached.session !== session.instanceId || cached.pluginId !== args.pluginId || cached.resourceId !== args.resourceId || cached.project !== project)
                    throw error('操作结果已过期，请重新打开面板核对', 409);
                // No asynchronous step between the live binding and this in-memory lookup.
                return cached.value;
            }
            const run = async () => {
                // A queued action must revalidate at execution; a direct GET already did so.
                if (args.body !== undefined) await check();
                const result = await this.local(route, args.body);
                await check();
                if (args.body === undefined)
                    return result;
                if (this.resourceViews.size >= 100)
                    this.resourceViews.delete(this.resourceViews.keys().next().value);
                this.resourceViews.set(this.config.deviceId + ':' + args.requestId, { epoch, expires: Date.now() + 300000, session: session.instanceId, pluginId: args.pluginId, resourceId: args.resourceId, project, value: result });
                return { resourceReceipt: args.requestId };
            };
            // Keep durable exactly-once receipts, without writing private memory views to the journal.
            return args.body === undefined ? run() : this.once(args.requestId, op, { session: session.instanceId, pluginId: args.pluginId, resourceId: args.resourceId, body: args.body, ...(project !== null ? {project} : {}) }, run);
        }
        if (op === 'image-resource') {
            if (typeof args.id !== 'string' || !/^[a-f0-9]{64}$/.test(args.id))
                throw error('Invalid image resource');
            if (args.version !== undefined && args.version !== args.id)
                throw error('Image version mismatch', 409);
            if (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || args.offset < 0))
                throw error('Invalid image offset');
            const route = `/${session.instanceId}/image-resources/${args.id}?` + (args.offset === undefined ? 'meta=1' : 'offset=' + args.offset);
            const result = await this.local(route);
            this.current(epoch);
            // Recheck directory authorization after the image read, including rebind/revoke.
            await this.session(session.instanceId);
            this.current(epoch);
            return result;
        }
        if (op === 'artifact')
            return this.artifact(args, session, epoch);
        if (op === 'session-network' || op === 'set-session-network') {
            if (op === 'set-session-network' && args.enabled !== null && typeof args.enabled !== 'boolean')
                throw error('VPN 设置无效');
            const policy = op === 'session-network' ? await this.local('/api/settings/network')
                : await this.local('/api/settings/network', { session: session.instanceId, enabled: args.enabled }, false, 'PUT');
            this.current(epoch);
            if (typeof policy?.proxyEnabled !== 'boolean' || !policy.sessions || typeof policy.sessions !== 'object')
                throw error('无法读取 VPN 设置', 502);
            const enabled = policy.sessions[session.instanceId] ?? null;
            // Never expose global write access or the policies of other conversations.
            return { session: session.instanceId, enabled, effective: enabled ?? policy.proxyEnabled, globalEnabled: policy.proxyEnabled };
        }
        if (op === 'queue')
            return this.local(`/${session.instanceId}/queue`);
        if (op === 'queue-update') {
            if (typeof args.id !== 'string' || !/^[a-zA-Z0-9-]{16,80}$/.test(args.id))
                throw error('排队消息 ID 无效');
            return this.local(`/${session.instanceId}/queue/update`, { id: args.id, requestId: args.requestId, revision: args.revision, action: args.action, query: args.query });
        }
        if (op === 'queue-withdraw') {
            if (typeof args.id !== 'string' || !/^[a-zA-Z0-9-]{16,80}$/.test(args.id))
                throw error('排队消息 ID 无效');
            return this.local(`/${session.instanceId}/queue/withdraw`, { id: args.id, requestId: args.requestId });
        }
        if (op === 'thinking')
            return this.local(`/${session.instanceId}/thinking`);
        if (op === 'set-thinking') {
            if (session.isProcessing)
                throw error('请等待本轮回复结束', 409);
            if (typeof args.model !== 'string' || !args.model || typeof args.provider !== 'string' || !args.provider
                || typeof args.level !== 'string' || !args.level || args.level.length > 32)
                throw error('思考深度参数无效');
            // The Hub validates native levels and rejects a model changed since the phone read it.
            return this.local(`/${session.instanceId}/thinking`, { model: args.model, provider: args.provider, level: args.level });
        }
        if (op === 'cancel')
            return this.local(`/${session.instanceId}/cancel`, {});
        if (op === 'permission') {
            if (!['approved', 'denied'].includes(args.outcome) || typeof args.requestId !== 'string')
                throw error('审批参数无效');
            return this.local('/api/permission/decide', { sessionId: session.instanceId, requestId: args.requestId, outcome: args.outcome, sessionWide: false, onceOnly: true });
        }
        if (op === 'model') {
            if (session.isProcessing)
                throw error('请等待本轮回复结束', 409);
            if (typeof args.model !== 'string' || typeof args.provider !== 'string')
                throw error('模型无效');
            if (this.opts.access)
                return this.local(`/${session.instanceId}/model`, { model: args.model, provider: args.provider }, false, 'PUT');
            const r = await fetch(this.localUrl + `/${session.instanceId}/model`, { method: 'PUT', headers: { ...this.headers(), 'Content-Type': 'application/json' }, body: JSON.stringify({ model: args.model, provider: args.provider }), signal: AbortSignal.timeout(20000) });
            if (!r.ok)
                throw error('切换模型失败', r.status);
            return r.json();
        }
        if (op === 'image') {
            if (typeof args.id !== 'string' || !new RegExp(`^${session.instanceId}_img_[a-z0-9]+_[a-z0-9]+$`).test(args.id))
                throw error('图片不属于此会话', 403);
            const r = this.opts.access ? await this.access.image(session.instanceId, args.id) : await fetch(this.localUrl + '/api/uploads/' + args.id, { headers: this.headers(), signal: AbortSignal.timeout(20000) });
            if (!r.ok)
                throw error('图片不存在', 404);
            const b = Buffer.from(await r.arrayBuffer());
            if (b.length > 4 * 1024 * 1024)
                throw error('图片过大', 413);
            return { data: b.toString('base64'), mimeType: r.headers.get('content-type') };
        }
        throw error('该操作不支持远程调用', 403);
    }
    async submit(args) {
        if (typeof args.requestId !== 'string' || !/^[a-zA-Z0-9-]{16,80}$/.test(args.requestId))
            throw error('请求 ID 无效');
        const key = this.config.deviceId + ':' + args.requestId, epoch = this.generation;
        this.validating.set(key, (this.validating.get(key) || 0) + 1);
        try {
            const session = await this.session(args.session);
            if (epoch !== this.generation || this.stopped || this.config?.enabled === false)
                throw error('移动访问授权已变更，请重新确认', 403);
            const query = args.query;
            if (typeof query !== 'string' || query.length > 200000 || (!query.trim() && !args.images?.length))
                throw error('消息为空或过长');
            // Shell shortcuts and slash commands are separate local capabilities, not remote chat.
            if (/^\s*[!/]/.test(query))
                throw error('请使用普通对话；命令和终端操作请在桌面进行', 403);
            const images = args.images || [];
            if (!Array.isArray(images) || images.length > 4 || images.some((x) => !x || !/^image\/(png|jpeg|webp|gif)$/.test(x.mimeType) || (x.id !== undefined
                ? typeof x.id !== 'string' || !new RegExp(`^${session.instanceId}_img_[a-z0-9]+_[a-z0-9]+$`).test(x.id)
                : typeof x.data !== 'string' || x.data.length > 4 * 1024 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(x.data))))
                throw error('图片格式或大小无效');
            if (args.delivery !== undefined && args.delivery !== 'queue' && args.delivery !== 'steer')
                throw error('发送方式无效');
            const delivery = args.delivery === undefined ? {} : { delivery: args.delivery };
            return this.once(args.requestId, 'submit', { session: session.instanceId, query, images, ...delivery }, () => this.local(`/${session.instanceId}/submit`, { query, images, ...delivery }, true));
        }
        finally {
            const remaining = (this.validating.get(key) || 1) - 1;
            if (remaining)
                this.validating.set(key, remaining);
            else
                this.validating.delete(key);
        }
    }
    once(id, op, payload, run) {
        if (typeof id !== 'string' || !/^[a-zA-Z0-9-]{16,80}$/.test(id))
            throw error('请求 ID 无效');
        const key = this.config.deviceId + ':' + id;
        const digest = createHash('sha256').update(JSON.stringify({ op, payload })).digest('hex');
        const old = this.entries[key];
        if (old) {
            if (old.digest !== digest)
                throw error('请求 ID 已用于其他内容', 409);
            return old;
        }
        if (Object.keys(this.entries).length >= 100000)
            throw error('远程发送记录已满，请在桌面维护记录', 507);
        if (this.operations.size >= 8)
            throw error('等待本地任务完成后再发送', 429);
        const entry = { digest, state: 'pending' };
        this.entries[key] = entry;
        try {
            this.saveJournal();
        }
        catch (e) {
            delete this.entries[key];
            throw e;
        }
        // Save BEFORE invoking any effect. A crash leaves an unknown result, never automatic re-execution.
        const task = run().then(result => { entry.state = 'done'; entry.result = result; }, e => {
            entry.state = 'unknown';
            entry.error = e.status ? e.message : '结果未知，请查看对话后再决定是否重发';
        }).finally(() => { try {
            this.saveJournal();
        }
        catch {
            this.lastError = '发送状态保存失败，请检查磁盘';
        } this.operations.delete(key); });
        this.operations.set(key, task);
        return entry;
    }
    subscribe(ws, id, sessionId, recent = false, paged = false) {
        return this.track(this.subscriptions, () => this.subscribeRequest(ws, id, sessionId, recent, paged));
    }
    async subscribeRequest(ws, id, sessionId, recent = false, paged = false) {
        if (!this.accepting || this.stopped) {
            this.send(ws, { type: 'end', id });
            return;
        }
        if (typeof id !== 'string' || id.length > 80 || this.streams.size >= 8 || this.streams.has(id)) {
            this.send(ws, { type: 'end', id });
            return;
        }
        const c = new AbortController();
        this.streams.set(id, c);
        const permissionCheck = setInterval(() => { void this.session(sessionId).catch(() => c.abort()); }, 15000);
        try {
            await this.session(sessionId);
            if (c.signal.aborted || ws.readyState !== WebSocket.OPEN)
                return;
            const r = this.opts.access ? await this.access.events(sessionId, recent, c.signal, recent && paged && typeof this.access.conversationHistory === 'function') : await fetch(this.localUrl + `/events?subs=${sessionId}:all${recent ? "&view=mobile" : ""}`, { headers: this.headers(), signal: c.signal });
            if (!r.ok || !r.body)
                throw Error('stream unavailable');
            const reader = r.body.getReader(), decoder = new TextDecoder();
            let buffer = '', outgoing = '';
            const flush = () => {
                while (outgoing) {
                    let next = Math.min(60000, outgoing.length);
                    if (next < outgoing.length && /[\uD800-\uDBFF]/.test(outgoing[next - 1]))
                        next--;
                    this.send(ws, { type: 'event', id, data: outgoing.slice(0, next) });
                    outgoing = outgoing.slice(next);
                }
            };
            while (!c.signal.aborted) {
                const { value, done } = await reader.read();
                if (done)
                    break;
                buffer += decoder.decode(value, { stream: true });
                if (buffer.length > LIMIT)
                    throw Error('frame too large');
                let end;
                while ((end = buffer.indexOf('\n\n')) >= 0) {
                    const frame = buffer.slice(0, end);
                    buffer = buffer.slice(end + 2);
                    const line = frame.split('\n').find(l => l.startsWith('data: '));
                    if (!line)
                        continue;
                    const data = JSON.parse(line.slice(6));
                    if (data.meta?.name === 'shell:cwd-change' && !this.inside(data.payload?.cwd || ''))
                        throw Error('project no longer shared');
                    if (data.meta?.name === 'shell:pty-data' || data.meta?.name === 'shell:output' || data.meta?.name === 'pty:data' || data.meta?.name === 'pty:resize' || data.meta?.name?.startsWith('terminal:'))
                        continue;
                    // Coalesce small replay events per HTTP read; retain exact SSE bytes.
                    outgoing += frame + '\n\n';
                    if (outgoing.length >= 60000)
                        flush();
                }
                flush();
            }
        }
        catch { /* reconnect always requests a fresh replay, never a partial stale history */ }
        finally {
            c.abort();
            clearInterval(permissionCheck);
            if (this.streams.get(id) === c)
                this.streams.delete(id);
            this.send(ws, { type: 'end', id });
        }
    }
}
