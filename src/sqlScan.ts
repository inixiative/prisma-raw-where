import { RawWhereError, type RawWhereErrorCode, rawWhereLabelPrefix } from './errors';
import type { RawWhereProvider } from './types';

export type SqlTokenKind =
  | 'quotedIdentifier'
  | 'word'
  | 'placeholder'
  | 'castOp'
  | 'punct'
  | 'literal';

export type SqlToken = {
  readonly kind: SqlTokenKind;
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly paramNumber?: number;
};

export type ScannedPlaceholder = {
  readonly tokenIndex: number;
  readonly start: number;
  readonly end: number;
  readonly paramNumber?: number;
};

export type ScannedQuery = {
  readonly tokens: readonly SqlToken[];
  readonly placeholders: readonly ScannedPlaceholder[];
};

export type AnchorMatch = {
  readonly startTokenIndex: number;
  readonly start: number;
  readonly end: number;
  readonly qualifier: string;
};

export type SqlPositionContext = {
  readonly negated: boolean;
  readonly clause: string;
};

type ProviderLexRule = {
  readonly placeholderMode: 'numbered' | 'positional';
  readonly nestedBlockComments: boolean;
  readonly dashCommentRequiresWhitespace: boolean;
  readonly hashLineComments: boolean;
  readonly rejectMysqlExecutableComments: boolean;
  readonly backslashStrings: boolean;
  readonly escapePrefixStrings: boolean;
  readonly dollarQuotes: boolean;
  readonly backtickIdentifiers: boolean;
  readonly doubleQuoteIsIdentifier: boolean;
  readonly bracketIdentifiers: boolean;
  readonly rejectSqliteSpecialPlaceholders: boolean;
};

const PROVIDER_LEX_RULES: Record<RawWhereProvider, ProviderLexRule> = {
  postgres: {
    placeholderMode: 'numbered',
    nestedBlockComments: true,
    dashCommentRequiresWhitespace: false,
    hashLineComments: false,
    rejectMysqlExecutableComments: false,
    backslashStrings: false,
    escapePrefixStrings: true,
    dollarQuotes: true,
    backtickIdentifiers: false,
    doubleQuoteIsIdentifier: true,
    bracketIdentifiers: false,
    rejectSqliteSpecialPlaceholders: false,
  },
  mysql: {
    placeholderMode: 'positional',
    nestedBlockComments: false,
    dashCommentRequiresWhitespace: true,
    hashLineComments: true,
    rejectMysqlExecutableComments: true,
    backslashStrings: true,
    escapePrefixStrings: false,
    dollarQuotes: false,
    backtickIdentifiers: true,
    doubleQuoteIsIdentifier: false,
    bracketIdentifiers: false,
    rejectSqliteSpecialPlaceholders: false,
  },
  sqlite: {
    placeholderMode: 'positional',
    nestedBlockComments: false,
    dashCommentRequiresWhitespace: false,
    hashLineComments: false,
    rejectMysqlExecutableComments: false,
    backslashStrings: false,
    escapePrefixStrings: false,
    dollarQuotes: false,
    backtickIdentifiers: true,
    doubleQuoteIsIdentifier: true,
    bracketIdentifiers: true,
    rejectSqliteSpecialPlaceholders: true,
  },
};

type Frame = {
  isSubquery: boolean;
  isCase: boolean;
  negated: boolean;
  inBetween: boolean;
  previousWord: string;
  clause: string;
};

const CLAUSE_WORDS = new Set([
  'WHERE',
  'HAVING',
  'ON',
  'SET',
  'VALUES',
  'SELECT',
  'FROM',
  'RETURNING',
  'GROUP',
  'ORDER',
  'LIMIT',
]);

const NEGATION_RESET_WORDS = new Set([
  'AND',
  'OR',
  'WHERE',
  'FROM',
  'ON',
  'HAVING',
  'SELECT',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'WHEN',
  'THEN',
  'ELSE',
  'SET',
  'VALUES',
  'RETURNING',
  'GROUP',
  'ORDER',
  'LIMIT',
]);

const NON_PREFIX_NOT_FOLLOWERS = new Set(['IN', 'LIKE', 'ILIKE', 'BETWEEN', 'SIMILAR', 'REGEXP']);

const newFrame = (isCase = false): Frame => ({
  isSubquery: false,
  isCase,
  negated: false,
  inBetween: false,
  previousWord: isCase ? 'CASE' : '',
  clause: '',
});

const isWordStart = (code: number): boolean =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;

const isDigit = (code: number): boolean => code >= 48 && code <= 57;

const isIdentifierPart = (code: number): boolean => isWordStart(code) || isDigit(code);

const isWordPart = (code: number): boolean => isIdentifierPart(code) || code === 36;

const readWordEnd = (sql: string, start: number, limit: number): number => {
  let end = start + 1;
  while (end < limit && isWordPart(sql.charCodeAt(end))) end++;
  return end;
};

const readNumberEnd = (sql: string, start: number, limit: number): number => {
  let end = start + 1;
  while (end < limit && isDigit(sql.charCodeAt(end))) end++;
  return end;
};

type UnclosedState = false | 'line' | 'block';
type SkipResult = { readonly end: number; readonly unclosed: UnclosedState };

const skipBlockComment = (
  sql: string,
  start: number,
  limit: number,
  rule: ProviderLexRule,
  errorCode: RawWhereErrorCode,
  label: string,
): SkipResult => {
  if (
    rule.rejectMysqlExecutableComments &&
    ((start + 2 < limit && sql[start + 2] === '!') ||
      (start + 3 < limit && sql[start + 2] === 'M' && sql[start + 3] === '!'))
  ) {
    throw new RawWhereError(
      errorCode,
      `${label}MySQL/MariaDB executable comments (/*! ... */ or /*M! ... */) are not supported`,
    );
  }
  let i = start + 2;
  if (rule.nestedBlockComments) {
    let depth = 1;
    while (i < limit && depth > 0) {
      if (i + 1 < limit && sql[i] === '/' && sql[i + 1] === '*') {
        depth++;
        i += 2;
      } else if (i + 1 < limit && sql[i] === '*' && sql[i + 1] === '/') {
        depth--;
        i += 2;
      } else {
        i++;
      }
    }
    return { end: Math.min(limit, i), unclosed: depth > 0 ? 'block' : false };
  }
  const close = sql.indexOf('*/', i);
  if (close === -1 || close + 2 > limit) return { end: limit, unclosed: 'block' };
  return { end: close + 2, unclosed: false };
};

const skipLineComment = (sql: string, start: number, limit: number): SkipResult => {
  const nl = sql.indexOf('\n', start);
  if (nl === -1 || nl >= limit) return { end: limit, unclosed: 'line' };
  return { end: nl + 1, unclosed: false };
};

const skipTrivia = (
  sql: string,
  start: number,
  limit: number,
  rule: ProviderLexRule,
  errorCode: RawWhereErrorCode,
  label: string,
): SkipResult => {
  let i = start;
  while (i < limit) {
    const ch = sql[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '-' && i + 1 < limit && sql[i + 1] === '-') {
      // why: MySQL treats `--` as a comment only when followed by whitespace or a control char (`a--b` is arithmetic).
      if (!rule.dashCommentRequiresWhitespace || i + 2 >= limit || sql.charCodeAt(i + 2) <= 32) {
        const res = skipLineComment(sql, i + 2, limit);
        if (res.unclosed) return res;
        i = res.end;
        continue;
      }
    }
    if (rule.hashLineComments && ch === '#') {
      const res = skipLineComment(sql, i + 1, limit);
      if (res.unclosed) return res;
      i = res.end;
      continue;
    }
    if (ch === '/' && i + 1 < limit && sql[i + 1] === '*') {
      const res = skipBlockComment(sql, i, limit, rule, errorCode, label);
      if (res.unclosed) return res;
      i = res.end;
      continue;
    }
    break;
  }
  return { end: i, unclosed: false };
};

const skipQuoted = (
  sql: string,
  start: number,
  limit: number,
  allowBackslash: boolean,
): { readonly end: number; readonly unclosed: boolean } => {
  const quote = sql[start];
  let i = start + 1;
  while (i < limit) {
    if (allowBackslash && sql[i] === '\\') {
      i += 2;
      continue;
    }
    if (sql[i] === quote) {
      if (i + 1 < limit && sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return { end: i + 1, unclosed: false };
    }
    i++;
  }
  return { end: limit, unclosed: true };
};

const matchDollarQuoteTag = (sql: string, start: number, limit: number): string | null => {
  if (sql[start] !== '$') return null;
  let j = start + 1;
  if (j < limit && sql[j] === '$') return '$$';
  if (j >= limit || !isWordStart(sql.charCodeAt(j))) return null;
  j++;
  while (j < limit && isIdentifierPart(sql.charCodeAt(j))) j++;
  return j < limit && sql[j] === '$' ? sql.slice(start, j + 1) : null;
};

const readQuotedOrOpaqueToken = (
  sql: string,
  start: number,
  limit: number,
  rule: ProviderLexRule,
): {
  readonly kind: 'quotedIdentifier' | 'literal';
  readonly end: number;
  readonly unclosed: boolean;
} | null => {
  const ch = sql[start];
  if (ch === "'") {
    const isEscapeString =
      rule.escapePrefixStrings &&
      start > 0 &&
      (sql[start - 1] === 'E' || sql[start - 1] === 'e') &&
      (start === 1 || !isWordPart(sql.charCodeAt(start - 2)));
    const res = skipQuoted(sql, start, limit, rule.backslashStrings || isEscapeString);
    return { kind: 'literal', ...res };
  }
  if (ch === '"') {
    const res = skipQuoted(sql, start, limit, rule.backslashStrings);
    return { kind: rule.doubleQuoteIsIdentifier ? 'quotedIdentifier' : 'literal', ...res };
  }
  if (ch === '`' && rule.backtickIdentifiers) {
    const res = skipQuoted(sql, start, limit, false);
    return { kind: 'quotedIdentifier', ...res };
  }
  if (ch === '[' && rule.bracketIdentifiers) {
    const close = sql.indexOf(']', start + 1);
    if (close === -1 || close >= limit)
      return { kind: 'quotedIdentifier', end: limit, unclosed: true };
    return { kind: 'quotedIdentifier', end: close + 1, unclosed: false };
  }
  if (ch === '$' && rule.dollarQuotes) {
    const tag = matchDollarQuoteTag(sql, start, limit);
    if (tag === null) return null;
    const close = sql.indexOf(tag, start + tag.length);
    if (close === -1 || close >= limit) return { kind: 'literal', end: limit, unclosed: true };
    return { kind: 'literal', end: close + tag.length, unclosed: false };
  }
  return null;
};

const readPostgresPlaceholder = (
  sql: string,
  start: number,
  limit: number,
): { readonly end: number; readonly paramNumber: number } | null => {
  if (sql[start] !== '$') return null;
  if (start > 0 && isWordPart(sql.charCodeAt(start - 1))) return null;
  if (start + 1 >= limit) return null;
  const first = sql.charCodeAt(start + 1);
  if (first < 49 || first > 57) return null;
  let end = start + 2;
  while (end < limit && isDigit(sql.charCodeAt(end))) end++;
  if (end < limit && isIdentifierPart(sql.charCodeAt(end))) return null;
  return { end, paramNumber: Number.parseInt(sql.slice(start + 1, end), 10) };
};

const assertNoForbiddenSqlitePlaceholder = (
  sql: string,
  i: number,
  limit: number,
  errorCode: RawWhereErrorCode,
  label: string,
): void => {
  const ch = sql[i];
  if (ch === '?' && i + 1 < limit && isDigit(sql.charCodeAt(i + 1))) {
    throw new RawWhereError(
      errorCode,
      `${label}SQLite numbered placeholders (?NNN) are not supported`,
    );
  }
  if (ch === ':' || ch === '$' || ch === '@') {
    if (ch === ':' && ((i + 1 < limit && sql[i + 1] === ':') || (i > 0 && sql[i - 1] === ':'))) {
      return;
    }
    if (i > 0 && isIdentifierPart(sql.charCodeAt(i - 1))) return;
    if (i + 1 < limit && isIdentifierPart(sql.charCodeAt(i + 1))) {
      throw new RawWhereError(
        errorCode,
        `${label}SQLite named placeholders (${ch}name / ${ch}N) are not supported`,
      );
    }
  }
};

const readPlaceholderAt = (
  sql: string,
  i: number,
  limit: number,
  rule: ProviderLexRule,
  errorCode: RawWhereErrorCode,
  label: string,
): { readonly end: number; readonly paramNumber?: number } | null => {
  if (rule.placeholderMode === 'numbered') {
    return readPostgresPlaceholder(sql, i, limit);
  }
  if (rule.rejectSqliteSpecialPlaceholders) {
    assertNoForbiddenSqlitePlaceholder(sql, i, limit, errorCode, label);
  }
  if (sql[i] === '?') return { end: i + 1 };
  return null;
};

const scanSqlChunk = (
  sql: string,
  provider: RawWhereProvider,
  options: {
    readonly errorCode: RawWhereErrorCode;
    readonly label: string;
    readonly rejectUnclosedLineComment: boolean;
    readonly rejectUnclosedBlockComment: boolean;
    readonly rejectUnclosedQuote: boolean;
    readonly rejectPlaceholders: boolean;
  },
): ScannedQuery => {
  const rule = PROVIDER_LEX_RULES[provider];
  const tokens: SqlToken[] = [];
  const placeholders: ScannedPlaceholder[] = [];
  const limit = sql.length;
  let i = 0;

  while (i < limit) {
    const trivia = skipTrivia(sql, i, limit, rule, options.errorCode, options.label);
    if (trivia.unclosed === 'block' && options.rejectUnclosedBlockComment) {
      throw new RawWhereError(options.errorCode, `${options.label}unclosed SQL block comment`);
    }
    if (trivia.unclosed === 'line' && options.rejectUnclosedLineComment) {
      throw new RawWhereError(
        options.errorCode,
        `${options.label}unclosed SQL line comment before interpolation`,
      );
    }
    i = trivia.end;
    if (i >= limit) break;

    const opaque = readQuotedOrOpaqueToken(sql, i, limit, rule);
    if (opaque !== null) {
      if (opaque.unclosed && options.rejectUnclosedQuote) {
        throw new RawWhereError(
          options.errorCode,
          `${options.label}unclosed SQL quote or identifier`,
        );
      }
      tokens.push({ kind: opaque.kind, start: i, end: opaque.end, text: sql.slice(i, opaque.end) });
      i = opaque.end;
      continue;
    }

    const placeholder = readPlaceholderAt(sql, i, limit, rule, options.errorCode, options.label);
    if (placeholder !== null) {
      if (options.rejectPlaceholders) {
        throw new RawWhereError(
          options.errorCode,
          `${options.label}raw placeholder (${sql.slice(i, placeholder.end)}) is not allowed in fragment SQL; interpolate values with Prisma.sql`,
        );
      }
      const tokenIndex = tokens.length;
      const entry: ScannedPlaceholder = {
        tokenIndex,
        start: i,
        end: placeholder.end,
        ...(placeholder.paramNumber !== undefined ? { paramNumber: placeholder.paramNumber } : {}),
      };
      placeholders.push(entry);
      tokens.push({
        kind: 'placeholder',
        start: i,
        end: placeholder.end,
        text: sql.slice(i, placeholder.end),
        ...(placeholder.paramNumber !== undefined ? { paramNumber: placeholder.paramNumber } : {}),
      });
      i = placeholder.end;
      continue;
    }

    const ch = sql[i];
    if (provider === 'postgres' && ch === ':' && i + 1 < limit && sql[i + 1] === ':') {
      tokens.push({ kind: 'castOp', start: i, end: i + 2, text: '::' });
      i += 2;
      continue;
    }
    if (isWordStart(sql.charCodeAt(i))) {
      const end = readWordEnd(sql, i, limit);
      tokens.push({ kind: 'word', start: i, end, text: sql.slice(i, end) });
      i = end;
      continue;
    }
    if (isDigit(sql.charCodeAt(i))) {
      const end = readNumberEnd(sql, i, limit);
      tokens.push({ kind: 'literal', start: i, end, text: sql.slice(i, end) });
      i = end;
      continue;
    }
    tokens.push({ kind: 'punct', start: i, end: i + 1, text: ch ?? '' });
    i++;
  }

  return { tokens, placeholders };
};

/**
 * Scan executable SQL tokens and placeholders for `provider` outside quotes and comments.
 * Fails closed on unsupported placeholder forms or MySQL/MariaDB executable comments.
 */
export const scanQuery = (sql: string, provider: RawWhereProvider): ScannedQuery =>
  scanSqlChunk(sql, provider, {
    errorCode: 'pattern_mismatch',
    label: '',
    rejectUnclosedLineComment: false,
    rejectUnclosedBlockComment: false,
    rejectUnclosedQuote: false,
    rejectPlaceholders: false,
  });

/**
 * Validate literal fragment text chunks for `provider`: rejects unclosed block comments
 * anywhere, unclosed quotes or line comments crossing interpolation boundaries, executable
 * comments, and raw executable placeholders in fragment SQL.
 */
export const validateFragmentSql = (
  strings: readonly string[],
  provider: RawWhereProvider,
  name: string | undefined,
): void => {
  const label = rawWhereLabelPrefix(name);
  for (let chunkIndex = 0; chunkIndex < strings.length; chunkIndex++) {
    const chunk = strings[chunkIndex] ?? '';
    const isLast = chunkIndex === strings.length - 1;
    scanSqlChunk(chunk, provider, {
      errorCode: 'invalid_fragment',
      label,
      rejectUnclosedLineComment: !isLast,
      rejectUnclosedBlockComment: true,
      rejectUnclosedQuote: true,
      rejectPlaceholders: true,
    });
  }
};

const unquoteIdentifier = (token: SqlToken): string => {
  const text = token.text;
  const quote = text[0];
  if (quote === '"') return text.slice(1, -1).replace(/""/g, '"');
  if (quote === '`') return text.slice(1, -1).replace(/``/g, '`');
  if (quote === '[') return text.slice(1, -1);
  return text;
};

const wordUpper = (token: SqlToken | undefined): string =>
  token?.kind === 'word' ? token.text.toUpperCase() : '';

const consumeOptionalTypeLength = (tokens: readonly SqlToken[], idx: number): number => {
  if (tokens[idx]?.text !== '(' || tokens[idx + 1]?.kind !== 'literal') return idx;
  let next = idx + 2;
  if (tokens[next]?.text === ',' && tokens[next + 1]?.kind === 'literal') next += 2;
  return tokens[next]?.text === ')' ? next + 1 : idx;
};

const consumePostgresTypeName = (tokens: readonly SqlToken[], start: number): number | null => {
  const w0 = wordUpper(tokens[start]);
  const w1 = wordUpper(tokens[start + 1]);
  let idx: number | null = null;

  if (
    (w0 === 'CHARACTER' && w1 === 'VARYING') ||
    (w0 === 'DOUBLE' && w1 === 'PRECISION') ||
    (w0 === 'BIT' && w1 === 'VARYING')
  ) {
    idx = start + 2;
  } else if (w0 === 'NATIONAL' && (w1 === 'CHARACTER' || w1 === 'CHAR')) {
    idx = wordUpper(tokens[start + 2]) === 'VARYING' ? start + 3 : start + 2;
  } else if (w0 === 'TIMESTAMP' || w0 === 'TIME') {
    const afterPrecision = consumeOptionalTypeLength(tokens, start + 1);
    const tzQual = wordUpper(tokens[afterPrecision]);
    if (
      (tzQual === 'WITH' || tzQual === 'WITHOUT') &&
      wordUpper(tokens[afterPrecision + 1]) === 'TIME' &&
      wordUpper(tokens[afterPrecision + 2]) === 'ZONE'
    ) {
      idx = afterPrecision + 3;
    } else {
      idx = afterPrecision;
    }
  } else {
    const first = tokens[start];
    if (first?.kind === 'word' || first?.kind === 'quotedIdentifier') {
      idx = start + 1;
      const dot = tokens[idx];
      const second = tokens[idx + 1];
      if (dot?.text === '.' && (second?.kind === 'word' || second?.kind === 'quotedIdentifier')) {
        idx += 2;
      }
    }
  }

  if (idx === null) return null;
  idx = consumeOptionalTypeLength(tokens, idx);
  while (tokens[idx]?.text === '[' && tokens[idx + 1]?.text === ']') {
    idx += 2;
  }
  return idx;
};

/**
 * Match `<qualifier>.<anchorColumn> = <placeholder>` strictly on the scanned executable
 * token stream (never raw regexes over un-lexed SQL, so comments cannot forge anchors).
 */
export const matchAnchorAt = (
  sql: string,
  tokens: readonly SqlToken[],
  placeholder: ScannedPlaceholder,
  anchorColumn: string,
  provider: RawWhereProvider,
): AnchorMatch | null => {
  const pIdx = placeholder.tokenIndex;
  let rhsStartIdx = pIdx;
  let afterRhsIdx = pIdx + 1;

  if (provider === 'postgres') {
    if (tokens[pIdx - 1]?.text === '(' && wordUpper(tokens[pIdx - 2]) === 'CAST') {
      if (wordUpper(tokens[pIdx + 1]) !== 'AS') return null;
      const afterType = consumePostgresTypeName(tokens, pIdx + 2);
      if (afterType === null || tokens[afterType]?.text !== ')') return null;
      rhsStartIdx = pIdx - 2;
      afterRhsIdx = afterType + 1;
    } else if (tokens[pIdx + 1]?.kind === 'castOp') {
      const afterType = consumePostgresTypeName(tokens, pIdx + 2);
      if (afterType === null) return null;
      afterRhsIdx = afterType;
    }
  }

  if (
    tokens[rhsStartIdx - 1]?.text === '(' &&
    tokens[rhsStartIdx - 2]?.text === '=' &&
    tokens[afterRhsIdx]?.text === ')'
  ) {
    rhsStartIdx -= 1;
    afterRhsIdx += 1;
  }

  const eqIdx = rhsStartIdx - 1;
  if (tokens[eqIdx]?.text !== '=') return null;

  let colIdx = eqIdx - 1;
  const lhsWrapped = tokens[colIdx]?.text === ')';
  if (lhsWrapped) colIdx -= 1;

  const colToken = tokens[colIdx];
  if (colToken?.kind !== 'quotedIdentifier' || unquoteIdentifier(colToken) !== anchorColumn) {
    return null;
  }
  if (tokens[colIdx - 1]?.text !== '.') return null;

  const qTail = tokens[colIdx - 2];
  if (qTail?.kind !== 'quotedIdentifier') return null;

  let qStartIdx = colIdx - 2;
  if (tokens[qStartIdx - 1]?.text === '.' && tokens[qStartIdx - 2]?.kind === 'quotedIdentifier') {
    qStartIdx -= 2;
  }

  let startTokenIndex = qStartIdx;
  if (lhsWrapped) {
    if (tokens[qStartIdx - 1]?.text !== '(') return null;
    startTokenIndex = qStartIdx - 1;
  }

  const firstToken = tokens[startTokenIndex];
  const lastToken = tokens[afterRhsIdx - 1];
  const qFirstToken = tokens[qStartIdx];
  if (!firstToken || !lastToken || !qFirstToken) return null;

  return {
    startTokenIndex,
    start: firstToken.start,
    end: lastToken.end,
    qualifier: sql.slice(qFirstToken.start, qTail.end),
  };
};

const popCaseFrame = (stack: Frame[]): void => {
  for (let idx = stack.length - 1; idx > 0; idx--) {
    if (stack[idx]?.isCase) {
      stack.length = idx;
      break;
    }
  }
  const top = stack[stack.length - 1];
  if (top) top.previousWord = '';
};

const applyKeyword = (stack: Frame[], upper: string, nextWord: string): void => {
  if (upper === 'CASE') {
    stack.push(newFrame(true));
    return;
  }
  if (upper === 'END') {
    popCaseFrame(stack);
    return;
  }
  const top = stack[stack.length - 1];
  if (!top) return;

  if (stack.length > 1 && !top.isCase && (upper === 'SELECT' || upper === 'WITH')) {
    top.isSubquery = true;
  }
  if (upper === 'UPDATE' && top.clause === 'ON') {
    // why: MySQL `INSERT ... ON DUPLICATE KEY UPDATE col = ?` enters an assignment clause, not a JOIN ON predicate.
    top.clause = 'SET';
    top.negated = false;
    top.inBetween = false;
    top.previousWord = upper;
    return;
  }
  if (CLAUSE_WORDS.has(upper)) {
    top.clause = upper;
  }
  if (upper === 'BETWEEN') {
    top.inBetween = true;
  } else if (upper === 'AND' && top.inBetween) {
    top.inBetween = false;
  } else if (NEGATION_RESET_WORDS.has(upper)) {
    top.negated = false;
    top.inBetween = false;
  } else if (upper === 'NOT' && top.previousWord !== 'IS') {
    if (!NON_PREFIX_NOT_FOLLOWERS.has(nextWord)) {
      top.negated = true;
    }
  }
  top.previousWord = upper;
};

/**
 * Walk scanned executable tokens up to `tokenLimit` to determine whether the anchor sits
 * inside a boolean `NOT` in its own WHERE clause and identify its enclosing SQL clause.
 */
export const analyzeTokenPosition = (
  tokens: readonly SqlToken[],
  tokenLimit: number,
): SqlPositionContext => {
  const stack: Frame[] = [newFrame()];

  for (let idx = 0; idx < tokenLimit; idx++) {
    const token = tokens[idx];
    if (!token) continue;
    const top = stack[stack.length - 1];

    if (token.kind === 'punct') {
      if (token.text === '(') {
        stack.push(newFrame());
        continue;
      }
      if (token.text === ')') {
        if (stack.length > 1) stack.pop();
        const parent = stack[stack.length - 1];
        if (parent) parent.previousWord = '';
        continue;
      }
      if (top) {
        if (token.text === ',') {
          top.negated = false;
          top.inBetween = false;
        }
        top.previousWord = '';
      }
      continue;
    }

    if (token.kind === 'word') {
      const next = idx + 1 < tokenLimit ? wordUpper(tokens[idx + 1]) : '';
      applyKeyword(stack, token.text.toUpperCase(), next);
      continue;
    }

    if (top) top.previousWord = '';
  }

  let negated = false;
  let clause = '';
  for (let idx = stack.length - 1; idx >= 0; idx--) {
    const frame = stack[idx];
    if (!frame) continue;
    if (!clause && frame.clause) clause = frame.clause;
    if (frame.negated) negated = true;
    if ((negated && clause) || frame.isSubquery) break;
  }

  return { negated, clause };
};

export const analyzeSqlPosition = (
  sql: string,
  offset: number,
  provider: RawWhereProvider,
): SqlPositionContext => {
  const { tokens } = scanQuery(sql.slice(0, offset), provider);
  return analyzeTokenPosition(tokens, tokens.length);
};
