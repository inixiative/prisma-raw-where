import type { ArgType, SqlQuery } from '@prisma/driver-adapter-utils';
import { RawWhereError, rawWhereLabelPrefix } from './errors';
import { isSentinelString, rawWhereSpecForSentinel } from './registry';
import {
  analyzeTokenPosition,
  matchAnchorAt,
  type ScannedQuery,
  scanQuery,
  validateFragmentSql,
} from './sqlScan';
import type { NormalizedParam, RawWhereProvider, RawWhereSpec } from './types';

const STRING_ARG_TYPE: ArgType = { arity: 'scalar', scalarType: 'string' };

const SQLITE_INT64_MIN = -9223372036854775808n;
const SQLITE_INT64_MAX = 9223372036854775807n;

const ALLOWED_ANCHOR_CLAUSES = new Set(['WHERE', 'HAVING', 'ON']);

const IDENTIFIER_QUOTERS: Record<RawWhereProvider, (name: string) => string> = {
  postgres: (name) => `"${name.replace(/"/g, '""')}"`,
  mysql: (name) => `\`${name.replace(/`/g, '``')}\``,
  sqlite: (name) => `"${name.replace(/"/g, '""')}"`,
};

const NEGATED_WRAPPERS: Record<RawWhereProvider, (rendered: string) => string> = {
  postgres: (rendered) => `((\n${rendered}\n) IS TRUE)`,
  mysql: (rendered) => `((\n${rendered}\n) IS TRUE)`,
  // why: SQLite permits a column named `true` to shadow the `TRUE` keyword in `IS TRUE`,
  // so SQLite uses `COALESCE((pred), 0)` to force NULL → falsy under `NOT`.
  sqlite: (rendered) => `COALESCE((\n${rendered}\n), 0)`,
};

const hasSentinelAnywhere = (args: readonly unknown[]): boolean => {
  for (const arg of args) {
    if (isSentinelString(arg)) return true;
    if (Array.isArray(arg) && hasSentinelAnywhere(arg)) return true;
  }
  return false;
};

const assertNoUnsplicedSentinelInArray = (arg: unknown, index: number): void => {
  if (Array.isArray(arg) && hasSentinelAnywhere(arg)) {
    throw new RawWhereError(
      'unspliced_sentinel',
      `Parameter #${index + 1} contains an unspliced rawWhere sentinel inside an array parameter`,
    );
  }
};

const quoteIdentifier = (name: string, provider: RawWhereProvider): string =>
  IDENTIFIER_QUOTERS[provider](name);

const wrapBody = (rendered: string, negated: boolean, provider: RawWhereProvider): string =>
  negated ? NEGATED_WRAPPERS[provider](rendered) : `(\n${rendered}\n)`;

type ValueParam = Extract<NormalizedParam, { readonly kind: 'value' }>;

const encodeParam = (
  param: ValueParam,
  provider: RawWhereProvider,
  name: string | undefined,
): { readonly value: unknown; readonly argType: ArgType } => {
  const label = rawWhereLabelPrefix(name);
  if (param.argType.arity === 'list' && provider !== 'postgres') {
    throw new RawWhereError(
      'invalid_value',
      `${label}array parameters are only supported on PostgreSQL; use Prisma.join(...) for IN lists or JSON.stringify(...) for JSON arrays on ${provider}`,
    );
  }
  if (provider === 'postgres' && param.argType.scalarType === 'datetime') {
    // why: Postgres preserves ISO-8601 + string so non-UTC session TimeZone parses timestamptz as UTC;
    // MySQL/SQLite keep scalarType 'datetime' so each adapter emits its exact wire/timestampFormat form.
    return { value: param.value, argType: { arity: param.argType.arity, scalarType: 'string' } };
  }
  if (provider === 'sqlite' && param.argType.scalarType === 'decimal') {
    throw new RawWhereError(
      'invalid_value',
      `${label}Decimal parameters are refused on SQLite because Prisma's SQLite adapters convert decimals via lossy parseFloat; pass an explicit number or string instead`,
    );
  }
  if (provider === 'sqlite' && param.argType.scalarType === 'bigint') {
    const parsed = BigInt(param.value as string);
    if (parsed < SQLITE_INT64_MIN || parsed > SQLITE_INT64_MAX) {
      throw new RawWhereError(
        'invalid_value',
        `${label}BigInt parameter (${parsed.toString()}) exceeds SQLite's signed 64-bit integer range`,
      );
    }
  }
  return { value: param.value, argType: param.argType };
};

const renderSpec = (
  spec: RawWhereSpec,
  qualifier: string,
  provider: RawWhereProvider,
  argsOut: unknown[],
  argTypesOut: ArgType[],
  nextPlaceholder: (argsLength: number) => string,
): string => {
  let out = spec.strings[0] ?? '';
  for (let i = 0; i < spec.params.length; i++) {
    const param = spec.params[i];
    if (!param) continue;
    if (param.kind === 'self') {
      out += qualifier;
    } else if (param.kind === 'identifier') {
      out += quoteIdentifier(param.name, provider);
    } else {
      const encoded = encodeParam(param, provider, spec.name);
      argsOut.push(encoded.value);
      argTypesOut.push(encoded.argType);
      out += nextPlaceholder(argsOut.length);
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

const assertValidAnchorClause = (
  clause: string,
  spec: RawWhereSpec,
  provider: RawWhereProvider,
): void => {
  if (ALLOWED_ANCHOR_CLAUSES.has(clause)) return;
  const label = rawWhereLabelPrefix(spec.name);
  const clauseLabel = clause || 'unknown';
  throw new RawWhereError(
    'pattern_mismatch',
    `${label}refusing to splice sentinel inside a SQL ${clauseLabel} clause on ${provider}`,
  );
};

const resolvePlaceholderForArg = (
  scanned: ScannedQuery,
  argIndex: number,
  spec: RawWhereSpec,
  provider: RawWhereProvider,
) => {
  const paramNumber = argIndex + 1;
  if (provider === 'postgres') {
    const refs = scanned.placeholders.filter((ph) => ph.paramNumber === paramNumber);
    if (refs.length !== 1 || !refs[0]) {
      throw new RawWhereError(
        'pattern_mismatch',
        `${rawWhereLabelPrefix(spec.name)}expected exactly 1 executable $${paramNumber} reference (found ${refs.length}). Refusing to execute unspliced SQL.`,
      );
    }
    return refs[0];
  }
  const placeholder = scanned.placeholders[argIndex];
  if (!placeholder) {
    throw new RawWhereError(
      'pattern_mismatch',
      `${rawWhereLabelPrefix(spec.name)}missing placeholder for sentinel at parameter #${paramNumber} on ${provider}`,
    );
  }
  return placeholder;
};

const planSplices = (
  query: SqlQuery,
  scanned: ScannedQuery,
  provider: RawWhereProvider,
): PlannedSplice[] => {
  if (provider !== 'postgres' && scanned.placeholders.length !== query.args.length) {
    throw new RawWhereError(
      'pattern_mismatch',
      `rawWhere (${provider}): placeholder count (${scanned.placeholders.length}) does not match query.args.length (${query.args.length}). Refusing to execute unspliced SQL.`,
    );
  }

  const planned: PlannedSplice[] = [];

  for (let i = 0; i < query.args.length; i++) {
    const arg = query.args[i];
    if (Array.isArray(arg)) {
      assertNoUnsplicedSentinelInArray(arg, i);
      continue;
    }
    if (!isSentinelString(arg)) continue;

    const spec = rawWhereSpecForSentinel(arg);
    if (!spec) {
      throw new RawWhereError(
        'unspliced_sentinel',
        `Unregistered rawWhere sentinel at parameter #${i + 1}; refusing to execute query`,
      );
    }

    validateFragmentSql(spec.strings, provider, spec.name);

    const placeholder = resolvePlaceholderForArg(scanned, i, spec, provider);
    const match = matchAnchorAt(
      query.sql,
      scanned.tokens,
      placeholder,
      spec.anchorColumn,
      provider,
    );
    if (!match) {
      const expectedPlaceholder = provider === 'postgres' ? `$${i + 1}` : '?';
      throw new RawWhereError(
        'pattern_mismatch',
        `${rawWhereLabelPrefix(spec.name)}expected predicate matching <qualifier>.${quoteIdentifier(spec.anchorColumn, provider)} = ${expectedPlaceholder} at parameter #${i + 1}. Refusing to execute unspliced SQL.`,
      );
    }

    const position = analyzeTokenPosition(scanned.tokens, match.startTokenIndex);
    assertValidAnchorClause(position.clause, spec, provider);

    planned.push({
      argIndex: i,
      paramNumber: i + 1,
      start: match.start,
      end: match.end,
      qualifier: match.qualifier,
      negated: position.negated,
      spec,
    });
  }

  return planned;
};

const applyPostgresSplices = (query: SqlQuery, planned: PlannedSplice[]): SqlQuery => {
  planned.sort((a, b) => b.start - a.start);

  let sql = query.sql;
  const nextArgs: unknown[] = [...query.args];
  const nextArgTypes: ArgType[] = [...query.argTypes];

  for (const item of planned) {
    const rendered = renderSpec(
      item.spec,
      item.qualifier,
      'postgres',
      nextArgs,
      nextArgTypes,
      (len) => `$${len}`,
    );
    // why: keep $k referenced as text (constant-folded by Postgres) to preserve placeholder numbering,
    // guard trailing `--` comments with newlines, and apply `IS TRUE` only under boolean `NOT` so
    // positive predicates keep full B-tree, GIN, and EXISTS semi-join index usage.
    const body = wrapBody(rendered, item.negated, 'postgres');
    const replacement = `($${item.paramNumber}::text IS NOT NULL AND ${body})`;
    sql = sql.slice(0, item.start) + replacement + sql.slice(item.end);
    // why: scrub live sentinel token so Postgres logs never see it and double-wrapped adapters stay idempotent.
    nextArgs[item.argIndex] = '';
    nextArgTypes[item.argIndex] = STRING_ARG_TYPE;
  }

  return { ...query, sql, args: nextArgs, argTypes: nextArgTypes };
};

const applyPositionalSplices = (
  query: SqlQuery,
  planned: readonly PlannedSplice[],
  provider: 'mysql' | 'sqlite',
): SqlQuery => {
  let outSql = '';
  let sqlCursor = 0;
  let planIdx = 0;
  const outArgs: unknown[] = [];
  const outArgTypes: ArgType[] = [];

  for (let i = 0; i < query.args.length; i++) {
    const item = planned[planIdx];
    if (!item || item.argIndex !== i) {
      outArgs.push(query.args[i]);
      const argType = query.argTypes[i];
      if (argType !== undefined) outArgTypes.push(argType);
      continue;
    }
    planIdx++;

    outSql += query.sql.slice(sqlCursor, item.start);
    const rendered = renderSpec(
      item.spec,
      item.qualifier,
      provider,
      outArgs,
      outArgTypes,
      () => '?',
    );
    outSql += wrapBody(rendered, item.negated, provider);
    sqlCursor = item.end;
  }

  outSql += query.sql.slice(sqlCursor);

  return { ...query, sql: outSql, args: outArgs, argTypes: outArgTypes };
};

const PROVIDER_SPLICERS: Record<
  RawWhereProvider,
  (query: SqlQuery, planned: PlannedSplice[]) => SqlQuery
> = {
  postgres: applyPostgresSplices,
  mysql: (query, planned) => applyPositionalSplices(query, planned, 'mysql'),
  sqlite: (query, planned) => applyPositionalSplices(query, planned, 'sqlite'),
};

/**
 * Inspect a Prisma 7 `SqlQuery`, splicing any registered rawWhere sentinel
 * arguments directly into the SQL `WHERE` expression for `provider`.
 * Throws loudly on any unrecognized or unlocatable sentinel before the query reaches the database.
 */
export const spliceQuery = (query: SqlQuery, provider: RawWhereProvider): SqlQuery => {
  if (!query.args.length || !hasSentinelAnywhere(query.args)) return query;

  if (query.argTypes.length !== query.args.length) {
    throw new RawWhereError(
      'pattern_mismatch',
      `rawWhere (${provider}): query.argTypes.length (${query.argTypes.length}) does not match query.args.length (${query.args.length}). Refusing to execute unspliced SQL.`,
    );
  }

  const scanned = scanQuery(query.sql, provider);
  const planned = planSplices(query, scanned, provider);
  return PROVIDER_SPLICERS[provider](query, planned);
};
