# Oracle backup and isolated recovery

Gate B requires separate authorization and verification of real R2 and the managed PostgreSQL provider. While the approved limit is 9, the backup unit refuses to start Docker even with an older image, and the R2 backup command rejects execution before opening storage or PostgreSQL. The enablement steps below remain on HOLD; a configuration change cannot lift it. Do not enable the timer, use real credentials or restore production during local QA. This workflow never replaces an active database.

## Scheduled encrypted backup

1. Stage the reviewed Linux ARM64 backup image on Oracle. In root-owned `/etc/floz/backup-image.env` (0600), set `BACKUP_IMAGE` to its reviewed immutable GHCR digest. The service is offline with respect to image pulls; stage and inspect each replacement before updating the file.
2. In root-owned `/etc/floz/backup.env` (0600), set the following. Do not put any value in the app env, Web build, shell history or evidence.

| Key | Required value |
|---|---|
| `DATABASE_URL` | Dedicated read-authorized PostgreSQL URL for the approved primary, including `SELECT` on `drizzle.__drizzle_migrations`. Use a direct or session-affine endpoint, not a transaction pooler; require `sslmode=verify-full`, explicit `sslrootcert`, and a server version supported by the pinned tools. |
| `BACKUP_ENVIRONMENT` | Approved metadata namespace, independent of the app config. |
| `BACKUP_RECIPIENT` | Public age recipient. Hold the private identity separately. |
| `BACKUP_ENDPOINT`, `BACKUP_REMOTE` | `https://<account-id>.r2.cloudflarestorage.com`, `r2/<dedicated-backup-bucket>`; never the attachment bucket. |
| `BACKUP_ACCESS_KEY`, `BACKUP_SECRET_KEY` | Bucket-scoped upload and verification credential. Backup does not need a deletion workflow. |

3. After approval, install `infra/backup/floz-backup.{service,timer}` under `/etc/systemd/system/`, reload the daemon, run the service once, inspect exit status and read back archive/metadata/hash, then enable the timer. The schedule is 00:00 and 12:00 UTC. `Persistent=true` catches a missed run. Alert on unit failure and stale or absent last-success metadata: a timer alone is not monitoring. The service stages both encrypted copies in a 1 GiB tmpfs; verify adequate memory and archive headroom before enabling. If insufficient, authorize sized private staging rather than dropping verification. Keep the retention/deletion workflow separate; confirm replacement and policy compliance before deleting any archive.

The service exports one read-only repeatable-read snapshot, reads the journal from it, and keeps the exporter open through `pg_dump --snapshot` and age. The exporter holds a shared advisory lock matching the production migrator's exclusive lock; an active migrator makes backup fail, and a running backup makes the migrator reject the lock. Coordinate manual DDL with the same lock or schedule it outside backup; PostgreSQL cannot make every uncoordinated DDL operation snapshot-safe. Dump lock waits are bounded at 3 s and the snapshot at 90 min. Retry only after the conflicting operation or connection failure clears.

The exporter and serial `pg_dump` need two simultaneous source sessions, observed in the disposable PostgreSQL regression. The conservative candidate ceiling is 10: API pool 2, Worker runtime up to 4 (jobs, outbox, notification job, session-affine reconciliation), explicit Worker readiness 1, migrator 1, backup 2. API readiness reuses its pool, Docker Worker health is local, and the isolated restore uses one target session only. The migrator and backup contend for the advisory lock, but both can connect before it is decided. This proves local demand, not approval to raise the Phase 12 operating limit from 9. Keep its existing Gate B quota/headroom reservation; verify the provider's actual session limits, spare capacity including other sessions, direct/session-affine endpoints and target isolation before enabling backup.

The service downloads the encrypted object for checksum verification before publishing metadata and last-success. A dump, snapshot, journal or checksum failure does not publish either marker. An upload without verified metadata is an orphan, not a valid restore candidate. A successful backup is not proof of restore integrity.

## Restore rehearsal

1. Pick an explicit backup ID and retain an independently verified metadata/checksum record. Check the approved RPO before running. Create an empty disposable DB ending in `_rehearsal` on a separate verified host, with credentials that cannot access the source. Confirm provider endpoint identities independently: different DNS names do not prove isolation. Never supply the source password. Set `RESTORE_SOURCE_REFERENCE` to the source URL without credentials but with verified TLS settings; set `RESTORE_DATABASE_URL` to the isolated target URL with verified TLS.
2. Use the reviewed backup image. Supply `BACKUP_MODE=r2`, `BACKUP_ENVIRONMENT`, `BACKUP_ENDPOINT`, `BACKUP_REMOTE`, `RESTORE_BACKUP_ID`, `RESTORE_ENCRYPTED_SHA256`, `RESTORE_SNAPSHOT_STARTED_AT`, `RESTORE_ACCESS_KEY`, `RESTORE_SECRET_KEY` and `RESTORE_AGE_IDENTITY` through a separately protected env file. Copy the checksum and exact UTC snapshot timestamp from the independently verified record, not from bucket metadata alone. Use read-only storage credentials and a read-only bind mount of the age identity readable by the image user. Keep the container rootfs read-only, with adequately sized private ephemeral `/tmp` for the encrypted and decrypted copies. Do not mount any application or backup secrets.
3. Invoke `/app/infra/backup/restore.mjs` as the image argument (the entrypoint is `node`). It verifies metadata and ciphertext, decrypts, verifies a fresh DB, then restores transactionally without ownership or ACL restoration. Do not rerun against a nonempty target. Record elapsed time and snapshot age; verify the migration journal, critical data/integrity samples and isolated app behavior using the Phase 12 checks. Record end-to-end RTO, including required checks. `integrityPending` is not Gate B success. Destroy only the disposable target and remove temporary identity mounts after QA; retain sanitized evidence.

## Disposable snapshot regression

Run `infra/test/backup-snapshot.mjs` inside the backup image (bind it under `/app/infra/test`). Use an internal network with two fresh TLS PostgreSQL 16 servers named `source` (`snapshot_qa`) and `target` (`snapshot_rehearsal`), CA mounted at `/tls/ca.crt`, fixture-only `trust` on that network, and an empty S3-compatible `minio:9000` with the fixture credentials in the script. Publish no ports. The test creates its own schema and bucket; never point it at an existing environment.
