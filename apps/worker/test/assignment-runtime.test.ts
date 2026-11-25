import { afterEach, expect, it, vi } from 'vitest';
import { createAssignmentNotifications, createDatabase, claimOutboxBatch, markOutboxDispatched, markOutboxRetry } from '@floz/database';
import { parseWorkerEnv } from '@floz/config';
import { createLogger } from '@floz/observability';
import { startWorkerRuntime } from '../src/main.js';

vi.mock('@floz/database', async (load) => ({
  ...await load<typeof import('@floz/database')>(),
  createDatabase: vi.fn(),
  createAssignmentNotifications: vi.fn(),
  claimOutboxBatch: vi.fn(),
  markOutboxDispatched: vi.fn(),
  markOutboxRetry: vi.fn()
}));

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.resetAllMocks(); });

for (const failure of [false, true]) {
  it(`default runtime ${failure ? 'retries and logs a failed assignment transaction' : 'commits assignment notification before dispatch success'}`, async () => {
    vi.useFakeTimers();
    vi.stubEnv('DATABASE_URL', 'postgres://unused');
    const calls: string[] = [];
    const tx = {};
    const end = vi.fn(async () => undefined);
    const transaction = vi.fn(async (run: (value: unknown) => Promise<void>) => {
      calls.push('begin');
      try { await run(tx); calls.push('commit'); }
      catch (error) { calls.push('rollback'); throw error; }
    });
    vi.mocked(createDatabase).mockReturnValue({ db: { transaction }, sql: { end } } as unknown as ReturnType<typeof createDatabase>);
    const row = { id: 'event-1', workspace_id: 'ws-1', aggregate_id: 'task-1', event_type: 'task.assigned', payload: { workspaceId: 'ws-1', taskId: 'task-1', addedAssigneeIds: ['user-1'], eventId: 'assignment-1' }, available_at: new Date(), attempt_count: 1, claimed_by: 'owner', claimed_until: new Date(Date.now() + 30_000) };
    vi.mocked(claimOutboxBatch).mockResolvedValueOnce([row]).mockResolvedValue([]);
    const failureError = new Error('notification insert failed');
    vi.mocked(createAssignmentNotifications).mockImplementation(async () => { calls.push('notification'); if (failure) throw failureError; });
    vi.mocked(markOutboxDispatched).mockImplementation(async () => { calls.push('dispatched'); return true; });
    vi.mocked(markOutboxRetry).mockImplementation(async () => { calls.push('retry'); return true; });
    const logger = createLogger('test', 'silent');
    const logged = vi.spyOn(logger, 'error');
    const close = async () => undefined;
    const runtime = await startWorkerRuntime({
      env: parseWorkerEnv({ NODE_ENV: 'test', DATABASE_URL: 'postgres://unused', REDIS_URL: 'redis://127.0.0.1:1' }),
      logger,
      heartbeat: { initialize: close, stopping: close, remove: close },
      createConnection: () => ({ quit: close }),
      createQueue: () => ({ close }),
      createWorker: () => ({ close }),
      startReconciliation: () => close
    });
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(createAssignmentNotifications).toHaveBeenCalledWith(tx, row.payload);
      expect(calls).toEqual(failure ? ['begin', 'notification', 'rollback', 'retry'] : ['begin', 'notification', 'commit', 'dispatched']);
      expect(markOutboxDispatched).toHaveBeenCalledTimes(failure ? 0 : 1);
      expect(markOutboxRetry).toHaveBeenCalledTimes(failure ? 1 : 0);
      expect(logged).toHaveBeenCalledTimes(failure ? 1 : 0);
    } finally { await runtime.stop(); }
    expect(end).toHaveBeenCalledOnce();
  });
}

it('bounds the enqueue deadline, ignores a late acknowledgement and drains on shutdown', async () => {
  vi.stubEnv('DATABASE_URL', 'postgres://unused');
  const end = vi.fn(async () => undefined);
  vi.mocked(createDatabase).mockReturnValue({ sql: { end } } as unknown as ReturnType<typeof createDatabase>);
  const row = { id: 'event-1', workspace_id: 'ws-1', aggregate_id: 'rule-1', event_type: 'RECURRENCE_WAKEUP', payload: {}, available_at: new Date(), attempt_count: 1, claimed_by: 'owner', claimed_until: new Date(Date.now() + 30_000) };
  vi.mocked(claimOutboxBatch).mockResolvedValue([row]);
  vi.mocked(markOutboxRetry).mockResolvedValue(true);
  vi.mocked(markOutboxDispatched).mockResolvedValue(true);
  const pending = Promise.withResolvers<void>();
  const add = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(undefined);
  const close = async () => undefined;
  const exit = vi.fn();
  const runtime = await startWorkerRuntime({
    env: parseWorkerEnv({ NODE_ENV: 'test' }), logger: createLogger('test', 'silent'), exit,
    heartbeat: { initialize: close, stopping: close, remove: close },
    createConnection: () => ({ status: 'ready', quit: close }),
    createQueue: () => ({ close, add }), createWorker: () => ({ close }), startReconciliation: () => close
  });
  try {
    expect(add).toHaveBeenCalledOnce();
    expect(markOutboxRetry).not.toHaveBeenCalled();
    await expect.poll(() => vi.mocked(markOutboxRetry).mock.calls.length, { timeout: 8500 }).toBeGreaterThanOrEqual(2);
    expect(add).toHaveBeenCalledTimes(1);
    pending.resolve();
    await pending.promise;
    expect(markOutboxDispatched).not.toHaveBeenCalled();
    await expect.poll(() => vi.mocked(markOutboxDispatched).mock.calls.length, { timeout: 3000 }).toBe(1);
    expect(add).toHaveBeenCalledTimes(2);
    expect(add.mock.calls[1][2]).toEqual(add.mock.calls[0][2]);
  } finally { pending.resolve(); await runtime.stop(); }
  expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  expect(end).toHaveBeenCalledOnce();
}, 15000);
