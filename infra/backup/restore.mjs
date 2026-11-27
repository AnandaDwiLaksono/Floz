import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { capture, hashFile, mcConfig, run, safeName, validateStorage, verifiedDatabase } from './backup.mjs';

export function validateRestore({ source, target, backupId }) {
  if (!safeName(backupId) || backupId === 'last-success') throw new Error('Invalid restore archive ID');
  const origin = verifiedDatabase(source);
  const destination = verifiedDatabase(target);
  if (origin.hostname.toLowerCase().replace(/\.$/, '') === destination.hostname.toLowerCase().replace(/\.$/, '') ||
      !destination.pathname.endsWith('_rehearsal')) throw new Error('Restore requires a separate rehearsal database host and name');
  return destination.toString();
}

export async function restore({ source, target, backupId, environment, encryptedSha256, snapshotStartedAt, identity, ...storage }) {
  const started = Date.now();
  const db = validateRestore({ source, target, backupId });
  validateStorage(storage);
  if (!safeName(environment) || !identity || !/^[a-f0-9]{64}$/.test(encryptedSha256)) throw new Error('Explicit restore environment, identity and verified checksum required');
  const snapshot = Date.parse(snapshotStartedAt);
  if (!Number.isFinite(snapshot) || snapshot > started || new Date(snapshot).toISOString() !== snapshotStartedAt) throw new Error('Explicit verified snapshot timestamp required');
  if (storage.mode === 'fixture' && !/^fixture-restore/.test(storage.accessKey ?? '')) throw new Error('Unsafe fixture restore credentials');
  const pgEnv = { ...process.env, PGCONNECT_TIMEOUT: '5', PGGSSENCMODE: 'disable' };
  const query = (sql) => capture('psql', ['-XwAt', '-v', 'ON_ERROR_STOP=1', db, '-c', sql], pgEnv);
  const directory = await mkdtemp(join(tmpdir(), 'floz-rehearsal-'));
  try {
    const session = await mcConfig(storage);
    try {
      const prefix = `${storage.remote}/postgres/${environment}/${backupId}`;
      const fetch = (suffix, path) => run('mc', ['--config-dir', session.configDir, 'cp', prefix + suffix, path]);
      const metadataPath = join(directory, 'metadata.json');
      const encrypted = join(directory, 'archive.age');
      const archive = join(directory, 'archive.dump');
      await fetch('.json', metadataPath);
      if ((await stat(metadataPath)).size > 64 * 1024) throw new Error('Invalid restore metadata size');
      let metadata;
      try { metadata = JSON.parse(await readFile(metadataPath, 'utf8')); } catch { throw new Error('Invalid restore metadata'); }
      if (metadata?.backupId !== backupId || metadata.environment !== environment || metadata.successful !== true ||
          metadata.verified !== true || metadata.encryptedSha256 !== encryptedSha256 || metadata.snapshotStartedAt !== snapshotStartedAt) {
        throw new Error('Restore metadata mismatch');
      }
      await fetch('.dump.age', encrypted);
      if (await hashFile(encrypted) !== encryptedSha256) throw new Error('Encrypted backup hash mismatch');
      await run('age', ['--decrypt', '--identity', identity, '--output', archive, encrypted]);
      if (await query("select count(*) from pg_namespace where nspname not in ('public', 'information_schema') and nspname !~ '^pg_' union all select count(*) from pg_class where relnamespace = 'public'::regnamespace union all select count(*) from pg_proc where pronamespace = 'public'::regnamespace union all select count(*) from pg_type where typnamespace = 'public'::regnamespace") !== '0\n0\n0\n0') {
        throw new Error('Restore target is not empty');
      }
      await run('pg_restore', ['--single-transaction', '--exit-on-error', '--no-owner', '--no-privileges', '--no-password', `--dbname=${db}`, archive], pgEnv);
      const completed = Date.now();
      return { backupId, restored: true, integrityPending: true, elapsedMs: completed - started, snapshotAgeMs: completed - snapshot };
    } finally { await session.close(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  const e = process.env;
  try {
    const result = await restore({ source: e.RESTORE_SOURCE_REFERENCE, target: e.RESTORE_DATABASE_URL, backupId: e.RESTORE_BACKUP_ID,
      environment: e.BACKUP_ENVIRONMENT, encryptedSha256: e.RESTORE_ENCRYPTED_SHA256, snapshotStartedAt: e.RESTORE_SNAPSHOT_STARTED_AT, identity: e.RESTORE_AGE_IDENTITY,
      mode: e.BACKUP_MODE, endpoint: e.BACKUP_ENDPOINT, remote: e.BACKUP_REMOTE, accessKey: e.RESTORE_ACCESS_KEY, secretKey: e.RESTORE_SECRET_KEY });
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
