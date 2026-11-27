import { randomUUID } from 'node:crypto';
import { open, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import postgres from 'postgres';
import { Redis, type RedisOptions } from 'ioredis';
import { normalizePostgresTls, normalizeRedisTls, type NodeEnv } from '@floz/config';
import { readLocalWorkerHealth, type HealthResult, type WorkerIdentity } from './worker-health.js';

export type ReadinessResult = { healthy: true } | { healthy: false; reason: string };
type Pg = { unsafe(query: string): Promise<unknown>; end(options?: { timeout?: number }): Promise<unknown> };
type RedisProbe = { ping(): Promise<unknown>; disconnect(reconnect?: boolean): void | Promise<unknown> };
type PgOptions = { max: 1; connect_timeout: number; idle_timeout: number; connection: { statement_timeout: number }; ssl?: { rejectUnauthorized: true } };
export type ReadinessInput = { directory?: string; databaseUrl?: string; redisUrl?: string; redisTls?: string; nodeEnv?: string; timeoutMs?: number; totalTimeoutMs?: number; localHealth?: () => Promise<HealthResult>; postgresFactory?: (url: string, options: PgOptions) => Pg | Promise<Pg>; redisFactory?: (url: string, options: RedisOptions) => RedisProbe | Promise<RedisProbe> };
type LockOwner = { pid: number; nonce: string; startedAt: number; worker: WorkerIdentity };
const processAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const runtime = (directory?: string) => directory ?? process.env.FLOZ_WORKER_RUNTIME_DIR ?? '/run/floz-worker';
const validWorker = (value: unknown): value is WorkerIdentity => !!value && typeof value === 'object' && Number.isSafeInteger((value as WorkerIdentity).pid) && (value as WorkerIdentity).pid > 0 && typeof (value as WorkerIdentity).instanceId === 'string' && Number.isSafeInteger((value as WorkerIdentity).startTime);
const sameWorker = (a: WorkerIdentity, b: WorkerIdentity) => a.pid === b.pid && a.instanceId === b.instanceId && a.startTime === b.startTime;
const validOwner = (value: unknown): value is LockOwner => !!value && typeof value === 'object' && Number.isSafeInteger((value as LockOwner).pid) && (value as LockOwner).pid > 0 && typeof (value as LockOwner).nonce === 'string' && (value as LockOwner).nonce.length > 0 && Number.isSafeInteger((value as LockOwner).startedAt) && validWorker((value as LockOwner).worker);
const bounded = async <T>(task: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([task, new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error('readiness-timeout')), Math.max(0, ms)); })]); } finally { if (timer) clearTimeout(timer); }
};

async function readWorker(directory: string) {
  const value: unknown = JSON.parse(await readFile(join(directory, 'current.json'), 'utf8'));
  return validWorker(value) ? value : undefined;
}

async function acquire(directory: string, worker: WorkerIdentity) {
  const path = join(directory, 'readiness.lock');
  const owner: LockOwner = { pid: process.pid, nonce: randomUUID(), startedAt: Date.now(), worker };
  try {
    const handle = await open(path, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(owner)); await handle.sync(); } finally { await handle.close(); }
    return async () => {
      const current: unknown = JSON.parse(await readFile(path, 'utf8'));
      if (validOwner(current) && current.pid === owner.pid && current.nonce === owner.nonce && current.startedAt === owner.startedAt && sameWorker(current.worker, owner.worker)) await rm(path);
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    // ponytail: private container tmpfs; reset the container rather than racing stale-owner recovery.
    return undefined;
  }
}

export async function checkReadiness(input: ReadinessInput = {}): Promise<ReadinessResult> {
  const directory = runtime(input.directory);
  const deadline = Date.now() + Math.min(input.totalTimeoutMs ?? 3000, 3000);
  const remaining = () => deadline - Date.now();
  const local = input.localHealth ?? (() => readLocalWorkerHealth({ directory, isProcessAlive: processAlive }));
  let release: (() => Promise<void>) | undefined;
  let result: ReadinessResult = { healthy: false, reason: 'dependency' };
  let lateFactories: [Promise<Pg>, Promise<RedisProbe>] | undefined;
  const settleLateFactories = async () => {
    if (!lateFactories) return;
    const [pgResult, redisResult] = await Promise.allSettled(lateFactories);
    await Promise.all([
      pgResult.status === 'fulfilled' && Promise.resolve().then(() => pgResult.value.end({ timeout: 1 })),
      redisResult.status === 'fulfilled' && Promise.resolve().then(() => redisResult.value.disconnect(false)),
    ]);
    await release?.();
  };
  try {
    if (!(await bounded(local(), remaining())).healthy) return { healthy: false, reason: 'local' };
    const worker = await bounded(readWorker(directory), remaining()).catch(() => undefined);
    if (!worker && !input.localHealth) return { healthy: false, reason: 'local' };
    release = await bounded(acquire(directory, worker ?? { pid: process.pid, instanceId: 'injected', startTime: 0 }), remaining());
    if (!release) return { healthy: false, reason: 'overlap' };
    const databaseUrl = input.databaseUrl ?? process.env.DATABASE_URL;
    const redisUrl = input.redisUrl ?? process.env.REDIS_URL;
    if (!databaseUrl || !redisUrl) return { healthy: false, reason: 'configuration' };
    const dependencyMs = Math.min(input.timeoutMs ?? 2000, 2000, remaining());
    const pgOptions: PgOptions = { max: 1, connect_timeout: 2, idle_timeout: 1, connection: { statement_timeout: 2000 } };
    const nodeEnv = (input.nodeEnv ?? process.env.NODE_ENV ?? 'development') as NodeEnv;
    if (nodeEnv === 'production') {
      normalizePostgresTls(databaseUrl, process.env.DB_SSL, nodeEnv);
      pgOptions.ssl = { rejectUnauthorized: true };
    }
    const { tls } = normalizeRedisTls(redisUrl, input.redisTls ?? process.env.REDIS_TLS, nodeEnv);
    const redisOptions: RedisOptions = { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 2000, commandTimeout: 2000, retryStrategy: () => null, tls: tls ? {} : undefined };
    const pgFactory = Promise.resolve().then(() => input.postgresFactory?.(databaseUrl, pgOptions) ?? postgres(databaseUrl, pgOptions));
    const redisFactory = Promise.resolve().then(() => input.redisFactory?.(redisUrl, redisOptions) ?? new Redis(redisUrl, redisOptions));
    lateFactories = [pgFactory, redisFactory];
    const [pg, redis] = await bounded(Promise.all(lateFactories), remaining());
    await bounded(Promise.all([pg.unsafe('SELECT 1'), redis.ping()]), Math.min(dependencyMs, remaining()));
    result = (await bounded(local(), remaining())).healthy ? { healthy: true } : { healthy: false, reason: 'local' };
  } catch (error) { result = { healthy: false, reason: error instanceof Error && error.message === 'readiness-timeout' ? 'timeout' : 'dependency' }; }
  finally {
    if (release) try { await bounded(lateFactories ? settleLateFactories() : release(), remaining()); } catch { result = { healthy: false, reason: remaining() <= 0 ? 'timeout' : 'cleanup' }; }
  }
  return result;
}

export async function runReadinessCli(input: ReadinessInput = {}) {
  const result = await checkReadiness(input);
  if (!result.healthy) process.exitCode = 1;
  return result;
}

if (process.argv[1]?.endsWith('readiness.js')) process.stdout.write(`${JSON.stringify(await runReadinessCli())}\n`);
