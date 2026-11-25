import { randomUUID } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import type { Queue } from 'bullmq';
import { createPhase10Notification, type createAssignmentNotifications, type claimOutboxBatch, type markOutboxDispatched, type markOutboxRetry } from '@floz/database';
import { buildDueSoonWakeupJobId, buildWakeupJobId } from './queues.js';

type Db = Sql | TransactionSql;


export async function dispatchOutboxBatch(input: {
  db: Db;
  queue: Pick<Queue, 'add'>;
  notificationQueue?: Pick<Queue, 'add'>;
  claimToken?: string;
  now?: Date;
  leaseMs?: number;
  limit?: number;
  retryDelayMs?: number;
  claim: typeof claimOutboxBatch;
  markDispatched: typeof markOutboxDispatched;
  markRetry: typeof markOutboxRetry;
  createAssignmentNotifications?: (tx: Db, payload: Parameters<typeof createAssignmentNotifications>[1]) => Promise<void>;
  onError?: (error: unknown, eventId: string) => void;
}) {
  const claimToken = input.claimToken ?? randomUUID();
  const leaseMs = input.leaseMs ?? 30_000;
  const started = performance.now();
  const rows = await input.claim(input.db, { claimToken, now: input.now, leaseMs, limit: input.limit ?? 50 });
  let dispatched = 0;
  for (const row of rows) {
    if (!input.now && performance.now() - started >= leaseMs) break;
    try {
      if (row.event_type === 'task.assigned') {
        if (!input.createAssignmentNotifications) throw new Error('Assignment notification handler is required');
        const { workspaceId, taskId, addedAssigneeIds, eventId } = row.payload;
        if (workspaceId !== row.workspace_id || taskId !== row.aggregate_id || typeof workspaceId !== 'string' || typeof taskId !== 'string' || typeof eventId !== 'string' || !eventId || !Array.isArray(addedAssigneeIds) || !addedAssigneeIds.every((id): id is string => typeof id === 'string')) throw new Error('Invalid assignment notification payload');
        const payload = { workspaceId, taskId, addedAssigneeIds, eventId };
        if ('transaction' in input.db && typeof input.db.transaction === 'function') {
          await input.db.transaction(async (tx: Db) => {
            await input.createAssignmentNotifications!(tx, payload);
          });
        } else {
          await input.createAssignmentNotifications(input.db, payload);
        }
      } else if (row.event_type === 'task.due_changed') {
        if (row.payload.dueAt) {
          const dueTime = new Date(row.payload.dueAt as string).getTime();
          const targetTime = dueTime - 24 * 60 * 60 * 1000;
          const nowMs = (input.now ?? new Date()).getTime();
          
          if (dueTime > nowMs) {
             if (!input.notificationQueue) throw new Error('Due soon notification queue is required');
             const jobId = buildDueSoonWakeupJobId(row.payload.taskId as string, row.payload.dueVersion as number);
             if (targetTime <= nowMs) {
               await input.notificationQueue.add('due-soon', row.payload, { jobId });
             } else {
               await input.notificationQueue.add('due-soon', row.payload, { jobId, delay: targetTime - nowMs });
             }
          }
        }
      } else if (row.event_type === 'approval.requested') {
        const payload = row.payload as { approval_request_id: string; approver_user_id: string; title: string };
        const dedupKey = `approval-requested-${payload.approval_request_id}`;
        await createPhase10Notification(input.db, {
          workspaceId: row.workspace_id,
          userId: payload.approver_user_id,
          type: 'APPROVAL_REQUESTED',
          title: 'Approval Requested',
          body: `Approval requested: ${payload.title}`,
          entityType: 'APPROVAL_REQUEST',
          entityId: payload.approval_request_id,
          dedupKey,
        });
      } else if (row.event_type === 'approval.decided') {
        const payload = row.payload as { approval_request_id: string; decision: 'APPROVED' | 'REJECTED'; requester_id: string; decided_by_user_id: string; reason?: string | null };
        if (payload.decision === 'APPROVED') {
          const dedupKey = `approval-approved-${payload.approval_request_id}`;
          await createPhase10Notification(input.db, {
            workspaceId: row.workspace_id,
            userId: payload.requester_id,
            type: 'APPROVAL_APPROVED',
            title: 'Approval Approved',
            body: payload.reason ? `Your approval request was approved: ${payload.reason}` : 'Your approval request was approved.',
            entityType: 'APPROVAL_REQUEST',
            entityId: payload.approval_request_id,
            dedupKey,
          });
        } else if (payload.decision === 'REJECTED') {
          const dedupKey = `approval-rejected-${payload.approval_request_id}`;
          await createPhase10Notification(input.db, {
            workspaceId: row.workspace_id,
            userId: payload.requester_id,
            type: 'APPROVAL_REJECTED',
            title: 'Approval Rejected',
            body: payload.reason ? `Your approval request was rejected: ${payload.reason}` : 'Your approval request was rejected.',
            entityType: 'APPROVAL_REQUEST',
            entityId: payload.approval_request_id,
            dedupKey,
          });
        }
      } else if (row.event_type === 'approval.cancelled') {
        const payload = row.payload as { approval_request_id: string; approver_user_id: string; cancelled_by_user_id: string; cancel_reason?: string | null };
        const dedupKey = `approval-cancelled-${payload.approval_request_id}`;
        await createPhase10Notification(input.db, {
          workspaceId: row.workspace_id,
          userId: payload.approver_user_id,
          type: 'APPROVAL_CANCELLED',
          title: 'Approval Cancelled',
          body: payload.cancel_reason ? `Approval request was cancelled: ${payload.cancel_reason}` : 'Approval request was cancelled.',
          entityType: 'APPROVAL_REQUEST',
          entityId: payload.approval_request_id,
          dedupKey,
        });
      } else if (row.event_type === 'comment.mentioned') {
        const payload = row.payload as { comment_id: string; task_id: string; mentioned_user_id: string; author_id: string };
        const dedupKey = `comment-mention-${payload.comment_id}-${payload.mentioned_user_id}`;
        await createPhase10Notification(input.db, {
          workspaceId: row.workspace_id,
          userId: payload.mentioned_user_id,
          type: 'COMMENT_MENTIONED',
          title: 'You were mentioned',
          body: 'You were mentioned in a comment.',
          entityType: 'TASK',
          entityId: payload.task_id,
          dedupKey,
        });
      } else {
        const recurrenceRuleId = String(row.payload.recurrence_rule_id ?? row.aggregate_id);
        const scheduledFor = String(row.payload.scheduled_for ?? row.available_at.toISOString());
        await input.queue.add('wake', row.payload, { jobId: buildWakeupJobId({ recurrenceRuleId, scheduledFor }) });
      }
      
      if (await input.markDispatched(input.db, { id: row.id, claimToken, now: input.now })) dispatched++;
    } catch (error) {
      input.onError?.(error, row.id);
      await input.markRetry(input.db, { id: row.id, claimToken, now: input.now, retryDelayMs: input.retryDelayMs ?? 5000 });
    }
  }
  return dispatched;
}
