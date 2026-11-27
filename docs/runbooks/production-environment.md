# Production environment contract — R10

Scope: Phase 13.4 B1 environment contract and B3/R09 Web build configuration. No deployment approval. B2/R08 network remediation is documented separately; B4/R11 ordering and the supported release command are documented in [migration startup gate](migration-startup-gate.md). R07 is not changed or accepted.

## Sources and injection

`packages/config/src/index.ts` owns per-service parsing. API `apps/api/src/main.ts` validates before Nest/resource creation; Worker `apps/worker/src/main.ts` validates before heartbeat/queue creation. Database TLS is enforced by `database/src/index.ts`; migrator by `database/src/migrate.ts`; Redis TLS by `apps/worker/src/queues.ts`. Web `apps/web/next.config.ts` calls `parseWebEnv` during the production-build phase; `apps/web/lib/api-client.ts` reads the statically inlined public URL and rejects a missing production value instead of falling back to localhost.

`infra/.env.production.example` is a blank-secret manifest, not a runnable production environment. `infra/docker-compose.yml` explicitly selects each container's environment; host interpolation does not implicitly inject other keys. Use an explicitly selected operator-owned env file/runtime secret manager; never commit it or print `docker compose config` with real values. API/Worker do not automatically load their example files. Next has its own environment loading; never copy server credentials into Web env files. Nested `.env`/`.env.*` files are excluded from Docker context.

Examples use reserved `example.com`. Vercel hosts Web; Oracle A1 ARM64 hosts backend only. Docker Web is an optional compatibility artifact. Actual domains, Resend sender, database endpoints, quotas and TLS remain operator gates. See [ADR-004](../decisions/ADR-004-vercel-oracle-deployment-topology.md).

## Matrix

R = required in production; O = optional/default; C = conditional operator utility. All runtime secrets are injected only into their listed consumer. Runtime controls omitted from Compose retain existing defaults; this is not a promise that every parser knob is exposed by Compose.

| Variable | Consumer | Requirement / default | Stage | Sensitivity | Validation / source and Compose mapping |
|---|---|---|---|---|---|
| NODE_ENV | API, Worker, DB, migrator, Web | R explicit `production` in deployment; parser defaults development | Build/runtime per process | Public | enum development/test/production; Compose fixed production |
| DATABASE_URL | API | R | Runtime | Secret | Verified production TLS; API-only Compose interpolation |
| WORKER_DATABASE_URL, MIGRATOR_DATABASE_URL | Worker, migrator respectively | R | Runtime | Secret | Same logical database as API, direct/session-affine endpoints, never transaction pooling. Compose maps each to its consumer's DATABASE_URL; verify affinity operationally |
| API_IMAGE, WORKER_IMAGE, MIGRATOR_IMAGE | Oracle release / Compose | R | Release | Public identifier | Reviewed GHCR `@sha256:` digests with Linux ARM64 artifacts; no builds or mutable tags on host |
| BETTER_AUTH_SECRET | API AuthService | R >=32 characters, >=8 unique characters | Runtime | Secret | parseApiEnv length/diversity check; generate from >=32 random bytes operationally, never use template/test strings; API only |
| BETTER_AUTH_URL | API AuthService | R HTTPS public API base | Runtime | Public URL | URL + existing HTTPS guard; Compose API only; not the Web origin |
| ALLOWED_ORIGINS | API CORS/cookie guards/auth | R canonical exact approved Web origin list | Runtime | Public | comma-separated HTTPS origins, no localhost, wildcard/null, credentials, path/query/hash; API only |
| ALLOWED_ORIGIN | API legacy compatibility | O alias | Runtime | Public | existing conflict detection against canonical list; not mapped by production Compose; prefer ALLOWED_ORIGINS |
| TRUSTED_PROXY_IPS | API auth limiter; Caddy | R narrow actual proxy peer | Runtime | Security-sensitive public config | Compose fixed `172.30.0.2`; existing peer matching; do not broaden or claim new validation. No topology/trust changes |
| API_PORT | API | O parser 3001 | Runtime | Public | positive integer; Compose fixed 3001 |
| LOG_LEVEL | API, Worker | O info | Runtime | Public | fatal/error/warn/info/debug/trace; Compose retains default |
| DB_POOL_MAX | API, Worker, DB/migrator parsers | O; effective API 2, others 1 | Runtime | Public | positive integer; API rejects >2, Worker >1; actual pool owners remain bounded in code. No new Compose override |
| DB_SSL | API/Worker DB clients, migrator | O unset; production verified TLS mandatory | Runtime | Public | tri-state unset/true/false; production false rejected; omitted Compose uses verified default |
| NODE_TLS_REJECT_UNAUTHORIZED | Node transport; API guard | O unset | Runtime | Security-sensitive config | API explicitly rejects 0 in production; never provision a TLS bypass; not mapped in Compose |
| RESEND_API_KEY | API ResendEmailAdapter | R for implemented registration, resend verification, invitations | Runtime only | Secret | nonempty string, no whitespace; fail startup rather than first send; API-only required Compose interpolation. Provider validates key/permissions operationally; do not hardcode provider key format |
| EMAIL_FROM | API ResendEmailAdapter | R public mailbox, optionally `Floz <mailbox>` | Runtime | Non-secret sender identity | syntactically valid mailbox, no CR/LF, no localhost/.localhost/.local domain; API-only required mapping. Resend verified domain/sender authorization is a separate operational gate |
| APP_URL | API registration/resend/invitation links | R approved public Web origin | Runtime | Public | exact canonical non-local HTTPS origin, no trailing slash/credentials/path/query/hash/whitespace/list, must belong to ALLOWED_ORIGINS; consumers append route paths literally. API-only required mapping |
| NEXT_PUBLIC_API_URL | Web browser API client | R public HTTPS API origin for production artifact | Build-time public | Public only | `parseWebEnv` requires exact canonical public HTTPS origin. Set in Vercel or pass the optional Docker build argument. No Oracle Compose or Web runtime mapping |
| FLOZ_NEXT_STANDALONE | Optional Docker Web build | C `1` in Docker only | Build | Public | Leave unset on Vercel; E2E custom-dist behavior unchanged |
| REDIS_URL | Worker + explicit diagnostics | R explicit production value; local default redis://localhost:6379 | Runtime | Secret, may contain credentials | URL; rediss:// or redis:// plus REDIS_TLS=true; client enforces verified TLS. Compose Worker only |
| REDIS_TLS | Worker Redis client | O tri-state; Compose defaults true | Runtime | Public | enum true/false; false contradicting rediss:// rejected; plaintext production rejected. true mapping supports existing redis:// upgrade contract, no network change |
| WORKER_CONCURRENCY | Worker | O 1; forced 1 | Runtime | Public | positive integer input; unchanged approved concurrency ceiling; no Compose override |
| RECURRENCE_RECONCILIATION_INTERVAL_MS | Worker reconciliation | O 30000 | Runtime | Public | positive integer; no Compose override |
| RECURRENCE_RECONCILIATION_BATCH_SIZE | Worker reconciliation | O 50 | Runtime | Public | positive integer; no Compose override |
| FLOZ_WORKER_RUNTIME_DIR | Worker health/readiness | O /run/floz-worker | Runtime | Non-secret local path | existing local directory/owner health checks; Compose tmpfs/read-only contract unchanged; no override added |
| API_HOST | Caddy | R public API hostname | Runtime | Public | Caddy config parse + DNS/TLS operational checks; required Compose substitution |
| ACME_EMAIL | Caddy | R operational contact | Runtime | Non-secret identity | Caddy config/ACME validation; required substitution |
| CADDY_TLS_MODE | Caddy | R trusted operator Caddy directive | Runtime | Security-sensitive config | Caddy validates syntax; production publicly trusted TLS required; tls internal is fixture-only, not launch proof; required substitution |
| NEXT_PUBLIC_APP_ENV | No current production consumer | Not required / not added | N/A | Public if ever used | architecture mention alone does not create runtime requirement |
| R2 attachment credentials / Upstash REST tokens | No current API/Worker consumer | Not required / not added | N/A | Secret if provisioned | Worker uses Redis protocol, not an invented REST contract; do not supply unused secrets |

## Operator-only external services (not injected into API/Web/Worker)

See [backup and recovery](backup-recovery.md) for separate environment files, scheduled R2 operation and isolated restore. Existing fixture variables below remain for controlled acceptance only where noted.

| Variable | Consumer | Requirement | Stage | Sensitivity | Existing validation/source |
|---|---|---|---|---|---|
| DATABASE_URL | backup source; legacy restore fixture | C source DB | Runtime utility | Secret | R2 backup requires verified libpq TLS and explicit CA; never Web |
| BACKUP_IMAGE, BACKUP_MODE | systemd; backup/restore CLI | C reviewed ARM64 digest; explicit `r2` for actual operation | Runtime utility | Public | No attachment bucket or fixture mode in R2 service |
| BACKUP_ENVIRONMENT | backup | O fixture default; operator must select actual environment | Runtime utility | Non-secret | backup metadata/prefix contract |
| BACKUP_RECIPIENT | backup | C age public recipient | Runtime utility | Public key | age utility; private identity not supplied to backup |
| BACKUP_REMOTE, BACKUP_ENDPOINT | backup/restore | C controlled storage destination | Runtime utility | Non-secret endpoint | existing storage utility checks; no new app requirement |
| BACKUP_ACCESS_KEY, BACKUP_SECRET_KEY | backup/retention | C dedicated scoped credentials | Runtime utility | Secret | existing utility; never reuse runtime attachment credentials |
| RETENTION_REPLACEMENT, RETENTION_REPLACEMENT_BASE64 | retention CLI | C verified replacement metadata input | Runtime utility | Operational metadata | existing JSON metadata parser; not production app env |
| RESTORE_BACKUP_ID, RESTORE_ENCRYPTED_SHA256, RESTORE_SNAPSHOT_STARTED_AT | backup restore | C archive identity/integrity/time from independently verified records | Runtime utility | Operational metadata | production restore matches the exact UTC timestamp and checksum to the archive metadata |
| RESTORE_ACCESS_KEY, RESTORE_SECRET_KEY | backup restore | C separate read credentials | Runtime utility | Secret | dedicated read-only bucket access |
| RESTORE_SOURCE_REFERENCE, RESTORE_DATABASE_URL | isolated R2 restore | C non-secret source endpoint reference; isolated target credentials | Runtime utility | Target secret | Distinct hosts, new `_rehearsal` DB, verified libpq TLS |
| RESTORE_AGE_IDENTITY | backup restore | C separately held private age identity | Runtime utility | Secret | age decryption; never source/image/backup bucket |
| BACKUP_FAIL_AGE | backup test fault injection | Test only, absent production | Runtime fixture | Non-secret | existing failure path; no deployment mapping |

QA-only `AUTH_RATE_LIMIT_MAX` and `FLOZ_TEST_REPORTING_NOW` are honored only under NODE_ENV=test. `FLOZ_NEXT_DIST_DIR` isolates test builds. `FLOZ_QA_*` and `PLAYWRIGHT_*` belong to the guarded disposable QA runner (`apps/web/e2e-environment.ts`), never production configuration.

## Email/auth behavior and compatibility

Production email is not optional in current product flows: registration and resend verification use `floz.controller.ts`; invitation create/resend uses `invitation.service.ts`; all select Resend through `createEmailAdapter`. There is no product feature flag disabling these flows. Required production API env prevents development sender/localhost link fallbacks on the production bootstrap path. Auth/RBAC/workspace code is unchanged. Sending still has existing non-atomic DB-write-before-delivery semantics; R10 does not redesign delivery or retries.

Development/test keeps mailbox behavior without Resend credentials; localhost defaults remain. Synthetic QA runs NODE_ENV=test against proven disposable DB/Redis; do not disguise production as test. Worker, Web and migrator do not require or receive API email/auth secrets. Unknown keys remain stripped from parsed per-service results. Config errors identify keys without echoing supplied values; never log parsed configuration.

Origin relationship: APP_URL is the Web origin where `/verify-email` and `/invitations/accept` exist, included in ALLOWED_ORIGINS; BETTER_AUTH_URL and NEXT_PUBLIC_API_URL identify public API origin. Web/API may differ; cookie/CORS/CSRF rules are unchanged. Domain topology and sender verification require operator evidence before rollout. No actual origin or sender is allocated here.

Production APP_URL rejects single-label/local/reserved DNS names (including `.localhost`, `.local`, `.internal`, `.lan`, `.home.arpa`, `.test`, `.invalid`, `.example`, `.onion`) and trailing-dot hosts. Parsed IP literals reject non-public IPv4 ranges and IPv6 outside global unicast or within special-use ranges. Alternate numeric IPv4 notation is normalized by the URL parser before classification; canonical input is still mandatory. Explicit non-default HTTPS ports are accepted only when the exact origin is approved; explicit `:443` and any path/trailing slash are not canonical. These checks do not resolve DNS or prove public reachability; operators must verify DNS/TLS and ownership. Development/test origins and the existing ALLOWED_ORIGINS contract are unchanged.

## Before / after mappings

| Consumer/key | Before | After |
|---|---|---|
| API RESEND_API_KEY | raw consumer only; absent schema/Compose | optional schema field, required production parser + API-only required runtime mapping |
| API EMAIL_FROM | raw consumer with floz.local fallback | production sender syntax/domain guard + API-only required mapping |
| API APP_URL | raw consumers with localhost fallback | production approved HTTPS origin guard + API-only required mapping |
| Worker REDIS_URL | absent value silently defaulted to localhost even in production parser | explicit production value required; local/test default retained |
| Worker REDIS_TLS | schema/client supported, absent Compose | Worker-only true default mapping; explicit invalid/insecure overrides still fail |
| Docker context nested env | only root patterns explicit | nested .env/.env.* patterns explicit; no secret build args |
| Web NEXT_PUBLIC_API_URL | Compose Web build argument | Vercel build setting or optional Docker argument; rebuild when API origin changes |
| networks/migrator startup | existing contracts | B2/R08 topology unchanged; use the B4/R11 migration startup gate for releases |

## Verification boundary

Tests cover production missing/blank/invalid email configuration, safe key-only errors, origin approval, no production localhost Redis fallback, local/test defaults, per-service secret stripping, Compose least privilege and Docker secret context exclusion. Controlled email tests intercept fetch: assert sender, recipient and public link payload without external delivery. Compose rendering uses isolated synthetic process env and an explicitly empty env file, never actual `.env` values. R09 requires actual Docker build and browser request evidence in addition to source/bundle assertions; see [Web build API URL](web-build-api-url.md). Synthetic evidence does not establish target deployment security.

Before launch, independently prove Resend sender/domain ownership and permissions with an approved sandbox, actual provider network egress, target Web build URL, direct migration endpoint/order R11, actual TLS and auth/CORS/cookie topology. Unit tests, synthetic rendering and disposable Docker/browser QA do not prove these operational gates. No production request is authorized by this runbook.
