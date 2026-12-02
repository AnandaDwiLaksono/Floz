import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createBackup, validateStorage } from '../backup/backup.mjs';
import { restore, validateRestore } from '../backup/restore.mjs';

vi.mock('node:child_process', () => ({ spawn: vi.fn(() => { throw new Error('Unexpected child process'); }) }));

const endpoint = `https://${'a'.repeat(32)}.r2.cloudflarestorage.com`;
const source = 'postgres://fixture@source.example/floz?sslmode=verify-full&sslrootcert=system';
const target = 'postgres://restore@target.example/floz_rehearsal?sslmode=verify-full&sslrootcert=system';

describe('backup operations trust boundaries', () => {
  it('accepts only the matching explicit R2 alias and canonical HTTPS account endpoint', () => {
    expect(() => validateStorage({ mode: 'r2', endpoint, remote: 'r2/floz-backups' })).not.toThrow();
    for (const invalid of [endpoint + '.example', endpoint + '/path', endpoint.replace('https:', 'http:'), 'http://minio:9000']) {
      expect(() => validateStorage({ mode: 'r2', endpoint: invalid, remote: 'r2/floz-backups' })).toThrow(/unsafe/);
    }
    expect(() => validateStorage({ mode: 'fixture', endpoint, remote: 'fixture/floz-backups' })).toThrow(/unsafe/);
  });

  it('rejects insecure libpq modes before storage or children run', async () => {
    await expect(createBackup({ mode: 'r2', endpoint, remote: 'r2/floz-backups', environment: 'pilot', recipient: `age1${'a'.repeat(58)}`, databaseUrl: source.replace('verify-full', 'require') } as never)).rejects.toThrow(/verify-full/);
  });

  it('keeps R2 backup on Gate B HOLD before storage or PostgreSQL', async () => {
    await expect(createBackup({ mode: 'r2', endpoint, remote: 'r2/floz-backups', environment: 'pilot', recipient: `age1${'a'.repeat(58)}`, databaseUrl: source, accessKey: 'fixture-upload', secretKey: 'fixture-secret' } as never)).rejects.toThrow(/HOLD: Gate B/);
    expect(spawn).not.toHaveBeenCalled();
    const unit = readFileSync(resolve(__dirname, '../backup/floz-backup.service'), 'utf8');
    expect(unit.split('[Service]')[0]).toMatch(/^AssertPathExists=!\/\r?\n/m);
  });

  it('requires a distinct verified TLS recovery endpoint and rejects archive path traversal', () => {
    expect(() => validateRestore({ source, target, backupId: 'archive-1' })).not.toThrow();
    for (const invalid of [source, target.replace('target.example', 'source.example'), target.replace('verify-full', 'disable'), target + '&host=source.example']) {
      expect(() => validateRestore({ source, target: invalid, backupId: 'archive-1' })).toThrow();
    }
    expect(() => validateRestore({ source, target, backupId: '../bad' })).toThrow();
  });

  it('requires an independent snapshot timestamp before opening storage or PostgreSQL', async () => {
    await expect(restore({ source, target, backupId: 'archive-1', environment: 'pilot', encryptedSha256: 'a'.repeat(64), identity: 'unused', mode: 'r2', endpoint, remote: 'r2/floz-backups' } as never)).rejects.toThrow(/verified snapshot timestamp/);
  });

  it.each(['%73ource.example', 'target.example%2csource.example'])('rejects encoded database hostname %s', (host) => {
    expect(() => validateRestore({ source, target: target.replace('target.example', host), backupId: 'archive-1' })).toThrow(/Unsafe backup or restore database URL/);
  });
});
