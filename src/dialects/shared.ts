import type { ArgType } from '@prisma/driver-adapter-utils';
import { RawWhereError } from '../errors';
import type { RawWhereProvider } from '../types';
import type { ScanOptions, SqlDialect, SqlToken } from './types';

export const isWordStart = (ch: string): boolean => /[A-Za-z_]/.test(ch);
export const isWordChar = (ch: string): boolean => /[A-Za-z0-9_$]/.test(ch);
export const isDigit = (ch: string): boolean => ch >= '0' && ch <= '9';
const isWhitespace = (ch: string): boolean =>
  ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';

export const quoteDelimited = (name: string, delimiter: string): string =>
  `${delimiter}${name.replaceAll(delimiter, `${delimiter}${delimiter}`)}${delimiter}`;

export const wrapNegatedIsTrue = (renderedSql: string): string => `((\n${renderedSql}\n) IS TRUE)`;

export const tokenIdentifierName = (token: SqlToken | undefined): string | undefined => {
  if (!token) return undefined;
  if (token.kind === 'identifier') return token.identifierName;
  if (token.kind === 'word') return token.text;
  return undefined;
};

export const rejectListParam = (
  argType: ArgType,
  label: string,
  provider: RawWhereProvider,
): void => {
  if (argType.arity === 'list') {
    throw new RawWhereError(
      'invalid_value',
      `${label}array parameters are only supported on PostgreSQL; use Prisma.join(...) for IN lists or JSON.stringify(...) for JSON arrays on ${provider}`,
    );
  }
};

export const scanLineComment = (
  sql: string,
  pos: number,
  crTerminatesLineComment: boolean,
  options: ScanOptions,
): SqlToken => {
  let end = pos;
  while (end < sql.length) {
    const ch = sql[end];
    if (ch === '\n' || (crTerminatesLineComment && ch === '\r')) break;
    end++;
  }
  if (end === sql.length) {
    if (options.rejectUnclosedLineComment) {
      throw new RawWhereError(
        options.errorCode,
        `${options.label}unterminated line comment would swallow following SQL`,
      );
    }
    return { kind: 'comment', start: pos, end: sql.length, text: sql.slice(pos) };
  }
  const afterBreak = sql[end] === '\r' && sql[end + 1] === '\n' ? end + 2 : end + 1;
  return { kind: 'comment', start: pos, end: afterBreak, text: sql.slice(pos, afterBreak) };
};

export const scanBlockComment = (
  sql: string,
  pos: number,
  nested: boolean,
  options: ScanOptions,
): SqlToken => {
  let depth = 1;
  let i = pos + 2;
  while (i < sql.length && depth > 0) {
    if (nested && sql[i] === '/' && sql[i + 1] === '*') {
      depth++;
      i += 2;
    } else if (sql[i] === '*' && sql[i + 1] === '/') {
      depth--;
      i += 2;
    } else {
      i++;
    }
  }
  if (depth !== 0) {
    throw new RawWhereError(options.errorCode, `${options.label}unclosed /* block comment`);
  }
  return { kind: 'comment', start: pos, end: i, text: sql.slice(pos, i) };
};

export const scanQuotedString = (
  sql: string,
  pos: number,
  allowBackslashEscape: boolean,
  options: ScanOptions,
): SqlToken => {
  const quote = sql[pos];
  let i = pos + 1;
  while (i < sql.length) {
    const ch = sql[i];
    if (allowBackslashEscape && ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) {
      if (sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return { kind: 'literal', start: pos, end: i + 1, text: sql.slice(pos, i + 1) };
    }
    i++;
  }
  throw new RawWhereError(options.errorCode, `${options.label}unclosed string literal`);
};

export const scanQuotedIdentifier = (
  sql: string,
  pos: number,
  open: string,
  close: string,
  options: ScanOptions,
): SqlToken => {
  let i = pos + 1;
  let name = '';
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === close) {
      if (open === close && sql[i + 1] === close) {
        name += close;
        i += 2;
        continue;
      }
      return {
        kind: 'identifier',
        start: pos,
        end: i + 1,
        text: sql.slice(pos, i + 1),
        identifierName: name,
      };
    }
    name += ch;
    i++;
  }
  throw new RawWhereError(options.errorCode, `${options.label}unclosed quoted identifier`);
};

const scanSharedToken = (
  sql: string,
  pos: number,
  dialect: SqlDialect,
  options: ScanOptions,
): SqlToken => {
  const ch = sql[pos] ?? '';
  const next = sql[pos + 1] ?? '';

  if (ch === '-' && next === '-') {
    return scanLineComment(sql, pos, dialect.crTerminatesLineComment, options);
  }
  if (ch === '/' && next === '*') {
    return scanBlockComment(sql, pos, dialect.nestedBlockComments, options);
  }
  if (ch === "'") return scanQuotedString(sql, pos, false, options);
  if (ch === '"') return scanQuotedIdentifier(sql, pos, '"', '"', options);

  if (isWordStart(ch)) {
    let end = pos + 1;
    while (end < sql.length && isWordChar(sql[end] ?? '')) end++;
    return { kind: 'word', start: pos, end, text: sql.slice(pos, end) };
  }
  if (isDigit(ch)) {
    let end = pos + 1;
    while (end < sql.length && /[0-9.]/.test(sql[end] ?? '')) end++;
    return { kind: 'literal', start: pos, end, text: sql.slice(pos, end) };
  }
  if (
    (ch === '<' && next === '>') ||
    (ch === '!' && next === '=') ||
    (ch === ':' && next === ':')
  ) {
    return { kind: 'punct', start: pos, end: pos + 2, text: sql.slice(pos, pos + 2) };
  }
  return { kind: 'punct', start: pos, end: pos + 1, text: ch };
};

/** Tokenize SQL into executable tokens (omitting whitespace and comments) using `dialect`. */
export const tokenize = (sql: string, dialect: SqlDialect, options: ScanOptions): SqlToken[] => {
  const tokens: SqlToken[] = [];
  let pos = 0;
  while (pos < sql.length) {
    if (isWhitespace(sql[pos] ?? '')) {
      pos++;
      continue;
    }
    const token =
      dialect.scanSpecialToken(sql, pos, options) ?? scanSharedToken(sql, pos, dialect, options);
    if (token.kind !== 'comment') tokens.push(token);
    pos = token.end;
  }
  return tokens;
};

/** Skip `AS <type>)` for a `CAST($n AS ...)` call when a dialect has no extra `::` cast syntax. */
export const skipStandardTrailingCast = (
  tokens: readonly SqlToken[],
  afterParameterIndex: number,
  inCastCall: boolean,
): number => {
  if (!inCastCall) return afterParameterIndex;
  if (
    tokens[afterParameterIndex]?.kind !== 'word' ||
    tokens[afterParameterIndex]?.text.toUpperCase() !== 'AS'
  ) {
    return -1;
  }
  let i = afterParameterIndex + 1;
  let depth = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t?.kind === 'punct' && t.text === '(') depth++;
    else if (t?.kind === 'punct' && t.text === ')') {
      if (depth === 0) return i + 1;
      depth--;
    }
    i++;
  }
  return -1;
};
