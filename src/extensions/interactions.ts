import { SharedConversations, type SharingInput } from './shared-conversations.js';
import { ConversationEntries, type EntryInput } from './conversation-entries.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readBodyWithSignal } from '../transport/body-reader.js';
import { ExtensionMessages, type MessageGrant } from '../services/extension-messages.js';
import { PluginBackground, singleConversationBackgroundPreview, type BackgroundGrantInput, type BackgroundModelChange } from './background.js';
export interface ResourceRequestContext { readonly locale: 'zh' | 'en'; readonly projectId?: string }
export interface ResourcePlan {
    preview?: {
        title: string;
        fields: Array<{
            label: string;
            value: string;
        }>;
    };
    sharingAuthorization?: SharingInput;
    authorization?: MessageGrant;
    backgroundAuthorization?: BackgroundGrantInput;
    backgroundModelChange?: BackgroundModelChange;
    entryAuthorization?: EntryInput;
    entryBackground?: {dailyCalls:number; includeHistory:boolean; followModel:boolean};
    validate?(): void;
    execute(grantId?: string, context?: ResourceRequestContext): unknown | Promise<unknown>;
}
type ProjectProgressPlacement = { kind: 'project-progress'; projectId: string };
export interface PluginResource {
    remote?: { conversationId(): string | null; actions: string[]; placement?: ProjectProgressPlacement };
    projectScoped?: true;
    placement?: 'project-progress';
    view(context?: ResourceRequestContext): unknown | Promise<unknown>;
    onReveal?(): void;
    prepare(action: string, values: Record<string, unknown>, context?: ResourceRequestContext): ResourcePlan | Promise<ResourcePlan>;
}
const identifier = (v: unknown) => typeof v === 'string' && /^[a-z][a-z0-9-]{0,79}$/.test(v);
const clone = (value: unknown) => {
    const encoded = JSON.stringify(value);
    if (!encoded || encoded.length > 262144)
        throw Error('Plugin resource response too large');
    return JSON.parse(encoded);
};
/** Scoped dynamic views and host-confirmed actions; no plugin HTML, script or URL loading. */
export class PluginInteractions {
    private entries = new Map<string, {
        pluginId: string;
        signal: AbortSignal;
        resource: PluginResource;
    }>();
    private projects = new Map<string, Map<string, {id: string; placement?: 'project-progress'}>>();
    projectResources(pluginId: string) {
        return Array.from(this.projects.get(pluginId)?.values() ?? [], descriptor => ({ ...descriptor }));
    }
    private pending = new Map<string, {
        key: string;
        context: string;
        entry: object;
        expires: number;
        run: (requestContext: ResourceRequestContext) => Promise<unknown>;
        result?: Promise<unknown>;
    }>();
    constructor(private messages: ExtensionMessages, private requireActive: (pluginId: string) => void, private signal: AbortSignal, private run: <T>(pluginId: string, action: () => T | Promise<T>) => Promise<T> = async (_id, action) => action(), private background?: PluginBackground, private conversations?: ConversationEntries, private sharing?: SharedConversations, private projectResourcesChanged?: () => void) { }
    bind(pluginId: string, signal: AbortSignal) {
        return Object.freeze({ register: (id: string, resource: PluginResource) => {
                signal.throwIfAborted();
                if (!identifier(id) || !resource || typeof resource.view !== 'function' || typeof resource.prepare !== 'function')
                    throw Error('Invalid plugin resource');
                const key = pluginId + '/' + id;
                if (this.entries.has(key))
                    throw Error('Plugin resource already registered');
                if (resource.onReveal !== undefined && typeof resource.onReveal !== 'function') throw Error('Invalid reveal hook');
                const scoped = resource.projectScoped === true, placement = resource.placement;
                if (placement !== undefined && (!scoped || placement !== 'project-progress')) throw Error('Invalid project resource placement');
                if (scoped) {
                    let descriptors = this.projects.get(pluginId);
                    if (!descriptors) this.projects.set(pluginId, descriptors = new Map());
                    descriptors.set(id, placement ? {id, placement} : {id});
                }
                const entry = { pluginId, signal, resource };
                this.entries.set(key, entry);
                const dispose = () => {
                    signal.removeEventListener('abort', dispose);
                    if (this.entries.get(key) !== entry) return;
                    this.entries.delete(key);
                    for (const [id, p] of this.pending) if (p.entry === entry) this.pending.delete(id);
                    if (scoped) {
                        const descriptors = this.projects.get(pluginId)!;
                        descriptors.delete(id);
                        if (!descriptors.size) this.projects.delete(pluginId);
                        this.projectResourcesChanged?.();
                    }
                };
                signal.addEventListener('abort', dispose, { once: true });
                if (scoped) this.projectResourcesChanged?.();
                return dispose;
            } });
    }
    reveal(pluginId: string, resourceId: string) {
        this.signal.throwIfAborted();
        const entry = this.entries.get(pluginId + '/' + resourceId);
        if (!entry || entry.signal.aborted) return false;
        this.requireActive(pluginId);
        entry.resource.onReveal?.();
        return true;
    }
    catalog() {
        const catalog: {pluginId: string; resourceId: string; sessionId: string; placement?: ProjectProgressPlacement; summaryResourceId?: string}[] = [];
        // Resource callbacks may retire or replace registrations. A replacement
        // belongs to the next catalog read, not to this enumeration.
        for (const [key, e] of [...this.entries]) {
            if (e.signal.aborted || this.entries.get(key) !== e || !e.resource.remote) continue;
            try {
                const remote = e.resource.remote, sessionId = remote.conversationId();
                let placement: ProjectProgressPlacement | undefined;
                if ('placement' in remote) {
                    const hint = remote.placement, projectId = hint?.projectId;
                    if (hint?.kind !== 'project-progress' || typeof projectId !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(projectId)) continue;
                    placement = {kind: 'project-progress', projectId};
                }
                if (sessionId && !e.signal.aborted && this.entries.get(key) === e) {
                    const boards = placement ? this.projectResources(e.pluginId).filter(r => r.placement === 'project-progress') : [];
                    // Link a read-only projection to the same plugin's unambiguous desktop board, not by a vendor ID.
                    catalog.push({pluginId: e.pluginId, resourceId: key.slice(e.pluginId.length + 1), sessionId,
                        ...(placement ? {placement} : {}), ...(boards.length === 1 ? {summaryResourceId:boards[0].id} : {})});
                }
            } catch { /* An unavailable optional panel is not a failure of other panels. */ }
        }
        return catalog;
    }
    async handle(req: IncomingMessage, res: ServerResponse, read: (req: IncomingMessage) => Promise<string>) {
        const parts = (req.url ?? '').split('?')[0].split('/');
        if (parts[1] !== 'api' || parts[2] !== 'plugin-resources')
            return false;
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', 'application/json');
        try {
            if (parts.length !== 5)
                throw Error('Invalid plugin resource route');
            const key = decodeURIComponent(parts[3]) + '/' + decodeURIComponent(parts[4]);
            const entry = this.entries.get(key);
            if (!entry)
                throw Error('Plugin resource unavailable');
            const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
            const remoteSession = params.get('remoteSession');
            const projectId = entry.resource.projectScoped === true ? params.get('projectId') : null;
            if (projectId !== null && (remoteSession !== null || !/^[a-zA-Z0-9-]{1,100}$/.test(projectId)))
                throw Error('Invalid project resource scope');
            const context = remoteSession !== null ? 'remote:' + remoteSession : projectId !== null ? 'project:' + projectId : 'desktop';
            const requestContext: ResourceRequestContext = Object.freeze({ locale: req.headers['x-ashub-locale'] === 'en' ? 'en' : 'zh', ...(projectId !== null ? { projectId } : {}) });
            const guard = () => { if(remoteSession !== null && (!remoteSession || entry.resource.remote?.conversationId() !== remoteSession)) throw Error('Remote resource outside authorized conversation'); this.signal.throwIfAborted(); entry.signal.throwIfAborted(); this.requireActive(entry.pluginId); if (this.entries.get(key) !== entry)
                throw Error('Plugin resource changed'); };
            guard();
            const adapt = (value: any) => {
              if(remoteSession === null || !value?.view)return value;
              const view=clone(value.view),allowed=entry.resource.remote!.actions;let omitted=false;
              const filter=(actions:any[])=>actions.filter(a=>{if(allowed.includes(a.id))return true;omitted=true;return false;});
              view.actions=filter(view.actions??[]);for(const row of view.rows??[])row.actions=filter(row.actions??[]);
              if(view.form && !allowed.includes(view.form.action)){delete view.form;omitted=true;}
              if(omitted)view.note=(view.note??'')+'\n授权与首次设置请在桌面端完成';
              return {...value,view};
            };
            let result: unknown;
            if (req.method === 'GET')
                result = { view: clone(await entry.resource.view(requestContext)) };
            else if (req.method === 'POST') {
                const raw = await readBodyWithSignal(req, read, this.signal);
                if (raw.length > 65536)
                    throw Error('Action too large');
                const input = JSON.parse(raw);
                guard();
                if (!input || typeof input !== 'object' || Array.isArray(input))
                    throw Error('Invalid action');
                for (const [id, p] of this.pending)
                    if (p.expires < Date.now())
                        this.pending.delete(id);
                if (input.confirm) {
                    const p = this.pending.get(input.confirm);
                    if (!p || p.key !== key || p.context !== context || p.entry !== entry || p.expires < Date.now())
                        throw Error('Confirmation expired; review again');
                    p.result ??= Promise.resolve().then(() => p.run(requestContext));
                    result = await p.result;
                }
                else {
                    if (!identifier(input.action) || !input.values || typeof input.values !== 'object' || Array.isArray(input.values))
                        throw Error('Invalid action');
                    if (remoteSession !== null && !entry.resource.remote?.actions.includes(input.action)) throw Error('请在桌面端完成此操作');
                    const plan = await entry.resource.prepare(input.action, clone(input.values), requestContext);
                    guard();
                    if (!plan || typeof plan.execute !== 'function')
                        throw Error('Invalid action plan');
                    if (remoteSession !== null && (plan.authorization || plan.backgroundAuthorization || plan.backgroundModelChange || plan.entryAuthorization || plan.sharingAuthorization)) throw Error('请在桌面端确认授权');
                    if ([plan.authorization,plan.backgroundAuthorization,plan.backgroundModelChange,plan.entryAuthorization,plan.sharingAuthorization].filter(Boolean).length > 1) throw Error('Conflicting authorizations');
                    if(plan.entryBackground !== undefined && (!plan.entryBackground || Object.keys(plan.entryBackground).some(k=>!['dailyCalls','includeHistory','followModel'].includes(k)) || !Number.isInteger(plan.entryBackground.dailyCalls) || plan.entryBackground.dailyCalls < 1 || plan.entryBackground.dailyCalls > 24 || typeof plan.entryBackground.includeHistory !== 'boolean' || plan.entryBackground.followModel !== true || !plan.entryAuthorization || !this.background)) throw Error('Invalid entry background authorization');
                    const entryBackground = plan.entryBackground ? {dailyCalls:plan.entryBackground.dailyCalls,includeHistory:plan.entryBackground.includeHistory,followModel:plan.entryBackground.followModel} : undefined;
                    const sharing = plan.sharingAuthorization ? this.sharing?.prepare(entry.pluginId, plan.sharingAuthorization) : undefined;
                    if (plan.sharingAuthorization && !sharing) throw Error('Sharing services unavailable');
                    const conversation = plan.entryAuthorization ? await this.conversations?.prepare(entry.pluginId,plan.entryAuthorization) : undefined;
                    if (plan.entryAuthorization && !conversation) throw Error('Conversation entries unavailable');
                    const authorization = plan.authorization ? this.messages.prepare(entry.pluginId, plan.authorization) : undefined;
                    if (plan.authorization && plan.backgroundAuthorization) throw Error('Conflicting authorizations');
                    if (plan.backgroundAuthorization && !this.background) throw Error('Background services unavailable');
                    const background = plan.backgroundAuthorization ? this.background!.prepare(entry.pluginId, plan.backgroundAuthorization) : undefined;
                    if (plan.backgroundModelChange && !this.background) throw Error('Background services unavailable');
                    const modelChange=plan.backgroundModelChange ? await this.background!.prepareModelChange(entry.pluginId,plan.backgroundModelChange) : undefined;
                    guard();
                    const backgroundPreview: {fields:Array<{label:string;value:string}>;details?:Array<{label:string;value:string}>} | undefined = background ?? modelChange ?? (entryBackground && conversation ? singleConversationBackgroundPreview(entryBackground, {
                        title: conversation.entry.spec.label, model: conversation.input.model, provider: conversation.input.provider,
                    }, conversation.createsConversation, 'confirmation') : undefined);
                    const run = (actionContext: ResourceRequestContext) => this.run(entry.pluginId, async () => {
                        guard();
                        let grantId = sharing ? this.sharing!.approve(entry.pluginId, sharing) : conversation ? await this.conversations!.approve(entry.pluginId,conversation) : authorization ? this.messages.approve(entry.pluginId, authorization) : background ? this.background!.approve(entry.pluginId, background) : modelChange ? await this.background!.approveModelChange(entry.pluginId,modelChange,()=>{guard();plan.validate?.();}) : undefined;
                        let entryBackgroundGrant: string | undefined;
                        try {
                            if(entryBackground){guard(); const sid=grantId!; entryBackgroundGrant=this.background!.approve(entry.pluginId,this.background!.prepare(entry.pluginId,{...entryBackground,modelSessionId:sid,includedIds:[sid],excludedIds:[]}));grantId=entryBackgroundGrant;}
                            return { view: clone(await plan.execute(grantId, actionContext)) };
                        }
                        catch (error) {
                            if(entryBackgroundGrant)try{this.background!.bind(entry.pluginId,entry.signal).revoke(entryBackgroundGrant);}catch{}
                            if (grantId && !conversation && !modelChange)
                                try {
                                    if (sharing) this.sharing!.revoke(entry.pluginId, grantId);
                                    else if (background) this.background!.bind(entry.pluginId, entry.signal).revoke(grantId);
                                    else this.messages.revoke(entry.pluginId, grantId);
                                }
                                catch { }
                            throw error;
                        }
                    });
                    if (plan.preview || authorization || background || modelChange || conversation || sharing) {
                        if (this.pending.size >= 100)
                            throw Error('Too many pending confirmations');
                        const preview = clone(plan.preview ?? { title: sharing ? '允许访问本机 / Share conversations' : backgroundPreview ? '授权后台处理 / Authorize background processing' : conversation ? '新建专属对话 / Create conversation' : '授权消息投递 / Authorize messages', fields: [] });
                        if (typeof preview.title !== 'string' || !Array.isArray(preview.fields) || preview.fields.length > 32 || preview.fields.some((f: any) => typeof f?.label !== 'string' || typeof f?.value !== 'string'))
                            throw Error('Invalid approval preview');
                        preview.fields.push(...sharing?.fields ?? []);
                        preview.fields.push(...authorization?.fields ?? []);
                        preview.fields.push(...conversation?.fields ?? []);
                        preview.fields.push(...backgroundPreview?.fields ?? []);
                        // Only the host can collapse its authorization diagnostics.
                        delete preview.details;
                        if (backgroundPreview?.details) preview.details = backgroundPreview.details;
                        const id = randomUUID();
                        this.pending.set(id, { key, context, entry, expires: Date.now() + 300000, run });
                        result = { confirmation: { id, preview } };
                    }
                    else
                        result = await run(requestContext);
                }
            }
            else {
                res.writeHead(405);
                res.end(JSON.stringify({ error: 'Method not allowed' }));
                return true;
            }
            guard();
            res.end(JSON.stringify(adapt(result)));
        }
        catch (e) {
            res.statusCode = 409;
            res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
        }
        return true;
    }
}
