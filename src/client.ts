import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { realmSingleton } from '@inixiative/globals';
import type {
  SqlDriverAdapter,
  SqlDriverAdapterFactory,
  SqlQuery,
  SqlQueryable,
  Transaction,
} from '@prisma/driver-adapter-utils';
import { dialectForProviderOrThrow, type SqlDialect } from './dialects';
import { RawWhereError, rawWhereLabelPrefix } from './errors';
import { leafFilterSpec } from './leaf';
import { rewriteQuery } from './rewrite';
import { CAPABILITY_PREFIX, isCapabilityString, isPlainObject, setOwnProperty } from './tokens';
import type { RawWhereClient, RawWhereProvider, RawWhereSpec } from './types';

// why: client extension attaches an unforgeable function token under CLIENT_BRAND_KEY that
// Prisma propagates through further `$extends(...)` and interactive `$transaction` clients,
// returning `false` for a bare client captured inside `createClient`.
const CLIENT_BRAND_KEY = '__inixiativeRawWhereClient';
const clientBrands = () =>
  realmSingleton(
    '@inixiative/prisma-raw-where/clientBrands@1',
    () => new WeakMap<object, RawWhereProvider>(),
  );

// Module-private map powering the internal test seam `activeCapabilityCount(client)`.
const CLIENT_ACTIVE_MAPS = new WeakMap<object, ReadonlyMap<string, RawWhereSpec>>();

type BatchCapabilityContext = {
  readonly capabilities: Set<string>;
  closed: boolean;
};

type LowerScope = 'operation' | 'selection' | 'predicate' | 'forbidden';

const nextLowerScope = (scope: LowerScope, key: string): LowerScope => {
  if (scope === 'predicate' || scope === 'forbidden') return scope;
  if (scope === 'selection') return 'operation';
  if (
    key === 'where' ||
    key === 'having' ||
    key === 'data' ||
    key === 'create' ||
    key === 'update'
  ) {
    return 'predicate';
  }
  if (key === 'select' || key === 'include') return 'selection';
  return 'forbidden';
};

const lowerArgs = (
  value: unknown,
  active: Map<string, RawWhereSpec>,
  minted: string[],
  batchContext: BatchCapabilityContext | undefined,
  scope: LowerScope,
  parentKey?: string,
): unknown => {
  if (typeof value === 'string') {
    if (isCapabilityString(value)) {
      throw new RawWhereError(
        'unspliced_capability',
        `Ordinary query argument matches the reserved rawWhere capability token format '${CAPABILITY_PREFIX}<uuid>'`,
      );
    }
    return value;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const lowered = lowerArgs(item, active, minted, batchContext, scope);
      if (lowered !== item) changed = true;
      return lowered;
    });
    return changed ? next : value;
  }
  if (!isPlainObject(value)) return value;

  const spec = leafFilterSpec(value);
  if (spec) {
    if (scope !== 'predicate') {
      throw new RawWhereError(
        'pattern_mismatch',
        `${rawWhereLabelPrefix(spec.name)}rawWhere leaf is not permitted in this Prisma operation clause (${scope})`,
      );
    }
    if (parentKey !== undefined && parentKey !== spec.anchorField) {
      throw new RawWhereError(
        'pattern_mismatch',
        `${rawWhereLabelPrefix(spec.name)}rawWhere leaf anchored on '${spec.anchorField}' was placed under field '${parentKey}'`,
      );
    }
    if (batchContext?.closed) {
      throw new RawWhereError(
        'unspliced_capability',
        `${rawWhereLabelPrefix(spec.name)}batch $transaction already settled before rawWhere leaf could be lowered`,
      );
    }
    const capability = `${CAPABILITY_PREFIX}${randomUUID()}`;
    active.set(capability, spec);
    minted.push(capability);
    batchContext?.capabilities.add(capability);
    return { equals: capability };
  }

  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const childScope = nextLowerScope(scope, key);
    const lowered = lowerArgs(entry, active, minted, batchContext, childScope, key);
    if (lowered !== entry) changed = true;
    setOwnProperty(out, key, lowered);
  }
  return changed ? out : value;
};

const bindProperty = <Target extends object>(target: Target, prop: PropertyKey): unknown => {
  const value = Reflect.get(target, prop, target);
  return typeof value === 'function' ? value.bind(target) : value;
};

const wrapQueryable = <Target extends SqlQueryable>(
  queryable: Target,
  active: ReadonlyMap<string, RawWhereSpec>,
  dialect: SqlDialect,
): Target =>
  new Proxy(queryable, {
    get(target, prop) {
      if (prop === 'queryRaw') {
        return async (params: SqlQuery) => target.queryRaw(rewriteQuery(params, active, dialect));
      }
      if (prop === 'executeRaw') {
        return async (params: SqlQuery) => target.executeRaw(rewriteQuery(params, active, dialect));
      }
      if (prop === 'startTransaction') {
        const startTransaction = (target as unknown as SqlDriverAdapter).startTransaction;
        if (typeof startTransaction === 'function') {
          return async (...args: Parameters<SqlDriverAdapter['startTransaction']>) => {
            const tx: Transaction = await startTransaction.apply(target, args);
            return wrapQueryable(tx, active, dialect);
          };
        }
      }
      return bindProperty(target, prop);
    },
  });

const wrapAdapterFactory = <Factory extends SqlDriverAdapterFactory>(
  factory: Factory,
  active: ReadonlyMap<string, RawWhereSpec>,
  dialect: SqlDialect,
): Factory =>
  new Proxy(factory, {
    get(target, prop) {
      if (prop === 'connect') {
        return async () => wrapQueryable(await target.connect(), active, dialect);
      }
      if (prop === 'connectToShadowDb') {
        const connectToShadowDb = (
          target as SqlDriverAdapterFactory & {
            connectToShadowDb?: () => Promise<SqlDriverAdapter>;
          }
        ).connectToShadowDb;
        if (typeof connectToShadowDb === 'function') {
          return async () => wrapQueryable(await connectToShadowDb.call(target), active, dialect);
        }
      }
      return bindProperty(target, prop);
    },
  });

type ExtendableClient = {
  $extends(extension: unknown): unknown;
};

const attachedAdapterOf = (client: unknown): unknown => {
  if (typeof client !== 'object' || client === null) return undefined;
  const candidate = client as {
    _engineConfig?: { adapter?: unknown };
    _originalClient?: { _engineConfig?: { adapter?: unknown } };
  };
  return candidate._engineConfig?.adapter ?? candidate._originalClient?._engineConfig?.adapter;
};

/**
 * Configure a Prisma 7 client with paired `rawWhere` support: wraps `factory`, verifies that
 * `createClient` attached the wrapped adapter, and attaches a query extension sharing one
 * client-private capability table with per-operation and batch-transaction revocation.
 * Leaves passed to any other (unwrapped) PrismaClient fail closed before SQL is sent.
 *
 * Apply any other extensions that inject `rawWhere` leaves inside `createClient` so they
 * execute before `withRawWhere` lowers leaves.
 */
export const withRawWhere = <
  Factory extends SqlDriverAdapterFactory,
  Client extends ExtendableClient,
>(
  factory: Factory,
  createClient: (adapter: Factory) => Client,
): RawWhereClient<Client> => {
  const dialect = dialectForProviderOrThrow(factory.provider);
  const active = new Map<string, RawWhereSpec>();
  const batchContextStorage = new AsyncLocalStorage<BatchCapabilityContext>();
  const wrappedFactory = wrapAdapterFactory(factory, active, dialect);
  const client = createClient(wrappedFactory);

  if (attachedAdapterOf(client) !== wrappedFactory) {
    throw new RawWhereError(
      'invalid_options',
      'withRawWhere: createClient must construct PrismaClient with the adapter argument passed to it',
    );
  }

  const brandToken = () => dialect.provider;
  clientBrands().set(brandToken, dialect.provider);
  CLIENT_ACTIVE_MAPS.set(brandToken, active);

  const originalTransaction = (client as { $transaction?: (...args: unknown[]) => unknown })
    .$transaction;

  const clientExtensions: Record<string, unknown> = {
    [CLIENT_BRAND_KEY]: brandToken,
  };

  if (typeof originalTransaction === 'function') {
    clientExtensions.$transaction = function wrappedTransaction(
      this: unknown,
      ...txArgs: unknown[]
    ) {
      if (!Array.isArray(txArgs[0])) {
        return originalTransaction.apply(this, txArgs);
      }
      const batchContext: BatchCapabilityContext = {
        capabilities: new Set<string>(),
        closed: false,
      };
      const cleanup = () => {
        batchContext.closed = true;
        for (const capability of batchContext.capabilities) {
          active.delete(capability);
        }
        batchContext.capabilities.clear();
      };
      try {
        const result = batchContextStorage.run(batchContext, () =>
          originalTransaction.apply(this, txArgs),
        );
        return Promise.resolve(result).finally(cleanup);
      } catch (error) {
        cleanup();
        throw error;
      }
    };
  }

  return client.$extends({
    name: 'inixiative-prisma-raw-where',
    client: clientExtensions,
    query: {
      $allOperations: async ({
        model,
        args,
        query,
      }: {
        model?: string;
        args: unknown;
        query: (nextArgs: unknown) => Promise<unknown>;
      }) => {
        const minted: string[] = [];
        const batchContext = batchContextStorage.getStore();
        try {
          const initialScope: LowerScope = model ? 'operation' : 'forbidden';
          const loweredArgs = lowerArgs(args, active, minted, batchContext, initialScope);
          return await query(loweredArgs);
        } finally {
          for (const capability of minted) {
            active.delete(capability);
            batchContext?.capabilities.delete(capability);
          }
        }
      },
    },
  }) as RawWhereClient<Client>;
};

const clientBrandToken = (client: unknown): object | undefined => {
  if (typeof client !== 'object' || client === null) return undefined;
  const token = (client as Record<string, unknown>)[CLIENT_BRAND_KEY];
  return typeof token === 'function' ? token : undefined;
};

/**
 * Whether `client` (wrapped `PrismaClient`, further `$extends(...)` client, or interactive
 * `$transaction` client) has `withRawWhere()` paired and active. Returns `false` for a bare
 * client captured inside `createClient`. Pass `provider` to additionally verify dialect match.
 */
export const isRawWhereClient = (client: unknown, provider?: RawWhereProvider): boolean => {
  const token = clientBrandToken(client);
  if (!token) return false;
  const actual = clientBrands().get(token);
  if (actual === undefined) return false;
  return provider === undefined || actual === provider;
};

/** Internal test seam (not exported from package index) to assert zero leaked capabilities. */
export const activeCapabilityCount = (client: unknown): number => {
  const token = clientBrandToken(client);
  if (!token) return 0;
  return CLIENT_ACTIVE_MAPS.get(token)?.size ?? 0;
};
