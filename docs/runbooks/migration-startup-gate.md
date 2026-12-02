# Migration startup gate (R11)

Scope: local engineering acceptance only. No production migration/deployment approval. Schema, SQL, authentication, runtime pool caps and R08/R09/R10 contracts are unchanged.

## Supported release path

After separate operator approval, target/database identity checks, backup/recovery checks and compatible image/schema review:

1. Use one authorized Oracle A1 release host, local Docker context, dedicated backend project and reviewed checkout. Confirm a fresh verified backup and reviewed compatible rollback artifacts; confirm all three DB URLs target the same logical database and both Worker and migrator endpoints are direct/session-affine. Keep checkout and env unchanged throughout release; unset shell overrides for Compose inputs. Never print rendered secrets.
2. Run `node scripts/deploy.mjs <project-name> <absolute-env-file>` with a host `curl` supporting `--retry-all-errors` and a trusted CA store. The host-wide lock `/run/lock/floz-release` spans preflight, downtime, startup and cleanup. Preflight pulls reviewed digest-pinned images, validates ARM64 and Caddy config, and rejects unexpected project containers before stopping ingress. Then it stops old writers/migrator, removes the previous migrator, and waits for API and Worker. Both depend on fresh `service_completed_successfully`; the migrator never auto-restarts.
3. Require migrator exit 0, API readiness, Worker local health and a successful explicit Worker dependency probe before Caddy starts. The release exits 0 only after Caddy proxies the API readiness endpoint over verified HTTPS on loopback using `API_HOST` for hostname and SNI. Verify public DNS/TLS, allowed routes, cross-origin session and direct-ingress denial separately. No automatic rollback or schema downgrade.

Use the same command for initial release, upgrade, retry and compatible rollback. A failure after downtime attempts to stop Caddy, writers and the migrator; DB data, networks and volumes are preserved. An interrupted Compose operation after the release begins (including timeout) retains the lock even if the stop command returns success: the Compose plugin or daemon may still be settling. Cleanup failure or abrupt interruption can also retain it. Before removing a stale lock, verify the release CLI and Compose children are gone, daemon operations are quiescent and all four project containers are stopped, then record operator authorization. No unbounded retry.

Rollback only to reviewed prior immutable backend digests/config proven compatible with the current forward schema and migration journal; select the candidate-specific env file. Never down-migrate, restore over the source DB or revive the legacy combined Web project. If schema compatibility is unknown, keep ingress stopped; operator chooses a forward fix or isolated recovery. An existing combined project requires a separately authorized cutover; do not reuse its project identity or bypass the orphan check.

Raw `docker compose up` orders newly started dependencies, but cannot stop an old API/Worker already running during a failed upgrade. `start`, `restart`, `up --no-deps`, `run`, direct `docker run`, entrypoint overrides and direct host `pnpm start` are not supported deployment/release paths. Docker daemon administrators can deliberately bypass orchestration; this is not a new security boundary. Development/test commands remain available, not release tooling. No runtime startup migration was added.

Run explicit readiness only in the current Worker container with its private `/run/floz-worker` tmpfs; never share or override that path in a release. A stale, malformed or interrupted probe lock fails closed. Do not unlink it in a live container. Use the supported locked release retry to stop the old container and reset its tmpfs before a new probe.

## First release to an empty database

An empty database has no `drizzle.__drizzle_migrations`; the normal fresh-backup precondition cannot be met by FLOZ backup before the first migration. Initial release remains blocked until the owner approves a separate bootstrap procedure. It must prove target identity and emptiness, define pre-migration protection and recovery, preserve the release lock and migration-before-startup ordering, and keep ingress closed until a post-migration R2 backup is verified and all release gates are met. This is a requirement, not an executable exception: do not use raw Compose, skip the fresh-backup gate, or weaken journal validation. R2 and systemd HOLD still require separate authorization.

## Failure matrix

| Condition | Migrator | Deployment/application behavior |
| --- | --- | --- |
| Clean DB / pending valid migrations | `migration.succeeded`, exit 0 | API/Worker start only after completion |
| Existing schema / replay | exit 0, journal/data preserved | Fresh job on each supported attempt |
| SQL/config/lock/session failure | `migration.failed`, exit 1 | Compose nonzero; application remains stopped |
| DB unavailable / connection deadline | `migration.dependency_unavailable`, exit 1 | Failed dependency, not healthy |
| Runner 60-second outer deadline | `migration.timeout`, exit 124 | Nonzero dependency; no application startup |
| Deployment command deadline | script exit 124 | Attempt stop; retain release lock if Compose was interrupted during release or cleanup is uncertain |
| API unhealthy / Worker unhealthy | migrator may already be exit 0 | `--wait` fails; script stops application |
| Caddy TLS/proxy readiness fails | migrator already exit 0 | Script stops Caddy, application and migrator |
| Config/pull/platform/proxy preflight failure before downtime | nonzero | Existing release left unchanged |

The existing runner retains one session, advisory lock, transactional migrations, 5-second connect timeout, 3-second lock timeout and 10-second statement timeout. Driver errors/URLs/SQL are not printed by the CLI. The CLI works on Windows and Linux. A runtime health probe (`SELECT 1`) alone is not schema evidence: ordering is proven by the completed job, not by that probe. Worker HEALTHCHECK remains local liveness; it does not claim provider readiness.

## CI and disposable verification

Normal CI performs build/test, not release. The Phase 12 multiarch smoke explicitly checks migrator exit before starting API/Worker; it is disposable smoke, not a deployment entrypoint. QA uses synthetic environments, an empty explicit env file, owned disposable PostgreSQL/Redis, separate Compose project names and ownership-guarded cleanup. Never inherit a shell/production DATABASE_URL into a QA runner.

Run `pnpm --filter @floz/infra test` for ordering, deployment sequencing, failure propagation and exit-code checks. `database/test/migrate-runner.integration.test.ts` exercises clean/populated/replay, lock contention, session loss and timeout against the existing owned disposable database guard. Host tests require compiled database output. Runtime evidence must also cover actual Compose failure/recovery semantics; mocks do not prove Docker ordering.
