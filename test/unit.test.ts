import { describe, expect, test } from 'bun:test';
import type {
  SqlDriverAdapter,
  SqlDriverAdapterFactory,
  SqlMigrationAwareDriverAdapterFactory,
  SqlQuery,
  Transaction,
} from '@prisma/driver-adapter-utils';
import {
  createRawWhereAdapter,
  defineRawWherePredicate,
  isRawWhereClient,
  isRawWhereLeaf,
  RawWhereError,
  type RawWhereErrorCode,
  rawWhere,
  self,
} from '../src/index';
import { isNegatedInWhere } from '../src/negation';
import { rawWhereSpecForSentinel, SENTINEL_PREFIX } from '../src/registry';
import { spliceQuery } from '../src/splice';
import { Prisma } from './fixtures/generated/client';

const expectRawWhereError = (fn: () => unknown, code: RawWhereErrorCode): void => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(RawWhereError);
    expect((error as RawWhereError).code).toBe(code);
    return;
  }
  throw new Error(`Expected RawWhereError('${code}'), but nothing threw`);
};

describe('rawWhere validation and normalization', () => {
  test('rejects Prisma.empty and whitespace-only SQL fragments', () => {
    expectRawWhereError(() => rawWhere(Prisma.empty), 'empty_fragment');
    expectRawWhereError(() => rawWhere(Prisma.sql`   \n\t  `), 'empty_fragment');
  });

  test('rejects malformed fragments and invalid options', () => {
    expectRawWhereError(() => rawWhere(null as never), 'invalid_fragment');
    expectRawWhereError(() => rawWhere({ strings: ['a', 'b'], values: [] }), 'invalid_fragment');
    expectRawWhereError(
      () => rawWhere({ strings: [123 as never], values: [] }),
      'invalid_fragment',
    );
    expectRawWhereError(
      () => rawWhere(Prisma.sql`${self}."a" = 1`, { anchorField: '' }),
      'invalid_options',
    );
    expectRawWhereError(
      () => rawWhere(Prisma.sql`${self}."a" = 1`, { anchorColumn: '  ' }),
      'invalid_options',
    );
    expectRawWhereError(
      () => defineRawWherePredicate('', () => Prisma.sql`true`),
      'invalid_options',
    );
    expectRawWhereError(
      () =>
        defineRawWherePredicate('bad', () => Prisma.sql`true`, {
          anchorField: '   ' as never,
        }),
      'invalid_options',
    );
  });

  test('rejects undefined, sparse arrays, non-finite numbers/Decimals, symbols, functions, Invalid Date, circular/BigInt/toPostgres objects', () => {
    const sparse = new Array<number>(3);
    sparse[0] = 1;
    sparse[2] = 3;

    const circular: Record<string, unknown> = {};
    circular.self = circular;

    const cases: Array<() => unknown> = [
      () => rawWhere(Prisma.sql`${self}."a" = ${undefined}`),
      () => rawWhere(Prisma.sql`${self}."a" = ${Symbol('other')}`),
      () => rawWhere(Prisma.sql`${self}."a" = ${() => 1}`),
      () => rawWhere(Prisma.sql`${self}."a" = ${new Date('not-a-date')}`),
      () => rawWhere(Prisma.sql`${self}."a" = ${Number.NaN}`),
      () => rawWhere(Prisma.sql`${self}."a" = ${Number.POSITIVE_INFINITY}`),
      () => rawWhere(Prisma.sql`${self}."a" = ${Number.NEGATIVE_INFINITY}`),
      () => rawWhere(Prisma.sql`${self}."a" = ${new Prisma.Decimal(Number.NaN)}`),
      () => rawWhere(Prisma.sql`${self}."a" = ${new Prisma.Decimal(Number.POSITIVE_INFINITY)}`),
      () => rawWhere(Prisma.sql`${self}."a" = ANY(${[self]})`),
      () => rawWhere(Prisma.sql`${self}."a" = ANY(${[[1, 2]]})`),
      () => rawWhere(Prisma.sql`${self}."a" = ANY(${[undefined]})`),
      () => rawWhere(Prisma.sql`${self}."a" = ANY(${sparse})`),
      () => rawWhere(Prisma.sql`${self}."a" = ${new Map()}`),
      () => rawWhere(Prisma.sql`${self}."a" = ${/abc/}`),
      () => rawWhere(Prisma.sql`${self}."a" = ${circular}`),
      () => rawWhere(Prisma.sql`${self}."a" = ${{ n: 1n }}`),
      () => rawWhere(Prisma.sql`${self}."a" = ${{ toPostgres: () => '1; DROP TABLE x' }}`),
    ];

    for (const run of cases) {
      expectRawWhereError(run, 'invalid_value');
    }
  });

  test('snapshots strings, values, DataView bytes, and plain objects immutably', () => {
    const mutableStrings = ['', '."a" = ', ' AND ', '."b" = ', ' AND ', '."c" = ', ''];
    const buffer = new ArrayBuffer(4);
    const dataView = new DataView(buffer);
    dataView.setUint8(0, 42);
    const plainObj = { tier: 'gold' };
    const mutableValues: unknown[] = [self, [1, 2], self, dataView, self, plainObj];

    const leaf = rawWhere({ strings: mutableStrings, values: mutableValues });
    mutableStrings[1] = '."mutated" = ';
    mutableValues[1] = [9, 9];
    dataView.setUint8(0, 99);
    plainObj.tier = 'hacked';

    const spec = rawWhereSpecForSentinel(leaf.id.equals);
    if (!spec) throw new Error('expected spec');
    expect(spec.strings[1]).toBe('."a" = ');
    expect(spec.params[1]).toMatchObject({ kind: 'value', value: [1, 2] });
    expect(spec.params[3]).toEqual({
      kind: 'value',
      value: new Uint8Array([42, 0, 0, 0]),
      argType: { arity: 'scalar', scalarType: 'bytes' },
    });
    expect(spec.params[5]).toEqual({
      kind: 'value',
      value: '{"tier":"gold"}',
      argType: { arity: 'scalar', scalarType: 'json' },
    });
  });

  test('normalizes Date, Decimal, BigInt, Uint8Array, empty/all-null/typed arrays', () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const dates = [new Date('2026-10-05T10:00:00Z')];
    const decimals = [new Prisma.Decimal('12.34')];
    const bigints = [9007199254740993n];

    const leaf = rawWhere(
      Prisma.sql`${self}."d" = ${new Date('2026-10-05T10:00:00Z')} AND ${self}."dec" = ${new Prisma.Decimal('12.34')} AND ${self}."big" = ${9007199254740993n} AND ${self}."bin" = ${bytes} AND ${self}."e" = ${[]} AND ${self}."n" = ${[null, null]} AND ${self}."da" = ${dates} AND ${self}."dca" = ${decimals} AND ${self}."ba" = ${bigints}`,
    );
    bytes[0] = 99;

    const spec = rawWhereSpecForSentinel(leaf.id.equals);
    if (!spec) throw new Error('expected spec');
    expect(spec.params[1]).toEqual({
      kind: 'value',
      value: '2026-10-05T10:00:00.000Z',
      argType: { arity: 'scalar', scalarType: 'string' },
    });
    expect(spec.params[3]).toEqual({
      kind: 'value',
      value: '12.34',
      argType: { arity: 'scalar', scalarType: 'decimal' },
    });
    expect(spec.params[5]).toEqual({
      kind: 'value',
      value: '9007199254740993',
      argType: { arity: 'scalar', scalarType: 'bigint' },
    });
    expect(spec.params[7]).toEqual({
      kind: 'value',
      value: new Uint8Array([1, 2, 3]),
      argType: { arity: 'scalar', scalarType: 'bytes' },
    });
    expect(spec.params[9]).toEqual({
      kind: 'value',
      value: [],
      argType: { arity: 'list', scalarType: 'string' },
    });
    expect(spec.params[11]).toEqual({
      kind: 'value',
      value: [null, null],
      argType: { arity: 'list', scalarType: 'string' },
    });
    expect(spec.params[13]).toEqual({
      kind: 'value',
      value: ['2026-10-05T10:00:00.000Z'],
      argType: { arity: 'list', scalarType: 'string' },
    });
    expect(spec.params[15]).toEqual({
      kind: 'value',
      value: ['12.34'],
      argType: { arity: 'list', scalarType: 'decimal' },
    });
    expect(spec.params[17]).toEqual({
      kind: 'value',
      value: ['9007199254740993'],
      argType: { arity: 'list', scalarType: 'bigint' },
    });
  });

  test('defineRawWherePredicate supports zero-arg custom anchorField and snapshots options', () => {
    const opts = { anchorField: 'code' as const, anchorColumn: 'item_code' };
    const zeroArg = defineRawWherePredicate(
      'overLimit',
      () => Prisma.sql`${self}."item_amount" > ${self}."item_limit"`,
      opts,
    );
    (opts as { anchorColumn: string }).anchorColumn = 'mutated_column';

    const leaf = zeroArg();
    expect(isRawWhereLeaf(leaf)).toBe(true);
    expect(rawWhereSpecForSentinel(leaf.code.equals)?.anchorColumn).toBe('item_code');
  });

  test('isRawWhereLeaf enforces anchorField match and ignores non-leaves', () => {
    const leaf = rawWhere(Prisma.sql`${self}."a" > 1`);
    expect(isRawWhereLeaf(leaf)).toBe(true);
    expect(isRawWhereLeaf(leaf.id)).toBe(true);
    expect(isRawWhereLeaf({ wrongField: leaf.id })).toBe(false);
    expect(isRawWhereLeaf({ id: { equals: 'abc' } })).toBe(false);
    expect(isRawWhereLeaf({ id: { equals: `${SENTINEL_PREFIX}forged` } })).toBe(false);
    expect(isRawWhereLeaf(null)).toBe(false);
    expect(isRawWhereLeaf('hello')).toBe(false);
  });

  test('leaf is JSON-serializable without leaking raw SQL text or params', () => {
    const leaf = rawWhere(Prisma.sql`${self}."secret" = ${'super-secret-value'}`);
    const serialized = JSON.stringify({ where: leaf });
    expect(serialized).toContain(SENTINEL_PREFIX);
    expect(serialized).not.toContain('super-secret-value');
    expect(serialized).not.toContain('secret');
  });
});

describe('spliceQuery mechanics and edge cases', () => {
  test('fast-paths queries with no sentinels without copying', () => {
    const query: SqlQuery = {
      sql: 'SELECT "id" FROM "public"."Event" WHERE "id" = $1',
      args: ['ev-1'],
      argTypes: [{ arity: 'scalar', scalarType: 'string', dbType: 'TEXT' }],
    };
    expect(spliceQuery(query)).toBe(query);
  });

  test('scrubs live sentinel from nextArgs so Postgres logs never see it and double-splicing is idempotent', () => {
    const leaf = rawWhere(Prisma.sql`${self}."score" > ${10}`);
    const once = spliceQuery({
      sql: 'SELECT * FROM "public"."UuidRecord" WHERE "public"."UuidRecord"."id" = $1',
      args: [leaf.id.equals],
      argTypes: [{ arity: 'scalar', scalarType: 'string', dbType: 'UUID' }],
    });

    expect(once.args[0]).toBe('');
    expect(once.args[1]).toBe(10);
    expect(once.argTypes[0]).toEqual({ arity: 'scalar', scalarType: 'string' });
    // Second splice on already-spliced query is a clean no-op
    expect(spliceQuery(once)).toBe(once);
  });

  test('throws unspliced_sentinel on unregistered sentinel (top-level and inside array)', () => {
    expectRawWhereError(
      () =>
        spliceQuery({
          sql: 'SELECT * FROM "public"."Event" WHERE "public"."Event"."id" = $1',
          args: [`${SENTINEL_PREFIX}forged`],
          argTypes: [{ arity: 'scalar', scalarType: 'string', dbType: 'TEXT' }],
        }),
      'unspliced_sentinel',
    );

    expectRawWhereError(
      () =>
        spliceQuery({
          sql: 'SELECT * FROM "public"."Event" WHERE "public"."Event"."id" = ANY($1)',
          args: [[`${SENTINEL_PREFIX}forged`]],
          argTypes: [{ arity: 'list', scalarType: 'string', dbType: 'TEXT' }],
        }),
      'unspliced_sentinel',
    );
  });

  test('tolerates Postgres casts (multi-word, parameterized, array, CAST) and preserves trailing AND/OR/ORDER BY suffixes', () => {
    const leaf = rawWhere(Prisma.sql`${self}."score" > ${10}`);
    const sentinel = leaf.id.equals;

    const cases: { sql: string; expectedSuffix: string }[] = [
      {
        sql: 'SELECT * FROM "public"."UuidRecord" WHERE ("public"."UuidRecord"."id" = $1::uuid AND "public"."UuidRecord"."cap" > $2)',
        expectedSuffix: ' AND "public"."UuidRecord"."cap" > $2)',
      },
      {
        sql: 'SELECT * FROM "public"."UuidRecord" WHERE ("public"."UuidRecord"."id" = $1::uuid OR "public"."UuidRecord"."cap" > $2)',
        expectedSuffix: ' OR "public"."UuidRecord"."cap" > $2)',
      },
      {
        sql: 'SELECT * FROM "public"."UuidRecord" WHERE "public"."UuidRecord"."id" = $1::uuid ORDER BY "public"."UuidRecord"."id" ASC',
        expectedSuffix: ' ORDER BY "public"."UuidRecord"."id" ASC',
      },
      {
        sql: 'SELECT * FROM "public"."UuidRecord" WHERE "public"."UuidRecord"."id" = $1::character varying(36) AND "public"."UuidRecord"."cap" > $2',
        expectedSuffix: ' AND "public"."UuidRecord"."cap" > $2',
      },
      {
        sql: 'SELECT * FROM "public"."UuidRecord" WHERE "public"."UuidRecord"."id" = $1::timestamp with time zone AND "public"."UuidRecord"."cap" > $2',
        expectedSuffix: ' AND "public"."UuidRecord"."cap" > $2',
      },
      {
        sql: 'SELECT * FROM "public"."UuidRecord" WHERE "public"."UuidRecord"."id" = $1::text[] AND "public"."UuidRecord"."cap" > $2',
        expectedSuffix: ' AND "public"."UuidRecord"."cap" > $2',
      },
      {
        sql: 'SELECT * FROM "public"."UuidRecord" WHERE "public"."UuidRecord"."id" = CAST($1 AS varchar(255)) AND "public"."UuidRecord"."cap" > $2',
        expectedSuffix: ' AND "public"."UuidRecord"."cap" > $2',
      },
      {
        sql: 'SELECT * FROM "public"."UuidRecord" WHERE ( "public"."UuidRecord"."id" ) = ( CAST($1 AS character varying(36)) ) OR "public"."UuidRecord"."cap" > $2',
        expectedSuffix: ' OR "public"."UuidRecord"."cap" > $2',
      },
    ];

    for (const { sql, expectedSuffix } of cases) {
      const hasSecond = sql.includes('$2');
      const out = spliceQuery({
        sql,
        args: hasSecond ? [sentinel, 5] : [sentinel],
        argTypes: hasSecond
          ? [
              { arity: 'scalar', scalarType: 'string', dbType: 'UUID' },
              { arity: 'scalar', scalarType: 'int' },
            ]
          : [{ arity: 'scalar', scalarType: 'string', dbType: 'UUID' }],
      });
      const opens = (out.sql.match(/\(/g) ?? []).length;
      const closes = (out.sql.match(/\)/g) ?? []).length;
      expect(opens).toBe(closes);
      expect(out.sql).toContain('"public"."UuidRecord"."score" > $');
      expect(out.sql.endsWith(expectedSuffix)).toBe(true);
      expect(out.args[0]).toBe('');
    }
  });

  test('preserves $&, $$, and $1 inside rendered SQL and handles special anchor column names', () => {
    const leaf = rawWhere(Prisma.sql`${self}."note" = 'cost $$ and $& and $1'`, {
      anchorField: 'weird',
      anchorColumn: 'a.b+c"d',
    });
    const out = spliceQuery({
      sql: 'SELECT * FROM "public"."T" WHERE "public"."T"."a.b+c""d" = $1',
      args: [leaf.weird.equals],
      argTypes: [{ arity: 'scalar', scalarType: 'string' }],
    });
    expect(out.sql).toContain(`"public"."T"."note" = 'cost $$ and $& and $1'`);
  });

  test('splices right-to-left so an adversarial literal in sentinel 1 cannot hijack sentinel 2', () => {
    const leaf1 = rawWhere(Prisma.sql`${self}."title" <> '"public"."Event"."id" = $2'`);
    const leaf2 = rawWhere(Prisma.sql`${self}."views" > ${5}`);

    const out = spliceQuery({
      sql: 'SELECT * FROM "public"."Event" WHERE ("public"."Event"."id" = $1 AND "public"."Event"."id" = $2)',
      args: [leaf1.id.equals, leaf2.id.equals],
      argTypes: [
        { arity: 'scalar', scalarType: 'string', dbType: 'TEXT' },
        { arity: 'scalar', scalarType: 'string', dbType: 'TEXT' },
      ],
    });
    expect(out.sql).toContain(`"public"."Event"."title" <> '"public"."Event"."id" = $2'`);
    expect(out.sql).toContain('"public"."Event"."views" > $3');
    expect(out.args).toEqual(['', '', 5]);
  });

  test('throws pattern_mismatch for missing column, duplicate matches, non-equality ops, or extra $k refs', () => {
    const leaf = rawWhere(Prisma.sql`${self}."a" = 1`);
    const s = leaf.id.equals;
    const argTypes = [{ arity: 'scalar' as const, scalarType: 'string' as const }];

    // Non-equality operator (<>, ILIKE)
    expectRawWhereError(
      () =>
        spliceQuery({
          sql: 'SELECT * FROM "public"."Event" WHERE "public"."Event"."id" <> $1',
          args: [s],
          argTypes,
        }),
      'pattern_mismatch',
    );
    expectRawWhereError(
      () =>
        spliceQuery({
          sql: 'SELECT * FROM "public"."Event" WHERE "public"."Event"."id" ILIKE $1',
          args: [s],
          argTypes,
        }),
      'pattern_mismatch',
    );
    // Duplicate match
    expectRawWhereError(
      () =>
        spliceQuery({
          sql: 'SELECT * FROM "public"."Event" WHERE ("public"."Event"."id" = $1 OR "public"."Event"."id" = $1)',
          args: [s],
          argTypes,
        }),
      'pattern_mismatch',
    );
    // Extra non-anchor reference to $1
    expectRawWhereError(
      () =>
        spliceQuery({
          sql: 'SELECT $1 FROM "public"."Event" WHERE "public"."Event"."id" = $1',
          args: [s],
          argTypes,
        }),
      'pattern_mismatch',
    );
  });

  test('isNegatedInWhere and conditional IS TRUE preserve indexes in positive WHERE and 2VL under boolean NOT', () => {
    const leaf = rawWhere(Prisma.sql`${self}."score" > ${10}`);
    const sentinel = leaf.id.equals;
    const argTypes = [{ arity: 'scalar' as const, scalarType: 'string' as const }];

    const positiveShapes = [
      'SELECT * FROM "public"."Event" WHERE "public"."Event"."id" = $1',
      'SELECT * FROM "public"."Event" WHERE ("public"."Event"."a" = 1 AND "public"."Event"."id" = $1)',
      'SELECT * FROM "public"."Event" WHERE ("public"."Event"."a" = 1 OR "public"."Event"."id" = $1)',
      'SELECT * FROM "public"."Event" WHERE ("public"."Event"."a" IS NOT NULL AND "public"."Event"."id" = $1)',
      'SELECT * FROM "public"."Event" WHERE ("public"."Event"."a" NOT IN (1, 2) AND "public"."Event"."id" = $1)',
      `SELECT * FROM "public"."Event" WHERE ("public"."Event"."note" = 'NOT' AND "public"."Event"."id" = $1)`,
      'SELECT * FROM "public"."Event" WHERE ("public"."Event"."not" = true AND "public"."Event"."id" = $1)',
      'SELECT * FROM "public"."Event" WHERE /* NOT */ ("public"."Event"."id" = $1)',
      'SELECT * FROM "public"."Event" WHERE -- NOT\n"public"."Event"."id" = $1',
      'SELECT * FROM "public"."Event" WHERE (NOT ("public"."Event"."a" = 1)) AND "public"."Event"."id" = $1',
      // `none` emits NOT EXISTS(SELECT ... WHERE <predicate>): subquery boundary keeps inner WHERE positive
      'SELECT * FROM "public"."Event" WHERE NOT EXISTS (SELECT 1 FROM "public"."Task" AS "t1" WHERE "t1"."id" = $1)',
      'SELECT * FROM "public"."Event" WHERE NOT (EXISTS (SELECT 1 FROM "public"."Task" AS "t1" WHERE "t1"."id" = $1))',
      // CTE with NOT does not leak into outer WHERE
      'WITH "c" AS (SELECT 1 FROM "public"."Event" WHERE NOT "a" = 1) SELECT * FROM "public"."Event" WHERE "public"."Event"."id" = $1',
      // Escape string E'...', dollar quotes, nested block comments, parenthesized UNION
      `SELECT * FROM "public"."Event" WHERE (NOT ("public"."Event"."note" = E'it\\'s ok')) AND "public"."Event"."id" = $1`,
      'SELECT * FROM "public"."Event" WHERE "public"."Event"."note" = $$NOT ($$ AND "public"."Event"."id" = $1',
      'SELECT * FROM "public"."Event" WHERE /* outer /* inner */ NOT */ "public"."Event"."id" = $1',
      'SELECT * FROM "public"."Event" WHERE NOT ((SELECT false FROM "public"."Task" WHERE "a" = 1) UNION SELECT true FROM "public"."Task" AS "t1" WHERE "t1"."id" = $1)',
      'SELECT 1 FROM "public"."Event" WHERE NOT "a" = 1 UNION SELECT 1 FROM "public"."Event" WHERE "public"."Event"."id" = $1',
    ];

    for (const sql of positiveShapes) {
      const idx = sql.lastIndexOf('"."id" = $1');
      expect(isNegatedInWhere(sql, idx)).toBe(false);
      const out = spliceQuery({ sql, args: [sentinel], argTypes });
      expect(out.sql).not.toContain('IS TRUE');
      expect(out.sql).toContain('($1::text IS NOT NULL AND (\n');
    }

    const negatedShapes = [
      'SELECT * FROM "public"."Event" WHERE (NOT "public"."Event"."id" = $1)',
      'SELECT * FROM "public"."Event" WHERE NOT "public"."Event"."id" = $1',
      'SELECT * FROM "public"."Event" WHERE (NOT ("public"."Event"."id" = $1))',
      'SELECT * FROM "public"."Event" WHERE NOT("public"."Event"."id" = $1)',
      'SELECT * FROM "public"."Event" WHERE (NOT ("public"."Event"."a" = 1 AND "public"."Event"."id" = $1))',
      'SELECT * FROM "public"."Event" WHERE (NOT ("public"."Event"."a" = 1 OR "public"."Event"."id" = $1))',
      // `every`: NOT EXISTS(SELECT ... WHERE (NOT <predicate>) AND ...)
      'SELECT * FROM "public"."Event" WHERE NOT EXISTS (SELECT 1 FROM "public"."Task" AS "t1" WHERE (NOT ("t1"."id" = $1)) AND "t1"."eventId" = "public"."Event"."id")',
      // `isNot`: ((NOT <predicate>) OR (<fk> IS NULL))
      'SELECT * FROM "public"."Event" WHERE ((NOT ("public"."Event"."id" = $1)) OR "public"."Event"."sponsorId" IS NULL)',
      // Double/triple NOT
      'SELECT * FROM "public"."Event" WHERE (NOT (NOT ("public"."Event"."id" = $1)))',
      // Escape string E'...', dollar quotes, nested block comments, CASE, TRUE/EXISTS comparisons, BETWEEN
      `SELECT * FROM "public"."Event" WHERE ("public"."Event"."note" = E'it\\'s ok' AND NOT "public"."Event"."id" = $1)`,
      `SELECT * FROM "public"."Event" WHERE "public"."Event"."note" = $$it's$$ AND NOT "public"."Event"."id" = $1`,
      `SELECT * FROM "public"."Event" WHERE "public"."Event"."note" = $tag$it's$tag$ AND NOT "public"."Event"."id" = $1`,
      'SELECT * FROM "public"."Event" WHERE NOT /* outer /* inner */ exists */ "public"."Event"."id" = $1',
      'SELECT * FROM "public"."Event" WHERE NOT CASE WHEN "a" = 1 THEN "public"."Event"."id" = $1 ELSE false END',
      'SELECT * FROM "public"."Event" WHERE NOT TRUE = ("public"."Event"."id" = $1)',
      'SELECT * FROM "public"."Event" WHERE NOT EXISTS (SELECT 1) = ("public"."Event"."id" = $1)',
      'SELECT * FROM "public"."Event" WHERE NOT "x" BETWEEN ("a" = 1) AND ("public"."Event"."id" = $1)',
    ];

    for (const sql of negatedShapes) {
      const idx = sql.lastIndexOf('"."id" = $1');
      expect(isNegatedInWhere(sql, idx)).toBe(true);
      const out = spliceQuery({ sql, args: [sentinel], argTypes });
      expect(out.sql).toContain('IS TRUE');
      expect(out.sql).toContain('($1::text IS NOT NULL AND ((\n');
    }
  });
});

describe('createRawWhereAdapter proxy contract', () => {
  test('rejects non-postgres adapter factories immediately', () => {
    const sqliteFactory = {
      provider: 'sqlite',
      adapterName: 'fake-sqlite',
      connect: async () => ({}) as SqlDriverAdapter,
    } as unknown as SqlDriverAdapterFactory;

    expectRawWhereError(() => createRawWhereAdapter(sqliteFactory), 'invalid_options');
    expect(isRawWhereClient({ _engineConfig: { adapter: sqliteFactory } })).toBe(false);
  });

  test('wraps queryRaw, executeRaw, startTransaction, connectToShadowDb, preserves #private fields, rejects asynchronously, and is double-wrap idempotent', async () => {
    const seen: SqlQuery[] = [];

    class FakeTransaction implements Transaction {
      readonly provider = 'postgres' as const;
      readonly adapterName = 'fake-pg';
      readonly options = { usePhantomQuery: false };
      #tag = 'tx-private';
      get tag(): string {
        return this.#tag;
      }
      async queryRaw(query: SqlQuery) {
        seen.push(query);
        return { columnNames: [], columnTypes: [], rows: [] };
      }
      async executeRaw(query: SqlQuery) {
        seen.push(query);
        return 1;
      }
      async commit() {}
      async rollback() {}
    }

    class FakeAdapter implements SqlDriverAdapter {
      readonly provider = 'postgres' as const;
      readonly adapterName = 'fake-pg';
      #secret = 'adapter-private';
      get secret(): string {
        return this.#secret;
      }
      async queryRaw(query: SqlQuery) {
        seen.push(query);
        return { columnNames: [], columnTypes: [], rows: [] };
      }
      async executeRaw(query: SqlQuery) {
        seen.push(query);
        return 1;
      }
      async startTransaction() {
        return new FakeTransaction();
      }
      async executeScript() {}
      async dispose() {}
    }

    class FakeFactory implements SqlMigrationAwareDriverAdapterFactory {
      readonly provider = 'postgres' as const;
      readonly adapterName = 'fake-pg';
      #label = 'factory-private';
      get label(): string {
        return this.#label;
      }
      async connect() {
        return new FakeAdapter();
      }
      async connectToShadowDb() {
        return new FakeAdapter();
      }
    }

    // Double-wrap to confirm idempotence and per-client capability isolation
    const plainFactory = new FakeFactory();
    const wrapped = createRawWhereAdapter(createRawWhereAdapter(plainFactory));
    expect(isRawWhereClient({ _engineConfig: { adapter: wrapped } })).toBe(true);
    expect(isRawWhereClient({ _originalClient: { _engineConfig: { adapter: wrapped } } })).toBe(
      true,
    );
    expect(isRawWhereClient({ _engineConfig: { adapter: plainFactory } })).toBe(false);
    expect(isRawWhereClient(null)).toBe(false);
    expect(isRawWhereClient({})).toBe(false);
    expect(wrapped.label).toBe('factory-private');

    const adapter = await wrapped.connect();
    expect((adapter as unknown as FakeAdapter).secret).toBe('adapter-private');

    const leaf = rawWhere(Prisma.sql`${self}."x" > ${42}`);
    const query: SqlQuery = {
      sql: 'SELECT * FROM "public"."E" WHERE "public"."E"."id" = $1',
      args: [leaf.id.equals],
      argTypes: [{ arity: 'scalar', scalarType: 'string' }],
    };

    await adapter.queryRaw(query);
    await adapter.executeRaw(query);
    const tx = await adapter.startTransaction();
    expect((tx as unknown as FakeTransaction).tag).toBe('tx-private');
    await tx.queryRaw(query);
    await tx.executeRaw(query);
    const shadow = await wrapped.connectToShadowDb();
    await shadow.queryRaw(query);

    expect(seen).toHaveLength(5);
    for (const q of seen) {
      expect(q.sql).toContain('"public"."E"."x" > $2');
      expect(q.args).toEqual(['', 42]);
    }

    // Async rejection (not synchronous throw) on forged sentinel
    const forged: SqlQuery = {
      sql: 'SELECT * FROM "public"."E" WHERE "public"."E"."id" = $1',
      args: [`${SENTINEL_PREFIX}forged`],
      argTypes: [{ arity: 'scalar', scalarType: 'string' }],
    };
    const promise = adapter.queryRaw(forged);
    expect(promise).toBeInstanceOf(Promise);
    await expect(promise).rejects.toMatchObject({
      name: 'RawWhereError',
      code: 'unspliced_sentinel',
    });

    const txPromise = tx.executeRaw(forged);
    expect(txPromise).toBeInstanceOf(Promise);
    await expect(txPromise).rejects.toMatchObject({
      name: 'RawWhereError',
      code: 'unspliced_sentinel',
    });
  });
});
