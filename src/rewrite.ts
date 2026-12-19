import type { ArgType, SqlQuery } from '@prisma/driver-adapter-utils';
import { isDigit, tokenIdentifierName, tokenize } from './dialects/shared';
import type { SqlDialect, SqlToken } from './dialects/types';
import { RawWhereError, rawWhereLabelPrefix } from './errors';
import { CAPABILITY_PREFIX, isCapabilityString, isPlainObject } from './tokens';
import type { RawWhereSpec } from './types';

const ALLOWED_CLAUSES = new Set(['WHERE', 'HAVING', 'ON']);
const CLAUSE_KEYWORDS = new Set([
  'SELECT',
  'FROM',
  'WHERE',
  'SET',
  'HAVING',
  'ON',
  'VALUES',
  'ORDER',
  'GROUP',
  'LIMIT',
  'OFFSET',
  'RETURNING',
]);
const STRING_ARG_TYPE: ArgType = { arity: 'scalar', scalarType: 'string' };

const VALIDATED_FRAGMENTS = new WeakMap<SqlDialect, WeakSet<RawWhereSpec>>();

const hasActiveCapabilitySubstring = (
  value: unknown,
  active: ReadonlyMap<string, RawWhereSpec>,
): boolean => {
  if (typeof value === 'string') {
    if (!value.includes(CAPABILITY_PREFIX)) return false;
    for (const capability of active.keys()) {
      if (value.includes(capability)) return true;
    }
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasActiveCapabilitySubstring(item, active));
  }
  if (isPlainObject(value)) {
    return Object.values(value).some((entry) => hasActiveCapabilitySubstring(entry, active));
  }
  return false;
};

const hasCapabilityInArray = (value: unknown): boolean => {
  if (isCapabilityString(value)) return true;
  if (Array.isArray(value)) return value.some(hasCapabilityInArray);
  return false;
};

const validateFragmentChunks = (spec: RawWhereSpec, dialect: SqlDialect): void => {
  let validatedForDialect = VALIDATED_FRAGMENTS.get(dialect);
  if (validatedForDialect?.has(spec)) return;

  const label = rawWhereLabelPrefix(spec.name);
  for (let i = 0; i < spec.strings.length; i++) {
    const chunk = spec.strings[i] ?? '';
    const tokens = tokenize(chunk, dialect, {
      errorCode: 'invalid_fragment',
      label,
      rejectUnclosedLineComment: i < spec.strings.length - 1,
      isFragment: true,
    });
    for (const token of tokens) {
      if (token.kind === 'param') {
        throw new RawWhereError(
          'invalid_fragment',
          `${label}raw SQL fragment must not contain bare parameter placeholder '${token.text}'; interpolate values via Prisma.sql instead`,
        );
      }
    }
  }

  if (!validatedForDialect) {
    validatedForDialect = new WeakSet<RawWhereSpec>();
    VALIDATED_FRAGMENTS.set(dialect, validatedForDialect);
  }
  validatedForDialect.add(spec);
};

type AnchorMatch = {
  readonly matchStart: number;
  readonly afterTokenIndex: number;
  readonly qualifier: string;
  readonly inCastCall: boolean;
};

const matchAnchorComparison = (
  sql: string,
  tokens: readonly SqlToken[],
  parameterTokenIndex: number,
  spec: RawWhereSpec,
  dialect: SqlDialect,
): AnchorMatch => {
  const label = rawWhereLabelPrefix(spec.name);
  let cursor = parameterTokenIndex - 1;
  let inCastCall = false;

  if (
    tokens[cursor]?.kind === 'punct' &&
    tokens[cursor]?.text === '(' &&
    tokens[cursor - 1]?.kind === 'word' &&
    tokens[cursor - 1]?.text.toUpperCase() === 'CAST'
  ) {
    inCastCall = true;
    cursor -= 2;
  }

  if (tokens[cursor]?.kind !== 'punct' || tokens[cursor]?.text !== '=') {
    throw new RawWhereError(
      'pattern_mismatch',
      `${label}expected equality (=) before rawWhere placeholder on anchor column '${spec.anchorColumn}'`,
    );
  }
  cursor--;

  const columnName = tokenIdentifierName(tokens[cursor]);
  if (columnName !== spec.anchorColumn) {
    throw new RawWhereError(
      'pattern_mismatch',
      `${label}expected anchor column '${spec.anchorColumn}' before '=', found '${columnName ?? '<none>'}'`,
    );
  }
  cursor--;

  if (tokens[cursor]?.kind !== 'punct' || tokens[cursor]?.text !== '.') {
    throw new RawWhereError(
      'pattern_mismatch',
      `${label}expected table-qualified anchor column '${spec.anchorColumn}'`,
    );
  }
  const qualifierEnd = tokens[cursor]?.start ?? 0;
  cursor--;

  if (tokenIdentifierName(tokens[cursor]) === undefined) {
    throw new RawWhereError('pattern_mismatch', `${label}missing table qualifier before '.'`);
  }
  let qualifierStartTokenIndex = cursor;
  while (
    tokens[qualifierStartTokenIndex - 1]?.kind === 'punct' &&
    tokens[qualifierStartTokenIndex - 1]?.text === '.' &&
    tokenIdentifierName(tokens[qualifierStartTokenIndex - 2]) !== undefined
  ) {
    qualifierStartTokenIndex -= 2;
  }

  const afterTokenIndex = dialect.skipTrailingCast(tokens, parameterTokenIndex + 1, inCastCall);
  if (afterTokenIndex === -1) {
    throw new RawWhereError(
      'pattern_mismatch',
      `${label}invalid or unclosed cast suffix after placeholder`,
    );
  }

  const qualifierStart = tokens[qualifierStartTokenIndex]?.start ?? 0;
  return {
    matchStart: qualifierStart,
    afterTokenIndex,
    qualifier: sql.slice(qualifierStart, qualifierEnd),
    inCastCall,
  };
};

type ScopeFrame = {
  readonly outerClause: string;
  readonly outerNegated: boolean;
};

/**
 * Single-pass left-to-right SQL rewriter: recognizes capability placeholders inside
 * `WHERE`/`HAVING`/`ON`, splices their parameterized predicates with the real table
 * qualifier, wraps negated positions for 2VL NULL safety, and rebuilds `args`/`argTypes`.
 */
export const rewriteQuery = (
  query: SqlQuery,
  active: ReadonlyMap<string, RawWhereSpec>,
  dialect: SqlDialect,
): SqlQuery => {
  const args = query.args;
  const argTypes = query.argTypes;

  // Fast path: zero allocations when no capability appears anywhere in args.
  let hasAny = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (isCapabilityString(arg)) {
      if (!active.has(arg)) {
        throw new RawWhereError(
          'unspliced_capability',
          `Parameter #${i + 1} carries an unknown or expired rawWhere capability`,
        );
      }
      hasAny = true;
    } else if (Array.isArray(arg) && hasCapabilityInArray(arg)) {
      throw new RawWhereError(
        'unspliced_capability',
        `Parameter #${i + 1} contains a rawWhere capability inside an array parameter`,
      );
    } else if (active.size > 0 && hasActiveCapabilitySubstring(arg, active)) {
      throw new RawWhereError(
        'unspliced_capability',
        `Parameter #${i + 1} embeds an active rawWhere capability inside a non-predicate value`,
      );
    }
  }
  if (!hasAny) return query;

  const tokens = tokenize(query.sql, dialect, { errorCode: 'pattern_mismatch', label: '' });

  const outSql: string[] = [];
  const outArgs: unknown[] = [];
  const outArgTypes: ArgType[] = [];
  const renumberedPlaceholders = new Map<number, string>();
  const splicedArgIndices = new Set<number>();

  const emitParam = (value: unknown, argType: ArgType): string => {
    outArgs.push(value);
    outArgTypes.push(argType);
    return dialect.placeholder(outArgs.length);
  };

  let cursor = 0;
  let positionalOrdinal = 0;
  let clause = 'OTHER';
  let negated = false;
  let pendingNot = false;
  const frames: ScopeFrame[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;

    if (token.kind === 'word') {
      const upper = token.text.toUpperCase();
      if (upper === 'NOT') {
        pendingNot = !pendingNot;
        continue;
      }
      if (upper === 'AND' || upper === 'OR') {
        pendingNot = false;
        continue;
      }
      if (CLAUSE_KEYWORDS.has(upper)) {
        clause = upper;
        pendingNot = false;
        // Every subquery (`EXISTS (SELECT ...)`, `IN (SELECT ...)`) resets negation at `SELECT`.
        if (upper === 'SELECT' && frames.length > 0) {
          negated = false;
        }
        continue;
      }
      continue;
    }

    if (token.kind === 'punct' && token.text === '(') {
      frames.push({ outerClause: clause, outerNegated: negated });
      if (pendingNot) {
        negated = !negated;
      }
      pendingNot = false;
      continue;
    }

    if (token.kind === 'punct' && token.text === ')') {
      const frame = frames.pop();
      if (frame) {
        clause = frame.outerClause;
        negated = frame.outerNegated;
      }
      pendingNot = false;
      continue;
    }

    if (token.kind !== 'param') continue;

    const argIndex = dialect.numbered ? (token.paramIndex ?? -1) : positionalOrdinal++;
    if (argIndex < 0 || argIndex >= args.length) {
      throw new RawWhereError(
        'pattern_mismatch',
        `SQL placeholder '${token.text}' references out-of-range parameter #${argIndex + 1} (args.length=${args.length})`,
      );
    }

    const argValue = args[argIndex];
    const spec = isCapabilityString(argValue) ? active.get(argValue) : undefined;

    if (!spec) {
      outSql.push(query.sql.slice(cursor, token.start));
      const existing = dialect.numbered ? renumberedPlaceholders.get(argIndex) : undefined;
      if (existing !== undefined) {
        outSql.push(existing);
      } else {
        const placeholder = emitParam(argValue, argTypes[argIndex] ?? STRING_ARG_TYPE);
        if (dialect.numbered) renumberedPlaceholders.set(argIndex, placeholder);
        outSql.push(placeholder);
      }
      cursor = token.end;
      continue;
    }

    const label = rawWhereLabelPrefix(spec.name);
    if (!ALLOWED_CLAUSES.has(clause)) {
      throw new RawWhereError(
        'pattern_mismatch',
        `${label}rawWhere predicate is only permitted in WHERE, HAVING, or ON clauses (found in ${clause})`,
      );
    }

    validateFragmentChunks(spec, dialect);
    const match = matchAnchorComparison(query.sql, tokens, i, spec, dialect);
    if (match.matchStart < cursor) {
      throw new RawWhereError(
        'pattern_mismatch',
        `${label}overlapping rawWhere replacement span at offset ${match.matchStart}`,
      );
    }

    // Reconcile the ScopeFrame pushed when the loop passed `CAST(`'s opening paren,
    // because advancing `i` past `match.afterTokenIndex` skips its closing `)`.
    if (match.inCastCall) {
      const castFrame = frames.pop();
      if (castFrame) {
        clause = castFrame.outerClause;
        negated = castFrame.outerNegated;
      }
    }

    outSql.push(query.sql.slice(cursor, match.matchStart));

    let rendered = spec.strings[0] ?? '';
    for (let p = 0; p < spec.params.length; p++) {
      const param = spec.params[p];
      if (!param) continue;
      const nextChunk = spec.strings[p + 1] ?? '';
      if (param.kind === 'self') {
        rendered += match.qualifier;
      } else if (param.kind === 'identifier') {
        rendered += dialect.quoteIdentifier(param.name);
      } else if (param.kind === 'column') {
        rendered += `${match.qualifier}.${dialect.quoteIdentifier(param.name)}`;
      } else {
        const adapted = dialect.adaptParam(param.value, param.argType, label);
        const placeholder = emitParam(adapted.value, adapted.argType);
        if (
          dialect.placeholderConsumesDigits &&
          nextChunk.length > 0 &&
          isDigit(nextChunk[0] ?? '')
        ) {
          throw new RawWhereError(
            'invalid_fragment',
            `${label}interpolated value placeholder '${placeholder}' cannot be immediately followed by a digit in SQL fragment`,
          );
        }
        rendered += placeholder;
      }
      rendered += nextChunk;
    }

    const isNegatedPosition = negated !== pendingNot;
    outSql.push(isNegatedPosition ? dialect.wrapNegated(rendered) : `(\n${rendered}\n)`);

    splicedArgIndices.add(argIndex);
    pendingNot = false;
    cursor = tokens[match.afterTokenIndex - 1]?.end ?? token.end;
    i = match.afterTokenIndex - 1;
  }

  if (!dialect.numbered && positionalOrdinal !== args.length) {
    throw new RawWhereError(
      'pattern_mismatch',
      `Positional placeholder count (${positionalOrdinal}) does not match args.length (${args.length})`,
    );
  }
  for (let i = 0; i < args.length; i++) {
    if (isCapabilityString(args[i]) && !splicedArgIndices.has(i)) {
      throw new RawWhereError(
        'unspliced_capability',
        `rawWhere capability at parameter #${i + 1} was not spliced into SQL`,
      );
    }
  }

  outSql.push(query.sql.slice(cursor));
  return { ...query, sql: outSql.join(''), args: outArgs, argTypes: outArgTypes };
};
