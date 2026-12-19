import { RawWhereError } from '../errors';
import {
  isDigit,
  isWordChar,
  quoteDelimited,
  rejectListParam,
  scanQuotedIdentifier,
  skipStandardTrailingCast,
} from './shared';
import type { SqlDialect } from './types';

const SQLITE_INT64_MIN = -9223372036854775808n;
const SQLITE_INT64_MAX = 9223372036854775807n;

// SQLite accepts ASCII word/digit characters and any non-ASCII Unicode character (>= 0x80)
// in named/numbered parameter identifiers after `:`, `@`, or `$` (e.g. `:1`, `$1`, `:é`, `@name`).
const isSqliteNamedParamChar = (ch: string): boolean => {
  if (!ch) return false;
  return isWordChar(ch) || ch.charCodeAt(0) >= 0x80;
};

export const sqliteDialect: SqlDialect = {
  provider: 'sqlite',
  numbered: false,
  placeholderConsumesDigits: true,
  nestedBlockComments: false,
  crTerminatesLineComment: false,

  quoteIdentifier: (name) => quoteDelimited(name, '"'),
  placeholder: () => '?',

  scanSpecialToken(sql, pos, options) {
    const ch = sql[pos] ?? '';
    if (ch === '?') {
      // `?` or SQLite positional `?NNN` (e.g. `?1`) — both consume a parameter slot.
      let end = pos + 1;
      while (end < sql.length && isDigit(sql[end] ?? '')) end++;
      return { kind: 'param', start: pos, end, text: sql.slice(pos, end) };
    }
    // SQLite named/numbered/Tcl parameters (`:name`, `:1`, `:é`, `@name`, `@::name`, `#name`, `$1`, `$::name`) allocate slots.
    if (options.isFragment && (ch === ':' || ch === '@' || ch === '#' || ch === '$')) {
      const next = sql[pos + 1] ?? '';
      if (isSqliteNamedParamChar(next) || next === ':') {
        let end = pos + 2;
        while (end < sql.length && (isSqliteNamedParamChar(sql[end] ?? '') || sql[end] === ':')) {
          end++;
        }
        return { kind: 'param', start: pos, end, text: sql.slice(pos, end) };
      }
    }
    if (ch === '`') return scanQuotedIdentifier(sql, pos, '`', '`', options);
    if (ch === '[') return scanQuotedIdentifier(sql, pos, '[', ']', options);
    return undefined;
  },

  skipTrailingCast: skipStandardTrailingCast,

  // why: SQLite permits a column named `true` to shadow `TRUE` in `IS TRUE`, so COALESCE(..., 0) forces NULL -> falsy.
  wrapNegated: (rendered) => `COALESCE((\n${rendered}\n), 0)`,

  adaptParam(value, argType, label) {
    rejectListParam(argType, label, 'sqlite');
    if (argType.scalarType === 'decimal') {
      throw new RawWhereError(
        'invalid_value',
        `${label}Decimal parameters are refused on SQLite because Prisma's SQLite adapters convert decimals via lossy parseFloat; pass an explicit number or string instead`,
      );
    }
    if (argType.scalarType === 'bigint') {
      const parsed = BigInt(value as string);
      if (parsed < SQLITE_INT64_MIN || parsed > SQLITE_INT64_MAX) {
        throw new RawWhereError(
          'invalid_value',
          `${label}BigInt parameter (${parsed.toString()}) exceeds SQLite's signed 64-bit integer range`,
        );
      }
    }
    return { value, argType };
  },
};
