import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import {
  apiEnvSchema,
  databaseEnvSchema,
  migrationEnvSchema,
  parseApiEnv,
  parseDatabaseEnv,
  parseMigrationEnv,
  parseWebEnv,
  parseWorkerEnv,
  webEnvSchema,
  workerEnvSchema
} from '../src/index.js';

const issuePaths = (fn: () => unknown): string[] => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ZodError);
    return (e as ZodError).issues.map((i) => i.path.join('.'));
  }
  throw new Error('expected throw');
};

describe('zod 4 env contract', () => {
  it('applies defaults on empty env', () => {
    expect(parseApiEnv({})).toMatchObject({ NODE_ENV: 'development', API_PORT: 3001, LOG_LEVEL: 'info', DB_POOL_MAX: 2 });
    expect(parseWorkerEnv({})).toMatchObject({
      REDIS_URL: 'redis://localhost:6379',
      WORKER_CONCURRENCY: 1,
      DB_POOL_MAX: 1,
      RECURRENCE_RECONCILIATION_INTERVAL_MS: 30000,
      RECURRENCE_RECONCILIATION_BATCH_SIZE: 50
    });
    expect(parseDatabaseEnv({})).toMatchObject({ NODE_ENV: 'development', DB_POOL_MAX: 1 });
    expect(parseMigrationEnv({})).toMatchObject({ NODE_ENV: 'development', DB_POOL_MAX: 1 });
    expect(parseWebEnv({})).toEqual({ NODE_ENV: 'development', NEXT_PUBLIC_API_URL: 'http://localhost:3001' });
  });

  it('keeps optional fields undefined when absent', () => {
    const env = parseApiEnv({});
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.DB_SSL).toBeUndefined();
    expect(env.BETTER_AUTH_SECRET).toBeUndefined();
  });

  it('coerces numeric strings and rejects non-integers/non-positive', () => {
    expect(parseApiEnv({ API_PORT: '8080' }).API_PORT).toBe(8080);
    expect(parseApiEnv({ API_PORT: '1e3' }).API_PORT).toBe(1000);
    expect(parseApiEnv({ API_PORT: '0x10' }).API_PORT).toBe(16);
    for (const bad of ['none', '80.5', '0', '-1', 'Infinity']) {
      expect(issuePaths(() => parseApiEnv({ API_PORT: bad }))).toEqual(['API_PORT']);
    }
  });

  it('rejects integers beyond Number.MAX_SAFE_INTEGER (zod 4 tightening)', () => {
    expect(parseApiEnv({ API_PORT: '9007199254740991' }).API_PORT).toBe(9007199254740991);
    expect(issuePaths(() => parseApiEnv({ API_PORT: '9007199254740992' }))).toEqual(['API_PORT']);
    expect(issuePaths(() => parseDatabaseEnv({ DB_POOL_MAX: '9007199254740993' }))).toEqual(['DB_POOL_MAX']);
    expect(issuePaths(() => parseMigrationEnv({ DB_POOL_MAX: '9007199254740993' }))).toEqual(['DB_POOL_MAX']);
    expect(issuePaths(() => parseWorkerEnv({ DB_POOL_MAX: '9007199254740993' }))).toEqual(['DB_POOL_MAX']);
  });

  it('rejects invalid and empty URLs; keeps field path', () => {
    expect(issuePaths(() => parseApiEnv({ DATABASE_URL: 'not a url' }))).toEqual(['DATABASE_URL']);
    expect(issuePaths(() => parseApiEnv({ DATABASE_URL: '' }))).toEqual(['DATABASE_URL']);
    expect(issuePaths(() => parseWorkerEnv({ REDIS_URL: 'redis//x' }))).toEqual(['REDIS_URL']);
    expect(issuePaths(() => parseWebEnv({ NEXT_PUBLIC_API_URL: 'api.example.test' }))).toEqual(['NEXT_PUBLIC_API_URL']);
    expect(parseWorkerEnv({ REDIS_URL: 'rediss://h.test:6380' }).REDIS_URL).toBe('rediss://h.test:6380');
  });

  it('rejects out-of-enum values and non-string scalars', () => {
    expect(issuePaths(() => parseApiEnv({ NODE_ENV: 'staging' as unknown as 'test' }))).toEqual(['NODE_ENV']);
    expect(issuePaths(() => parseApiEnv({ LOG_LEVEL: 'verbose' }))).toEqual(['LOG_LEVEL']);
    expect(issuePaths(() => parseApiEnv({ DB_SSL: 'yes' as unknown as 'true' }))).toEqual(['DB_SSL']);
    expect(issuePaths(() => parseWorkerEnv({ REDIS_TLS: 'TRUE' as unknown as 'true' }))).toEqual(['REDIS_TLS']);
    expect(issuePaths(() => parseApiEnv({ DB_SSL: true as unknown as 'true' }))).toEqual(['DB_SSL']);
  });

  it('trims surrounding whitespace on URL values (zod 4 behavior)', () => {
    expect(parseApiEnv({ DATABASE_URL: ' http://a.test ' }).DATABASE_URL).toBe('http://a.test');
  });

  it('strips unknown keys', () => {
    expect(parseApiEnv({ FOO: 'bar', API_PORT: '1' })).not.toHaveProperty('FOO');
  });

  it('exposes schemas with inferred input/output keys', () => {
    for (const s of [apiEnvSchema, workerEnvSchema, databaseEnvSchema, migrationEnvSchema, webEnvSchema]) {
      expect(typeof s.parse).toBe('function');
      expect(s.shape).toHaveProperty('NODE_ENV');
    }
  });
});
