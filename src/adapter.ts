import type {
  SqlDriverAdapter,
  SqlDriverAdapterFactory,
  SqlQuery,
  Transaction,
} from '@prisma/driver-adapter-utils';
import { RawWhereError } from './errors';
import { spliceQuery } from './splice';

const WRAPPED_ADAPTERS_KEY = Symbol.for('inixiative.prisma-raw-where.wrappedAdapters@1');

const wrappedAdapters = (): WeakSet<object> => {
  const root = globalThis as Record<symbol, WeakSet<object> | undefined>;
  root[WRAPPED_ADAPTERS_KEY] ??= new WeakSet<object>();
  return root[WRAPPED_ADAPTERS_KEY];
};

/**
 * Whether `client` (a base `PrismaClient`, an `$extends(...)` client, or an interactive
 * `$transaction` client) is backed by a `createRawWhereAdapter(...)` driver adapter.
 * Checking per-client prevents a second, unwrapped `PrismaClient` in the same process from
 * executing a rawWhere sentinel as a literal string (which fails open under `NOT`/`every`).
 */
export const isRawWhereClient = (client: unknown): boolean => {
  if (typeof client !== 'object' || client === null) return false;
  const candidate = client as {
    _engineConfig?: { adapter?: unknown };
    _originalClient?: { _engineConfig?: { adapter?: unknown } };
  };
  const adapter =
    candidate._engineConfig?.adapter ?? candidate._originalClient?._engineConfig?.adapter;
  return typeof adapter === 'object' && adapter !== null && wrappedAdapters().has(adapter);
};

const wrapTransaction = (transaction: Transaction): Transaction =>
  new Proxy(transaction, {
    get(target, prop) {
      if (prop === 'queryRaw') {
        return async (query: SqlQuery) => target.queryRaw(spliceQuery(query));
      }
      if (prop === 'executeRaw') {
        return async (query: SqlQuery) => target.executeRaw(spliceQuery(query));
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

const wrapAdapter = (adapter: SqlDriverAdapter): SqlDriverAdapter =>
  new Proxy(adapter, {
    get(target, prop) {
      if (prop === 'queryRaw') {
        return async (query: SqlQuery) => target.queryRaw(spliceQuery(query));
      }
      if (prop === 'executeRaw') {
        return async (query: SqlQuery) => target.executeRaw(spliceQuery(query));
      }
      if (prop === 'startTransaction') {
        return async (...args: Parameters<SqlDriverAdapter['startTransaction']>) =>
          wrapTransaction(await target.startTransaction(...args));
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

/**
 * Wrap a PostgreSQL Prisma 7 `SqlDriverAdapterFactory` (such as `new PrismaPg(...)`)
 * so every `queryRaw`, `executeRaw`, `connectToShadowDb`, and interactive
 * `Transaction` splices registered `rawWhere()` predicates and refuses unspliced sentinels.
 */
export const createRawWhereAdapter = <Factory extends SqlDriverAdapterFactory>(
  factory: Factory,
): Factory => {
  if (factory.provider !== 'postgres') {
    throw new RawWhereError(
      'invalid_options',
      `createRawWhereAdapter supports PostgreSQL adapters only (received provider '${String(factory.provider)}')`,
    );
  }

  const wrapped = new Proxy(factory, {
    get(target, prop) {
      if (prop === 'connect') {
        return async () => wrapAdapter(await target.connect());
      }
      if (prop === 'connectToShadowDb') {
        const fn = Reflect.get(target, prop, target);
        if (typeof fn === 'function') {
          return async () => wrapAdapter(await fn.call(target));
        }
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  wrappedAdapters().add(wrapped);
  return wrapped;
};
