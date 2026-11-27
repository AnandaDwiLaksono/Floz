// Run inside the backup image against the isolated PostgreSQL/S3 fixture in backup-recovery.md.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createBackup, mcConfig, run } from '../backup/backup.mjs';
import { restore } from '../backup/restore.mjs';

const tls = '?sslmode=verify-full&sslrootcert=/tls/ca.crt';
const source = `postgres://backup_read@source/snapshot_qa${tls}`;
const admin = `postgres://postgres@source/snapshot_qa${tls}`;
const target = `postgres://postgres@target/snapshot_rehearsal${tls}`;
const sql = (db, query) => execFileSync('psql', ['-XqAt', '-v', 'ON_ERROR_STOP=1', db, '-c', query], { encoding: 'utf8' }).trim();
const journal = "select json_build_object('count', count(*), 'latest', max(created_at)) from drizzle.__drizzle_migrations";
const key = createHash('sha256').update('floz:production-migration:production:snapshot_qa').digest().readBigInt64BE();
const migration = (id) => `create table public.step_${id} (id int primary key); insert into public.step_${id} values (${id}); insert into drizzle.__drizzle_migrations values (${id});`;
const storage = { mode: 'fixture', endpoint: 'http://minio:9000', remote: 'fixture/snapshot-qa', accessKey: 'fixture-restore', secretKey: 'fixture-snapshot-local' };
const directory = await mkdtemp(join(tmpdir(), 'snapshot-qa-'));
let session;
try {
  session = await mcConfig(storage);
  const mc = (...args) => run('mc', ['--config-dir', session.configDir, ...args]);
  await mc('mb', storage.remote);
  const identity = join(directory, 'identity');
  await run('age-keygen', ['-o', identity]);
  const recipient = execFileSync('age-keygen', ['-y', identity], { encoding: 'utf8' }).trim();
  const options = { ...storage, environment: 'test', recipient, databaseUrl: source };
  sql(admin, `create role backup_read login connection limit 2; create schema drizzle; create table drizzle.__drizzle_migrations (created_at bigint not null); ${migration(1)} grant usage on schema drizzle to backup_read; grant select on all tables in schema drizzle, public to backup_read; alter default privileges grant select on tables to backup_read;`);
  const backup = await createBackup({
    ...options, backupId: 'consistent', spawnChild(command, args, config) {
      const child = spawn(command, args, config);
      if (command === 'pg_dump') {
        const snapshot = args.some((arg) => arg.startsWith('--snapshot='));
        if (snapshot) assert.equal(sql(admin, `select pg_try_advisory_lock(${key})`), 'f', 'migration must not acquire the lock during dump');
        // Commit new DDL/data/journal after PostgreSQL finishes the dump, before the caller handles its close.
        // Deliberately bypass the cooperative lock here to prove MVCC metadata alignment, not DDL safety.
        child.once('close', (code) => { if (code === 0) sql(admin, migration(2)); });
      }
      return child;
    },
    // Baseline fixture mode only read the journal through this old injection point.
    journal: async () => JSON.parse(sql(admin, journal)),
  });
  const published = JSON.parse(execFileSync('mc', ['--config-dir', session.configDir, 'cat', `${storage.remote}/postgres/test/consistent.json`], { encoding: 'utf8' }));
  assert.deepEqual(backup, published);
  const recovery = { ...storage, source, target, environment: 'test', backupId: 'consistent', encryptedSha256: backup.encryptedSha256, identity };
  const mismatchedTimestamp = new Date(Date.parse(backup.snapshotStartedAt) - 1000).toISOString();
  await assert.rejects(restore({ ...recovery, snapshotStartedAt: mismatchedTimestamp }), /Restore metadata mismatch/);
  const restored = await restore({ ...recovery, snapshotStartedAt: backup.snapshotStartedAt });
  assert.equal(restored.integrityPending, true);
  assert.deepEqual(backup.journal, JSON.parse(sql(target, journal)), 'metadata journal must match restored archive');
  assert.deepEqual(backup.journal, { count: 1, latest: 1 });
  assert.equal(sql(target, "select (to_regclass('step_2') is null)::int, (select id from step_1), (select count(*) from pg_constraint where conrelid = 'step_1'::regclass and contype='p')"), '1|1|1');
  assert.equal(sql(admin, `select pg_advisory_lock(${key}); ${migration(3)} select pg_advisory_unlock(${key});`), 't');
  assert.deepEqual(JSON.parse(sql(admin, journal)), { count: 3, latest: 3 });
  console.log('PASS: migration before/during/after, encrypted archive read-back, restored journal/schema/data/constraint');

  const reject = async (id, overrides, pattern, migrationActive = false) => {
    const stage = join(directory, `${id}.age`);
    const before = await readdir(directory);
    const writes = [];
    await assert.rejects(createBackup({ ...options, backupId: id, stage,
      upload: async () => writes.push('archive'), download: async () => stage,
      publishMetadata: async () => writes.push('metadata'), publishLastSuccess: async () => writes.push('last-success'),
      ...overrides,
    }), pattern);
    assert.deepEqual(writes, []);
    assert.deepEqual(await readdir(directory), before);
    assert.equal(sql(admin, `select pg_try_advisory_lock(${key})`), migrationActive ? 'f' : 't');
    assert.equal(sql(admin, "select count(*) from pg_stat_activity where usename='backup_read' and datname='snapshot_qa'"), '0');
    console.log(`PASS: ${id} fail-closed, no publication, staging or exporter`);
  };
  const blocked = async (name, lock, action) => {
    const holder = spawn('psql', ['-XqAt', '-v', 'ON_ERROR_STOP=1', admin, '-f', '-'], { stdio: ['pipe', 'ignore', 'inherit'] });
    const closed = once(holder, 'close');
    holder.stdin.write(`set application_name = '${name}'; begin; ${lock};\n`);
    try {
      for (let i = 0; sql(admin, `select count(*) from pg_stat_activity where application_name='${name}' and state='idle in transaction'`) !== '1'; i++) {
        assert.ok(i < 50, `${name} transaction did not acquire its lock`);
        await delay(50);
      }
      await action();
    } finally {
      holder.stdin.end('ROLLBACK;\n');
      assert.equal((await closed)[0], 0);
    }
  };
  await blocked('migration-holder', `select pg_advisory_lock(${key}); ${migration(4)}`, async () => {
    await reject('active-migration', {}, /snapshot/, true);
  });
  assert.equal(sql(admin, "select (to_regclass('step_4') is null)::int"), '1');
  await blocked('ddl-holder', 'alter table step_1 add column in_progress int', async () => {
    const rejected = reject('ddl-lock-timeout', {}, /pg_dump failed/);
    // Observe the real serial dump blocked behind DDL while its exporter remains open.
    await Promise.all([rejected, (async () => {
      const count = "select count(*) from pg_stat_activity where usename='backup_read' and datname='snapshot_qa' and (state='idle in transaction' or wait_event_type='Lock')";
      for (let i = 0; sql(admin, count) !== '2'; i++) {
        assert.ok(i < 20, 'expected exporter and serial pg_dump to occupy two source slots');
        await delay(50);
      }
      console.log('PASS: two concurrent source slots, limited backup role, isolated restore');
    })()]);
  });
  await reject('bad-snapshot', { spawnChild: (command, args, config) => spawn(command, command === 'pg_dump' ? args.map((arg) => arg.startsWith('--snapshot=') ? '--snapshot=not-a-snapshot' : arg) : args, config) }, /pg_dump failed/);
  await reject('lost-exporter', { spawnChild(command, args, config) {
    if (command === 'pg_dump') sql(admin, "select pg_terminate_backend(pid, 5000) from pg_stat_activity where usename='backup_read' and state='idle in transaction'");
    return spawn(command, args, config);
  } }, /snapshot|pg_dump failed/);
  await reject('timeout', { snapshotTimeoutMs: 500, spawnChild: (command, args, config) => command === 'pg_dump' ? spawn('sleep', ['10'], config) : spawn(command, args, config) }, /timed out/);
  sql(admin, 'alter table drizzle.__drizzle_migrations rename to missing_journal');
  await reject('missing-journal', {}, /snapshot/);
  const last = JSON.parse(execFileSync('mc', ['--config-dir', session.configDir, 'cat', `${storage.remote}/postgres/test/last-success.json`], { encoding: 'utf8' }));
  assert.equal(last.backupId, 'consistent');
} finally {
  await session?.close();
  await rm(directory, { recursive: true, force: true });
}
