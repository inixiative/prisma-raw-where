import type {
  SqlDriverAdapter,
  SqlDriverAdapterFactory,
  SqlQuery,
  SqlQueryable,
  Transaction,
} from '@prisma/driver-adapter-utils';
import { RawWhereError } from './errors';
import { spliceQuery } from './splice';
import type { RawWhereProvider } from './types';

const SUPPORTED_PROVIDERS: ReadonlySet<string> = new Set<RawWhereProvider>([
  'postgres',
  'mysql',
  'sqlite',
]);

const isSupportedProvider = (provider: unknown): provider is RawWhereProvider =>
  typeof provider === 'string' && SUPPORTED_PROVIDERS.has(provider);

const WRAPPED_ADAPTERS_KEY = Symbol.for('inixiative.prisma-raw-where.wrappedAdapters@2');

const wrappedAdapters = (): WeakMap<object, RawWhereProvider> => {
  const root = globalThis as Record<symbol, WeakMap<object, RawWhereProvider> | undefined>;
  root[WRAPPED_ADAPTERS_KEY] ??= new WeakMap<object, RawWhereProvider>();
  return root[WRAPPED_ADAPTERS_KEY];
};

const bindProperty = <Target extends object>(target: Target, prop: PropertyKey): unknown => {
  const value = Reflect.get(target, prop, target);
  return typeof value === 'function' ? value.bind(target) : value;
};

/**
 * Whether `client` (a base `PrismaClient`, an `$extends(...)` client, or an interactive
 * `$transaction` client) is backed by a `createRawWhereAdapter(...)` driver adapter.
 * Pass `provider` (e.g. `'postgres'`) to additionally assert that the client's adapter
 * matches the provider a compiled rawWhere fragment targets.
 */
export const isRawWhereClient = (client: unknown, provider?: RawWhereProvider): boolean => {
  if (typeof client !== 'object' || client === null) return false;
  const candidate = client as {
    _engineConfig?: { adapter?: unknown };
    _originalClient?: { _engineConfig?: { adapter?: unknown } };
  };
  const adapter =
    candidate._engineConfig?.adapter ?? candidate._originalClient?._engineConfig?.adapter;
  if (typeof adapter !== 'object' || adapter === null) return false;
  const actual = wrappedAdapters().get(adapter);
  if (actual === undefined) return false;
  return provider === undefined || actual === provider;
};

const wrapQueryable = <Target extends SqlQueryable>(
  queryable: Target,
  provider: RawWhereProvider,
): Target =>
  new Proxy(queryable, {
    get(target, prop) {
      if (prop === 'queryRaw') {
        return async (query: SqlQuery) => target.queryRaw(spliceQuery(query, provider));
      }
      if (prop === 'executeRaw') {
        return async (query: SqlQuery) => target.executeRaw(spliceQuery(query, provider));
      }
      if (prop === 'startTransaction') {
        const startTransaction = Reflect.get(target, prop, target);
        if (typeof startTransaction === 'function') {
          return async (...args: Parameters<SqlDriverAdapter['startTransaction']>) =>
            wrapQueryable((await startTransaction.apply(target, args)) as Transaction, provider);
        }
      }
      return bindProperty(target, prop);
    },
  });

/**
 * Wrap a PostgreSQL, MySQL, or SQLite Prisma 7 `SqlDriverAdapterFactory`
 * (such as `PrismaPg`, `PrismaMariaDb`, `PrismaLibSql`, or `PrismaBetterSqlite3`)
 * so every `queryRaw`, `executeRaw`, `connectToShadowDb`, and interactive
 * `Transaction` splices registered `rawWhere()` predicates and refuses unspliced sentinels.
 */
export const createRawWhereAdapter = <Factory extends SqlDriverAdapterFactory>(
  factory: Factory,
): Factory => {
  if (!isSupportedProvider(factory.provider)) {
    throw new RawWhereError(
      'invalid_options',
      `createRawWhereAdapter supports postgres, mysql, and sqlite adapters (received provider '${String(factory.provider)}')`,
    );
  }
  const provider = factory.provider;

  const wrapped = new Proxy(factory, {
    get(target, prop) {
      if (prop === 'connect') {
        return async () => wrapQueryable(await target.connect(), provider);
      }
      if (prop === 'connectToShadowDb') {
        const connectToShadowDb = Reflect.get(target, prop, target);
        if (typeof connectToShadowDb === 'function') {
          return async () => wrapQueryable(await connectToShadowDb.call(target), provider);
        }
      }
      return bindProperty(target, prop);
    },
  });

  wrappedAdapters().set(wrapped, provider);
  return wrapped;
};
