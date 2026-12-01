import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
type InlineReview = { recipientId: string; requestKey: string; message: string };
export interface MessageGrant {
    targetId: string;
    template: string;
    variables?: string[];
    label: string;
    minIntervalMs: number;
    maxRuns?: number;
    expiresAt?: number;
    /** Explicit opt-in for event-triggered background work. */
    pauseOnStop?: boolean;
    recoverQueued?: boolean;
    projectId?: string;
    /** Optional exact, one-shot review dispatches approved alongside continuation. */
    inlineReviews?: InlineReview[];
}
export interface Delivery {
    id: string;
    pluginId: string;
    grantId: string;
    key: string;
    fingerprint: string;
    targetId: string;
    message: string;
    label: string;
    createdAt: number;
    expiresAt: number;
    state: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'expired' | 'interrupted';
    error?: string;
    startedAt?: number;
    finishedAt?: number;
}
interface Grant extends MessageGrant {
    id: string;
    pluginId: string;
    binding: string;
    revoked: boolean;
    used: number;
    lastAt?: number;
    reviewBindings?: string[];
}
export interface DeliveryPort {
    activePlugin?(id: string): boolean;
    target(id: string): {
        title: string;
        binding: string;
        projectId?: string | null;
    } | undefined;
    reviewTarget?(id: string, projectId: string): { title: string; binding: string } | undefined;
    busy(id: string): boolean;
    dispatch(delivery: Delivery, before: () => void, settled: (state: 'completed' | 'failed' | 'cancelled', error?: string) => void): Promise<void>;
}
const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const text = (v: unknown, max: number) => typeof v === 'string' && v.trim().length > 0 && v.length <= max && !v.includes('\0');
/** The specific submission was rejected before changing the queue or grant. */
function rejectSubmission(message: string): never {
    throw Object.assign(Error(message), { code: 'EXTENSION_MESSAGE_REJECTED' });
}
/** Durable, authorized message admission. No calendar, recurrence, or plugin business rules. */
export class ExtensionMessages {
    private state: {
        version: 1;
        cleanShutdown?: boolean;
        grants: Record<string, Grant>;
        deliveries: Record<string, Delivery>;
    };
    private active = new Map<string, AbortSignal>();
    private suspended = new Set<AbortSignal>();
    private timer?: ReturnType<typeof setInterval>;
    private inFlight = new Set<string>();
    // Confirmation tokens are process-local; stops also invalidate previews
    // created before any grant exists. Ordinary scheduled grants are unaffected.
    private stopRevisions = new Map<string, number>();
    private closed = false;
    private shuttingDown = false;
    prepareShutdown() { this.shuttingDown = true; }
    private fault: unknown;
    constructor(private file: string, private port: DeliveryPort, private now = Date.now) {
        this.state = { version: 1, cleanShutdown: false, grants: {}, deliveries: {} };
        try {
            if (fs.existsSync(file)) {
                const data = JSON.parse(fs.readFileSync(file, 'utf8'));
                if (data.version !== 1 || !data.grants || !data.deliveries ||
                    (data.cleanShutdown !== undefined && typeof data.cleanShutdown !== 'boolean'))
                    throw Error('Invalid extension message store');
                this.state = data;
                // Persist a dirty marker before this host can admit work. If
                // both ledgers later fail, recovery can still detect the gap.
                const recover = this.state.cleanShutdown === true;
                if (!recover) for (const grant of Object.values(this.state.grants))
                    if (grant.recoverQueued) grant.revoked = true;
                for (const d of Object.values(this.state.deliveries)) {
                    const grant = this.state.grants[d.grantId];
                    if (d.state === 'queued' && grant?.recoverQueued) {
                        if (!grant.revoked) continue;
                        d.state = 'cancelled';
                        d.error = 'Recovery authorization unavailable after restart';
                        d.finishedAt = this.now();
                    } else if (['queued', 'running'].includes(d.state)) {
                        d.state = 'interrupted';
                        d.error = 'Host restarted; automatic replay is disabled';
                        d.finishedAt = this.now();
                    }
                }
                this.state.cleanShutdown = false;
                this.save();
            }
        }
        catch (error) {
            this.fault = error;
        }
    }
    private save() {
        if (this.fault)
            throw Error('Message persistence unavailable; restart after resolving the storage error');
        const tmp = this.file + '.' + randomUUID() + '.tmp';
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
            fs.writeFileSync(tmp, JSON.stringify(this.state), { mode: 0o600, flush: true });
            fs.renameSync(tmp, this.file);
        }
        catch (e) {
            this.fault = e;
            throw e;
        }
        finally {
            try {
                fs.unlinkSync(tmp);
            }
            catch { }
        }
    }
    private guard(pluginId: string) { if (this.closed || this.shuttingDown || this.fault || this.active.get(pluginId)?.aborted !== false)
        throw Error('Plugin message service unavailable'); }
    start() { if (!this.timer && !this.closed) {
        this.timer = setInterval(() => { void this.pump().catch(() => { }); }, 1000);
        this.timer.unref?.();
    } }
    bind(pluginId: string, signal: AbortSignal) {
        if (this.active.has(pluginId) && !this.active.get(pluginId)!.aborted)
            throw Error('Plugin already has an active message service');
        this.active.set(pluginId, signal);
        signal.addEventListener('abort', () => {
            this.suspended.delete(signal);
            if (this.active.get(pluginId) !== signal)
                return;
            this.active.delete(pluginId);
            if (this.closed) return;
            for (const d of Object.values(this.state.deliveries))
                if (d.pluginId === pluginId && d.state === 'queued' && !(this.shuttingDown && this.state.grants[d.grantId]?.recoverQueued)) {
                    d.state = 'cancelled';
                    d.error = 'Plugin stopped';
                    d.finishedAt = this.now();
                }
            try {
                this.save();
            }
            catch { }
        }, { once: true });
        const guard = () => { signal.throwIfAborted(); this.guard(pluginId); };
        return Object.freeze({
            // The plugin can shut admission even if its own ledger cannot be read.
            // Revoke recoverable grants in the host store so it cannot revive them on restart.
            suspendAdmission: () => {
                signal.throwIfAborted();
                this.suspended.add(signal);
                if (this.closed || this.fault || this.active.get(pluginId) !== signal)
                    throw Error('Plugin message service unavailable');
                const recoverable = Object.values(this.state.grants).filter(g => g.pluginId === pluginId && g.recoverQueued && !g.revoked);
                if (recoverable.length) this.revokeGrants(recoverable);
            },
            submit: (input: {
                grantId: string;
                key: string;
                values?: Record<string, string>;
                expiresAt: number;
            }) => {
                guard();
                if (this.suspended.has(signal)) throw Error('Plugin message admission suspended');
                return this.submit(pluginId, input);
            },
            lookup: (key: string) => { guard(); const d = this.state.deliveries[hash([pluginId, key])]; return d ? copy(d) : undefined; },
            status: (id: string) => { guard(); const d = this.state.deliveries[id]; if (!d || d.pluginId !== pluginId)
                throw Error('Delivery unavailable'); return copy(d); },
            revoke: (id: string) => { guard(); this.revoke(pluginId, id); },
            authorization: (id: string) => { guard(); const g = this.state.grants[id];
                if (!g || g.pluginId !== pluginId) return undefined;
                return { revoked: g.revoked, used: g.used, maxRuns: g.maxRuns, expiresAt: g.expiresAt };
            },
            cancel: (key: string) => { guard(); const d = this.state.deliveries[hash([pluginId, key])];
                if (d?.state === 'queued') { d.state = 'cancelled'; d.finishedAt = this.now(); this.save(); }
            },
        });
    }
    assertInlineReview(pluginId: string, grantId: string, sender: string, projectId: string, review: InlineReview, signal: AbortSignal) {
        signal.throwIfAborted(); this.guard(pluginId);
        const g = this.state.grants[grantId];
        const index = Array.isArray(g?.inlineReviews) ? g.inlineReviews.findIndex(r => r.requestKey === review.requestKey &&
            r.recipientId === review.recipientId && r.message === review.message) : -1;
        const source = this.port.target(sender), target = this.port.reviewTarget?.(review.recipientId, projectId);
        if (this.active.get(pluginId) !== signal || this.suspended.has(signal) || this.port.activePlugin?.(pluginId) === false ||
            !g || g.pluginId !== pluginId || g.revoked || (g.expiresAt ?? 0) <= this.now() || g.targetId !== sender ||
            g.projectId !== projectId || source?.projectId !== projectId || source.binding !== g.binding ||
            index < 0 || !target || target.binding !== g.reviewBindings?.[index]) throw Error('Inline review approval changed or unavailable');
    }
    prepare(pluginId: string, input: MessageGrant) {
        this.guard(pluginId);
        const spec = copy(input);
        if (!text(spec.targetId, 100) || !text(spec.label, 120) || !text(spec.template, 8000) || !Number.isSafeInteger(spec.minIntervalMs) || spec.minIntervalMs < 0 || spec.minIntervalMs > 366 * 86400000
            || (spec.maxRuns !== undefined && (!Number.isSafeInteger(spec.maxRuns) || spec.maxRuns < 1 || spec.maxRuns > 100000))
            || (spec.expiresAt !== undefined && (!Number.isSafeInteger(spec.expiresAt) || spec.expiresAt <= this.now())))
            throw Error('Invalid message authorization');
        if (!Array.isArray(spec.variables ?? []) || (spec.variables ?? []).length > 8 || (spec.variables ?? []).some(v => !/^\w{1,40}$/.test(v)))
            throw Error('Invalid message variables');
        if ([spec.pauseOnStop, spec.recoverQueued].some(v => v !== undefined && typeof v !== 'boolean')
            || (spec.projectId !== undefined && !text(spec.projectId, 100))) throw Error('Invalid message lifecycle policy');
        const target = this.port.target(spec.targetId);
        if (!target || (spec.projectId !== undefined && target.projectId !== spec.projectId))
            throw Error('Target conversation unavailable or project changed');
        const reviews = spec.inlineReviews;
        if (reviews !== undefined && (!spec.projectId || !spec.pauseOnStop || spec.expiresAt === undefined ||
            !Array.isArray(reviews) || reviews.length < 1 || reviews.length > 4 || reviews.some(r => !r ||
                Object.keys(r).length !== 3 || !text(r.recipientId, 100) || r.recipientId === spec.targetId ||
                !/^[a-f0-9]{64}$/.test(r.requestKey) || !text(r.message, 2000)) ||
            new Set(reviews.map(r => r.requestKey)).size !== reviews.length)) throw Error('Invalid inline review authorization');
        const reviewTargets = reviews?.map(r => {
            const target = this.port.reviewTarget?.(r.recipientId, spec.projectId!);
            if (!target) throw Error('Inline review target unavailable or not authorized');
            return target;
        });
        return { spec, binding: target.binding, reviewBindings: reviewTargets?.map(r => r.binding),
            stopRevision: spec.pauseOnStop ? (this.stopRevisions.get(spec.targetId) ?? 0) : undefined, fields: [
                { label: '目标对话', value: `${target.title} (${spec.targetId})` },
                { label: '任务内容', value: spec.template },
                { label: '权限范围', value: '仅提交此消息；工具操作仍遵守原有授权' },
                ...(spec.pauseOnStop ? [{ label: '停止行为', value: '点击停止将撤销此自动接续授权，需手动恢复' }] : []),
                ...(spec.recoverQueued ? [{ label: '重启行为', value: '正常退出后仅恢复尚未开始的消息；异常退出后需重新确认' }] : []),
                { label: '最短提交间隔', value: `${spec.minIntervalMs / 1000}s` },
                { label: '最多提交', value: String(spec.maxRuns ?? '持续有效，直到撤销') },
                ...(spec.expiresAt ? [{ label: '授权截止', value: new Date(spec.expiresAt).toISOString() }] : []),
                ...(reviews?.map((r, i) => ({ label: `自动文字评审 ${i + 1} · ${reviewTargets![i].title} (${r.recipientId})`, value: r.message })) ?? []),
            ] };
    }
    /** Called only by the host's confirmed interaction path; not injected into plugins. */
    approve(pluginId: string, prepared: ReturnType<ExtensionMessages['prepare']>) {
        const next = this.prepare(pluginId, prepared.spec);
        if (next.binding !== prepared.binding || next.stopRevision !== prepared.stopRevision ||
            JSON.stringify(next.reviewBindings) !== JSON.stringify(prepared.reviewBindings))
            throw Error('Target conversation changed; review again');
        if (Object.keys(this.state.grants).length >= 20000)
            throw Error('Authorization store capacity reached');
        const id = randomUUID();
        this.state.grants[id] = { ...next.spec, id, pluginId, binding: next.binding, reviewBindings: next.reviewBindings, revoked: false, used: 0 };
        this.save();
        return id;
    }
    revoke(pluginId: string, id: string) {
        const g = this.state.grants[id];
        if (!g || g.pluginId !== pluginId)
            throw Error('Authorization unavailable');
        this.revokeGrants([g]);
    }
    private revokeGrants(grants: Grant[]) {
        const ids = new Set(grants.map(g => g.id));
        for (const g of grants) g.revoked = true;
        for (const d of Object.values(this.state.deliveries))
            if (ids.has(d.grantId) && d.state === 'queued') {
                d.state = 'cancelled';
                d.finishedAt = this.now();
            }
        this.save();
    }
    /** Explicit user stop revokes only grants which opted into this behavior. */
    stopTarget(targetId: string) {
        this.stopRevisions.set(targetId, (this.stopRevisions.get(targetId) ?? 0) + 1);
        const grants = Object.values(this.state.grants).filter(g => g.targetId === targetId && g.pauseOnStop && !g.revoked);
        // One durable commit: a stopped coordinator may own multiple workflows.
        // Never leave a recoverable checkpoint with only some grants revoked.
        if (grants.length) this.revokeGrants(grants);
    }
    private submit(pluginId: string, input: {
        grantId: string;
        key: string;
        values?: Record<string, string>;
        expiresAt: number;
    }) {
        if (!text(input.key, 180) || !Number.isSafeInteger(input.expiresAt))
            rejectSubmission('Invalid delivery request');
        const fingerprint = hash(input), id = hash([pluginId, input.key]);
        const existing = this.state.deliveries[id];
        if (existing) {
            if (existing.fingerprint !== fingerprint)
                rejectSubmission('Delivery key already bound to different parameters');
            return copy(existing);
        }
        const g = this.state.grants[input.grantId];
        if (!g || g.pluginId !== pluginId || g.revoked)
            rejectSubmission('Message authorization revoked or unavailable');
        if (g.expiresAt !== undefined && g.expiresAt <= this.now())
            rejectSubmission('Message authorization expired');
        if (g.maxRuns !== undefined && g.used >= g.maxRuns)
            rejectSubmission('Message authorization exhausted');
        if (g.lastAt !== undefined && this.now() - g.lastAt < g.minIntervalMs)
            rejectSubmission('Message authorization rate limit');
        const target = this.port.target(g.targetId);
        if (!target || target.binding !== g.binding)
            rejectSubmission('Target conversation unavailable or changed');
        const values = input.values ?? {};
        if (!values || Array.isArray(values) || Object.entries(values).some(([k, v]) => !g.variables?.includes(k) || typeof v !== 'string' || v.length > 160 || /[\r\n\0]/.test(v)))
            rejectSubmission('Invalid message variables');
        const message = g.template.replace(/\{\{(\w+)\}\}/g, (token, k) => { if (!Object.hasOwn(values, k))
            rejectSubmission(`Missing variable ${k}`); return values[k]; });
        if (message.length > 10000)
            rejectSubmission('Message too long');
        if (Object.keys(this.state.deliveries).length >= 20000)
            throw Error('Delivery receipt capacity reached; automatic pruning is disabled');
        const d: Delivery = { id, pluginId, grantId: g.id, key: input.key, fingerprint, targetId: g.targetId, message, label: g.label, createdAt: this.now(), expiresAt: Math.min(input.expiresAt, g.expiresAt ?? Infinity), state: input.expiresAt <= this.now() ? 'expired' : 'queued' };
        this.state.deliveries[id] = d;
        g.used++;
        g.lastAt = this.now();
        this.save();
        return copy(d);
    }
    async pump() {
        if (this.closed || this.shuttingDown || this.fault)
            return;
        const pending: Promise<void>[] = [];
        for (const d of Object.values(this.state.deliveries)) {
            if (d.state !== 'queued')
                continue;
            const g = this.state.grants[d.grantId], target = this.port.target(d.targetId);
            if (d.expiresAt <= this.now()) {
                d.state = 'expired';
                d.finishedAt = this.now();
                this.save();
                continue;
            }
            if (!g || g.revoked || !target || target.binding !== g.binding || (g.projectId !== undefined && target.projectId !== g.projectId)) {
                d.state = 'cancelled';
                d.error = 'Target or authorization unavailable';
                d.finishedAt = this.now();
                this.save();
                continue;
            }
            const activation = this.active.get(d.pluginId);
            if (this.inFlight.has(d.id) || !activation || activation.aborted || this.suspended.has(activation) ||
                this.port.activePlugin?.(d.pluginId) === false || this.port.busy(d.targetId))
                continue;
            this.inFlight.add(d.id);
            pending.push((async () => {
                let admitted = false;
                try {
                    await this.port.dispatch(copy(d), () => {
                        this.guard(d.pluginId);
                        if (this.active.get(d.pluginId) !== activation || this.suspended.has(activation) ||
                            d.state !== 'queued' || g.revoked || d.expiresAt <= this.now() || this.port.target(d.targetId)?.binding !== g.binding || (g.projectId !== undefined && this.port.target(d.targetId)?.projectId !== g.projectId) ||
                            this.port.activePlugin?.(d.pluginId) === false || this.port.busy(d.targetId))
                            throw Object.assign(Error('Delivery admission changed'), { code: 'ADMISSION_CHANGED' });
                        d.state = 'running';
                        d.startedAt = this.now();
                        this.save();
                        admitted = true;
                    }, (state, error) => {
                        if (d.state !== 'running')
                            return;
                        d.state = state;
                        d.error = error?.slice(0, 1000);
                        d.finishedAt = this.now();
                        try {
                            this.save();
                        }
                        catch { }
                    });
                }
                catch (e) {
                    // Shutdown owns the final receipt state. A bridge may finish
                    // initialization after that commit; its aborted admission
                    // must not turn recoverable queued work into a failed turn.
                    if (this.closed || this.shuttingDown) return;
                    if (['queued', 'running'].includes(d.state) && (admitted || (e as {
                        code?: string;
                    })?.code !== 'ADMISSION_CHANGED')) {
                        d.state = admitted ? 'interrupted' : 'failed';
                        d.error = String(e).slice(0, 1000);
                        d.finishedAt = this.now();
                        this.save();
                    }
                }
            })().finally(() => this.inFlight.delete(d.id)));
        }
        await Promise.allSettled(pending);
    }
    close() {
        if (this.closed) return;
        this.closed = true; clearInterval(this.timer);
        for (const d of Object.values(this.state.deliveries))
        if (['queued', 'running'].includes(d.state) && !(d.state === 'queued' && this.state.grants[d.grantId]?.recoverQueued)) {
            d.state = 'interrupted';
            d.finishedAt = this.now();
        }
        this.save();
    }
    finishShutdown() {
        if (!this.shuttingDown || !this.closed) throw Error('Message service has not finished closing');
        this.state.cleanShutdown = true;
        this.save();
    }
}
