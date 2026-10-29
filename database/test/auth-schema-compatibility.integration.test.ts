import { randomUUID } from 'node:crypto';
import { mkdtemp, cp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { describe, expect, it } from 'vitest';
import { assertQaDatabase } from '../../apps/web/e2e-environment';
import { migrateDatabase } from '../src/migrate';
import { accounts } from '../src/schema';

it('allows Better Auth to omit historical issuer', () => {
  expect(accounts.issuer.notNull).toBe(false);
});

const baseUrl = assertQaDatabase();
const name = `auth_compat_${randomUUID().replaceAll('-', '')}`;
const url = new URL(baseUrl);
url.pathname = `/${name}`;

describe('Better Auth account migration', () => {
  it('preserves legacy data, rejects ambiguous provider keys, enforces uniqueness and rolls back safely', async () => {
    const admin = postgres(baseUrl, { max: 1 });
    const sql = postgres(url.href, { max: 1 });
    const directory = await mkdtemp(join(tmpdir(), 'floz-auth-migration-'));
    try {
      await admin.unsafe(`CREATE DATABASE "${name}"`);
      await cp(fileURLToPath(new URL('../drizzle/', import.meta.url)), directory, { recursive: true });
      const journalPath = join(directory, 'meta/_journal.json');
      const journal = JSON.parse(await readFile(journalPath, 'utf8'));
      journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx < 10);
      await writeFile(journalPath, JSON.stringify(journal));
      await migrate(drizzle(sql), { migrationsFolder: directory });
      const user = randomUUID();
      const other = randomUUID();
      await sql`INSERT INTO users(id, email, name) VALUES (${user}, 'legacy@example.test', 'Legacy'), (${other}, 'other@example.test', 'Other')`;
      await sql`INSERT INTO accounts(id, user_id, account_id, provider_id, issuer, password_hash) VALUES (${randomUUID()}, ${user}, ${user}, 'credential', 'local:credential', 'preserve-hash')`;
      await sql`INSERT INTO accounts(id, user_id, account_id, provider_id, issuer, access_token, refresh_token) VALUES (${randomUUID()}, ${other}, 'subject', 'google', 'https://accounts.google.com', 'preserve-access', 'preserve-refresh')`;
      await sql`INSERT INTO sessions(id, user_id, token, expires_at) VALUES (${randomUUID()}, ${user}, 'preserve-session', now() + interval '1 day')`;
      const before = await sql`SELECT row_to_json(a) AS data FROM accounts a ORDER BY id`;
      const sessions = await sql`SELECT row_to_json(s) AS data FROM sessions s ORDER BY id`;
      await sql`INSERT INTO accounts(id, user_id, account_id, provider_id, issuer) VALUES (${randomUUID()}, ${user}, 'subject', 'google', 'different-issuer')`;
      await expect(migrateDatabase(url.href, { nodeEnv: 'test' })).rejects.toThrow(/collision/);
      expect((await sql`SELECT is_nullable FROM information_schema.columns WHERE table_name='accounts' AND column_name='issuer'`)[0].is_nullable).toBe('NO');
      expect((await sql`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`)[0].n).toBe(10);
      await sql`DELETE FROM accounts WHERE issuer='different-issuer'`;
      await migrateDatabase(url.href, { nodeEnv: 'test' });
      expect(await sql`SELECT row_to_json(a) AS data FROM accounts a ORDER BY id`).toEqual(before);
      expect(await sql`SELECT row_to_json(s) AS data FROM sessions s ORDER BY id`).toEqual(sessions);
      await sql`INSERT INTO accounts(id, user_id, account_id, provider_id) VALUES (${randomUUID()}, ${other}, ${other}, 'credential')`;
      await expect(sql`INSERT INTO accounts(id, user_id, account_id, provider_id) VALUES (${randomUUID()}, ${user}, ${other}, 'credential')`).rejects.toThrow(/accounts_provider_id_account_id_unique/);
      await sql`INSERT INTO accounts(id, user_id, account_id, provider_id) VALUES (${randomUUID()}, ${user}, 'subject', 'github')`;
      expect((await sql`SELECT count(*)::int AS n FROM accounts a LEFT JOIN users u ON u.id=a.user_id WHERE u.id IS NULL`)[0].n).toBe(0);
      // Rollback must never invent an issuer for unsupported OAuth accounts.
      await expect(sql.begin(async (tx) => {
        await tx`UPDATE accounts SET issuer='local:credential' WHERE issuer IS NULL AND provider_id='credential'`;
        await tx`ALTER TABLE accounts ALTER COLUMN issuer SET NOT NULL`;
      })).rejects.toThrow();
      expect((await sql`SELECT count(*)::int AS n FROM accounts WHERE issuer IS NULL`)[0].n).toBe(2);
      // A trusted issuer mapping permits a transactional, data-preserving rollback.
      await sql.begin(async (tx) => {
        await tx`UPDATE accounts SET issuer=CASE WHEN provider_id='credential' THEN 'local:credential' WHEN provider_id='github' THEN 'local:oauth:github' END WHERE issuer IS NULL`;
        await tx`ALTER TABLE accounts ALTER COLUMN issuer SET NOT NULL`;
        await tx`ALTER TABLE accounts ADD CONSTRAINT accounts_issuer_account_id_unique UNIQUE(issuer, account_id)`;
      });
      expect((await sql`SELECT count(*)::int AS n FROM accounts`)[0].n).toBe(4);
      expect(await sql`SELECT row_to_json(s) AS data FROM sessions s ORDER BY id`).toEqual(sessions);
      await sql`ALTER TABLE accounts ALTER COLUMN issuer DROP NOT NULL`;
      await sql`ALTER TABLE accounts DROP CONSTRAINT accounts_issuer_account_id_unique`;
      await migrateDatabase(url.href, { nodeEnv: 'test' });
      expect((await sql`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`)[0].n).toBe(11);
    } finally {
      await sql.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30000);
});
