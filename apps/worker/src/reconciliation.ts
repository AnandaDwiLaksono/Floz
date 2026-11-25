import { createDatabase, createDueSoonNotifications, createOverdueNotifications } from '@floz/database';
import { generateDueOccurrenceTx } from './generate-due-occurrence.js';

// postgres.js can reject with FATAL before its socket close callback runs.
const serverSeverity = (error: unknown) => error && typeof error === 'object' && 'severity' in error ? error.severity : undefined;

export async function runReconciliationIteration(input: { databaseUrl: string; now: Date; batchSize: number; signal?: AbortSignal }): Promise<number> {
  if (input.signal?.aborted) return 0;
  let lost = false;
  const { sql, bindSession } = createDatabase(input.databaseUrl, { onSessionClose: () => { lost = true; } });
  let generated = 0;
  const key = 'floz:recurrence-reconciliation';
  const ensureSession = () => { if (lost) throw new Error('Reconciliation session lost'); };
  try {
    const connection = await sql.reserve();
    const db = bindSession(connection);
    const [claim] = await connection<{ pid: number; claimed: boolean }[]>`SELECT pg_backend_pid() AS pid, pg_try_advisory_lock(hashtextextended(${key}, 0)) AS claimed`;
    if (!claim?.claimed) return 0;
    // A postgres.js ReservedSql is pinned but has no runtime begin(). Keep all control statements on it.
    const transaction = async <T>(run: () => Promise<T>) => {
      ensureSession();
      await connection`BEGIN`;
      try {
        const [owner] = await connection<{ owns_lock: boolean }[]>`
          SELECT pg_backend_pid() = ${claim.pid} AND EXISTS (
            SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory' AND granted AND objsubid = 1
              AND classid::bigint = (hashtextextended(${key}, 0) >> 32 & 4294967295)
              AND objid::bigint = (hashtextextended(${key}, 0) & 4294967295)
          ) AS owns_lock`;
        if (!owner?.owns_lock) throw new Error('Reconciliation requires a direct or session-affine PostgreSQL endpoint');
        const result = await run();
        ensureSession();
        const committed = await connection`COMMIT`.catch((error: unknown) => {
          if (serverSeverity(error) === 'ERROR') throw error;
          // No acknowledgement: only a later lock owner may retry, by scanning durable progress.
          throw new Error('Reconciliation COMMIT outcome unknown', { cause: error });
        });
        if (committed.command !== 'COMMIT') throw new Error('Reconciliation transaction was not committed');
        return result;
      } catch (error) {
        if (!lost && serverSeverity(error) === 'ERROR') await connection`ROLLBACK`.catch(() => undefined);
        throw error;
      }
    };
    const savepoint = async (run: (sql: typeof connection) => Promise<void>) => {
      await connection`SAVEPOINT reconciliation_item`;
      try { await run(connection); }
      catch (error) {
        ensureSession();
        const severity = serverSeverity(error);
        if (severity !== 'ERROR' && error && typeof error === 'object' && 'code' in error) throw error;
        await connection`ROLLBACK TO SAVEPOINT reconciliation_item`;
        throw error;
      }
    };
    const pendingReminder = (kind: 'due-soon' | 'overdue') => connection`
      AND EXISTS (
        SELECT 1 FROM task_assignees a WHERE a.task_id = t.id AND NOT EXISTS (
          SELECT 1 FROM notification_dedup_ledger l WHERE l.workspace_id = t.workspace_id
            AND l.dedup_key = concat(${kind}::text, ':', t.workspace_id, ':', t.id, ':', a.user_id, ':', t.due_version)
        )
      )
    `;
    for (let index = 0; index < input.batchSize && !input.signal?.aborted; index += 1) {
      ensureSession();
      const rule = (await connection<{ id: string }[]>`SELECT r.id FROM recurrence_rules r WHERE r.is_active=true AND r.next_run_at <= ${input.now.toISOString()} AND NOT EXISTS (SELECT 1 FROM recurrence_occurrences o WHERE o.recurrence_rule_id=r.id AND o.scheduled_for=r.next_run_at) ORDER BY r.next_run_at LIMIT 1`)[0];
      if (!rule) break;
      if (input.signal?.aborted) break;
      if (await transaction(() => generateDueOccurrenceTx({ sql: connection, savepoint, recurrenceRuleId: rule.id, now: input.now })) !== 'generated') continue;
      generated += 1;
    }

    if (!input.signal?.aborted) {
        ensureSession();
        // Due Soon missed reminders recovery:
        // Query active tasks where deleted_at IS NULL, due_at > NOW(), due_at - interval '24 hours' <= NOW()
        const dueSoonTasks = await connection<{ id: string; workspace_id: string; due_version: number }[]>`
          SELECT t.id, t.workspace_id, t.due_version
          FROM tasks t
          LEFT JOIN task_statuses ts ON t.status_id = ts.id
          WHERE t.deleted_at IS NULL
            AND t.due_at > ${input.now.toISOString()}
            AND t.due_at - interval '24 hours' <= ${input.now.toISOString()}
            AND (ts.is_terminal IS NULL OR ts.is_terminal = false)
            AND (ts.category IS NULL OR (ts.category != 'COMPLETED' AND ts.category != 'CANCELLED'))
            ${pendingReminder('due-soon')}
          ORDER BY t.due_at, t.id
          LIMIT ${input.batchSize}
        `;

        for (const task of dueSoonTasks) {
          if (input.signal?.aborted) break;
          await transaction(() => createDueSoonNotifications(db, {
              workspaceId: task.workspace_id,
              taskId: task.id,
              expectedDueVersion: task.due_version,
              now: input.now
          }));
        }

        if (input.signal?.aborted) return generated;
        ensureSession();
        // Overdue tasks reminders:
        // Query active tasks where deleted_at IS NULL, due_at < NOW()
        const overdueTasks = await connection<{ id: string; workspace_id: string; due_version: number }[]>`
          SELECT t.id, t.workspace_id, t.due_version
          FROM tasks t
          LEFT JOIN task_statuses ts ON t.status_id = ts.id
          WHERE t.deleted_at IS NULL
            AND t.due_at < ${input.now.toISOString()}
            AND (ts.is_terminal IS NULL OR ts.is_terminal = false)
            AND (ts.category IS NULL OR (ts.category != 'COMPLETED' AND ts.category != 'CANCELLED'))
            ${pendingReminder('overdue')}
          ORDER BY t.due_at, t.id
          LIMIT ${input.batchSize}
        `;

        for (const task of overdueTasks) {
          if (input.signal?.aborted) break;
          await transaction(() => createOverdueNotifications(db, {
              workspaceId: task.workspace_id,
              taskId: task.id,
              expectedDueVersion: task.due_version,
              now: input.now
          }));
        }
    }

    return generated;
  } finally {
    // Dispose instead of returning a possibly tainted session to a pool. PostgreSQL releases
    // the lock on backend exit, after commit/rollback has settled. End is bounded on disconnect.
    await sql.end({ timeout: 0 });
  }
}

export function startReconciliationLoop(input: { intervalMs: number; batchSize: number; now?: () => Date; onError?: (error: unknown) => void; databaseUrl: string; progress?: (active: boolean) => Promise<void> | void }): () => Promise<void> {
  const controller = new AbortController();
  let running = false;
  let active: Promise<void> = Promise.resolve();
  const tick = () => {
    if (running) return;
    running = true;
    active = (async () => {
      try {
        await input.progress?.(true);
        await runReconciliationIteration({ now: input.now?.() ?? new Date(), batchSize: input.batchSize, databaseUrl: input.databaseUrl, signal: controller.signal });
      } finally { await input.progress?.(false); }
    })().catch(input.onError ?? (() => undefined)).finally(() => { running = false; });
  };
  tick();
  const timer = setInterval(tick, input.intervalMs);
  return async () => { controller.abort(); clearInterval(timer); await active; };
}
