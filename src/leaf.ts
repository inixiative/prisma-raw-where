import { createHash } from 'node:crypto';
import { realmSingleton } from '@inixiative/globals';
import { RawWhereError, rawWhereLabelPrefix } from './errors';
import { normalizeFragment, validateAnchorOptions } from './normalize';
import { isPlainObject, setOwnProperty } from './tokens';
import type {
  NormalizedParam,
  RawWhereLeaf,
  RawWhereOptions,
  RawWherePredicate,
  RawWhereSpec,
  SqlLike,
} from './types';

// why: WeakMap keyed by each leaf's unique toJSON function survives Prisma's argument cloning
// (which clones plain objects while preserving function identity), auto-GCs with the leaf,
// and is one per realm so ESM and CJS copies recognize leaves without holding any client authority.
const leafRegistry = () =>
  realmSingleton(
    '@inixiative/prisma-raw-where/leaves@1',
    () => new WeakMap<object, RawWhereSpec>(),
  );

/** Look up the immutable spec for a leaf filter object (`{ toJSON }`). */
export const leafFilterSpec = (value: unknown): RawWhereSpec | undefined => {
  if (!isPlainObject(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== 'toJSON' || typeof value.toJSON !== 'function') {
    return undefined;
  }
  return leafRegistry().get(value.toJSON);
};

const specForLeafOrFilter = (value: unknown): RawWhereSpec | undefined => {
  const direct = leafFilterSpec(value);
  if (direct) return direct;
  if (!isPlainObject(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== 1) return undefined;
  const key = keys[0];
  if (!key) return undefined;
  const spec = leafFilterSpec(value[key]);
  return spec !== undefined && spec.anchorField === key ? spec : undefined;
};

/**
 * Wrap a parameterized `Prisma.sql` predicate as a reusable Prisma `where` leaf.
 * Interpolate `column('field')` (or `${self}.${identifier('field')}`) for current-model columns.
 * Compose multiple leaves via `AND: [...]` (never object-spread two leaves sharing an anchorField).
 * Fails closed if passed to an unwrapped `PrismaClient` or serialized directly with `JSON.stringify`.
 */
export function rawWhere(
  fragment: SqlLike,
  options?: Omit<RawWhereOptions<'id'>, 'anchorField'> & { readonly anchorField?: 'id' },
): RawWhereLeaf<'id'>;
export function rawWhere<const AnchorField extends string>(
  fragment: SqlLike,
  options: RawWhereOptions<AnchorField> & { readonly anchorField: AnchorField },
): RawWhereLeaf<AnchorField>;
export function rawWhere<AnchorField extends string = 'id'>(
  fragment: SqlLike,
  options?: RawWhereOptions<AnchorField>,
): RawWhereLeaf<AnchorField>;
export function rawWhere(
  fragment: SqlLike,
  options?: RawWhereOptions<string>,
): RawWhereLeaf<string> {
  const spec = normalizeFragment(fragment, options);
  const label = rawWhereLabelPrefix(spec.name);
  const failOnSerialize = (): never => {
    throw new RawWhereError(
      'unwrapped_client',
      `${label}rawWhere leaf cannot be serialized directly; execute via a withRawWhere() PrismaClient, or call fingerprintRawWhereLeaves() before logging/hashing`,
    );
  };
  leafRegistry().set(failOnSerialize, spec);
  const filter: Record<string, unknown> = { toJSON: failOnSerialize };
  // why: non-enumerable throwing getters ensure accidentally reading Prisma StringFilter
  // properties from a leaf throws instead of silently returning `undefined` (omitted by Prisma).
  for (const prop of [
    'equals',
    'in',
    'notIn',
    'not',
    'lt',
    'lte',
    'gt',
    'gte',
    'contains',
    'startsWith',
    'endsWith',
    'mode',
  ] as const) {
    Object.defineProperty(filter, prop, {
      enumerable: false,
      configurable: false,
      get() {
        throw new RawWhereError(
          'unwrapped_client',
          `${label}do not read .${prop} from a rawWhere leaf; pass the leaf directly in where`,
        );
      },
    });
  }
  Object.freeze(filter);
  const leaf: Record<string, unknown> = {};
  setOwnProperty(leaf, spec.anchorField, filter);
  return Object.freeze(leaf) as unknown as RawWhereLeaf<string>;
}

/** Declare a reusable, named SQL predicate builder backed by `rawWhere()`. */
export function defineRawWherePredicate<Params = void>(
  name: string,
  build: (params: Params) => SqlLike,
  options?: Omit<RawWhereOptions<'id'>, 'name' | 'anchorField'> & { readonly anchorField?: 'id' },
): RawWherePredicate<Params, 'id'>;
export function defineRawWherePredicate<Params = void, const AnchorField extends string = 'id'>(
  name: string,
  build: (params: Params) => SqlLike,
  options: Omit<RawWhereOptions<AnchorField>, 'name'> & { readonly anchorField: AnchorField },
): RawWherePredicate<Params, AnchorField>;
export function defineRawWherePredicate<Params = void, AnchorField extends string = 'id'>(
  name: string,
  build: (params: Params) => SqlLike,
  options?: Omit<RawWhereOptions<AnchorField>, 'name'>,
): RawWherePredicate<Params, AnchorField>;
export function defineRawWherePredicate<Params = void>(
  name: string,
  build: (params: Params) => SqlLike,
  options?: Omit<RawWhereOptions<string>, 'name'>,
): RawWherePredicate<Params, string> {
  if (typeof name !== 'string' || !name.trim()) {
    throw new RawWhereError('invalid_options', 'defineRawWherePredicate: name must be non-empty');
  }
  const { anchorField, anchorColumn } = validateAnchorOptions(options, name);
  const frozenOptions: RawWhereOptions<string> = Object.freeze({
    name,
    anchorField,
    anchorColumn,
  });
  return (params: Params) => rawWhere(build(params), frozenOptions);
}

/** Whether `value` is a `rawWhere` leaf (matching its anchorField) or its leaf filter object. */
export const isRawWhereLeaf = (value: unknown): boolean => specForLeafOrFilter(value) !== undefined;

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
  if (param.kind === 'column') return ['column', param.name];
  return ['value', param.argType.arity, param.argType.scalarType, canonicalValue(param.value)];
};

const fingerprintSpec = (spec: RawWhereSpec): string => {
  const cached = FINGERPRINT_CACHE.get(spec);
  if (cached !== undefined) return cached;
  const payload = JSON.stringify([
    2,
    spec.anchorField,
    spec.anchorColumn,
    spec.strings,
    spec.params.map(canonicalParam),
  ]);
  const digest = createHash('sha256').update(payload).digest('hex');
  FINGERPRINT_CACHE.set(spec, digest);
  return digest;
};

/** Deterministic SHA-256 semantic fingerprint of a `rawWhere` leaf or leaf filter, or `undefined` for non-leaves. */
export const rawWhereFingerprint = (value: unknown): string | undefined => {
  const spec = specForLeafOrFilter(value);
  return spec ? fingerprintSpec(spec) : undefined;
};

const FINGERPRINT_KEY = '__rawWhere';
const ESCAPED_FINGERPRINT_PREFIX = '__rawWhere_esc_';

/**
 * Recursively replace every `rawWhere` leaf filter in an arbitrary `where` tree with a
 * deterministic `{ __rawWhere: '<sha256>' }` marker (escaping colliding keys and preserving
 * `__proto__` as an own key) for stable cursor/cache hashing without exposing wire capabilities.
 */
export const fingerprintRawWhereLeaves = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(fingerprintRawWhereLeaves);
  if (!isPlainObject(value)) return value;
  const spec = leafFilterSpec(value);
  if (spec) return { [FINGERPRINT_KEY]: fingerprintSpec(spec) };
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const safeKey =
      key === FINGERPRINT_KEY || key.startsWith(ESCAPED_FINGERPRINT_PREFIX)
        ? `${ESCAPED_FINGERPRINT_PREFIX}${key}`
        : key;
    setOwnProperty(out, safeKey, fingerprintRawWhereLeaves(entry));
  }
  return out;
};
