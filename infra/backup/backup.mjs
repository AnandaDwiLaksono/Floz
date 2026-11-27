import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, mkdtemp, open, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const validRecipient = (value) => /^age1[ac-hj-np-z02-9]{58}$/.test(value);
export const safeName = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(value);
const wait = (child, name) => new Promise((resolve, reject) => child.once('error', reject).once('close', (code) => code === 0 ? resolve() : reject(new Error(`${name} failed`))));
export const hashFile = async (path) => {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
};
export const verifiedDatabase = (value, requireCA = true) => {
  let url;
  try { url = new URL(value); } catch { throw new Error('Invalid backup or restore database URL'); }
  const keys = [...url.searchParams.keys()];
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || /[%,]/.test(url.hostname) ||
      !/^\/[a-z0-9_-]+$/i.test(url.pathname) || url.hash || keys.length !== new Set(keys).size ||
      keys.some((key) => !['sslmode', 'sslrootcert'].includes(key))) throw new Error('Unsafe backup or restore database URL');
  if (!url.searchParams.has('sslmode') && !requireCA) url.searchParams.set('sslmode', 'verify-full');
  if (url.searchParams.get('sslmode') !== 'verify-full' || (requireCA && !url.searchParams.get('sslrootcert'))) {
    throw new Error('Database TLS requires verify-full with a trusted CA');
  }
  return url;
};
export const run = (command, args, env) => wait(spawn(command, args, { env, stdio: 'ignore' }), command);
export const capture = async (command, args, env) => {
  const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'ignore'] });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
  await wait(child, command);
  return output.trim();
};

export function validateStorage({ mode, endpoint, remote }) {
  if (typeof remote === 'string' &&
      ((mode === 'fixture' && endpoint === 'http://minio:9000' && /^fixture\/[a-z0-9][a-z0-9._-]*$/.test(remote)) ||
       (mode === 'r2' && /^https:\/\/[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/.test(endpoint) && /^r2\/[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(remote)))) return;
  throw new Error('unsafe backup target');
}

export async function mcConfig({ mc = 'mc', mode = 'fixture', remote, endpoint, accessKey, secretKey }) {
  validateStorage({ mode, endpoint, remote });
  if (!accessKey || !secretKey || (mode === 'fixture' && /r2|production/i.test(accessKey + secretKey))) throw new Error('unsafe backup credentials');
  const configDir = await mkdtemp(join(tmpdir(), 'floz-mc-'));
  try {
    await chmod(configDir, 0o700);
    await run(mc, ['--config-dir', configDir, 'alias', 'set', mode, endpoint, accessKey, secretKey, '--api', 'S3v4', '--path', 'on']);
    return { configDir, close: () => rm(configDir, { recursive: true, force: true }) };
  } catch (error) {
    await rm(configDir, { recursive: true, force: true });
    throw error;
  }
}

async function withSnapshot(db, spawnChild, timeoutMs, dump) {
  const env = { ...process.env, PGCONNECT_TIMEOUT: '5', PGGSSENCMODE: 'disable' };
  const child = spawnChild('psql', ['-XqwAt', '-v', 'ON_ERROR_STOP=1', `--dbname=${db}`, '-f', '-'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const closed = wait(child, 'PostgreSQL snapshot');
  const lost = closed.then(() => { throw new Error('PostgreSQL snapshot session closed early'); });
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  const timeout = new Promise((_, reject) => abort.signal.addEventListener('abort', () => reject(new Error('PostgreSQL snapshot timed out')), { once: true }));
  const pending = (operation) => Promise.race([timeout, lost, operation]);
  const readJson = async () => {
    const { value } = await pending(lines.next());
    try { return JSON.parse(value); } catch { throw new Error('Invalid PostgreSQL snapshot metadata'); }
  };
  child.stdin.on('error', () => child.kill('SIGKILL'));
  try {
    child.stdin.write(`
      SET search_path = pg_catalog;
      SET statement_timeout = '10s';
      SET lock_timeout = '3s';
      SET idle_in_transaction_session_timeout = '${timeoutMs}ms';
      SELECT json_build_object('database', current_database(), 'pid', pg_backend_pid());
    `);
    const identity = await readJson();
    if (typeof identity?.database !== 'string' || !identity.database || !Number.isSafeInteger(identity.pid) || identity.pid <= 0) throw new Error('Invalid PostgreSQL snapshot session');
    // Match database/src/migrate.ts using the server name, before the snapshot is taken.
    const key = createHash('sha256').update(`floz:production-migration:production:${identity.database}`).digest().readBigInt64BE();
    child.stdin.write(`
      DO $$ BEGIN
        IF pg_backend_pid() <> ${identity.pid} OR pg_is_in_recovery() OR NOT pg_try_advisory_lock_shared(${key}::bigint) THEN
          RAISE EXCEPTION 'Backup requires a primary without an active migration';
        END IF;
      END $$;
      BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
      DO $$ BEGIN
        IF pg_backend_pid() <> ${identity.pid} OR NOT EXISTS (SELECT FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()
          AND granted AND mode = 'ShareLock' AND objsubid = 1
          AND classid::bigint = ((${key}::bigint >> 32) & 4294967295)
          AND objid::bigint = (${key}::bigint & 4294967295)) THEN
          RAISE EXCEPTION 'Backup requires a session-affine source';
        END IF;
      END $$;
      SELECT json_build_object('snapshot', pg_export_snapshot(), 'startedAt', transaction_timestamp(),
        'serverVersion', current_setting('server_version'), 'journal', json_build_object('count', count(*), 'latest', max(created_at)))
      FROM drizzle.__drizzle_migrations;
    `);
    const snapshot = await readJson();
    const journal = snapshot?.journal;
    if (!/^[0-9a-f]+-[0-9a-f]+-[0-9a-f]+$/i.test(snapshot?.snapshot) || !Number.isFinite(Date.parse(snapshot.startedAt)) ||
        !snapshot.serverVersion || !Number.isSafeInteger(journal?.count) || journal.count < 0 ||
        (journal.count ? !Number.isSafeInteger(journal.latest) : journal.latest !== null)) throw new Error('Invalid PostgreSQL snapshot metadata');
    // Do not release the exporting transaction before pg_dump (and encryption) completes.
    const dumping = dump(snapshot.snapshot, env, abort.signal);
    try { await pending(dumping); } catch (error) { abort.abort(); await dumping.catch(() => {}); throw error; }
    child.stdin.end('ROLLBACK;\n\\echo snapshot-closed\n');
    const ack = await Promise.race([timeout, lines.next()]);
    if (ack.value !== 'snapshot-closed') throw new Error('PostgreSQL snapshot rollback not confirmed');
    await Promise.race([timeout, closed]);
    return { snapshotStartedAt: new Date(snapshot.startedAt).toISOString(), serverVersion: snapshot.serverVersion, journal };
  } finally {
    clearTimeout(timer);
    child.stdin.destroy();
    // Disconnect rolls back on errors, including a lost connection or expired deadline.
    child.kill('SIGKILL');
    await closed.catch(() => {});
  }
}

export async function createBackup({ mode = 'fixture', backupId = randomUUID(), environment, recipient, stage, databaseUrl: source = process.env.DATABASE_URL, spawnChild = spawn, upload, download, publishMetadata, publishLastSuccess, retain, removeStage = rm, tools = {}, snapshotTimeoutMs = 90 * 60 * 1000, remote = process.env.BACKUP_REMOTE, endpoint = process.env.BACKUP_ENDPOINT, accessKey = process.env.BACKUP_ACCESS_KEY, secretKey = process.env.BACKUP_SECRET_KEY }) {
  if (!validRecipient(recipient)) throw new Error('invalid age recipient');
  validateStorage({ mode, endpoint, remote });
  if (!safeName(environment) || !safeName(backupId) || backupId.toLowerCase() === 'last-success') throw new Error('unsafe backup target');
  const db = verifiedDatabase(source, mode === 'r2').toString();
  if (mode === 'r2') throw new Error('Operational backup blocked: candidate requires 10 PostgreSQL sessions; approved limit is 9');
  if (!Number.isInteger(snapshotTimeoutMs) || snapshotTimeoutMs < 1 || snapshotTimeoutMs > 90 * 60 * 1000) throw new Error('Invalid snapshot timeout');
  const needsStorage = !upload || !download || !publishMetadata || !publishLastSuccess;
  let session, workDir, stagePath, verifyPath, stageOwned;
  const object = `${remote}/postgres/${environment}/${backupId}.dump.age`;
  upload ??= (path) => run(tools.mc ?? 'mc', ['--config-dir', session.configDir, 'cp', path, object]);
  publishMetadata ??= async (metadata) => {
    const path = join(session.configDir, `${backupId}.metadata.json`);
    await writeFile(path, JSON.stringify(metadata), { mode: 0o600 });
    await run(tools.mc ?? 'mc', ['--config-dir', session.configDir, 'cp', path, `${remote}/postgres/${environment}/${backupId}.json`]);
  };
  publishLastSuccess ??= async (value) => {
    const path = join(session.configDir, 'last-success.json');
    await writeFile(path, JSON.stringify(value), { mode: 0o600 });
    await run(tools.mc ?? 'mc', ['--config-dir', session.configDir, 'cp', path, `${remote}/postgres/${environment}/last-success.json`]);
  };
  download ??= async () => {
    await run(tools.mc ?? 'mc', ['--config-dir', session.configDir, 'cp', object, verifyPath]);
    return verifyPath;
  };
  try {
    if (needsStorage) session = await mcConfig({ mc: tools.mc, mode, remote, endpoint, accessKey, secretKey });
    workDir = stage ? undefined : await mkdtemp(join(tmpdir(), 'floz-backup-'));
    stagePath = stage ?? join(workDir, `${backupId}.dump.age`);
    if (session) verifyPath = join(session.configDir, `${backupId}.verify.dump.age`);
    await chmod(dirname(stagePath), 0o700);
    const output = await open(stagePath, 'wx', 0o600);
    stageOwned = true;
    let snapshot;
    try {
      snapshot = await withSnapshot(db, spawnChild, snapshotTimeoutMs, async (id, env, signal) => {
        const dump = spawnChild(tools.pgDump ?? 'pg_dump', ['--format=custom', '--no-password', '--lock-wait-timeout=3s', `--snapshot=${id}`, `--dbname=${db}`], { env, stdio: ['ignore', 'pipe', 'ignore'] });
        const steps = [wait(dump, 'pg_dump')];
        let age;
        const kill = () => { dump.kill?.('SIGKILL'); age?.kill?.('SIGKILL'); };
        signal.addEventListener('abort', kill, { once: true });
        try {
          const failedAge = mode === 'fixture' && process.env.BACKUP_FAIL_AGE === '1';
          age = spawnChild(failedAge ? 'sh' : tools.age ?? 'age', failedAge ? ['-c', 'exit 42'] : ['--recipient', recipient], { stdio: ['pipe', output.fd, 'ignore'] });
          steps.push(wait(age, 'age'), pipeline(dump.stdout, age.stdin));
          await Promise.all(steps);
        } catch (error) {
          kill();
          await Promise.allSettled(steps);
          throw error;
        } finally { signal.removeEventListener('abort', kill); }
      });
    } finally { await output.close(); }
    const encryptedSha256 = await hashFile(stagePath);
    const { size: encryptedBytes } = await stat(stagePath);
    const version = (program, fallback) => mode === 'r2' ? capture(program, ['--version']) : fallback;
    const metadata = { backupId, environment, successful: true, verified: true, ...snapshot, completedAt: new Date().toISOString(), encryptedBytes, encryptedSha256, dumpVersion: tools.pgDumpVersion ?? await version('pg_dump', 'pg_dump'), ageVersion: tools.ageVersion ?? await version('age', 'age'), mcVersion: tools.mcVersion ?? await version('mc', 'mc'), recipientId: recipient };
    await upload(stagePath);
    const downloaded = await download(backupId);
    const remoteSha256 = Buffer.isBuffer(downloaded) ? createHash('sha256').update(downloaded).digest('hex') : await hashFile(downloaded);
    if (remoteSha256 !== encryptedSha256) throw new Error('encrypted backup hash mismatch');
    await publishMetadata(metadata);
    await publishLastSuccess({ backupId, environment, snapshotStartedAt: snapshot.snapshotStartedAt, completedAt: metadata.completedAt, encryptedSha256, verified: true });
    if (retain) await retain(metadata);
    return metadata;
  } finally {
    const cleanup = await Promise.allSettled([
      Promise.resolve().then(() => stageOwned && removeStage(stagePath, { force: true })),
      session?.close(),
    ]);
    if (workDir) cleanup.push(...await Promise.allSettled([rm(workDir, { recursive: true, force: true })]));
    const failed = cleanup.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  try {
    const mode = process.env.BACKUP_MODE ?? 'fixture';
    const metadata = await createBackup({ mode, environment: process.env.BACKUP_ENVIRONMENT ?? (mode === 'fixture' ? 'fixture' : undefined), recipient: process.env.BACKUP_RECIPIENT });
    process.stdout.write(`${JSON.stringify(metadata)}\n`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
