import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { startVitest } from 'vitest/node';
import { createDatabase, claimOutboxBatch, markOutboxDispatched, markOutboxRetry } from '@floz/database';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { dispatchOutboxBatch } from '../src/outbox-dispatcher.js';
import { assertQaDatabase, cleanupOwnedQaContainers, getE2eEnvironment, qaDocker } from '../../web/e2e-environment.js';

// The package's ordinary Vitest config requires an externally owned DB before collection.
// This self-provisioning rehearsal bypasses that config, never its own ownership guards.
if (!process.env.VITEST) {
  const runner = await startVitest('test', [fileURLToPath(import.meta.url)], {
    config: false, root: fileURLToPath(new URL('..', import.meta.url)),
    watch: false, pool: 'forks', maxWorkers: 1, fileParallelism: false, reporters: ['verbose'],
  });
  if (!runner) throw new Error('Vitest did not start');
  await runner.close();
} else {
const { afterAll, beforeAll, describe, expect, it, vi } = await import('vitest');

// Run independently: pnpm --filter @floz/worker exec tsx test/outbox-recovery.integration.test.ts
// Config-free external runner: vitest run --config <empty config> test/outbox-recovery.integration.test.ts.
// No supplied DATABASE_URL/REDIS_URL is used. Only this fixture's loopback/tmpfs resources are touched.
const owner = randomUUID().replaceAll('-', '');
const env: Record<string, string> = {
  NODE_ENV: 'test', DB_SSL: 'false', FLOZ_QA_OWNER: owner,
  PLAYWRIGHT_API_URL: 'http://127.0.0.1:19001/api/v1', PLAYWRIGHT_TEST_BASE_URL: 'http://127.0.0.1:19002',
  BETTER_AUTH_SECRET: 'disposable-recovery-fixture-not-a-credential',
};
const queueName = `recovery-${owner}`;
const children = new Set<ChildProcess>();
let sql: ReturnType<typeof createDatabase>['sql'];
let redis: Redis;
let queue: Queue;

function guard() { getE2eEnvironment(env); }
function docker(kind: 'pg' | 'redis', image: string, args: string[]) {
  const id = qaDocker(['run', '-d', '--name', `floz-e2e-${kind}-${owner}`,
    '--label', `floz.qa.owner=${owner}`, '--label', 'floz.qa.disposable=true',
    '--tmpfs', kind === 'pg' ? '/var/lib/postgresql/data' : '/data',
    '-p', `127.0.0.1::${kind === 'pg' ? '5432' : '6379'}`, ...args.slice(0, args.indexOf('--')), image, ...args.slice(args.indexOf('--') + 1)]);
  const info = JSON.parse(qaDocker(['inspect', id]))[0];
  const port = info.NetworkSettings.Ports[kind === 'pg' ? '5432/tcp' : '6379/tcp'][0].HostPort;
  env[kind === 'pg' ? 'FLOZ_QA_DATABASE_CONTAINER' : 'FLOZ_QA_REDIS_CONTAINER'] = id;
  env[kind === 'pg' ? 'DATABASE_URL' : 'REDIS_URL'] = kind === 'pg'
    ? `postgres://postgres@127.0.0.1:${port}/floz_qa_${owner}` : `redis://127.0.0.1:${port}`;
}

async function insert(assignment = false, poison = false) {
  const id = randomUUID();
  const aggregate = randomUUID();
  if (assignment) {
    const user = randomUUID();
    await sql`INSERT INTO users(id,email,name) VALUES(${user},${`${user}@recovery.invalid`},'Recovery QA')`;
    await sql`INSERT INTO workspaces(id,name,slug,created_by) VALUES(${aggregate},'Recovery QA',${aggregate},${user})`;
  }
  const payload = assignment
    ? poison ? {} : { workspaceId: aggregate, taskId: aggregate, addedAssigneeIds: [], eventId: id }
    : { recurrence_rule_id: aggregate, scheduled_for: new Date().toISOString(), delivery_id: id };
  await sql`INSERT INTO outbox_events(id,workspace_id,aggregate_type,aggregate_id,event_type,payload)
    VALUES(${id},${assignment ? aggregate : null},'qa_recovery',${aggregate},${assignment ? 'task.assigned' : 'RECURRENCE_WAKEUP'},${JSON.stringify(payload)}::jsonb)`;
  return id;
}
const state = async (id: string) => (await sql`SELECT status,attempt_count,claimed_by,claimed_until FROM outbox_events WHERE id=${id}`)[0];
const dispatch = (extra: Partial<Parameters<typeof dispatchOutboxBatch>[0]> = {}) => dispatchOutboxBatch({
  db: sql, queue, claim: claimOutboxBatch, markDispatched: markOutboxDispatched, markRetry: markOutboxRetry,
  createAssignmentNotifications: async (_db, payload) => { await effect(payload.eventId); }, ...extra,
});
async function effect(id: string) {
  await sql.begin(async (tx) => {
    await tx`INSERT INTO qa_recovery_attempts(event_id) VALUES(${id})`;
    await tx`INSERT INTO qa_recovery_effects(event_id) VALUES(${id}) ON CONFLICT DO NOTHING`;
  });
}
async function effects(ids: string[]) {
  expect(await sql`SELECT event_id,count(*)::int AS count FROM qa_recovery_effects WHERE event_id IN ${sql(ids)} GROUP BY event_id ORDER BY event_id`)
    .toEqual([...ids].sort().map((event_id) => ({ event_id, count: 1 })));
}
async function drain(ids: string[]) {
  const connection = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
  const errors: Error[] = [];
  const worker = new Worker(queueName, async (job) => effect(job.data.delivery_id), {
    connection, lockDuration: 300, stalledInterval: 300, maxStalledCount: 2,
  });
  worker.on('error', (error) => errors.push(error));
  try {
    await expect.poll(async () => {
      const jobs = (await queue.getJobs(['waiting', 'active', 'completed', 'failed', 'delayed'])).filter((job) => ids.includes(job.data.delivery_id));
      return Promise.all(jobs.map(async (job) => ({ id: job.data.delivery_id, state: await job.getState(), failure: job.failedReason || '' })));
    }, { timeout: 15000 }).toEqual(expect.arrayContaining(ids.map((id) => ({ id, state: 'completed', failure: '' }))));
    await expect.poll(async () => (await sql`SELECT event_id FROM qa_recovery_effects WHERE event_id IN ${sql(ids)}`).length, { timeout: 5000 }).toBe(ids.length);
    await effects(ids);
    expect(errors).toEqual([]);
  } finally { await worker.close(true); connection.disconnect(); }
}

// A real child blocks at a named boundary; the parent SIGKILLs it. No retry/finally/ack runs.
// ponytail: synthetic durable effect, not production notification semantics; those have separate integration tests.
const childProgram = `
import { createDatabase, claimOutboxBatch, markOutboxDispatched, markOutboxRetry } from '@floz/database';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { dispatchOutboxBatch } from ${JSON.stringify(new URL('../src/outbox-dispatcher.ts', import.meta.url).href)};
const { sql } = createDatabase(process.env.DATABASE_URL);
const point = process.env.RECOVERY_POINT;
const stop = async (name) => { if (point === name) { process.send({ point: name }); await new Promise(() => {}); } };
const effect = async (id) => { await sql.begin(async (tx) => {
  await tx\`INSERT INTO qa_recovery_attempts(event_id) VALUES(\${id})\`;
  await tx\`INSERT INTO qa_recovery_effects(event_id) VALUES(\${id}) ON CONFLICT DO NOTHING\`;
}); };
const connection = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: null });
if (point === 'consumer-after-effect') {
  const worker = new Worker(process.env.RECOVERY_QUEUE, async (job) => {
    await effect(job.data.delivery_id); await stop(point);
  }, { connection, lockDuration: 300, stalledInterval: 300, maxStalledCount: 2 });
  worker.on('error', (error) => { console.error(error); process.exit(1); });
} else {
  const queue = new Queue(process.env.RECOVERY_QUEUE, { connection });
  await dispatchOutboxBatch({ db: sql, queue: { add: async (...args) => {
    await stop('before-queue'); const job = await queue.add(...args); await stop('after-queue'); return job;
  } }, leaseMs: Number(process.env.RECOVERY_LEASE),
  claim: async (...args) => { await stop('before-claim'); const rows = await claimOutboxBatch(...args); await stop('after-claim'); return rows; },
  markDispatched: markOutboxDispatched, markRetry: markOutboxRetry,
  createAssignmentNotifications: async (_db, payload) => { await stop('before-db-effect'); await effect(payload.eventId); await stop('after-db-effect'); },
  });
  throw new Error('Fault boundary was not reached');
}
`;
async function crash(point: string, leaseMs = 5000) {
  guard();
  const child = fork(fileURLToPath(new URL(import.meta.url)), [], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    execArgv: ['--import', 'tsx', '--input-type=module', '--eval', childProgram],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      ...env, RECOVERY_POINT: point, RECOVERY_QUEUE: queueName, RECOVERY_LEASE: String(leaseMs) },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  children.add(child);
  let output = '';
  child.stderr?.on('data', (chunk) => { output += chunk; });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Child boundary timeout: ${point}: ${output}`)), 15000);
      child.once('message', (message) => { clearTimeout(timer); expect(message).toEqual({ point }); resolve(); });
      child.once('exit', (code, signal) => { clearTimeout(timer); reject(new Error(`Child exited before ${point}: ${code}/${signal}: ${output}`)); });
      child.once('error', reject);
    });
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      expect(child.kill('SIGKILL')).toBe(true);
      await exited;
    }
    children.delete(child);
  }
}
async function expired(id: string) {
  await expect.poll(async () => (await sql`SELECT claimed_until <= clock_timestamp() AS expired FROM outbox_events WHERE id=${id}`)[0].expired,
    { timeout: 35000, interval: 100 }).toBe(true);
}

describe('disposable outbox crash/recovery rehearsal', () => {
  beforeAll(async () => {
    docker('pg', 'postgres:16-alpine', ['-e', `POSTGRES_DB=floz_qa_${owner}`, '-e', 'POSTGRES_USER=postgres', '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', '--', 'sh', '-c', 'while :; do docker-entrypoint.sh postgres; done']);
    // Supervisor keeps tmpfs mounted while the Redis process really exits/restarts; AOF is durable only within this fixture.
    docker('redis', 'redis:7-alpine', ['--', 'sh', '-c', 'while :; do redis-server --appendonly yes --appendfsync always; while [ -e /data/qa-hold ]; do sleep 0.1; done; done']);
    guard();
    await vi.waitFor(() => {
      expect(qaDocker(['exec', env.FLOZ_QA_DATABASE_CONTAINER, 'pg_isready', '-U', 'postgres'])).toContain('accepting connections');
    }, { timeout: 20000 });
    assertQaDatabase(env);
    const migrate = ['--filter', '@floz/database', 'migrate'];
    if (process.platform === 'win32') execFileSync(process.execPath, ['C:/nvm4w/nodejs/node_modules/corepack/dist/corepack.js', 'pnpm', ...migrate], {
      cwd: fileURLToPath(new URL('../../../', import.meta.url)), env: { ...process.env, ...env }, timeout: 120000, stdio: 'pipe',
    });
    else execFileSync('pnpm', migrate, { cwd: fileURLToPath(new URL('../../../', import.meta.url)), env: { ...process.env, ...env }, timeout: 120000, stdio: 'pipe' });
    sql = createDatabase(env.DATABASE_URL, { nodeEnv: 'test', dbSsl: 'false', max: 4 }).sql;
    await sql`CREATE TABLE qa_recovery_effects(event_id uuid PRIMARY KEY)`;
    await sql`CREATE TABLE qa_recovery_attempts(id bigserial PRIMARY KEY,event_id uuid NOT NULL)`;
    redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 0, enableOfflineQueue: false });
    redis.on('error', () => {}); // Intentional service incidents are asserted below, not unhandled errors.
    await once(redis, 'ready');
    queue = new Queue(queueName, { connection: redis, defaultJobOptions: { removeOnComplete: false, removeOnFail: false } });
    await queue.waitUntilReady();
    console.log(`owned disposable rehearsal: ${owner}`);
  }, 150000);

  afterAll(async () => {
    for (const child of children) child.kill('SIGKILL');
    try { await queue?.close(); }
    finally {
      redis?.disconnect();
      try { await sql?.end({ timeout: 0 }); }
      finally {
        cleanupOwnedQaContainers(owner);
        expect(qaDocker(['ps', '-aq', '--filter', `label=floz.qa.owner=${owner}`])).toBe('');
        console.log(`cleanup verified: ${owner}`);
      }
    }
  }, 30000);

  it('force termination before claim leaves the event unclaimed', async () => {
    const id = await insert();
    await crash('before-claim');
    expect(await state(id)).toMatchObject({ status: 'PENDING', attempt_count: 0, claimed_by: null });
    expect(await dispatch()).toBe(1);
    await drain([id]);
  }, 25000);

  it('takes over a real default 30-second lease after process death, never before expiry', async () => {
    const id = await insert();
    const started = performance.now();
    await crash('after-claim', 30000);
    expect(await state(id)).toMatchObject({ status: 'PENDING', attempt_count: 1 });
    expect(await dispatch()).toBe(0);
    await expired(id);
    expect(performance.now() - started).toBeGreaterThan(30000);
    expect(await dispatch()).toBe(1);
    expect(await state(id)).toMatchObject({ status: 'DISPATCHED', attempt_count: 2, claimed_by: null });
    await drain([id]);
  }, 50000);

  for (const point of ['before-queue', 'after-queue']) it(`recovers process death ${point} without losing or duplicating a durable delivery`, async () => {
    const id = await insert();
    const before = await queue.getJobCounts('waiting');
    await crash(point);
    expect(await state(id)).toMatchObject({ status: 'PENDING', attempt_count: 1 });
    expect((await queue.getJobCounts('waiting')).waiting - before.waiting).toBe(point === 'after-queue' ? 1 : 0);
    await expired(id);
    expect(await dispatch()).toBe(1);
    expect((await queue.getWaiting()).filter((job) => job.data.delivery_id === id)).toHaveLength(1);
    await drain([id]);
    expect(await sql`SELECT event_id FROM qa_recovery_attempts WHERE event_id=${id}`).toHaveLength(1);
  }, 25000);

  it('recovers process death before the DB effect without losing its durable delivery', async () => {
    const id = await insert(true);
    await crash('before-db-effect');
    expect(await state(id)).toMatchObject({ status: 'PENDING', attempt_count: 1 });
    expect(await sql`SELECT event_id FROM qa_recovery_effects WHERE event_id=${id}`).toHaveLength(0);
    await expired(id);
    expect(await dispatch()).toBe(1);
    await effects([id]);
    expect(await sql`SELECT event_id FROM qa_recovery_attempts WHERE event_id=${id}`).toHaveLength(1);
  }, 25000);

  it('replays a committed DB effect after death before outbox acknowledgement without duplicating the effect', async () => {
    const id = await insert(true);
    await crash('after-db-effect');
    expect(await state(id)).toMatchObject({ status: 'PENDING', attempt_count: 1 });
    await effects([id]);
    await expired(id);
    expect(await dispatch()).toBe(1);
    await effects([id]);
    expect(await sql`SELECT event_id FROM qa_recovery_attempts WHERE event_id=${id}`).toHaveLength(2);
    expect(await state(id)).toMatchObject({ status: 'DISPATCHED', attempt_count: 2 });
  }, 25000);

  it('redelivers a BullMQ job after consumer death between durable DB commit and queue acknowledgement', async () => {
    const id = await insert();
    expect(await dispatch()).toBe(1);
    await crash('consumer-after-effect');
    await effects([id]);
    expect(await queue.getActiveCount()).toBe(1);
    // Wait for completed, not merely for the already-committed effect from the dead worker.
    await drain([id]);
    expect(await sql`SELECT event_id FROM qa_recovery_attempts WHERE event_id=${id}`).toHaveLength(2);
  }, 25000);

  it('concurrent dispatchers claim each event once; poison cannot starve valid events', async () => {
    const poison = await insert(true, true);
    const ids = await Promise.all(Array.from({ length: 12 }, () => insert()));
    const counts = await Promise.all(Array.from({ length: 4 }, () => dispatch({ limit: 4, retryDelayMs: 60000 })));
    expect(counts.reduce((total, value) => total + value, 0)).toBe(12);
    expect(await state(poison)).toMatchObject({ status: 'FAILED', attempt_count: 1, claimed_by: null });
    expect(await sql`SELECT id FROM outbox_events WHERE id IN ${sql(ids)} AND status='DISPATCHED' AND attempt_count=1`).toHaveLength(12);
    await drain(ids);
  }, 25000);

  it('recovers a terminated PG session and an in-container PG restart without losing committed events', async () => {
    guard();
    const id = await insert();
    const victim = createDatabase(env.DATABASE_URL, { nodeEnv: 'test', dbSsl: 'false' }).sql;
    try {
      const [backend] = await victim`SELECT pg_backend_pid() AS pid`;
      expect((await sql`SELECT pg_terminate_backend(${backend.pid},1000) AS killed`)[0].killed).toBe(true);
      await expect.poll(async () => {
        try { return (await victim`SELECT 1 AS ok`)[0].ok; } catch { return 0; }
      }, { timeout: 10000 }).toBe(1);
      const [before] = await sql`SELECT pg_postmaster_start_time() AS started`;
      assertQaDatabase(env);
      qaDocker(['exec', '--user', 'postgres', env.FLOZ_QA_DATABASE_CONTAINER, 'pg_ctl', '-D', '/var/lib/postgresql/data', 'stop', '-m', 'fast', '-W']);
      await expect.poll(async () => {
        try { return (await sql`SELECT pg_postmaster_start_time() > ${before.started} AS restarted`)[0].restarted; } catch { return false; }
      }, { timeout: 15000 }).toBe(true);
      expect((await state(id)).status).toBe('PENDING');
      expect(await dispatch()).toBe(1);
      await drain([id]);
    } finally { await victim.end({ timeout: 0 }); }
  }, 30000);

  it('retries a real Redis outage, restarts its process, preserves queued data, and resumes delivery', async () => {
    const retained = await insert();
    expect(await dispatch()).toBe(1);
    const pending = await insert();
    const before = await redis.info('server');
    guard();
    qaDocker(['exec', env.FLOZ_QA_REDIS_CONTAINER, 'touch', '/data/qa-hold']);
    guard();
    qaDocker(['exec', env.FLOZ_QA_REDIS_CONTAINER, 'redis-cli', 'SHUTDOWN', 'SAVE']);
    await expect.poll(() => redis.status, { timeout: 5000 }).not.toBe('ready');
    expect(await dispatch({ retryDelayMs: 0 })).toBe(0);
    expect(await state(pending)).toMatchObject({ status: 'FAILED', attempt_count: 1, claimed_by: null });
    guard();
    qaDocker(['exec', env.FLOZ_QA_REDIS_CONTAINER, 'rm', '/data/qa-hold']);
    await expect.poll(async () => { try { return await redis.ping(); } catch { return ''; } }, { timeout: 15000 }).toBe('PONG');
    expect((await redis.info('server')).match(/^run_id:(.+)$/m)?.[1]).not.toBe(before.match(/^run_id:(.+)$/m)?.[1]);
    guard();
    expect(await dispatch()).toBe(1);
    expect((await queue.getWaiting()).filter((job) => [retained, pending].includes(job.data.delivery_id))).toHaveLength(2);
    await drain([retained, pending]);
    expect(await state(pending)).toMatchObject({ status: 'DISPATCHED', attempt_count: 2 });
  }, 30000);
});
}
