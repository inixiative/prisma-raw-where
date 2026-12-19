import type {
  SqlDriverAdapter,
  SqlDriverAdapterFactory,
  SqlQuery,
  Transaction,
} from '@prisma/driver-adapter-utils';
import { RawWhereError } from './errors';
import { spliceQuery } from './splice';

const ADAPTER_REGISTERED = Symbol.for('inixiative.prisma-raw-where.adapterRegistered');

/** Whether `createRawWhereAdapter` has wrapped a Prisma adapter in this process. */
export const hasRawWhereAdapter = (): boolean =>
  Boolean((globalThis as Record<symbol, unknown>)[ADAPTER_REGISTERED]);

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

  (globalThis as Record<symbol, unknown>)[ADAPTER_REGISTERED] = true;

  return new Proxy(factory, {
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
};
