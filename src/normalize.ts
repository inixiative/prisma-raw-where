import type { ArgScalarType, ArgType } from '@prisma/driver-adapter-utils';
import { RawWhereError, rawWhereLabelPrefix } from './errors';
import { isRawWhereIdentifier, isSentinelString, SENTINEL_PREFIX, self } from './registry';
import type { NormalizedParam, RawWhereOptions, RawWhereSpec, SqlLike } from './types';

type DecimalLike = {
  readonly s: number;
  readonly e: number;
  readonly d: readonly number[] | null;
  readonly toFixed: (...args: unknown[]) => string;
  readonly toString: () => string;
  readonly isFinite?: () => boolean;
};

const isDecimalLike = (value: unknown): value is DecimalLike =>
  typeof value === 'object' &&
  value !== null &&
  's' in value &&
  'e' in value &&
  'd' in value &&
  typeof (value as DecimalLike).toFixed === 'function' &&
  (Array.isArray((value as DecimalLike).d) || (value as DecimalLike).d === null);

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const serializePlainObject = (
  value: Record<string, unknown>,
  path: string,
  name: string | undefined,
): string => {
  if (typeof value.toPostgres === 'function') {
    throw new RawWhereError(
      'invalid_value',
      `${rawWhereLabelPrefix(name)}parameter ${path} defines a toPostgres() hook, which is not permitted`,
    );
  }
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      throw new RawWhereError(
        'invalid_value',
        `${rawWhereLabelPrefix(name)}parameter ${path} is not JSON-serializable`,
      );
    }
    return serialized;
  } catch (error) {
    if (error instanceof RawWhereError) throw error;
    throw new RawWhereError(
      'invalid_value',
      `${rawWhereLabelPrefix(name)}parameter ${path} is not JSON-serializable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
};

const normalizeScalar = (
  value: unknown,
  path: string,
  name: string | undefined,
): { value: unknown; scalarType: ArgScalarType } => {
  if (value === undefined) {
    throw new RawWhereError(
      'invalid_value',
      `${rawWhereLabelPrefix(name)}parameter ${path} is undefined; pass null explicitly (with a SQL cast if needed) instead of undefined`,
    );
  }
  if (typeof value === 'symbol') {
    throw new RawWhereError(
      'invalid_value',
      `${rawWhereLabelPrefix(name)}parameter ${path} is an unsupported Symbol (${String(value)}); only the exported \`self\` symbol may be interpolated`,
    );
  }
  if (typeof value === 'function') {
    throw new RawWhereError(
      'invalid_value',
      `${rawWhereLabelPrefix(name)}parameter ${path} is a function, which cannot be bound as a SQL parameter`,
    );
  }
  if (value === null) return { value: null, scalarType: 'string' };
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new RawWhereError(
        'invalid_value',
        `${rawWhereLabelPrefix(name)}parameter ${path} is an Invalid Date`,
      );
    }
    // why: preserve Date identity as scalarType 'datetime' so splice time maps Postgres to 'string'
    // (preserving timestamptz under non-UTC TimeZone) while MySQL/SQLite keep 'datetime'.
    return { value: value.toISOString(), scalarType: 'datetime' };
  }
  if (isDecimalLike(value)) {
    const finite = typeof value.isFinite === 'function' ? value.isFinite() : Array.isArray(value.d);
    if (!finite) {
      throw new RawWhereError(
        'invalid_value',
        `${rawWhereLabelPrefix(name)}parameter ${path} is a non-finite Decimal (${value.toString()})`,
      );
    }
    return { value: value.toString(), scalarType: 'decimal' };
  }
  if (typeof value === 'bigint') {
    return { value: value.toString(), scalarType: 'bigint' };
  }
  if (ArrayBuffer.isView(value)) {
    // why: always copy bytes so caller mutations to the underlying ArrayBuffer cannot alter frozen specs.
    const copied = new Uint8Array(value.byteLength);
    copied.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    return { value: copied, scalarType: 'bytes' };
  }
  if (typeof value === 'string') {
    if (isSentinelString(value)) {
      throw new RawWhereError(
        'invalid_value',
        `${rawWhereLabelPrefix(name)}parameter ${path} starts with the reserved rawWhere sentinel prefix '${SENTINEL_PREFIX}'`,
      );
    }
    return { value, scalarType: 'string' };
  }
  if (typeof value === 'boolean') return { value, scalarType: 'boolean' };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new RawWhereError(
        'invalid_value',
        `${rawWhereLabelPrefix(name)}parameter ${path} is a non-finite number (${String(value)})`,
      );
    }
    return { value, scalarType: Number.isInteger(value) ? 'int' : 'float' };
  }
  if (isPlainObject(value)) {
    return { value: serializePlainObject(value, path, name), scalarType: 'json' };
  }
  throw new RawWhereError(
    'invalid_value',
    `${rawWhereLabelPrefix(name)}parameter ${path} has unsupported object type '${Object.prototype.toString.call(value)}'`,
  );
};

const normalizeParam = (
  value: unknown,
  index: number,
  name: string | undefined,
): NormalizedParam => {
  if (value === self) return { kind: 'self' };
  if (isRawWhereIdentifier(value)) return { kind: 'identifier', name: value.name };
  if (Array.isArray(value)) {
    let elementType: ArgScalarType | undefined;
    const items: unknown[] = new Array(value.length);
    // why: indexed loop visits sparse-array holes as undefined so they are rejected rather than skipped.
    for (let itemIndex = 0; itemIndex < value.length; itemIndex++) {
      const item = value[itemIndex];
      if (item === self) {
        throw new RawWhereError(
          'invalid_value',
          `${rawWhereLabelPrefix(name)}parameter [${index}][${itemIndex}] cannot contain the \`self\` symbol inside an array`,
        );
      }
      if (isRawWhereIdentifier(item)) {
        throw new RawWhereError(
          'invalid_value',
          `${rawWhereLabelPrefix(name)}parameter [${index}][${itemIndex}] cannot contain an identifier() token inside an array`,
        );
      }
      if (Array.isArray(item)) {
        throw new RawWhereError(
          'invalid_value',
          `${rawWhereLabelPrefix(name)}parameter [${index}][${itemIndex}] is a nested array; serialize JSON arrays with JSON.stringify(...) + ::jsonb`,
        );
      }
      const normalized = normalizeScalar(item, `[${index}][${itemIndex}]`, name);
      if (normalized.value !== null && elementType === undefined) {
        elementType = normalized.scalarType;
      }
      items[itemIndex] = normalized.value;
    }
    const argType: ArgType = { arity: 'list', scalarType: elementType ?? 'string' };
    return { kind: 'value', value: Object.freeze(items), argType };
  }
  const normalized = normalizeScalar(value, `[${index}]`, name);
  const argType: ArgType = { arity: 'scalar', scalarType: normalized.scalarType };
  return { kind: 'value', value: normalized.value, argType };
};

export const validateAnchorOptions = (
  options: RawWhereOptions<string> | undefined,
  name: string | undefined,
): { anchorField: string; anchorColumn: string } => {
  const anchorField = options?.anchorField ?? 'id';
  const anchorColumn = options?.anchorColumn ?? anchorField;

  if (!anchorField?.trim()) {
    throw new RawWhereError(
      'invalid_options',
      `${rawWhereLabelPrefix(name)}anchorField must be a non-empty string`,
    );
  }
  if (!anchorColumn?.trim()) {
    throw new RawWhereError(
      'invalid_options',
      `${rawWhereLabelPrefix(name)}anchorColumn must be a non-empty string`,
    );
  }
  return { anchorField, anchorColumn };
};

export const normalizeFragment = (
  fragment: SqlLike,
  options?: RawWhereOptions<string>,
): RawWhereSpec => {
  const name = options?.name;
  const { anchorField, anchorColumn } = validateAnchorOptions(options, name);

  if (
    typeof fragment !== 'object' ||
    fragment === null ||
    !Array.isArray(fragment.strings) ||
    !Array.isArray(fragment.values)
  ) {
    throw new RawWhereError(
      'invalid_fragment',
      `${rawWhereLabelPrefix(name)}expected a Prisma.sql fragment ({ strings, values })`,
    );
  }
  if (fragment.strings.length !== fragment.values.length + 1) {
    throw new RawWhereError(
      'invalid_fragment',
      `${rawWhereLabelPrefix(name)}malformed SQL fragment: strings.length (${fragment.strings.length}) must equal values.length + 1 (${fragment.values.length + 1})`,
    );
  }
  for (let i = 0; i < fragment.strings.length; i++) {
    if (typeof fragment.strings[i] !== 'string') {
      throw new RawWhereError(
        'invalid_fragment',
        `${rawWhereLabelPrefix(name)}malformed SQL fragment: strings[${i}] must be a string`,
      );
    }
  }
  const hasSqlContent =
    fragment.strings.some((part) => part.trim().length > 0) ||
    fragment.values.some((value) => value === self || isRawWhereIdentifier(value));
  if (!hasSqlContent) {
    throw new RawWhereError(
      'empty_fragment',
      `${rawWhereLabelPrefix(name)}SQL fragment cannot be empty or whitespace-only`,
    );
  }

  const strings = Object.freeze([...fragment.strings]);
  const params = Object.freeze(
    fragment.values.map((value, index) => normalizeParam(value, index, name)),
  );

  return Object.freeze({
    strings,
    params,
    anchorField,
    anchorColumn,
    ...(name !== undefined ? { name } : {}),
  });
};
