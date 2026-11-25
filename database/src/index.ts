import { drizzle } from 'drizzle-orm/postgres-js';
import postgres, { type ReservedSql } from 'postgres';
import { normalizePostgresTls, type NodeEnv } from '@floz/config';
import * as schema from './schema.js';

export type DatabaseClient = ReturnType<typeof drizzle<typeof schema>>;

export type CreateDatabaseOptions = {
  owner?: 'api';
  max?: number;
  connect_timeout?: number;
  idle_timeout?: number;
  ssl?: boolean | 'require' | 'allow' | 'prefer' | 'verify-full' | Record<string, unknown>;
  nodeEnv?: string;
  dbSsl?: string;
  onSessionClose?: () => void;
};

export function createDatabase(url: string, options?: CreateDatabaseOptions) {
  const nodeEnv = (options?.nodeEnv ?? process.env.NODE_ENV ?? 'development') as NodeEnv;
  const { ssl } = normalizePostgresTls(url, options?.dbSsl ?? process.env.DB_SSL, nodeEnv);

  if (nodeEnv === 'production') {
    const max = options?.max ?? 1;
    if (max > (options?.owner === 'api' ? 2 : 1)) {
      throw new Error(`Database connection pool max cannot exceed approved budget of ${options?.owner === 'api' ? 2 : 1} in production`);
    }
    if (typeof options?.ssl === 'object' && options.ssl !== null && (options.ssl as Record<string, unknown>).rejectUnauthorized === false) {
      throw new Error('rejectUnauthorized: false is prohibited in production');
    }
  }

  let effectiveSsl: unknown;
  if (typeof options?.ssl === 'object' && options.ssl !== null) {
    effectiveSsl = nodeEnv === 'production' ? { rejectUnauthorized: true, ...options.ssl } : options.ssl;
  } else if (nodeEnv === 'production' && ssl !== false) {
    // In postgres.js, 'require' sets rejectUnauthorized: false.
    // In production, we upgrade to explicit certificate/hostname-verified TLS.
    effectiveSsl = { rejectUnauthorized: true };
  } else {
    effectiveSsl = ssl !== false ? (ssl as 'require' | 'allow' | 'prefer' | 'verify-full') : undefined;
  }

  const client = postgres(url, {
    max: options?.max ?? 1,
    connect_timeout: options?.connect_timeout ?? 5,
    idle_timeout: options?.onSessionClose ? 0 : options?.idle_timeout ?? 20,
    ...(options?.onSessionClose && { max_lifetime: null, onclose: options.onSessionClose }),
    connection: {
      statement_timeout: 10000,
      lock_timeout: 3000
    },
    ssl: effectiveSsl as boolean | 'require' | 'allow' | 'prefer' | 'verify-full' | object | undefined
  });
  const db = drizzle(client, { schema });
  const bindSession = (session: ReservedSql): Pick<DatabaseClient, 'select' | 'execute'> =>
    drizzle(Object.assign(session, { options: client.options }), { schema });
  return { db, sql: client, bindSession };
}

export * from './schema.js';
export * from './outbox.js';
export * from './task-core.js';
export * from './task-authorization.js';
export * from './notification-core.js';
export * from './reporting-core.js';
export * from './my-work.js';
export * from './kpis.js';
export * from './dashboard.js';
export * from './workflow-core.js';
