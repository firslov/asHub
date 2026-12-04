import type { Session } from './session-types.js';

// ExplicitApprovals copies the preview onto its request event. This key travels
// with that copy but not with JSON input, SSE frames, or persisted replay.
const localAttempt = Symbol('broker local approval');
type LocalAttempt = { projectId: string; owner: string; attemptId: string };
export function markLocalApproval<T extends object>(preview: T, owner: string, projectId: string, attemptId: unknown): T {
  return typeof attemptId === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(attemptId)
    ? { ...preview, [localAttempt]: { owner, projectId, attemptId } } : preview;
}
export function approvalOrigin(session: Session, payload: object) {
  const local = (payload as { [localAttempt]?: LocalAttempt })[localAttempt];
  const taskId = session.collaboration?.activeTaskId(session.id);
  return { taskId, local };
}
export interface WorkflowRequest { conversationId: string; requestId: string; expiresAt: number; taskId?: string; attemptId?: string }
export function listWorkflowRequests(sessions: ReadonlyMap<string, Session>, members: readonly string[], projectId: string, owner: string): WorkflowRequest[] {
  const result: WorkflowRequest[] = [], now = Date.now();
  if (!members.includes(owner)) return result;
  const source = sessions.get(owner);
  if (!source || source._closed || source._closing) return result;
  for (const conversationId of members) {
    const session = sessions.get(conversationId);
    if (!session?.pendingPermissions?.size || session._closed || session._closing) continue;
    const active = session.collaboration?.activeTaskId(conversationId);
    const task = active && session.collaboration?.get(active);
    for (const [requestId, pending] of session.pendingPermissions) {
      const { expiresAt, local } = pending;
      if (pending.deciding || pending.outcome || !Number.isFinite(expiresAt) || expiresAt <= now) continue;
      const taskId = task && task.id === pending.taskId && task.sourceId === owner && task.recipientId === conversationId && task.dispatch?.projectId === projectId ? task.id : undefined;
      const attemptId = conversationId === owner && local?.owner === owner && local.projectId === projectId ? local.attemptId : undefined;
      if (taskId || attemptId) result.push({ conversationId, requestId, expiresAt, ...(taskId && { taskId }), ...(attemptId && { attemptId }) });
    }
  }
  return result;
}
