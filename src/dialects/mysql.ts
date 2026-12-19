import { RawWhereError } from '../errors';
import {
  quoteDelimited,
  rejectListParam,
  scanLineComment,
  scanQuotedIdentifier,
  scanQuotedString,
  skipStandardTrailingCast,
  wrapNegatedIsTrue,
} from './shared';
import type { SqlDialect } from './types';

export const mysqlDialect: SqlDialect = {
  provider: 'mysql',
  numbered: false,
  placeholderConsumesDigits: false,
  nestedBlockComments: false,
  crTerminatesLineComment: false,

  quoteIdentifier: (name) => quoteDelimited(name, '`'),
  placeholder: () => '?',

  scanSpecialToken(sql, pos, options) {
    const ch = sql[pos] ?? '';
    const next = sql[pos + 1] ?? '';

    if (ch === '?') return { kind: 'param', start: pos, end: pos + 1, text: '?' };
    if (ch === '#') return scanLineComment(sql, pos, false, options);
    // MySQL `--` is only a line comment when followed by whitespace, a control character, or EOF.
    if (ch === '-' && next === '-') {
      const third = sql.charCodeAt(pos + 2);
      if (Number.isNaN(third) || third <= 0x20) return scanLineComment(sql, pos, false, options);
      return { kind: 'punct', start: pos, end: pos + 1, text: '-' };
    }
    // Reject MySQL /*! ... */ executable comments inside raw fragments.
    if (ch === '/' && next === '*' && sql[pos + 2] === '!' && options.isFragment) {
      throw new RawWhereError(
        options.errorCode,
        `${options.label}MySQL executable comments (/*! ... */) are not permitted inside rawWhere fragments`,
      );
    }
    if (ch === '`') return scanQuotedIdentifier(sql, pos, '`', '`', options);
    if (ch === "'" || ch === '"') return scanQuotedString(sql, pos, true, options);
    return undefined;
  },

  skipTrailingCast: skipStandardTrailingCast,
  wrapNegated: wrapNegatedIsTrue,

  adaptParam(value, argType, label) {
    rejectListParam(argType, label, 'mysql');
    return { value, argType };
  },
};
