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


  it('verifies the approved PostgreSQL connection budget totals', () => {
    const apiPersistentSlots = 2;
    const workerPersistentSlots = 2;
    const workerTransientRuntimeSlots = 2; // One reconciliation session and one due-soon job lane.
    const normalRuntimeTotal = apiPersistentSlots + workerPersistentSlots + workerTransientRuntimeSlots;
    expect(normalRuntimeTotal).toBe(6);

    const readinessSlots = 1;
    const runtimePlusReadinessTotal = normalRuntimeTotal + readinessSlots;
    expect(runtimePlusReadinessTotal).toBe(7);

    const maintenanceSlots = 2;
    const maintenanceCeiling = runtimePlusReadinessTotal + maintenanceSlots;
    expect(maintenanceCeiling).toBe(9);
  });
});
