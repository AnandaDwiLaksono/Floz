import { describe, expect, it, vi } from 'vitest';
import { parseWorkerEnv, parseApiEnv } from '@floz/config';
import * as databaseModule from '@floz/database';
import { startWorkerRuntime } from '../src/main.js';

describe('Task 3 — PostgreSQL Owner Budget & Concurrency Verification', () => {
  it('enforces API persistent connection budget of max 2', () => {
    const apiEnv = parseApiEnv({ NODE_ENV: 'test' });
    expect(apiEnv.DB_POOL_MAX).toBe(2);
    expect(() => parseApiEnv({ NODE_ENV: 'test', DB_POOL_MAX: '3' })).toThrow();
  });

  it('enforces Worker persistent connection budget of max 1 and concurrency 1', () => {
    const workerEnv = parseWorkerEnv({ NODE_ENV: 'test', WORKER_CONCURRENCY: '10' });
    expect(workerEnv.WORKER_CONCURRENCY).toBe(1);
    expect(workerEnv.DB_POOL_MAX).toBe(1);
    expect(() => parseWorkerEnv({ NODE_ENV: 'test', DB_POOL_MAX: '2' })).toThrow();
  });

  it('constructs two persistent PostgreSQL owners and one private reconciliation session at startup', async () => {
    let workerCreatedDatabases = 0;

    const createDatabaseSpy = vi.spyOn(databaseModule, 'createDatabase').mockImplementation(() => {
      workerCreatedDatabases++;
      return {
        db: {} as unknown as databaseModule.DatabaseClient,
        sql: {
          end: vi.fn().mockResolvedValue(undefined),
          reserve: vi.fn().mockResolvedValue(async () => [{ claimed: false }])
        } as unknown as ReturnType<typeof databaseModule.createDatabase>['sql'],
        bindSession: vi.fn(),
      };
    });

    const originalDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgres://postgres:postgres@localhost:5432/floz';

    try {
      const runtime = await startWorkerRuntime({
        env: parseWorkerEnv({ NODE_ENV: 'test' }),
        heartbeat: { initialize: async () => undefined, stopping: async () => undefined, remove: async () => undefined },
        createConnection: () => ({ close: vi.fn().mockResolvedValue(undefined) }),
        createQueue: () => ({ close: vi.fn().mockResolvedValue(undefined) })
      });

      expect(workerCreatedDatabases).toBe(3);
      expect(createDatabaseSpy.mock.calls.filter(([, options]) => options?.onSessionClose)).toHaveLength(1);

      await runtime.stop();
    } finally {
      if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = originalDatabaseUrl;
      createDatabaseSpy.mockRestore();
    }

    expect(process.env.DATABASE_URL).toBe(originalDatabaseUrl);
  });


  it('accounts for FLOZ source sessions and operational headroom', () => {
    const apiPersistentSlots = parseApiEnv({ NODE_ENV: 'test' }).DB_POOL_MAX;
    const workerPoolMax = parseWorkerEnv({ NODE_ENV: 'test' }).DB_POOL_MAX;
    const workerPersistentSlots = 2 * workerPoolMax; // Shared jobs and outbox.
    const workerTransientRuntimeSlots = 2 * workerPoolMax; // Reconciliation and due-soon.
    const normalRuntimeTotal = apiPersistentSlots + workerPersistentSlots + workerTransientRuntimeSlots;
    expect(normalRuntimeTotal).toBe(6);

    const readinessSlots = 1;
    const runtimePlusReadinessTotal = normalRuntimeTotal + readinessSlots;
    expect(runtimePlusReadinessTotal).toBe(7);

    const migratorSlots = 1;
    const backupSlots = 2; // Snapshot exporter and serial pg_dump can overlap.
    const conservativePeak = runtimePlusReadinessTotal + migratorSlots + backupSlots;
    expect(conservativePeak).toBe(10);
    expect(conservativePeak + 2).toBe(12); // FLOZ reserve only; provider/admin and isolated restore are separate.
  });
});
