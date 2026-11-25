import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '@floz/database';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import type { TransactionSql } from 'postgres';
import { claimOutboxBatch, markOutboxDispatched, markOutboxRetry } from '@floz/database';
import { dispatchOutboxBatch } from '../src/outbox-dispatcher.js';
import { buildWakeupJobId } from '../src/queues.js';

describe('real dispatcher integration', () => {
  const databaseUrl = process.env.DATABASE_URL;
  const redisUrl = process.env.REDIS_URL;
  if (!databaseUrl || !redisUrl) throw new Error('DATABASE_URL and REDIS_URL are required');
  const queueName = `outbox-dispatch-${process.pid}`;
  const { sql } = createDatabase(databaseUrl);
  let queue: Queue;
  let redis: Redis;

  // Keep real claim SQL and clock behavior without claiming other suites' rows.
  const withOutbox = (run: (tx: TransactionSql) => Promise<void>) => sql.begin(async (tx) => {
    await tx`CREATE TEMP TABLE outbox_events (LIKE public.outbox_events INCLUDING ALL) ON COMMIT DROP`;
    await run(tx);
  });

  beforeAll(async () => {
    redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
    queue = new Queue(queueName, { connection: new Redis(redisUrl, { maxRetriesPerRequest: null }), defaultJobOptions: { removeOnComplete: false } });
    await queue.obliterate({ force: true });
  });

  afterAll(async () => {
    await queue?.close();
    await redis?.quit();
    await sql.end();
  });

  it('claims a real outbox row, enqueues one BullMQ job, marks dispatched, and redispatch stays harmless', () => withOutbox(async (sql) => {
    const ruleId = randomUUID();
    const scheduledFor = '2026-08-30T12:00:00.000Z';
    const inserted = await sql<{ id: string }[]>`INSERT INTO outbox_events(workspace_id,aggregate_type,aggregate_id,event_type,payload,status,available_at) VALUES(NULL,'recurrence_rule',${ruleId},'RECURRENCE_WAKEUP',${JSON.stringify({ recurrence_rule_id: ruleId, scheduled_for: scheduledFor })}::jsonb,'PENDING',${scheduledFor}) RETURNING id`;
    const first = await dispatchOutboxBatch({ db: sql, queue, now: new Date('2026-08-30T12:00:01.000Z'), claim: claimOutboxBatch, markDispatched: markOutboxDispatched, markRetry: markOutboxRetry });
    expect(first).toBe(1);
    const row = (await sql`SELECT status,claimed_by,claimed_until,dispatched_at FROM outbox_events WHERE id=${inserted[0].id}`)[0];
    expect(row.status).toBe('DISPATCHED');
    expect(row.claimed_by).toBeNull();
    expect(row.claimed_until).toBeNull();
    const jobId = buildWakeupJobId({ recurrenceRuleId: ruleId, scheduledFor });
    const job = await queue.getJob(jobId);
    expect(job?.id).toBe(jobId);
    expect(job?.data).toEqual({ recurrence_rule_id: ruleId, scheduled_for: scheduledFor });

    await sql`UPDATE outbox_events SET status='PENDING',dispatched_at=NULL,claimed_by=NULL,claimed_until=NULL WHERE id=${inserted[0].id}`;
    const second = await dispatchOutboxBatch({ db: sql, queue, now: new Date('2026-08-30T12:00:02.000Z'), claim: claimOutboxBatch, markDispatched: markOutboxDispatched, markRetry: markOutboxRetry });
    expect(second).toBe(1);
    expect(await queue.getJob(jobId)).not.toBeNull();
    expect(await queue.getJobCounts('waiting')).toMatchObject({ waiting: 1 });
  }));

  it('does not acknowledge an enqueue after lease expiry; takeover reuses the queued job', () => withOutbox(async (sql) => {
    const ruleId = randomUUID();
    const scheduledFor = new Date().toISOString();
    const payload = { recurrence_rule_id: ruleId, scheduled_for: scheduledFor };
    const [event] = await sql<{ id: string }[]>`INSERT INTO outbox_events(aggregate_type,aggregate_id,event_type,payload,available_at)
      VALUES('recurrence_rule',${ruleId},'RECURRENCE_WAKEUP',${JSON.stringify(payload)}::jsonb,${scheduledFor}) RETURNING id`;
    const options = { db: sql, claim: claimOutboxBatch, markDispatched: markOutboxDispatched, markRetry: markOutboxRetry };
    const first = await dispatchOutboxBatch({ ...options, leaseMs: 1000, queue: { add: async (...args) => {
      const job = await queue.add(...args);
      await expect.poll(async () => (await sql`SELECT claimed_until <= clock_timestamp() AS expired FROM outbox_events WHERE id=${event.id}`)[0].expired, { timeout: 3000 }).toBe(true);
      return job;
    } } });
    expect(first).toBe(0);
    expect((await sql`SELECT status, attempt_count FROM outbox_events WHERE id=${event.id}`)[0]).toMatchObject({ status: 'PENDING', attempt_count: 1 });
    expect(await queue.getJob(buildWakeupJobId({ recurrenceRuleId: ruleId, scheduledFor }))).not.toBeNull();
    expect(await dispatchOutboxBatch({ ...options, queue })).toBe(1);
    expect((await sql`SELECT status, attempt_count FROM outbox_events WHERE id=${event.id}`)[0]).toMatchObject({ status: 'DISPATCHED', attempt_count: 2 });
    expect((await queue.getWaiting()).filter((job) => job.data.recurrence_rule_id === ruleId)).toHaveLength(1);
  }));
});
