import { createHash, randomUUID } from 'node:crypto';
import { RawWhereError } from './errors';
import type { NormalizedParam, RawWhereIdentifier, RawWhereSpec } from './types';

/**
 * Unique marker interpolated into `Prisma.sql` wherever the current model's SQL
 * table qualifier/alias belongs (e.g. `Prisma.sql\`${self}."startsAt" < ${self}."endsAt"\``).
 * Uses `Symbol.for` so dual ESM/CJS copies share one identity.
 */
export const self: unique symbol = Symbol.for('inixiative.prisma-raw-where.self') as never;

const IDENTIFIER_BRAND = Symbol.for('inixiative.prisma-raw-where.identifier');

type BrandedIdentifier = RawWhereIdentifier & {
  readonly [IDENTIFIER_BRAND]: true;
};

/**
 * Create a deferred SQL identifier token quoted for the executing adapter's provider
 * at splice time (`"name"` on Postgres/SQLite, `` `name` `` on MySQL).
 * Compose with `self` (`Prisma.sql\`${self}.${identifier('spent')} > ${self}.${identifier('budget')}\``)
 * or use standalone for tables/columns in correlated subqueries.
 */
export const identifier = (name: string): RawWhereIdentifier => {
  if (typeof name !== 'string' || !name.trim() || name.includes('\0')) {
    throw new RawWhereError(
      'invalid_value',
      'identifier(name): name must be a non-empty string without NUL bytes',
    );
  }
  const token: BrandedIdentifier = {
    [IDENTIFIER_BRAND]: true,
    kind: 'rawWhereIdentifier',
    name,
  };
  return Object.freeze(token);
};

export const isRawWhereIdentifier = (value: unknown): value is RawWhereIdentifier =>
  typeof value === 'object' &&
  value !== null &&
  (value as Partial<BrandedIdentifier>)[IDENTIFIER_BRAND] === true &&
  typeof (value as Partial<BrandedIdentifier>).name === 'string';

export const SENTINEL_PREFIX = '__prw_sentinel_';

export const isSentinelString = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith(SENTINEL_PREFIX);

const REGISTRY_KEY = Symbol.for('inixiative.prisma-raw-where.registry@2');
// why: pin recent leaves by count AND minimum wall-clock TTL so burst concurrency (>2048 leaves
// while earlier queries wait in a driver pool) never evicts an in-flight sentinel before splicing.
const PIN_RING_SIZE = 2048;
const IN_FLIGHT_RETENTION_MS = 60_000;

type PinnedEntry = {
  readonly anchor: object;
  readonly expiresAt: number;
};

type GlobalRegistryState = {
  readonly specs: Map<string, RawWhereSpec>;
  readonly gc: FinalizationRegistry<string>;
  readonly pinRing: Array<object | undefined>;
  readonly timedPins: Map<string, PinnedEntry>;
  pinCursor: number;
};

type GlobalWithRegistry = typeof globalThis & {
  [REGISTRY_KEY]?: GlobalRegistryState;
};

const registryState = (): GlobalRegistryState => {
  const globalRecord = globalThis as GlobalWithRegistry;
  if (!globalRecord[REGISTRY_KEY]) {
    const specs = new Map<string, RawWhereSpec>();
    const gc = new FinalizationRegistry<string>((sentinel) => {
      specs.delete(sentinel);
    });
    globalRecord[REGISTRY_KEY] = {
      specs,
      gc,
      pinRing: new Array<object | undefined>(PIN_RING_SIZE),
      timedPins: new Map<string, PinnedEntry>(),
      pinCursor: 0,
    };
  }
  return globalRecord[REGISTRY_KEY];
};

const pruneExpiredTimedPins = (state: GlobalRegistryState, now: number): void => {
  for (const [sentinel, entry] of state.timedPins) {
    if (entry.expiresAt > now) break;
    state.timedPins.delete(sentinel);
  }
};

export const registerRawWhereLeaf = (spec: RawWhereSpec, anchorObject: object): string => {
  const state = registryState();
  const now = Date.now();
  pruneExpiredTimedPins(state, now);

  const sentinel = `${SENTINEL_PREFIX}${randomUUID()}`;
  state.specs.set(sentinel, spec);
  state.gc.register(anchorObject, sentinel);
  state.pinRing[state.pinCursor] = anchorObject;
  state.pinCursor = (state.pinCursor + 1) % PIN_RING_SIZE;
  state.timedPins.set(sentinel, { anchor: anchorObject, expiresAt: now + IN_FLIGHT_RETENTION_MS });
  return sentinel;
};

export const rawWhereSpecForSentinel = (sentinel: string): RawWhereSpec | undefined =>
  registryState().specs.get(sentinel);

const specForLeafValue = (value: unknown): RawWhereSpec | undefined => {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 1) return undefined;
  const key = keys[0];
  if (!key) return undefined;

  if (key === 'equals' && typeof record.equals === 'string') {
    return registryState().specs.get(record.equals);
  }

  const inner = record[key];
  if (typeof inner !== 'object' || inner === null) return undefined;
  const innerRecord = inner as Record<string, unknown>;
  if (Object.keys(innerRecord).length !== 1 || typeof innerRecord.equals !== 'string') {
    return undefined;
  }
  const spec = registryState().specs.get(innerRecord.equals);
  return spec !== undefined && spec.anchorField === key ? spec : undefined;
};

/** Whether `value` is a registered `rawWhere` leaf (matching its anchorField) or its inner `{ equals }` filter. */
export const isRawWhereLeaf = (value: unknown): boolean => specForLeafValue(value) !== undefined;

const FINGERPRINT_CACHE = new WeakMap<RawWhereSpec, string>();

const canonicalValue = (value: unknown): unknown => {
  if (value instanceof Uint8Array) {
    return {
      bytes: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64'),
    };
  }
  if (Array.isArray(value)) return value.map(canonicalValue);
  return value;
};

const canonicalParam = (param: NormalizedParam): unknown => {
  if (param.kind === 'self') return ['self'];
  if (param.kind === 'identifier') return ['identifier', param.name];
  return ['value', param.argType.arity, param.argType.scalarType, canonicalValue(param.value)];
};

/**
 * Deterministic SHA-256 semantic fingerprint of a registered `rawWhere` leaf (or its inner
 * `{ equals }` filter), hashing its SQL strings, typed parameter values, and anchor options while
 * ignoring its random wire sentinel and diagnostic `name`. Returns `undefined` for non-leaves.
 * Use in cursor/cache hashing replacers so identical queries produce identical hashes without
 * sacrificing unforgeable random wire sentinels.
 */
export const rawWhereFingerprint = (value: unknown): string | undefined => {
  const spec = specForLeafValue(value);
  if (!spec) return undefined;
  const cached = FINGERPRINT_CACHE.get(spec);
  if (cached !== undefined) return cached;
  const payload = JSON.stringify([
    1,
    spec.anchorField,
    spec.anchorColumn,
    spec.strings,
    spec.params.map(canonicalParam),
  ]);
  const digest = createHash('sha256').update(payload).digest('hex');
  FINGERPRINT_CACHE.set(spec, digest);
  return digest;
};
