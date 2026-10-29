# Better Auth 1.7.7 account schema compatibility

Scope: R07 Batch 1. This runbook does not authorize production execution.

## Identity and change

Better Auth 1.7.0–1.7.2 writes `issuer` and resolves `(issuer, accountId)`; 1.7.3+ no longer writes that column and resolves `(providerId, accountId)`. Floz enables email/password only (`apps/api/src/auth.ts`); no OAuth provider, OAuth refresh endpoint or account-link endpoint is configured. Do not enable one during this change. Workspace authorization is unchanged.

Migration `0010_better_auth_provider_identity.sql` retains every historical issuer and all account/user/session values. In the existing transactional Drizzle workflow it locks accounts, rejects duplicate provider keys, installs `accounts_provider_id_account_id_unique`, relaxes issuer NOT NULL, then removes `accounts_issuer_account_id_unique` (a UNIQUE constraint with its own backing index, not a standalone index). No identity rewriting or deduplication occurs. Missing/unexpected legacy constraints fail closed and roll back the transaction. PostgreSQL UNIQUE permits multiple NULL issuers; retaining only legacy uniqueness would not protect new account identity.

Sources:
- https://better-auth.com/docs/guides/1-7-upgrade-guide
- https://github.com/better-auth/better-auth/blob/v1.7.1/packages/core/src/db/get-tables.ts
- https://github.com/better-auth/better-auth/blob/v1.7.1/packages/better-auth/src/db/internal-adapter.ts
- https://github.com/better-auth/better-auth/blob/v1.7.7/packages/better-auth/src/db/internal-adapter.ts

## Forward procedure (separate execution approval required)

1. Pause authentication/account writes, background writers and old application instances. Do not run mixed 1.7.1/1.7.7 writers. Take an encrypted database backup and prove restoration in an isolated environment. Inventory the actual target schema and journal; disposable fixtures are not evidence about production rows.
2. Read-only preflight: inspect `pg_constraint`, `pg_indexes`, issuer nullability/default and the migration journal. Verify user/account/session foreign keys, issuer length, and the expected legacy UNIQUE(issuer, account_id). Count NULL/empty provider keys, duplicate `(provider_id, account_id)` groups, orphan accounts/sessions, and unsupported providers. Export identity-preservation checksums securely; never put credentials/tokens/password hashes in logs.
3. STOP for any duplicate provider key, orphan, unsupported identity mapping, schema drift, or unapproved contract change. Never repair by deleting accounts, merging users or renaming provider IDs in this task.
4. With a separately approved target/environment, use the repository production runner (`pnpm --filter @floz/database migrate:production`) after building its prerequisites. It uses one PostgreSQL session, the environment/database advisory lock and a transaction. Do not run the SQL statements individually. Accounts are ACCESS EXCLUSIVE locked; runner lock timeout is 3 seconds and statement timeout is 10 seconds. Size/lock-budget the target first; a timeout aborts safely, not a reason to remove the lock.
5. Deploy matching 1.7.7 application/schema together before resuming writes. Verify journal entry 0010, issuer nullable without default, provider UNIQUE present, legacy issuer UNIQUE absent, unchanged row counts/identity checksums, no duplicates/orphans. Verify registration, existing login, session renewal, logout, invalid credentials returning 401, workspace/RBAC denials. OAuth/linking is not supported by this configuration.

## Rollback (separate execution approval required)

Do not simply restore NOT NULL: 1.7.7 creates issuer NULL. Never delete those rows or reset credentials. Do not roll back application code until schema/data prerequisites below hold.

1. Pause every auth/account writer. Back up the post-upgrade database, including new users/accounts/sessions and the Drizzle journal. Restore and rehearse on a disposable copy first.
2. Inventory NULL issuer rows by provider. For the currently configured `credential` provider, Better Auth 1.7.1's canonical issuer is exactly `local:credential`. Verify every credential row has `account_id = user_id` and every non-NULL credential issuer is exactly `local:credential`; any mismatch means STOP, stay on 1.7.7 without rewriting identity. Existing non-NULL issuer values must remain unchanged. For any other provider, require a trusted mapping verified against the exact 1.7.1 provider configuration/source; never infer an issuer from email, access tokens or untrusted input. Unknown mapping means STOP, stay on 1.7.7.
3. In one transaction, acquire the same migration advisory lock and ACCESS EXCLUSIVE accounts lock; backfill ONLY NULL credential issuers with `local:credential`. Abort if any NULL issuer remains or `(issuer, account_id)` collides. Reinstall `accounts_issuer_account_id_unique` and issuer NOT NULL. Retain provider-key uniqueness during rollback; it prevents identity ambiguity. A failed guard/constraint must roll back the entire backfill. No account/user/session/credential deletion or rewrite is allowed.
4. Leave the 0010 migration journal entry in place for this manual compensating rollback; do not forge/delete applied migration history. Deploy the frozen 1.7.1 schema/application only after successful checks. Validate login for legacy AND newly created accounts, sessions and logout before reopening traffic. Restoring the old database backup alone would lose post-upgrade accounts and is not an acceptable rollback.
5. For a later return to 1.7.7, pause writers and use a separately approved compensating transaction: retain provider uniqueness, relax issuer NOT NULL, remove legacy issuer UNIQUE, preserve all issuer values. Because 0010 remains journaled, rerunning the migrator alone is intentionally a no-op. Test the forward-compatible auth/schema before reopening traffic.

The migration is data-preserving. A downgrade is conditional on a complete trusted issuer mapping and legacy uniqueness; newly enabled providers or cross-provider issuer collisions can block downgrade. This task authorizes neither those configurations nor production rollback.

## Regression evidence

`database/test/auth-schema-compatibility.integration.test.ts` covers guarded disposable PostgreSQL: pre-0010 legacy credential/OAuth fixtures, transactional collision rejection, unchanged account/session JSON, new NULL issuer accounts, cross-provider IDs, provider uniqueness, no orphan, failed rollback atomicity, mapped rollback and forward compatibility. `database/test/migrate-runner.integration.test.ts` covers empty-database migration, journal replay and session-lock failure handling. `apps/api/test/auth.test.ts` covers registration/login/session persistence/logout, historical issuer login and session renewal without identity rewrites.

Custom SQL/journal registration follows 0009's existing repository mechanism. No historical migration or stale generated snapshot is rewritten. Future automatic Drizzle generation must reconcile the pre-existing missing 0009 snapshot before generating unrelated changes.
