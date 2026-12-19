import { RawWhereError } from '../errors';
import type { RawWhereProvider } from '../types';
import { mysqlDialect } from './mysql';
import { postgresDialect } from './postgres';
import { sqliteDialect } from './sqlite';
import type { SqlDialect } from './types';

const DIALECTS: Record<RawWhereProvider, SqlDialect> = {
  postgres: postgresDialect,
  mysql: mysqlDialect,
  sqlite: sqliteDialect,
};

export const dialectForProviderOrThrow = (provider: unknown): SqlDialect => {
  if (typeof provider === 'string' && Object.hasOwn(DIALECTS, provider)) {
    return DIALECTS[provider as RawWhereProvider];
  }
  throw new RawWhereError(
    'unsupported_provider',
    `withRawWhere: unsupported adapter provider '${String(provider)}' (supported: postgres, mysql, sqlite)`,
  );
};

export type { SqlDialect, SqlToken } from './types';
