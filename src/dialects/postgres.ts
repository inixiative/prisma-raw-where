import { RawWhereError } from '../errors';
import {
  isDigit,
  quoteDelimited,
  scanQuotedString,
  tokenIdentifierName,
  wrapNegatedIsTrue,
} from './shared';
import type { ScanOptions, SqlDialect, SqlToken } from './types';

const MULTI_WORD_POSTGRES_TYPES: readonly (readonly string[])[] = [
  ['DOUBLE', 'PRECISION'],
  ['CHARACTER', 'VARYING'],
  ['BIT', 'VARYING'],
  ['TIMESTAMP', 'WITH', 'TIME', 'ZONE'],
  ['TIMESTAMP', 'WITHOUT', 'TIME', 'ZONE'],
  ['TIME', 'WITH', 'TIME', 'ZONE'],
  ['TIME', 'WITHOUT', 'TIME', 'ZONE'],
];

const skipPostgresTypeName = (tokens: readonly SqlToken[], start: number): number => {
  let i = start;
  const first = tokens[i];
  if (tokenIdentifierName(first) === undefined) return -1;

  let matchedMulti = false;
  if (first?.kind === 'word') {
    for (const phrase of MULTI_WORD_POSTGRES_TYPES) {
      if (
        phrase.every(
          (word, offset) =>
            tokens[i + offset]?.kind === 'word' && tokens[i + offset]?.text.toUpperCase() === word,
        )
      ) {
        i += phrase.length;
        matchedMulti = true;
        break;
      }
    }
  }
  if (!matchedMulti) {
    i++;
    if (
      tokens[i]?.kind === 'punct' &&
      tokens[i]?.text === '.' &&
      tokenIdentifierName(tokens[i + 1]) !== undefined
    ) {
      i += 2;
    }
  }
  if (tokens[i]?.kind === 'punct' && tokens[i]?.text === '(') {
    let depth = 1;
    i++;
    while (i < tokens.length && depth > 0) {
      if (tokens[i]?.kind === 'punct' && tokens[i]?.text === '(') depth++;
      else if (tokens[i]?.kind === 'punct' && tokens[i]?.text === ')') depth--;
      i++;
    }
    if (depth !== 0) return -1;
  }
  while (
    tokens[i]?.kind === 'punct' &&
    tokens[i]?.text === '[' &&
    tokens[i + 1]?.kind === 'punct' &&
    tokens[i + 1]?.text === ']'
  ) {
    i += 2;
  }
  return i;
};

const skipPostgresColonCasts = (tokens: readonly SqlToken[], start: number): number => {
  let i = start;
  while (tokens[i]?.kind === 'punct' && tokens[i]?.text === '::') {
    const next = skipPostgresTypeName(tokens, i + 1);
    if (next === -1) return -1;
    i = next;
  }
  return i;
};

const scanDollarString = (sql: string, pos: number, options: ScanOptions): SqlToken | undefined => {
  const match = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(pos));
  if (!match) return undefined;
  const tag = match[0];
  const close = sql.indexOf(tag, pos + tag.length);
  if (close === -1) {
    throw new RawWhereError(
      options.errorCode,
      `${options.label}unclosed dollar-quoted string ${tag}`,
    );
  }
  const end = close + tag.length;
  return { kind: 'literal', start: pos, end, text: sql.slice(pos, end) };
};

export const postgresDialect: SqlDialect = {
  provider: 'postgres',
  numbered: true,
  placeholderConsumesDigits: true,
  nestedBlockComments: true,
  crTerminatesLineComment: true,

  quoteIdentifier: (name) => quoteDelimited(name, '"'),
  placeholder: (n) => `$${n}`,

  scanSpecialToken(sql, pos, options) {
    const ch = sql[pos] ?? '';
    const next = sql[pos + 1] ?? '';

    if ((ch === 'E' || ch === 'e') && next === "'") {
      const inner = scanQuotedString(sql, pos + 1, true, options);
      return { kind: 'literal', start: pos, end: inner.end, text: sql.slice(pos, inner.end) };
    }
    // Numbered parameter ($1, $01, ...; $0 maps to paramIndex -1 and fails closed).
    if (ch === '$' && isDigit(next)) {
      let end = pos + 2;
      while (end < sql.length && isDigit(sql[end] ?? '')) end++;
      const text = sql.slice(pos, end);
      return { kind: 'param', start: pos, end, text, paramIndex: Number(text.slice(1)) - 1 };
    }
    if (ch === '$') return scanDollarString(sql, pos, options);
    return undefined;
  },

  skipTrailingCast(tokens, afterParameterIndex, inCastCall) {
    let i = skipPostgresColonCasts(tokens, afterParameterIndex);
    if (i === -1) return -1;
    if (inCastCall) {
      if (tokens[i]?.kind !== 'word' || tokens[i]?.text.toUpperCase() !== 'AS') return -1;
      i = skipPostgresTypeName(tokens, i + 1);
      if (i === -1 || tokens[i]?.kind !== 'punct' || tokens[i]?.text !== ')') return -1;
      i = skipPostgresColonCasts(tokens, i + 1);
    }
    return i;
  },

  wrapNegated: wrapNegatedIsTrue,

  adaptParam(value, argType) {
    if (argType.scalarType === 'datetime') {
      // why: keep ISO-8601 as string so PostgreSQL parses timestamptz as UTC under any session TimeZone.
      return { value, argType: { arity: argType.arity, scalarType: 'string' } };
    }
    return { value, argType };
  },
};
