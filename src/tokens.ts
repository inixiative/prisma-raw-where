import { RawWhereError, type RawWhereErrorCode } from './errors';
import type { RawWhereColumn, RawWhereIdentifier } from './types';

export const CAPABILITY_PREFIX = '__prw_cap_';
const CAPABILITY_PATTERN =
  /^__prw_cap_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isCapabilityString = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 46 && CAPABILITY_PATTERN.test(value);

export const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/** Safe own-property assignment that never triggers `__proto__` prototype mutation. */
export const setOwnProperty = (
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void => {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
};

/** Lazily initialize a process-wide WeakMap keyed by a `Symbol.for` registry key (dual ESM/CJS safe). */
export const globalWeakMap = <Value>(key: symbol): WeakMap<object, Value> => {
  const root = globalThis as Record<symbol, WeakMap<object, Value> | undefined>;
  root[key] ??= new WeakMap<object, Value>();
  return root[key];
};

export function assertNonEmptySqlName(
  value: unknown,
  code: RawWhereErrorCode,
  subject: string,
): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw new RawWhereError(code, `${subject} must be a non-empty string without NUL bytes`);
  }
}

/** Marker interpolated into `Prisma.sql` wherever the current model's SQL table qualifier/alias belongs. */
export const self: unique symbol = Symbol.for('inixiative.prisma-raw-where.self') as never;

const IDENTIFIER_BRAND = Symbol.for('inixiative.prisma-raw-where.identifier');
const COLUMN_BRAND = Symbol.for('inixiative.prisma-raw-where.column');

type BrandedIdentifier = RawWhereIdentifier & { readonly [IDENTIFIER_BRAND]: true };
type BrandedColumn = RawWhereColumn & { readonly [COLUMN_BRAND]: true };

/** Create a deferred SQL identifier quoted for the active provider at rewrite time (`"x"` / `` `x` ``). */
export const identifier = (name: string): RawWhereIdentifier => {
  assertNonEmptySqlName(name, 'invalid_value', 'identifier(name): name');
  const token: BrandedIdentifier = { [IDENTIFIER_BRAND]: true, kind: 'rawWhereIdentifier', name };
  return Object.freeze(token);
};

/** Shorthand for `${self}.${identifier(name)}` — references a column on the current model's SQL table qualifier. */
export const column = (name: string): RawWhereColumn => {
  assertNonEmptySqlName(name, 'invalid_value', 'column(name): name');
  const token: BrandedColumn = { [COLUMN_BRAND]: true, kind: 'rawWhereColumn', name };
  return Object.freeze(token);
};

export const isRawWhereIdentifier = (value: unknown): value is RawWhereIdentifier =>
  typeof value === 'object' &&
  value !== null &&
  (value as Partial<BrandedIdentifier>)[IDENTIFIER_BRAND] === true &&
  typeof (value as Partial<BrandedIdentifier>).name === 'string';

export const isRawWhereColumn = (value: unknown): value is RawWhereColumn =>
  typeof value === 'object' &&
  value !== null &&
  (value as Partial<BrandedColumn>)[COLUMN_BRAND] === true &&
  typeof (value as Partial<BrandedColumn>).name === 'string';

export const isSqlToken = (value: unknown): boolean =>
  value === self || isRawWhereIdentifier(value) || isRawWhereColumn(value);
