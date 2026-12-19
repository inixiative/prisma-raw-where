import { describe, expect, test } from 'bun:test';
import type {
  ArgType,
  SqlDriverAdapter,
  SqlDriverAdapterFactory,
  SqlQuery,
} from '@prisma/driver-adapter-utils';
import { activeCapabilityCount } from '../src/client';
import { dialectForProviderOrThrow } from '../src/dialects';
import {
  column,
  defineRawWherePredicate,
  fingerprintRawWhereLeaves,
  identifier,
  isRawWhereClient,
  isRawWhereLeaf,
  RawWhereError,
  type RawWhereErrorCode,
  type RawWhereProvider,
  rawWhere,
  rawWhereFingerprint,
  self,
  withRawWhere,
} from '../src/index';
import { leafFilterSpec } from '../src/leaf';
import { rewriteQuery } from '../src/rewrite';
import { CAPABILITY_PREFIX } from '../src/tokens';
import type { RawWhereSpec } from '../src/types';
import { Prisma } from './fixtures/generated/client';

const STRING_TYPE: ArgType = { arity: 'scalar', scalarType: 'string' };
const INT_TYPE: ArgType = { arity: 'scalar', scalarType: 'int' };

const cap = (id: string) => `${CAPABILITY_PREFIX}00000000-0000-4000-8000-${id.padStart(12, '0')}`;

const specOf = (leaf: Record<string, unknown>): RawWhereSpec => {
  const inner = Object.values(leaf)[0];
  const spec = leafFilterSpec(inner);
  if (!spec) throw new Error('expected rawWhere leaf');
  return spec;
};

const rewrite = (
  query: SqlQuery,
  leaves: Record<string, Record<string, unknown>>,
  provider: RawWhereProvider = 'postgres',
): SqlQuery => {
  const active = new Map<string, RawWhereSpec>();
  for (const [key, leaf] of Object.entries(leaves)) {
    active.set(key, specOf(leaf));
  }
  return rewriteQuery(query, active, dialectForProviderOrThrow(provider));
};

const expectRawWhereError = (fn: () => unknown, code: RawWhereErrorCode): RawWhereError => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(RawWhereError);
    expect((error as RawWhereError).code).toBe(code);
    return error as RawWhereError;
  }
  throw new Error(`Expected RawWhereError(${code}) but function succeeded`);
};

describe('rawWhere validation, normalization, and leaf identity', () => {
  test('rejects Prisma.empty and whitespace-only SQL fragments', () => {
    expectRawWhereError(() => rawWhere(Prisma.empty), 'empty_fragment');
    expectRawWhereError(() => rawWhere(Prisma.sql`   \n\t  `), 'empty_fragment');
  });

  test('rejects malformed fragments and invalid options', () => {
    expectRawWhereError(() => rawWhere(null as never), 'invalid_fragment');
    expectRawWhereError(
      () => rawWhere({ strings: ['a'], values: [1] } as never),
      'invalid_fragment',
    );
    expectRawWhereError(
      () => rawWhere({ strings: [123 as never], values: [] } as never),
      'invalid_fragment',
    );
    expectRawWhereError(
      () => rawWhere(Prisma.sql`1 = 1`, { anchorField: '  ' }),
      'invalid_options',
    );
    expectRawWhereError(() => rawWhere(Prisma.sql`1 = 1`, { anchorColumn: '' }), 'invalid_options');
    expectRawWhereError(
      () => defineRawWherePredicate('  ', () => Prisma.sql`1 = 1`),
      'invalid_options',
    );
  });

  test('rejects undefined, sparse arrays, non-finite numbers/Decimals, symbols, functions, Invalid Date, circular/toPostgres objects', () => {
    expectRawWhereError(() => rawWhere(Prisma.sql`x = ${undefined}`), 'invalid_value');
    expectRawWhereError(() => rawWhere(Prisma.sql`x = ${Symbol('other')}`), 'invalid_value');
    expectRawWhereError(() => rawWhere(Prisma.sql`x = ${() => 1}`), 'invalid_value');
    expectRawWhereError(() => rawWhere(Prisma.sql`x = ${Number.NaN}`), 'invalid_value');
    expectRawWhereError(() => rawWhere(Prisma.sql`x = ${Infinity}`), 'invalid_value');
    expectRawWhereError(() => rawWhere(Prisma.sql`x = ${new Date('not-a-date')}`), 'invalid_value');
    expectRawWhereError(
      () => rawWhere(Prisma.sql`x = ${new Prisma.Decimal('NaN')}`),
      'invalid_value',
    );
    expectRawWhereError(() => rawWhere(Prisma.sql`x = ${new Map()}`), 'invalid_value');
    expectRawWhereError(
      () => rawWhere(Prisma.sql`x = ${{ toPostgres: () => 'bad' }}`),
      'invalid_value',
    );
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expectRawWhereError(() => rawWhere(Prisma.sql`x = ${circular}`), 'invalid_value');

    const sparse = new Array(2);
    sparse[0] = 'a';
    expectRawWhereError(() => rawWhere(Prisma.sql`x = ANY(${sparse})`), 'invalid_value');
    expectRawWhereError(() => rawWhere(Prisma.sql`x = ANY(${[self]})`), 'invalid_value');
    expectRawWhereError(() => rawWhere(Prisma.sql`x = ANY(${[column('a')]})`), 'invalid_value');
    expectRawWhereError(() => rawWhere(Prisma.sql`x = ANY(${[identifier('a')]})`), 'invalid_value');
    expectRawWhereError(() => rawWhere(Prisma.sql`x = ANY(${[['nested']]})`), 'invalid_value');
  });

  test('snapshots strings, values, DataView bytes, and plain objects immutably', () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const view = new DataView(bytes.buffer, 1, 2);
    const obj = { tier: 'gold' };
    const strings = ['a = ', ' AND b = ', ''];
    const values: unknown[] = [view, obj];
    const leaf = rawWhere({ strings, values });

    bytes[1] = 99;
    obj.tier = 'mutated';
    strings[0] = 'mutated';
    values[0] = 'mutated';

    const spec = specOf(leaf);
    expect(spec.strings).toEqual(['a = ', ' AND b = ', '']);
    expect(spec.params[0]).toEqual({
      kind: 'value',
      value: new Uint8Array([2, 3]),
      argType: { arity: 'scalar', scalarType: 'bytes' },
    });
    expect(spec.params[1]).toEqual({
      kind: 'value',
      value: '{"tier":"gold"}',
      argType: { arity: 'scalar', scalarType: 'json' },
    });
  });

  test('normalizes Date, Decimal, BigInt, Uint8Array, empty/all-null/typed arrays, column, self, identifier', () => {
    const leaf = rawWhere(
      Prisma.sql`${column('a')} = ${new Date('2026-01-02T03:04:05.000Z')} AND ${self}.${identifier('b')} = ${new Prisma.Decimal('12.34')} AND c = ${42n} AND d = ${true} AND e = ${3.5} AND f = ${null} AND g = ${[]} AND h = ${[null]} AND i = ${[1, null, 2]}`,
    );
    const spec = specOf(leaf);
    expect(spec.params.map((p) => p.kind)).toEqual([
      'column',
      'value',
      'self',
      'identifier',
      'value',
      'value',
      'value',
      'value',
      'value',
      'value',
      'value',
      'value',
    ]);
    const types = spec.params
      .filter((p) => p.kind === 'value')
      .map((p) => (p.kind === 'value' ? `${p.argType.arity}:${p.argType.scalarType}` : ''));
    expect(types).toEqual([
      'scalar:datetime',
      'scalar:decimal',
      'scalar:bigint',
      'scalar:boolean',
      'scalar:float',
      'scalar:string',
      'list:string',
      'list:string',
      'list:int',
    ]);
  });

  test('defineRawWherePredicate supports zero-arg custom anchorField and snapshots options', () => {
    const opts = { anchorField: 'code' as const, anchorColumn: 'item_code' };
    const overLimit = defineRawWherePredicate(
      'over_limit',
      () => Prisma.sql`${column('item_amount')} > ${column('item_limit')}`,
      opts,
    );
    (opts as { anchorColumn: string }).anchorColumn = 'mutated';
    const leaf = overLimit();
    expect(specOf(leaf).anchorColumn).toBe('item_code');
    expect(specOf(leaf).name).toBe('over_limit');
  });

  test('isRawWhereLeaf enforces anchorField match, JSON.stringify and .equals access fail closed', () => {
    const leaf = rawWhere(Prisma.sql`${column('a')} > 1`, { anchorField: 'code' });
    expect(isRawWhereLeaf(leaf)).toBe(true);
    expect(isRawWhereLeaf(leaf.code)).toBe(true);
    expect(isRawWhereLeaf({ id: leaf.code })).toBe(false);
    expect(isRawWhereLeaf({ id: { equals: cap('1') } })).toBe(false);
    expect(isRawWhereLeaf(null)).toBe(false);
    expectRawWhereError(() => JSON.stringify(leaf), 'unwrapped_client');
    expectRawWhereError(() => {
      // @ts-expect-error opaque leaf filters expose no .equals property (TS2339)
      const extracted = leaf.code.equals;
      return extracted;
    }, 'unwrapped_client');
    expectRawWhereError(() => leaf.code.in, 'unwrapped_client');
  });

  test('rejects heterogeneous arrays, unsafe integers, and non-string/null/NUL anchor options; promotes int+float arrays', () => {
    expectRawWhereError(() => rawWhere(Prisma.sql`x = ANY(${[1, '2']})`), 'invalid_value');
    expectRawWhereError(() => rawWhere(Prisma.sql`x = ANY(${[1n, true]})`), 'invalid_value');
    expectRawWhereError(
      () => rawWhere(Prisma.sql`x = ANY(${[new Uint8Array([1]), 'abc']})`),
      'invalid_value',
    );
    expectRawWhereError(
      () => rawWhere(Prisma.sql`x = ${Number.MAX_SAFE_INTEGER + 1}`),
      'invalid_value',
    );
    expectRawWhereError(
      () => rawWhere(Prisma.sql`1 = 1`, { anchorField: 123 as never }),
      'invalid_options',
    );
    expectRawWhereError(
      () => rawWhere(Prisma.sql`1 = 1`, { anchorField: null as never }),
      'invalid_options',
    );
    expectRawWhereError(
      () => rawWhere(Prisma.sql`1 = 1`, { anchorColumn: null as never }),
      'invalid_options',
    );
    expectRawWhereError(
      () => rawWhere(Prisma.sql`1 = 1`, { anchorField: 'id\0bad' }),
      'invalid_options',
    );
    expectRawWhereError(
      () => rawWhere(Prisma.sql`1 = 1`, { anchorColumn: 'col\0bad' }),
      'invalid_options',
    );

    const promoted = rawWhere(Prisma.sql`x = ANY(${[1, 2.5]})`);
    expect(specOf(promoted).params[0]).toEqual({
      kind: 'value',
      value: [1, 2.5],
      argType: { arity: 'list', scalarType: 'float' },
    });
  });

  test('rawWhereFingerprint and fingerprintRawWhereLeaves are deterministic, injective, and __proto__-safe', () => {
    const a = rawWhere(Prisma.sql`${column('name')} <% ${'Phil'}`, { name: 'first' });
    const b = rawWhere(Prisma.sql`${column('name')} <% ${'Phil'}`, { name: 'second' });
    const diffTerm = rawWhere(Prisma.sql`${column('name')} <% ${'Other'}`);
    const diffAnchor = rawWhere(Prisma.sql`${column('name')} <% ${'Phil'}`, {
      anchorField: 'email',
    });
    const withBytes = rawWhere(Prisma.sql`${column('payload')} = ${new Uint8Array([1, 2])}`);
    const withDiffBytes = rawWhere(Prisma.sql`${column('payload')} = ${new Uint8Array([1, 3])}`);

    const fp = rawWhereFingerprint(a);
    expect(fp).toBeDefined();
    expect(rawWhereFingerprint(b)).toBe(fp);
    expect(rawWhereFingerprint(a.id)).toBe(fp);
    expect(rawWhereFingerprint(diffTerm)).not.toBe(fp);
    expect(rawWhereFingerprint(diffAnchor)).not.toBe(fp);
    expect(rawWhereFingerprint(withBytes)).not.toBe(rawWhereFingerprint(withDiffBytes));
    expect(rawWhereFingerprint({ id: { equals: cap('1') } })).toBeUndefined();

    // Unambiguous marker encoding: user-supplied `{ __rawWhere: fp }` and `{ __rawWhere_esc_*: ... }` cannot collide.
    expect(fingerprintRawWhereLeaves({ AND: [a, { deletedAt: null }] })).toEqual(
      fingerprintRawWhereLeaves({ AND: [b, { deletedAt: null }] }),
    );
    expect(fingerprintRawWhereLeaves({ id: a.id })).not.toEqual(
      fingerprintRawWhereLeaves({ id: { __rawWhere: fp } }),
    );
    expect(fingerprintRawWhereLeaves({ __rawWhere: 'x' })).not.toEqual(
      fingerprintRawWhereLeaves({ __rawWhere_esc___rawWhere: 'x' }),
    );

    // __proto__ is preserved as an own property instead of mutating output prototype.
    const withProto = JSON.parse('{"__proto__":{"name":"abc"}}') as Record<string, unknown>;
    const fpEmpty = JSON.stringify(fingerprintRawWhereLeaves({}));
    const fpProto = JSON.stringify(fingerprintRawWhereLeaves(withProto));
    expect(fpProto).not.toBe(fpEmpty);
    expect(fpProto).toBe('{"__proto__":{"name":"abc"}}');
  });
});

describe('rewriteQuery single-pass mechanics and dialect edge cases', () => {
  test('fast-paths queries with no capabilities without copying', () => {
    const query: SqlQuery = {
      sql: 'SELECT "public"."User"."id" FROM "public"."User" WHERE "public"."User"."id" = $1',
      args: ['u-1'],
      argTypes: [STRING_TYPE],
    };
    expect(rewrite(query, {})).toBe(query);
  });

  test('throws unspliced_capability on unknown capability (top-level, array, and active capability embedded in JSON string or plain object)', () => {
    const unknownCap = cap('999');
    expectRawWhereError(
      () =>
        rewrite(
          {
            sql: 'SELECT 1 FROM "public"."User" WHERE "public"."User"."id" = $1',
            args: [unknownCap],
            argTypes: [STRING_TYPE],
          },
          {},
        ),
      'unspliced_capability',
    );
    expectRawWhereError(
      () =>
        rewrite(
          {
            sql: 'SELECT 1 FROM "public"."User" WHERE "public"."User"."id" = ANY($1)',
            args: [[unknownCap]],
            argTypes: [{ arity: 'list', scalarType: 'string' }],
          },
          {},
        ),
      'unspliced_capability',
    );

    // Active capability embedded inside a serialized JSON string or plain object is caught at adapter boundary.
    const activeCap = cap('1');
    const leaf = rawWhere(Prisma.sql`1 = 1`);
    expectRawWhereError(
      () =>
        rewrite(
          {
            sql: 'UPDATE "public"."Event" SET "meta" = $1',
            args: [JSON.stringify({ id: { equals: activeCap } })],
            argTypes: [{ arity: 'scalar', scalarType: 'json' }],
          },
          { [activeCap]: leaf },
        ),
      'unspliced_capability',
    );
    expectRawWhereError(
      () =>
        rewrite(
          {
            sql: 'UPDATE "public"."Event" SET "meta" = $1',
            args: [{ id: { equals: activeCap } }],
            argTypes: [{ arity: 'scalar', scalarType: 'json' }],
          },
          { [activeCap]: leaf },
        ),
      'unspliced_capability',
    );
  });

  test('CAST() inside NOT reconciles ScopeFrame so subsequent negated predicates still get 2VL wrapping', () => {
    const c1 = cap('1');
    const c2 = cap('2');
    const leaf1 = rawWhere(Prisma.sql`${column('score')} > ${10}`);
    const leaf2 = rawWhere(Prisma.sql`${column('cap')} > ${20}`);

    const pg = rewrite(
      {
        sql: 'SELECT "id" FROM "t" WHERE NOT ("t"."id" = CAST($1 AS uuid)) OR NOT ("t"."id" = $2)',
        args: [c1, c2],
        argTypes: [STRING_TYPE, STRING_TYPE],
      },
      { [c1]: leaf1, [c2]: leaf2 },
      'postgres',
    );
    expect(pg.sql.match(/IS TRUE/g)).toHaveLength(2);

    const sqlite = rewrite(
      {
        sql: 'SELECT "id" FROM "t" WHERE NOT ("t"."id" = CAST(? AS TEXT)) OR NOT ("t"."id" = ?)',
        args: [c1, c2],
        argTypes: [STRING_TYPE, STRING_TYPE],
      },
      { [c1]: leaf1, [c2]: leaf2 },
      'sqlite',
    );
    expect(sqlite.sql.match(/COALESCE\(/g)).toHaveLength(2);
  });

  test('enforces dialect-specific lexer rules (PG $01/CR/digit-boundary, SQLite named/numeric/unicode params & CR/digit-boundary, MySQL --/double-quote/executable comments)', () => {
    const c = cap('1');
    const pgQuery = {
      sql: 'SELECT 1 FROM "E" WHERE "E"."id" = $1',
      args: [c],
      argTypes: [STRING_TYPE],
    };
    const sqliteQuery = {
      sql: 'SELECT 1 FROM "E" WHERE "E"."id" = ?',
      args: [c],
      argTypes: [STRING_TYPE],
    };
    const mysqlQuery = {
      sql: 'SELECT 1 FROM `E` WHERE `E`.`id` = ?',
      args: [c],
      argTypes: [STRING_TYPE],
    };

    // Postgres $01 bare placeholder and adjacent digit after generated $1 placeholder
    expectRawWhereError(
      () => rewrite(pgQuery, { [c]: rawWhere(Prisma.sql`${column('a')} = $01`) }, 'postgres'),
      'invalid_fragment',
    );
    expectRawWhereError(
      () =>
        rewrite(pgQuery, { [c]: rawWhere({ strings: ['a = ', '0'], values: [1] }) }, 'postgres'),
      'invalid_fragment',
    );
    // Postgres CR terminates line comment cleanly; SQLite CR does NOT terminate line comment
    const crCommentLeaf = rawWhere({
      strings: ['a = 1 -- cr comment\r AND b = ', ''],
      values: [2],
    });
    const pgCr = rewrite(pgQuery, { [c]: crCommentLeaf }, 'postgres');
    expect(pgCr.args).toEqual([2]);
    expectRawWhereError(
      () => rewrite(sqliteQuery, { [c]: crCommentLeaf }, 'sqlite'),
      'invalid_fragment',
    );

    // SQLite named/numbered/unicode parameters and trailing digit after ? placeholder rejected in fragments
    for (const badSqlite of [
      rawWhere(Prisma.sql`${column('a')} = :name`),
      rawWhere(Prisma.sql`${column('a')} = @name`),
      rawWhere(Prisma.sql`${column('a')} = $name`),
      rawWhere(Prisma.sql`${column('a')} = $1`),
      rawWhere(Prisma.sql`${column('a')} = $::name`),
      rawWhere(Prisma.sql`${column('a')} = @::name`),
      rawWhere(Prisma.sql`${column('a')} = #name`),
      rawWhere(Prisma.sql`${column('a')} = :1`),
      rawWhere(Prisma.sql`${column('a')} = @1`),
      rawWhere(Prisma.sql`${column('a')} = :é`),
      rawWhere(Prisma.sql`${column('a')} = ?123`),
      rawWhere({ strings: ['a = ', '1'], values: [1] }),
    ]) {
      expectRawWhereError(
        () => rewrite(sqliteQuery, { [c]: badSqlite }, 'sqlite'),
        'invalid_fragment',
      );
    }
    // SQLite non-nested block comments end at first */ (so `/* /* */ 1 = 1` is valid, not unclosed)
    const sqliteComment = rewrite(
      sqliteQuery,
      { [c]: rawWhere(Prisma.sql`/* /* */ ${column('a')} = ${1}`) },
      'sqlite',
    );
    expect(sqliteComment.args).toEqual([1]);

    // MySQL executable comments rejected in fragments, `--1` without space is double-minus,
    // and double-quoted strings with backslash escapes do not falsely trigger bare `?` errors.
    expectRawWhereError(
      () =>
        rewrite(mysqlQuery, { [c]: rawWhere(Prisma.sql`/*!50000 ${column('a')} = 1 */`) }, 'mysql'),
      'invalid_fragment',
    );
    const mysqlDoubleMinus = rewrite(
      mysqlQuery,
      { [c]: rawWhere({ strings: ['a = --1 AND b = ', ''], values: [2] }) },
      'mysql',
    );
    expect(mysqlDoubleMinus.args).toEqual([2]);
    const mysqlDoubleQuote = rewrite(
      mysqlQuery,
      { [c]: rawWhere(Prisma.sql`${column('a')} = "hello \\" ?" AND ${column('b')} = ${3}`) },
      'mysql',
    );
    expect(mysqlDoubleQuote.args).toEqual([3]);
    // In Postgres, `--1` IS an unterminated line comment that swallows the following placeholder.
    expectRawWhereError(
      () =>
        rewrite(
          pgQuery,
          { [c]: rawWhere({ strings: ['a = --1 AND b = ', ''], values: [2] }) },
          'postgres',
        ),
      'invalid_fragment',
    );
  });

  test('handles Postgres casts (multi-word, parameterized, array, CAST) and preserves trailing AND/OR/ORDER BY', () => {
    const leaf = rawWhere(Prisma.sql`${column('score')} > ${10}`);
    const c = cap('1');
    const cases: Array<{ sql: string; expectedSuffix: string }> = [
      {
        sql: 'SELECT "id" FROM "public"."UuidRecord" WHERE "public"."UuidRecord"."id" = $1::uuid AND "public"."UuidRecord"."cap" > $2',
        expectedSuffix: ' AND "public"."UuidRecord"."cap" > $2',
      },
      {
        sql: 'SELECT "id" FROM "public"."UuidRecord" WHERE "public"."UuidRecord"."id" = $1::double precision OR "public"."UuidRecord"."cap" > $2',
        expectedSuffix: ' OR "public"."UuidRecord"."cap" > $2',
      },
      {
        sql: 'SELECT "id" FROM "public"."UuidRecord" WHERE "public"."UuidRecord"."id" = $1::timestamp with time zone ORDER BY "id" ASC',
        expectedSuffix: ' ORDER BY "id" ASC',
      },
      {
        sql: 'SELECT "id" FROM "public"."UuidRecord" WHERE "public"."UuidRecord"."id" = CAST($1 AS character varying(36)) AND "cap" = $2',
        expectedSuffix: ' AND "cap" = $2',
      },
      {
        sql: 'SELECT "id" FROM "public"."UuidRecord" WHERE "public"."UuidRecord"."id" = $1::text[] AND "cap" = $2',
        expectedSuffix: ' AND "cap" = $2',
      },
    ];

    for (const item of cases) {
      const hasSecond = item.sql.includes('$2');
      const out = rewrite(
        {
          sql: item.sql,
          args: hasSecond ? [c, 20] : [c],
          argTypes: hasSecond ? [STRING_TYPE, INT_TYPE] : [STRING_TYPE],
        },
        { [c]: leaf },
      );
      expect(out.sql).toContain('"public"."UuidRecord"."score" > $1');
      expect(out.sql.endsWith(item.expectedSuffix)).toBe(true);
      expect(out.args).toEqual(hasSecond ? [10, 20] : [10]);
    }
  });

  test('preserves $&, $$, and $1 inside rendered SQL and handles multiple capabilities cleanly', () => {
    const c1 = cap('1');
    const c2 = cap('2');
    const leaf1 = rawWhere(Prisma.sql`${column('note')} = ${'literal $2 $$ $&'}`);
    const leaf2 = rawWhere(Prisma.sql`${column('score')} > ${5}`);

    const out = rewrite(
      {
        sql: 'SELECT "t1"."id" FROM "public"."Event" AS "t1" WHERE ("t1"."id" = $1 AND "t1"."id" = $2 AND "t1"."tier" = $3)',
        args: [c1, c2, 9],
        argTypes: [STRING_TYPE, STRING_TYPE, INT_TYPE],
      },
      { [c1]: leaf1, [c2]: leaf2 },
    );

    expect(out.sql).toContain('"t1"."note" = $1');
    expect(out.sql).toContain('"t1"."score" > $2');
    expect(out.sql).toContain('"t1"."tier" = $3');
    expect(out.args).toEqual(['literal $2 $$ $&', 5, 9]);
  });

  test('preserves indexes in positive WHERE / EXISTS / NOT EXISTS and enforces 2VL under NOT / double NOT', () => {
    const c = cap('1');
    const leaf = rawWhere(Prisma.sql`${column('spent')} > ${column('budget')}`);

    const positiveSqls = [
      'SELECT "id" FROM "Event" WHERE "public"."Event"."id" = $1',
      'SELECT "id" FROM "Org" WHERE EXISTS (SELECT 1 FROM "Event" WHERE "Event"."id" = $1)',
      'SELECT "id" FROM "Org" WHERE NOT EXISTS (SELECT 1 FROM "Event" WHERE "Event"."id" = $1)',
      'SELECT "id" FROM "Event" WHERE NOT (NOT ("public"."Event"."id" = $1))',
    ];
    for (const sql of positiveSqls) {
      const out = rewrite({ sql, args: [c], argTypes: [STRING_TYPE] }, { [c]: leaf });
      expect(out.sql).not.toContain('IS TRUE');
    }

    const negatedSqls = [
      'SELECT "id" FROM "Event" WHERE NOT ("public"."Event"."id" = $1)',
      'SELECT "id" FROM "Event" WHERE NOT "public"."Event"."id" = $1',
      'SELECT "id" FROM "Org" WHERE NOT EXISTS (SELECT 1 FROM "Event" WHERE NOT ("Event"."id" = $1))',
    ];
    for (const sql of negatedSqls) {
      const pg = rewrite({ sql, args: [c], argTypes: [STRING_TYPE] }, { [c]: leaf }, 'postgres');
      expect(pg.sql).toContain('IS TRUE');

      const sqlite = rewrite(
        { sql: sql.replace('$1', '?'), args: [c], argTypes: [STRING_TYPE] },
        { [c]: leaf },
        'sqlite',
      );
      expect(sqlite.sql).toContain('COALESCE(');
      expect(sqlite.sql).toContain(', 0)');

      const mysql = rewrite(
        {
          sql: sql.replace(/"/g, '`').replace('$1', '?'),
          args: [c],
          argTypes: [STRING_TYPE],
        },
        { [c]: leaf },
        'mysql',
      );
      expect(mysql.sql).toContain('IS TRUE');
    }
  });

  test('fails closed on SET/VALUES/SELECT clauses, wrong anchor column, non-equality ops, and unsafe fragment SQL', () => {
    const c = cap('1');
    const leaf = rawWhere(Prisma.sql`${column('a')} = ${1}`);

    expectRawWhereError(
      () =>
        rewrite(
          { sql: 'UPDATE "User" SET "User"."id" = $1', args: [c], argTypes: [STRING_TYPE] },
          { [c]: leaf },
        ),
      'pattern_mismatch',
    );
    expectRawWhereError(
      () =>
        rewrite(
          { sql: 'SELECT "User"."id" = $1 FROM "User"', args: [c], argTypes: [STRING_TYPE] },
          { [c]: leaf },
        ),
      'pattern_mismatch',
    );
    expectRawWhereError(
      () =>
        rewrite(
          {
            sql: 'SELECT 1 FROM "User" WHERE "User"."other" = $1',
            args: [c],
            argTypes: [STRING_TYPE],
          },
          { [c]: leaf },
        ),
      'pattern_mismatch',
    );
    expectRawWhereError(
      () =>
        rewrite(
          {
            sql: 'SELECT 1 FROM "User" WHERE "User"."id" <> $1',
            args: [c],
            argTypes: [STRING_TYPE],
          },
          { [c]: leaf },
        ),
      'pattern_mismatch',
    );

    const badFragments = [
      rawWhere(Prisma.sql`${column('a')} = $1`),
      rawWhere(Prisma.sql`${column('a')} = 'unclosed`),
      rawWhere(Prisma.sql`${column('a')} = 1 /* unclosed`),
      rawWhere(Prisma.sql`${column('a')} = 1 -- swallows\n AND ${column('b')} = 2`),
    ];
    // Notice the 4th has a newline so it's valid; test an unterminated line comment before an interpolation:
    const swallowed = rawWhere({ strings: ['a = 1 -- comment', ''], values: [2] });
    for (const bad of [...badFragments.slice(0, 3), swallowed]) {
      expectRawWhereError(
        () =>
          rewrite(
            {
              sql: 'SELECT 1 FROM "User" WHERE "User"."id" = $1',
              args: [c],
              argTypes: [STRING_TYPE],
            },
            { [c]: bad },
          ),
        'invalid_fragment',
      );
    }
  });

  test('enforces dialect-specific parameter rules (arrays, SQLite Decimal & Int64 BigInt, Postgres datetime)', () => {
    const c = cap('1');
    const dtLeaf = rawWhere(Prisma.sql`${column('at')} = ${new Date('2026-06-10T12:00:00.000Z')}`);
    const pgDt = rewrite(
      { sql: 'SELECT 1 FROM "E" WHERE "E"."id" = $1', args: [c], argTypes: [STRING_TYPE] },
      { [c]: dtLeaf },
      'postgres',
    );
    expect(pgDt.argTypes[0]).toEqual({ arity: 'scalar', scalarType: 'string' });

    const mysqlDt = rewrite(
      { sql: 'SELECT 1 FROM `E` WHERE `E`.`id` = ?', args: [c], argTypes: [STRING_TYPE] },
      { [c]: dtLeaf },
      'mysql',
    );
    expect(mysqlDt.argTypes[0]).toEqual({ arity: 'scalar', scalarType: 'datetime' });

    const arrLeaf = rawWhere(Prisma.sql`${column('tags')} && ${['a']}`);
    expectRawWhereError(
      () =>
        rewrite(
          { sql: 'SELECT 1 FROM `E` WHERE `E`.`id` = ?', args: [c], argTypes: [STRING_TYPE] },
          { [c]: arrLeaf },
          'mysql',
        ),
      'invalid_value',
    );
    expectRawWhereError(
      () =>
        rewrite(
          { sql: 'SELECT 1 FROM "E" WHERE "E"."id" = ?', args: [c], argTypes: [STRING_TYPE] },
          { [c]: arrLeaf },
          'sqlite',
        ),
      'invalid_value',
    );

    const decLeaf = rawWhere(Prisma.sql`${column('amt')} = ${new Prisma.Decimal('1.23')}`);
    expectRawWhereError(
      () =>
        rewrite(
          { sql: 'SELECT 1 FROM "E" WHERE "E"."id" = ?', args: [c], argTypes: [STRING_TYPE] },
          { [c]: decLeaf },
          'sqlite',
        ),
      'invalid_value',
    );

    const hugeBigIntLeaf = rawWhere(Prisma.sql`${column('n')} = ${9223372036854775808n}`);
    expectRawWhereError(
      () =>
        rewrite(
          { sql: 'SELECT 1 FROM "E" WHERE "E"."id" = ?', args: [c], argTypes: [STRING_TYPE] },
          { [c]: hugeBigIntLeaf },
          'sqlite',
        ),
      'invalid_value',
    );
  });
});

describe('withRawWhere client & adapter proxy contract', () => {
  test('rejects unsupported and prototype-inherited providers (sqlserver, constructor, toString) with unsupported_provider', () => {
    for (const provider of ['sqlserver', 'constructor', 'toString']) {
      const bad = {
        provider,
        adapterName: 'bad',
        connect: async () => ({}) as SqlDriverAdapter,
      } as unknown as SqlDriverAdapterFactory;
      expectRawWhereError(
        () => withRawWhere(bad, () => ({ $extends: () => ({}) })),
        'unsupported_provider',
      );
    }
  });

  test('lowers leaves, enforces placement & anchorField, rejects forged UUIDs, preserves #private fields & __proto__, and cleans up on error', async () => {
    class FakeAdapter {
      #secret = 'ok';
      provider = 'postgres' as const;
      adapterName = 'fake-pg';
      lastQuery: SqlQuery | undefined;

      async connect(): Promise<SqlDriverAdapter> {
        const selfAdapter = this;
        return {
          provider: 'postgres',
          adapterName: 'fake-pg',
          async queryRaw(query: SqlQuery) {
            expect(selfAdapter.#secret).toBe('ok');
            selfAdapter.lastQuery = query;
            return { columnNames: [], columnTypes: [], rows: [] };
          },
          async executeRaw(query: SqlQuery) {
            selfAdapter.lastQuery = query;
            return 0;
          },
          async startTransaction() {
            return {
              provider: 'postgres',
              adapterName: 'fake-pg',
              options: { usePhantomQuery: false },
              queryRaw: async (q: SqlQuery) => {
                selfAdapter.lastQuery = q;
                return { columnNames: [], columnTypes: [], rows: [] };
              },
              executeRaw: async (q: SqlQuery) => {
                selfAdapter.lastQuery = q;
                return 0;
              },
              commit: async () => {},
              rollback: async () => {},
            };
          },
        } as unknown as SqlDriverAdapter;
      }
    }

    const fake = new FakeAdapter();
    let capturedHook:
      | ((params: {
          model?: string;
          args: unknown;
          query: (a: unknown) => Promise<unknown>;
        }) => Promise<unknown>)
      | undefined;
    let wrappedAdapter: SqlDriverAdapterFactory | undefined;
    let baseClient: Record<string, unknown> | undefined;

    // Rejects createClient that ignores the provided adapter argument.
    expectRawWhereError(
      () =>
        withRawWhere(fake as unknown as SqlDriverAdapterFactory, () => ({
          _engineConfig: { adapter: fake },
          $extends: () => ({}),
        })),
      'invalid_options',
    );

    const client = withRawWhere(fake as unknown as SqlDriverAdapterFactory, (adapter) => {
      wrappedAdapter = adapter;
      baseClient = {
        _engineConfig: { adapter },
        $extends(ext: {
          client?: Record<string, unknown>;
          query: {
            $allOperations: (params: {
              model?: string;
              args: unknown;
              query: (a: unknown) => Promise<unknown>;
            }) => Promise<unknown>;
          };
        }) {
          capturedHook = ext.query.$allOperations;
          return { ...ext.client };
        },
      };
      return baseClient as unknown as { $extends(ext: unknown): unknown };
    });

    // Base client captured inside createClient must NOT pass isRawWhereClient.
    expect(isRawWhereClient(baseClient)).toBe(false);
    expect(isRawWhereClient(client, 'postgres')).toBe(true);
    expect(isRawWhereClient(client, 'mysql')).toBe(false);
    if (!capturedHook || !wrappedAdapter) throw new Error('expected hook and wrapped adapter');

    const conn = await wrappedAdapter.connect();
    const leaf = rawWhere(Prisma.sql`${column('spent')} > ${100}`);

    // Normal operation: lowers leaf -> adapter rewrites -> capability cleaned up in finally.
    let mintedCap = '';
    await capturedHook({
      model: 'Event',
      args: { where: leaf },
      query: async (loweredArgs) => {
        expect(activeCapabilityCount(client)).toBe(1);
        mintedCap = (loweredArgs as { where: { id: { equals: string } } }).where.id.equals ?? '';
        expect(mintedCap.startsWith(CAPABILITY_PREFIX)).toBe(true);
        await conn.queryRaw({
          sql: 'SELECT "id" FROM "public"."Event" WHERE "public"."Event"."id" = $1',
          args: [mintedCap],
          argTypes: [STRING_TYPE],
        });
      },
    });
    expect(activeCapabilityCount(client)).toBe(0);
    expect(fake.lastQuery?.sql).toContain('"public"."Event"."spent" > $1');
    expect(fake.lastQuery?.args).toEqual([100]);

    // After operation completes, the minted capability is revoked (cannot be replayed!).
    await expect(
      conn.queryRaw({
        sql: 'SELECT "id" FROM "public"."Event" WHERE "public"."Event"."id" = $1',
        args: [mintedCap],
        argTypes: [STRING_TYPE],
      }),
    ).rejects.toThrow(RawWhereError);

    // Mid-walk error after minting leaf 1 must revoke leaf 1 immediately (no leak).
    await expect(
      capturedHook({
        model: 'Event',
        args: { where: { AND: [leaf, { title: cap('42') }] } },
        query: async () => {},
      }),
    ).rejects.toThrow(RawWhereError);
    expect(activeCapabilityCount(client)).toBe(0);

    // Ordinary non-UUID strings starting with __prw_cap_ are NOT falsely rejected.
    await capturedHook({
      model: 'Event',
      args: { where: { title: `${CAPABILITY_PREFIX}docs` } },
      query: async () => {},
    });

    // Detached leaf placed under the wrong field name throws pattern_mismatch.
    await expect(
      capturedHook({
        model: 'Event',
        args: { where: { email: leaf.id } },
        query: async () => {},
      }),
    ).rejects.toThrow(/anchored on 'id' was placed under field 'email'/);

    // Non-model operations (e.g. $queryRaw) and non-predicate clauses (omit, select: leaf) reject leaves immediately.
    await expect(
      capturedHook({
        args: [leaf],
        query: async () => {},
      }),
    ).rejects.toThrow(/not permitted in this Prisma operation clause/);
    await expect(
      capturedHook({
        model: 'Event',
        args: { omit: leaf, data: { title: 'x' } },
        query: async () => {},
      }),
    ).rejects.toThrow(/not permitted in this Prisma operation clause/);
    await expect(
      capturedHook({
        model: 'Event',
        args: { select: leaf },
        query: async () => {},
      }),
    ).rejects.toThrow(/not permitted in this Prisma operation clause/);
    expect(activeCapabilityCount(client)).toBe(0);

    // __proto__ inside args is preserved as an own key rather than mutating lowered prototype.
    const protoArgs = {
      where: {
        AND: [leaf, JSON.parse('{"__proto__":{"title":"injected"}}') as Record<string, unknown>],
      },
    };
    await capturedHook({
      model: 'Event',
      args: protoArgs,
      query: async (loweredArgs) => {
        const second = (loweredArgs as { where: { AND: Array<Record<string, unknown>> } }).where
          .AND[1];
        expect(second).toBeDefined();
        expect(second?.title).toBeUndefined();
        expect(second && Object.hasOwn(second, '__proto__')).toBe(true);
      },
    });
    expect(activeCapabilityCount(client)).toBe(0);
  });
});
