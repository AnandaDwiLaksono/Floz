import 'reflect-metadata';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import type { ArgumentsHost } from '@nestjs/common';
import postgres from 'postgres';
import { describe, expect, it } from 'vitest';
import { ErrorFilter } from '../src/error.filter';

const cjsPostgres: typeof postgres = createRequire(__filename)('postgres');
const unique = { message: 'private database detail', code: '23505', constraint_name: 'teams_workspace_id_name_unique' };
const conflict = { error: { code: 'DUPLICATE_RESOURCE', message: 'Resource already exists.', details: [] } };
const internal = { error: { code: 'INTERNAL_ERROR', message: 'Internal server error.', details: [] } };

function filter(error: unknown) {
  let status: number | undefined;
  let body: unknown;
  const response = { status(value: number) { status = value; return this; }, json(value: unknown) { body = value; } };
  new ErrorFilter().catch(error, { switchToHttp: () => ({ getResponse: () => response }) } as ArgumentsHost);
  return { status, body };
}

describe('PostgreSQL team conflict mapping', () => {
  it('maps native PostgreSQL violations from both driver entry points', async () => {
    for (const driver of [postgres, cjsPostgres]) {
      const sql = driver(process.env.DATABASE_URL!, { max: 1 });
      try {
        let violation: unknown;
        try {
          await sql.begin(async tx => {
            await tx`CREATE TEMP TABLE team_conflict_test (name text CONSTRAINT teams_workspace_id_name_unique UNIQUE) ON COMMIT DROP`;
            await tx`INSERT INTO team_conflict_test VALUES ('duplicate'), ('duplicate')`;
          });
        } catch (error) { violation = error; }
        expect(violation).toBeInstanceOf(driver.PostgresError);
        expect(filter(violation)).toEqual({ status: 409, body: conflict });
      } finally { await sql.end(); }
    }
  });

  it('maps the PostgreSQL ESM and CJS constructors without relying on their identity', () => {
    expect(postgres.PostgresError).not.toBe(cjsPostgres.PostgresError);
    for (const driver of [postgres, cjsPostgres]) {
      const error = Reflect.construct(driver.PostgresError, [unique]);
      expect(filter(error)).toEqual({ status: 409, body: conflict });
    }
  });

  it('maps a PostgresError from another Error realm', () => {
    const error = Object.assign(runInNewContext('new Error()'), { name: 'PostgresError', ...unique });
    expect(error).not.toBeInstanceOf(Error);
    expect(filter(error)).toEqual({ status: 409, body: conflict });
  });

  it('keeps other constraints and SQLSTATEs internal', () => {
    for (const fields of [{ constraint_name: 'users_email_unique' }, { constraint_name: undefined }, { code: '23503' }, { code: '08006' }]) {
      expect(filter(Reflect.construct(postgres.PostgresError, [{ ...unique, ...fields }]))).toEqual({ status: 500, body: internal });
    }
  });

  it('does not classify non-PostgreSQL errors or missing fields as team conflicts', () => {
    for (const error of [null, undefined, '23505', new Error('private database detail'), unique,
      Object.assign(new Error('private database detail'), unique),
      { name: 'PostgresError', constraint_name: unique.constraint_name },
      { name: 'PostgresError', code: 23505, constraint_name: unique.constraint_name }]) {
      expect(filter(error)).toEqual({ status: 500, body: internal });
    }
  });
});
