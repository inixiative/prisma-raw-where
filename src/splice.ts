import type { ArgType, SqlQuery } from '@prisma/driver-adapter-utils';
import { RawWhereError } from './errors';
import { isNegatedInWhere } from './negation';
import { rawWhereSpecForSentinel, SENTINEL_PREFIX } from './registry';
import type { RawWhereSpec } from './types';

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const STRING_ARG_TYPE: ArgType = { arity: 'scalar', scalarType: 'string' };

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

const ciWord = (word: string): string =>
  word.replace(/[a-z]/gi, (ch) => `[${ch.toLowerCase()}${ch.toUpperCase()}]`);

const ciPhrase = (phrase: string): string => phrase.split(' ').map(ciWord).join('\\s+');

// why: match only PostgreSQL's closed set of multi-word SQL standard type names plus single
// (optionally schema-qualified) type identifiers so `$1::uuid AND ...` never swallows `AND`/`OR`/`ORDER`.
const MULTI_WORD_PG_TYPE = [
  ciPhrase('character varying'),
  ciPhrase('double precision'),
  ciPhrase('bit varying'),
  `${ciWord('timestamp')}(?:\\s*\\(\\s*\\d+\\s*\\))?\\s+(?:${ciWord('with')}|${ciWord('without')})\\s+${ciPhrase('time zone')}`,
  `${ciWord('time')}(?:\\s*\\(\\s*\\d+\\s*\\))?\\s+(?:${ciWord('with')}|${ciWord('without')})\\s+${ciPhrase('time zone')}`,
  `${ciWord('national')}\\s+(?:${ciWord('character')}|${ciWord('char')})(?:\\s+${ciWord('varying')})?`,
].join('|');

const SINGLE_PG_TYPE =
  '(?:(?:"(?:[^"]|"")+"|[a-zA-Z_][\\w$]*)(?:\\.(?:"(?:[^"]|"")+"|[a-zA-Z_][\\w$]*))?)';

const PG_TYPE_NAME = `(?:(?:${MULTI_WORD_PG_TYPE}|${SINGLE_PG_TYPE})(?:\\s*\\(\\s*\\d+(?:\\s*,\\s*\\d+)?\\s*\\))?(?:\\s*\\[\\s*\\])*)`;

// why: locates Prisma's emitted `<qualifier>."<anchorColumn>" = $k` by parameter index while
// tolerating balanced parens and multi-word / parameterized Postgres casts (`::character varying(36)`, `CAST($1 AS varchar(255))`).
const anchorPredicatePatternFor = (anchorColumn: string, paramNumber: number): RegExp => {
  const identifier = '"(?:[^"]|"")+"';
  const qualifier = `(${identifier}(?:\\.${identifier})?)`;
  const quotedColumn = `"${escapeRegExp(anchorColumn.replace(/"/g, '""'))}"`;
  const lhs = `(?:\\(\\s*${qualifier}\\.${quotedColumn}\\s*\\)|${qualifier}\\.${quotedColumn})`;
  const param = `(?:${ciWord('CAST')}\\(\\s*\\$${paramNumber}(?!\\d)\\s+${ciWord('AS')}\\s+${PG_TYPE_NAME}\\s*\\)|\\$${paramNumber}(?!\\d)(?:::${PG_TYPE_NAME})?)`;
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
