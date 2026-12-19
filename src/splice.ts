import type { ArgType, SqlQuery } from '@prisma/driver-adapter-utils';
import { RawWhereError } from './errors';
import { rawWhereSpecForSentinel, SENTINEL_PREFIX } from './registry';
import type { RawWhereSpec } from './types';

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const STRING_ARG_TYPE: ArgType = { arity: 'scalar', scalarType: 'string' };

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
]);

const NON_PREFIX_NOT_FOLLOWERS = new Set(['IN', 'LIKE', 'ILIKE', 'BETWEEN', 'SIMILAR']);

const isWordStart = (code: number): boolean =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;

const isIdentPart = (code: number): boolean => isWordStart(code) || (code >= 48 && code <= 57);

const isWordPart = (code: number): boolean => isIdentPart(code) || code === 36;

const skipBlockComment = (sql: string, start: number, limit: number): number => {
  let i = start + 2;
  let depth = 1;
  while (i < limit && depth > 0) {
    if (sql[i] === '/' && sql[i + 1] === '*') {
      depth++;
      i += 2;
    } else if (sql[i] === '*' && sql[i + 1] === '/') {
      depth--;
      i += 2;
    } else {
      i++;
    }
  }
  return Math.min(limit, i);
};

const matchDollarQuoteTag = (sql: string, start: number, limit: number): string | null => {
  if (sql[start] !== '$') return null;
  let j = start + 1;
  if (j < limit && sql[j] === '$') return '$$';
  if (j >= limit || !isWordStart(sql.charCodeAt(j))) return null;
  j++;
  while (j < limit && isIdentPart(sql.charCodeAt(j))) j++;
  return j < limit && sql[j] === '$' ? sql.slice(start, j + 1) : null;
};

const skipWhitespaceAndComments = (sql: string, start: number, limit: number): number => {
  let i = start;
  while (i < limit) {
    const ch = sql[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < limit && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i = skipBlockComment(sql, i, limit);
      continue;
    }
    break;
  }
  return i;
};

const peekNextWord = (sql: string, start: number, limit: number): string => {
  const i = skipWhitespaceAndComments(sql, start, limit);
  if (i >= limit || !isWordStart(sql.charCodeAt(i))) return '';
  let end = i + 1;
  while (end < limit && isWordPart(sql.charCodeAt(end))) end++;
  return sql.slice(i, end).toUpperCase();
};

// why: `(expr) IS TRUE` forces Postgres to abandon B-tree, GIN, and EXISTS semi-join indexes
// for a Seq Scan, yet positive WHERE positions already treat SQL NULL as falsy. Only predicates
// inside a boolean `NOT` in the same WHERE clause (NOT, every, isNot) need `IS TRUE` for 2VL.
export const isNegatedInWhere = (sql: string, offset: number): boolean => {
  type Frame = {
    isSubquery: boolean;
    isCase: boolean;
    negated: boolean;
    inBetween: boolean;
    previousWord: string;
  };
  const stack: Frame[] = [
    { isSubquery: false, isCase: false, negated: false, inBetween: false, previousWord: '' },
  ];

  let i = 0;
  while (i < offset) {
    const ch = sql[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < offset && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i = skipBlockComment(sql, i, offset);
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const isEscapeString =
        quote === "'" &&
        i > 0 &&
        (sql[i - 1] === 'E' || sql[i - 1] === 'e') &&
        (i === 1 || !isWordPart(sql.charCodeAt(i - 2)));
      i++;
      while (i < offset) {
        if (isEscapeString && sql[i] === '\\') {
          i += 2;
          continue;
        }
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      const top = stack[stack.length - 1];
      if (top) top.previousWord = '';
      continue;
    }
    if (ch === '$') {
      const tag = matchDollarQuoteTag(sql, i, offset);
      if (tag !== null) {
        const close = sql.indexOf(tag, i + tag.length);
        i = close === -1 || close >= offset ? offset : close + tag.length;
        const top = stack[stack.length - 1];
        if (top) top.previousWord = '';
        continue;
      }
    }
    if (ch === '(') {
      stack.push({
        isSubquery: false,
        isCase: false,
        negated: false,
        inBetween: false,
        previousWord: '',
      });
      i++;
      continue;
    }
    if (ch === ')') {
      if (stack.length > 1) stack.pop();
      const top = stack[stack.length - 1];
      if (top) top.previousWord = '';
      i++;
      continue;
    }
    if (isWordStart(sql.charCodeAt(i))) {
      let end = i + 1;
      while (end < offset && isWordPart(sql.charCodeAt(end))) end++;
      const upper = sql.slice(i, end).toUpperCase();
      if (upper === 'CASE') {
        stack.push({
          isSubquery: false,
          isCase: true,
          negated: false,
          inBetween: false,
          previousWord: upper,
        });
      } else if (upper === 'END') {
        for (let idx = stack.length - 1; idx > 0; idx--) {
          if (stack[idx]?.isCase) {
            stack.length = idx;
            break;
          }
        }
        const top = stack[stack.length - 1];
        if (top) top.previousWord = '';
      } else {
        const top = stack[stack.length - 1];
        if (top) {
          if (stack.length > 1 && !top.isCase && (upper === 'SELECT' || upper === 'WITH')) {
            top.isSubquery = true;
          }
          if (upper === 'BETWEEN') {
            top.inBetween = true;
          } else if (upper === 'AND' && top.inBetween) {
            top.inBetween = false;
          } else if (upper === 'WHEN' || upper === 'THEN' || upper === 'ELSE') {
            top.negated = false;
            top.inBetween = false;
          } else if (NEGATION_RESET_WORDS.has(upper)) {
            top.negated = false;
            top.inBetween = false;
          } else if (upper === 'NOT' && top.previousWord !== 'IS') {
            const next = peekNextWord(sql, end, offset);
            if (!NON_PREFIX_NOT_FOLLOWERS.has(next)) top.negated = true;
          }
          top.previousWord = upper;
        }
      }
      i = end;
      continue;
    }
    const top = stack[stack.length - 1];
    if (top) {
      if (ch === ',') {
        top.negated = false;
        top.inBetween = false;
      }
      top.previousWord = '';
    }
    i++;
  }

  for (let idx = stack.length - 1; idx >= 0; idx--) {
    const frame = stack[idx];
    if (!frame) continue;
    if (frame.negated) return true;
    if (frame.isSubquery) return false;
  }
  return false;
};

const hasSentinelAnywhere = (args: readonly unknown[]): boolean => {
  for (const arg of args) {
    if (typeof arg === 'string' && arg.startsWith(SENTINEL_PREFIX)) return true;
    if (Array.isArray(arg) && hasSentinelAnywhere(arg)) return true;
  }
  return false;
};

const assertNoUnsplicedSentinelInArray = (arg: unknown, index: number): void => {
  if (!Array.isArray(arg)) return;
  for (const item of arg) {
    if (typeof item === 'string' && item.startsWith(SENTINEL_PREFIX)) {
      throw new RawWhereError(
        'unspliced_sentinel',
        `Argument $${index + 1} contains an unspliced rawWhere sentinel inside an array parameter`,
      );
    }
    if (Array.isArray(item)) assertNoUnsplicedSentinelInArray(item, index);
  }
};

// why: locates Prisma's emitted `<qualifier>."<anchorColumn>" = $k` by parameter index while
// tolerating balanced parens and multi-word / parameterized Postgres casts (`::character varying(36)`, `CAST($1 AS varchar(255))`).
const anchorPredicatePatternFor = (anchorColumn: string, paramNumber: number): RegExp => {
  const identifier = '"(?:[^"]|"")+"';
  const qualifier = `(${identifier}(?:\\.${identifier})?)`;
  const quotedColumn = `"${escapeRegExp(anchorColumn.replace(/"/g, '""'))}"`;
  const lhs = `(?:\\(\\s*${qualifier}\\.${quotedColumn}\\s*\\)|${qualifier}\\.${quotedColumn})`;
  const pgTypeName =
    '(?:[a-zA-Z_][\\w."]*(?:\\s+[a-zA-Z_][\\w]*)*)(?:\\s*\\(\\s*\\d+(?:\\s*,\\s*\\d+)?\\s*\\))?(?:\\s*\\[\\])?';
  const param = `(?:CAST\\(\\s*\\$${paramNumber}(?!\\d)\\s+AS\\s+${pgTypeName}\\s*\\)|\\$${paramNumber}(?!\\d)(?:::${pgTypeName})?)`;
  const rhs = `(?:\\(\\s*${param}\\s*\\)|${param})`;
  return new RegExp(`${lhs}\\s*=\\s*${rhs}`, 'g');
};

const paramReferenceCount = (sql: string, paramNumber: number): number =>
  [...sql.matchAll(new RegExp(`\\$${paramNumber}(?!\\d)`, 'g'))].length;

const renderSpec = (
  spec: RawWhereSpec,
  qualifier: string,
  nextArgs: unknown[],
  nextArgTypes: ArgType[],
): string => {
  let out = spec.strings[0] ?? '';
  for (let i = 0; i < spec.params.length; i++) {
    const param = spec.params[i];
    if (!param) continue;
    if (param.kind === 'self') {
      out += qualifier;
    } else {
      nextArgs.push(param.value);
      nextArgTypes.push(param.argType);
      out += `$${nextArgs.length}`;
    }
    out += spec.strings[i + 1] ?? '';
  }
  return out;
};

type PlannedSplice = {
  readonly argIndex: number;
  readonly paramNumber: number;
  readonly start: number;
  readonly end: number;
  readonly qualifier: string;
  readonly negated: boolean;
  readonly spec: RawWhereSpec;
};

/**
 * Inspect a Prisma 7 `SqlQuery`, splicing any registered rawWhere sentinel
 * arguments directly into the SQL `WHERE` expression. Throws loudly on any
 * unrecognized or unlocatable sentinel before the query can reach Postgres.
 */
export const spliceQuery = (query: SqlQuery): SqlQuery => {
  if (!query.args.length || !hasSentinelAnywhere(query.args)) return query;

  const planned: PlannedSplice[] = [];

  for (let i = 0; i < query.args.length; i++) {
    const arg = query.args[i];
    if (Array.isArray(arg)) {
      assertNoUnsplicedSentinelInArray(arg, i);
      continue;
    }
    if (typeof arg !== 'string' || !arg.startsWith(SENTINEL_PREFIX)) continue;

    const spec = rawWhereSpecForSentinel(arg);
    if (!spec) {
      throw new RawWhereError(
        'unspliced_sentinel',
        `Unregistered rawWhere sentinel at parameter $${i + 1}; refusing to execute query`,
      );
    }

    const paramNumber = i + 1;
    const totalRefs = paramReferenceCount(query.sql, paramNumber);
    const pattern = anchorPredicatePatternFor(spec.anchorColumn, paramNumber);
    const matches = [...query.sql.matchAll(pattern)];

    if (matches.length !== 1 || totalRefs !== 1) {
      const label = spec.name ? `'${spec.name}'` : 'anonymous';
      throw new RawWhereError(
        'pattern_mismatch',
        `rawWhere(${label}): expected exactly 1 predicate matching <qualifier>."${spec.anchorColumn}" = $${paramNumber} (found ${matches.length} predicate matches, ${totalRefs} total $${paramNumber} references). Refusing to execute unspliced SQL.`,
      );
    }

    const match = matches[0];
    const qualifier = match?.[1] ?? match?.[2];
    if (!match || !qualifier || match.index === undefined) {
      const label = spec.name ? `'${spec.name}'` : 'anonymous';
      throw new RawWhereError(
        'pattern_mismatch',
        `rawWhere(${label}): matched parameter $${paramNumber} without a table qualifier`,
      );
    }

    planned.push({
      argIndex: i,
      paramNumber,
      start: match.index,
      end: match.index + match[0].length,
      qualifier,
      negated: isNegatedInWhere(query.sql, match.index),
      spec,
    });
  }

  planned.sort((a, b) => b.start - a.start);

  let sql = query.sql;
  const nextArgs: unknown[] = [...query.args];
  const nextArgTypes: ArgType[] = [...query.argTypes];

  for (const item of planned) {
    const rendered = renderSpec(item.spec, item.qualifier, nextArgs, nextArgTypes);
    // why: keep $k referenced as text (constant-folded by Postgres) to preserve placeholder numbering,
    // guard trailing `--` comments with newlines, and apply `IS TRUE` only under boolean `NOT` so
    // positive predicates keep full B-tree, GIN, and EXISTS semi-join index usage.
    const body = item.negated ? `((\n${rendered}\n) IS TRUE)` : `(\n${rendered}\n)`;
    const replacement = `($${item.paramNumber}::text IS NOT NULL AND ${body})`;
    sql = sql.slice(0, item.start) + replacement + sql.slice(item.end);
    // why: scrub live sentinel token so Postgres logs never see it and double-wrapped adapters stay idempotent.
    nextArgs[item.argIndex] = '';
    nextArgTypes[item.argIndex] = STRING_ARG_TYPE;
  }

  return { ...query, sql, args: nextArgs, argTypes: nextArgTypes };
};
