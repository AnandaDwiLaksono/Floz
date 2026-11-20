# Migration startup gate (R11)

Scope: local engineering acceptance only. No production migration/deployment approval. Schema, SQL, authentication, pool budgets and R08/R09/R10 contracts are unchanged.

## Supported release path

After separate operator approval, target/database identity checks, backup/recovery checks and compatible image/schema review:

1. Serialize operations for the same Compose project. Confirm the explicit operator-owned env file targets the approved database and uses a direct/session-affine migration endpoint, never a transaction pooler. Do not print the file or rendered secret configuration.
2. Run `node scripts/deploy.mjs <project-name> <absolute-env-file>` from the reviewed checkout. The script fixes the Compose file, builds before downtime, stops Caddy/Web/API/Worker, removes the previous migrator container, then runs `up -d --wait --wait-timeout 120`. API and Worker require `migrator: service_completed_successfully`; the migrator never auto-restarts. Every attempt uses a fresh migration job, including unchanged images and recovery after failure.
3. Require exit 0, migrator exit 0, API readiness health and Worker local health. Inspect separate Worker dependency readiness/progress and ingress before admitting traffic. Caddy/Web running status alone is not business readiness. No automatic rollback or schema downgrade.

The same command is required for initial deployment, upgrade, restart/recreate after image/database changes and retry. A failure after downtime stops all application services and the migrator; it preserves database data, networks and volumes. Cleanup failure is reported, never converted to success. Diagnose before retrying; do not remove timeouts or locks. An unavailable DB must become ready before a new attempt; no unbounded retry.

Raw `docker compose up` orders newly started dependencies, but cannot stop an old API/Worker already running during a failed upgrade. `start`, `restart`, `up --no-deps`, `run`, direct `docker run`, entrypoint overrides and direct host `pnpm start` are not supported deployment/release paths. Docker daemon administrators can deliberately bypass orchestration; this is not a new security boundary. Development/test commands remain available, not release tooling. No runtime startup migration was added.

## Failure matrix

| Condition | Migrator | Deployment/application behavior |
| --- | --- | --- |
| Clean DB / pending valid migrations | `migration.succeeded`, exit 0 | API/Worker start only after completion |
| Existing schema / replay | exit 0, journal/data preserved | Fresh job on each supported attempt |
| SQL/config/lock/session failure | `migration.failed`, exit 1 | Compose nonzero; application remains stopped |
| DB unavailable / connection deadline | `migration.dependency_unavailable`, exit 1 | Failed dependency, not healthy |
| Runner 60-second outer deadline | `migration.timeout`, exit 124 | Nonzero dependency; no application startup |
| Deployment command deadline | script exit 124 | Stop application and migrator, inspect before retry |
| API unhealthy / Worker unhealthy | migrator may already be exit 0 | `--wait` fails; script stops application |
| Build/config failure before downtime | nonzero | Existing release left unchanged |

The existing runner retains one session, advisory lock, transactional migrations, 5-second connect timeout, 3-second lock timeout and 10-second statement timeout. Driver errors/URLs/SQL are not printed by the CLI. The CLI works on Windows and Linux. A runtime health probe (`SELECT 1`) alone is not schema evidence: ordering is proven by the completed job, not by that probe. Worker HEALTHCHECK remains local liveness; it does not claim provider readiness.

## CI and disposable verification

Normal CI performs build/test, not release. The Phase 12 multiarch smoke explicitly checks migrator exit before starting API/Worker; it is disposable smoke, not a deployment entrypoint. QA uses synthetic environments, an empty explicit env file, owned disposable PostgreSQL/Redis, separate Compose project names and ownership-guarded cleanup. Never inherit a shell/production DATABASE_URL into a QA runner.

Run `pnpm --filter @floz/infra test` for ordering, deployment sequencing, failure propagation and exit-code checks. `database/test/migrate-runner.integration.test.ts` exercises clean/populated/replay, lock contention, session loss and timeout against the existing owned disposable database guard. Host tests require compiled database output. Runtime evidence must also cover actual Compose failure/recovery semantics; mocks do not prove Docker ordering.
