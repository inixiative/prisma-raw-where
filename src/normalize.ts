import type { ArgScalarType, ArgType } from '@prisma/driver-adapter-utils';
import { RawWhereError, rawWhereLabelPrefix } from './errors';
import {
  assertNonEmptySqlName,
  CAPABILITY_PREFIX,
  isCapabilityString,
  isPlainObject,
  isRawWhereColumn,
  isRawWhereIdentifier,
  isSqlToken,
  self,
} from './tokens';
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

const serializePlainObject = (
  value: Record<string, unknown>,
  path: string,
  label: string,
): string => {
  if (typeof value.toPostgres === 'function') {
    throw new RawWhereError(
      'invalid_value',
      `${label}parameter ${path} defines a toPostgres() hook, which is not permitted`,
    );
  }
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new RawWhereError(
      'invalid_value',
      `${label}parameter ${path} is not JSON-serializable: ${message}`,
    );
  }
  if (serialized === undefined) {
    throw new RawWhereError('invalid_value', `${label}parameter ${path} is not JSON-serializable`);
  }
  return serialized;
};

const normalizeScalar = (
  value: unknown,
  path: string,
  label: string,
): { value: unknown; scalarType: ArgScalarType } => {
  if (value === undefined) {
    throw new RawWhereError(
      'invalid_value',
      `${label}parameter ${path} is undefined; pass null explicitly (with a SQL cast if needed) instead of undefined`,
    );
  }
  if (typeof value === 'symbol') {
    throw new RawWhereError(
      'invalid_value',
      `${label}parameter ${path} is an unsupported Symbol (${String(value)}); only the exported \`self\` symbol may be interpolated`,
    );
  }
  if (typeof value === 'function') {
    throw new RawWhereError(
      'invalid_value',
      `${label}parameter ${path} is a function, which cannot be bound as a SQL parameter`,
    );
  }
  if (value === null) return { value: null, scalarType: 'string' };
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new RawWhereError('invalid_value', `${label}parameter ${path} is an Invalid Date`);
    }
    return { value: value.toISOString(), scalarType: 'datetime' };
  }
  if (isDecimalLike(value)) {
    const finite = typeof value.isFinite === 'function' ? value.isFinite() : Array.isArray(value.d);
    if (!finite) {
      throw new RawWhereError(
        'invalid_value',
        `${label}parameter ${path} is a non-finite Decimal (${value.toString()})`,
      );
    }
    return { value: value.toString(), scalarType: 'decimal' };
  }
  if (typeof value === 'bigint') return { value: value.toString(), scalarType: 'bigint' };
  if (ArrayBuffer.isView(value)) {
    const copied = new Uint8Array(value.byteLength);
    copied.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    return { value: copied, scalarType: 'bytes' };
  }
  if (typeof value === 'string') {
    if (isCapabilityString(value)) {
      throw new RawWhereError(
        'invalid_value',
        `${label}parameter ${path} matches the reserved rawWhere capability token format '${CAPABILITY_PREFIX}<uuid>'`,
      );
    }
    return { value, scalarType: 'string' };
  }
  if (typeof value === 'boolean') return { value, scalarType: 'boolean' };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new RawWhereError(
        'invalid_value',
        `${label}parameter ${path} is a non-finite number (${String(value)})`,
      );
    }
    if (Number.isInteger(value)) {
      if (!Number.isSafeInteger(value)) {
        throw new RawWhereError(
          'invalid_value',
          `${label}parameter ${path} is an unsafe integer (${String(value)}); pass a BigInt instead`,
        );
      }
      return { value, scalarType: 'int' };
    }
    return { value, scalarType: 'float' };
  }
  if (isPlainObject(value)) {
    return { value: serializePlainObject(value, path, label), scalarType: 'json' };
  }
  throw new RawWhereError(
    'invalid_value',
    `${label}parameter ${path} has unsupported object type '${Object.prototype.toString.call(value)}'`,
  );
};

const mergeArrayElementType = (
  current: ArgScalarType | undefined,
  next: ArgScalarType,
  path: string,
  label: string,
): ArgScalarType => {
  if (current === undefined || current === next) return next;
  if ((current === 'int' && next === 'float') || (current === 'float' && next === 'int')) {
    return 'float';
  }
  throw new RawWhereError(
    'invalid_value',
    `${label}parameter ${path} mixes incompatible array element types ('${current}' and '${next}')`,
  );
};

const normalizeParam = (value: unknown, index: number, label: string): NormalizedParam => {
  if (value === self) return { kind: 'self' };
  if (isRawWhereIdentifier(value)) return { kind: 'identifier', name: value.name };
  if (isRawWhereColumn(value)) return { kind: 'column', name: value.name };
  if (Array.isArray(value)) {
    let elementType: ArgScalarType | undefined;
    const items: unknown[] = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (isSqlToken(item)) {
        throw new RawWhereError(
          'invalid_value',
          `${label}parameter [${index}][${i}] cannot contain SQL tokens (self, column, identifier) inside an array`,
        );
      }
      if (Array.isArray(item)) {
        throw new RawWhereError(
          'invalid_value',
          `${label}parameter [${index}][${i}] is a nested array; serialize JSON arrays with JSON.stringify(...) + ::jsonb`,
        );
      }
      const normalized = normalizeScalar(item, `[${index}][${i}]`, label);
      if (normalized.value !== null) {
        elementType = mergeArrayElementType(
          elementType,
          normalized.scalarType,
          `[${index}][${i}]`,
          label,
        );
      }
      items[i] = normalized.value;
    }
    const argType: ArgType = { arity: 'list', scalarType: elementType ?? 'string' };
    return { kind: 'value', value: Object.freeze(items), argType };
  }
  const normalized = normalizeScalar(value, `[${index}]`, label);
  return {
    kind: 'value',
    value: normalized.value,
    argType: { arity: 'scalar', scalarType: normalized.scalarType },
  };
};

export const validateAnchorOptions = (
  options: RawWhereOptions<string> | undefined,
  name: string | undefined,
): { anchorField: string; anchorColumn: string } => {
  const label = rawWhereLabelPrefix(name);
  const anchorField = options?.anchorField === undefined ? 'id' : options.anchorField;
  assertNonEmptySqlName(anchorField, 'invalid_options', `${label}anchorField`);
  const anchorColumn = options?.anchorColumn === undefined ? anchorField : options.anchorColumn;
  assertNonEmptySqlName(anchorColumn, 'invalid_options', `${label}anchorColumn`);
  return { anchorField, anchorColumn };
};

export const normalizeFragment = (
  fragment: SqlLike,
  options?: RawWhereOptions<string>,
): RawWhereSpec => {
  const name = options?.name;
  if (name !== undefined && typeof name !== 'string') {
    throw new RawWhereError('invalid_options', 'name must be a string when provided');
  }
  const label = rawWhereLabelPrefix(name);
  const { anchorField, anchorColumn } = validateAnchorOptions(options, name);

  if (
    typeof fragment !== 'object' ||
    fragment === null ||
    !Array.isArray(fragment.strings) ||
    !Array.isArray(fragment.values)
  ) {
    throw new RawWhereError(
      'invalid_fragment',
      `${label}expected a Prisma.sql fragment ({ strings, values })`,
    );
  }
  if (fragment.strings.length !== fragment.values.length + 1) {
    throw new RawWhereError(
      'invalid_fragment',
      `${label}malformed SQL fragment: strings.length (${fragment.strings.length}) must equal values.length + 1 (${fragment.values.length + 1})`,
    );
  }
  for (let i = 0; i < fragment.strings.length; i++) {
    if (typeof fragment.strings[i] !== 'string') {
      throw new RawWhereError(
        'invalid_fragment',
        `${label}malformed SQL fragment: strings[${i}] must be a string`,
      );
    }
  }
  const hasSqlContent =
    fragment.strings.some((part) => part.trim().length > 0) || fragment.values.some(isSqlToken);
  if (!hasSqlContent) {
    throw new RawWhereError(
      'empty_fragment',
      `${label}SQL fragment cannot be empty or whitespace-only`,
    );
  }

  return Object.freeze({
    strings: Object.freeze([...fragment.strings]),
    params: Object.freeze(
      fragment.values.map((value, index) => normalizeParam(value, index, label)),
    ),
    anchorField,
    anchorColumn,
    ...(name !== undefined ? { name } : {}),
  });
};
