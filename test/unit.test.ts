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
  identifier,
  isRawWhereClient,
  isRawWhereLeaf,
  RawWhereError,
  type RawWhereErrorCode,
  rawWhere,
  rawWhereFingerprint,
  self,
} from '../src/index';
import { rawWhereSpecForSentinel, SENTINEL_PREFIX } from '../src/registry';
import { spliceQuery } from '../src/splice';
import { analyzeSqlPosition } from '../src/sqlScan';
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
      argType: { arity: 'scalar', scalarType: 'datetime' },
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
      argType: { arity: 'list', scalarType: 'datetime' },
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

  test('rawWhereFingerprint is deterministic across random sentinels and sensitive to SQL, param types, bytes, identifiers, and anchors', () => {
    const a1 = rawWhere(
      Prisma.sql`${self}.${identifier('name')} = ${'Alice'} AND ${self}."bin" = ${new Uint8Array([1, 2])}`,
      { name: 'first-label' },
    );
    const a2 = rawWhere(
      Prisma.sql`${self}.${identifier('name')} = ${'Alice'} AND ${self}."bin" = ${new Uint8Array([1, 2])}`,
      { name: 'second-label' },
    );
    expect(a1.id.equals).not.toBe(a2.id.equals);

    const fp1 = rawWhereFingerprint(a1);
    const fp2 = rawWhereFingerprint(a2);
    expect(fp1).toMatch(/^[0-9a-f]{64}$/);
    expect(fp1).toBe(fp2);
    expect(rawWhereFingerprint(a1.id)).toBe(fp1);

    const diffVal = rawWhere(
      Prisma.sql`${self}.${identifier('name')} = ${'Bob'} AND ${self}."bin" = ${new Uint8Array([1, 2])}`,
    );
    const numOne = rawWhere(Prisma.sql`${self}."x" = ${1}`);
    const strOne = rawWhere(Prisma.sql`${self}."x" = ${'1'}`);
    const dateVal = rawWhere(Prisma.sql`${self}."d" = ${new Date('2026-01-01T00:00:00.000Z')}`);
    const isoStrVal = rawWhere(Prisma.sql`${self}."d" = ${'2026-01-01T00:00:00.000Z'}`);
    const altAnchorField = rawWhere(Prisma.sql`${self}."x" = ${1}`, { anchorField: 'code' });
    const altAnchorCol = rawWhere(Prisma.sql`${self}."x" = ${1}`, { anchorColumn: 'record_id' });

    expect(rawWhereFingerprint(diffVal)).not.toBe(fp1);
    expect(rawWhereFingerprint(numOne)).not.toBe(rawWhereFingerprint(strOne));
    expect(rawWhereFingerprint(dateVal)).not.toBe(rawWhereFingerprint(isoStrVal));
    expect(rawWhereFingerprint(altAnchorField)).not.toBe(rawWhereFingerprint(numOne));
    expect(rawWhereFingerprint(altAnchorCol)).not.toBe(rawWhereFingerprint(numOne));

    expect(rawWhereFingerprint(null)).toBeUndefined();
    expect(rawWhereFingerprint({ id: { equals: `${SENTINEL_PREFIX}forged` } })).toBeUndefined();
    expect(rawWhereFingerprint({ other: a1.id })).toBeUndefined();

    const hashWhere = (where: unknown): string =>
      JSON.stringify(where, (_key, val) => {
        const fp = rawWhereFingerprint(val);
        return fp ? { __rawWhereFingerprint: fp } : val;
      });
    expect(hashWhere({ organizationId: 'org-1', AND: [a1] })).toBe(
      hashWhere({ organizationId: 'org-1', AND: [a2] }),
    );
    expect(hashWhere({ organizationId: 'org-1', AND: [a1] })).not.toBe(
      hashWhere({ organizationId: 'org-1', AND: [diffVal] }),
    );
  });
});

describe('spliceQuery mechanics and edge cases', () => {
  test('fast-paths queries with no sentinels without copying', () => {
    const query: SqlQuery = {
      sql: 'SELECT "id" FROM "public"."Event" WHERE "id" = $1',
      args: ['ev-1'],
      argTypes: [{ arity: 'scalar', scalarType: 'string', dbType: 'TEXT' }],
    };
    expect(spliceQuery(query, 'postgres')).toBe(query);
  });

  test('scrubs live sentinel from nextArgs so Postgres logs never see it and double-splicing is idempotent', () => {
    const leaf = rawWhere(Prisma.sql`${self}."score" > ${10}`);
    const once = spliceQuery(
      {
        sql: 'SELECT * FROM "public"."UuidRecord" WHERE "public"."UuidRecord"."id" = $1',
        args: [leaf.id.equals],
        argTypes: [{ arity: 'scalar', scalarType: 'string', dbType: 'UUID' }],
      },
      'postgres',
    );

    expect(once.args[0]).toBe('');
    expect(once.args[1]).toBe(10);
    expect(once.argTypes[0]).toEqual({ arity: 'scalar', scalarType: 'string' });
    // Second splice on already-spliced query is a clean no-op
    expect(spliceQuery(once, 'postgres')).toBe(once);
  });

  test('throws unspliced_sentinel on unregistered sentinel (top-level and inside array)', () => {
    expectRawWhereError(
      () =>
        spliceQuery(
          {
            sql: 'SELECT * FROM "public"."Event" WHERE "public"."Event"."id" = $1',
            args: [`${SENTINEL_PREFIX}forged`],
            argTypes: [{ arity: 'scalar', scalarType: 'string', dbType: 'TEXT' }],
          },
          'postgres',
        ),
      'unspliced_sentinel',
    );

    expectRawWhereError(
      () =>
        spliceQuery(
          {
            sql: 'SELECT * FROM "public"."Event" WHERE "public"."Event"."id" = ANY($1)',
            args: [[`${SENTINEL_PREFIX}forged`]],
            argTypes: [{ arity: 'list', scalarType: 'string', dbType: 'TEXT' }],
          },
          'postgres',
        ),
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
      const out = spliceQuery(
        {
          sql,
          args: hasSecond ? [sentinel, 5] : [sentinel],
          argTypes: hasSecond
            ? [
                { arity: 'scalar', scalarType: 'string', dbType: 'UUID' },
                { arity: 'scalar', scalarType: 'int' },
              ]
            : [{ arity: 'scalar', scalarType: 'string', dbType: 'UUID' }],
        },
        'postgres',
      );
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
    const out = spliceQuery(
      {
        sql: 'SELECT * FROM "public"."T" WHERE "public"."T"."a.b+c""d" = $1',
        args: [leaf.weird.equals],
        argTypes: [{ arity: 'scalar', scalarType: 'string' }],
      },
      'postgres',
    );
    expect(out.sql).toContain(`"public"."T"."note" = 'cost $$ and $& and $1'`);
  });

  test('splices right-to-left so an adversarial literal in sentinel 1 cannot hijack sentinel 2', () => {
    const leaf1 = rawWhere(Prisma.sql`${self}."title" <> '"public"."Event"."id" = $2'`);
    const leaf2 = rawWhere(Prisma.sql`${self}."views" > ${5}`);

    const out = spliceQuery(
      {
        sql: 'SELECT * FROM "public"."Event" WHERE ("public"."Event"."id" = $1 AND "public"."Event"."id" = $2)',
        args: [leaf1.id.equals, leaf2.id.equals],
        argTypes: [
          { arity: 'scalar', scalarType: 'string', dbType: 'TEXT' },
          { arity: 'scalar', scalarType: 'string', dbType: 'TEXT' },
        ],
      },
      'postgres',
    );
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
        spliceQuery(
          {
            sql: 'SELECT * FROM "public"."Event" WHERE "public"."Event"."id" <> $1',
            args: [s],
            argTypes,
          },
          'postgres',
        ),
      'pattern_mismatch',
    );
    expectRawWhereError(
      () =>
        spliceQuery(
          {
            sql: 'SELECT * FROM "public"."Event" WHERE "public"."Event"."id" ILIKE $1',
            args: [s],
            argTypes,
          },
          'postgres',
        ),
      'pattern_mismatch',
    );
    // Duplicate match
    expectRawWhereError(
      () =>
        spliceQuery(
          {
            sql: 'SELECT * FROM "public"."Event" WHERE ("public"."Event"."id" = $1 OR "public"."Event"."id" = $1)',
            args: [s],
            argTypes,
          },
          'postgres',
        ),
      'pattern_mismatch',
    );
    // Extra non-anchor reference to $1
    expectRawWhereError(
      () =>
        spliceQuery(
          {
            sql: 'SELECT $1 FROM "public"."Event" WHERE "public"."Event"."id" = $1',
            args: [s],
            argTypes,
          },
          'postgres',
        ),
      'pattern_mismatch',
    );
  });

  test('analyzeSqlPosition and conditional IS TRUE preserve indexes in positive WHERE and 2VL under boolean NOT', () => {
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
      expect(analyzeSqlPosition(sql, idx, 'postgres').negated).toBe(false);
      const out = spliceQuery({ sql, args: [sentinel], argTypes }, 'postgres');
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
      expect(analyzeSqlPosition(sql, idx, 'postgres').negated).toBe(true);
      const out = spliceQuery({ sql, args: [sentinel], argTypes }, 'postgres');
      expect(out.sql).toContain('IS TRUE');
      expect(out.sql).toContain('($1::text IS NOT NULL AND ((\n');
    }
  });
});

describe('createRawWhereAdapter proxy contract', () => {
  test('rejects unsupported adapter factories (sqlserver) and accepts postgres, mysql, and sqlite with provider-aware isRawWhereClient', () => {
    const mssqlFactory = {
      provider: 'sqlserver',
      adapterName: 'fake-mssql',
      connect: async () => ({}) as SqlDriverAdapter,
    } as unknown as SqlDriverAdapterFactory;

    expectRawWhereError(() => createRawWhereAdapter(mssqlFactory), 'invalid_options');
    expect(isRawWhereClient({ _engineConfig: { adapter: mssqlFactory } })).toBe(false);

    for (const provider of ['postgres', 'mysql', 'sqlite'] as const) {
      const factory = {
        provider,
        adapterName: `fake-${provider}`,
        connect: async () => ({}) as SqlDriverAdapter,
      } as unknown as SqlDriverAdapterFactory;
      const wrapped = createRawWhereAdapter(factory);
      const fakeClient = { _engineConfig: { adapter: wrapped } };
      expect(isRawWhereClient(fakeClient)).toBe(true);
      expect(isRawWhereClient(fakeClient, provider)).toBe(true);
      const other = provider === 'postgres' ? 'mysql' : 'postgres';
      expect(isRawWhereClient(fakeClient, other)).toBe(false);
    }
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

describe('multi-provider splicing, identifier(), and lexical guards', () => {
  test('identifier() validates inputs, rejects arrays, and quotes per provider at splice time', () => {
    expectRawWhereError(() => identifier(''), 'invalid_value');
    expectRawWhereError(() => identifier('   '), 'invalid_value');
    expectRawWhereError(() => identifier('bad\0col'), 'invalid_value');
    expectRawWhereError(() => identifier(123 as unknown as string), 'invalid_value');
    expectRawWhereError(
      () => rawWhere(Prisma.sql`${self}."x" = ANY(${[identifier('a')]})`),
      'invalid_value',
    );

    const leaf = rawWhere(
      Prisma.sql`${self}.${identifier('a.b"c`d')} > ${self}.${identifier('budget')}`,
    );

    const pg = spliceQuery(
      {
        sql: 'SELECT * FROM "public"."Deal" WHERE "public"."Deal"."id" = $1',
        args: [leaf.id.equals],
        argTypes: [{ arity: 'scalar', scalarType: 'string' }],
      },
      'postgres',
    );
    expect(pg.sql).toContain('"public"."Deal"."a.b""c`d" > "public"."Deal"."budget"');

    const mysql = spliceQuery(
      {
        sql: 'SELECT * FROM `app`.`Deal` WHERE `app`.`Deal`.`id` = ?',
        args: [leaf.id.equals],
        argTypes: [{ arity: 'scalar', scalarType: 'string' }],
      },
      'mysql',
    );
    expect(mysql.sql).toContain('`app`.`Deal`.`a.b"c``d` > `app`.`Deal`.`budget`');
    expect(mysql.args).toEqual([]);
    expect(mysql.argTypes).toEqual([]);

    const sqlite = spliceQuery(
      {
        sql: 'SELECT * FROM `main`.`Deal` WHERE `main`.`Deal`.`id` = ?',
        args: [leaf.id.equals],
        argTypes: [{ arity: 'scalar', scalarType: 'string' }],
      },
      'sqlite',
    );
    expect(sqlite.sql).toContain('`main`.`Deal`."a.b""c`d" > `main`.`Deal`."budget"');
    expect(sqlite.args).toEqual([]);
  });

  test('allows token-only fragments and rejects reserved sentinel prefix in fragment parameters', () => {
    const tokenOnly = rawWhere(Prisma.sql`${identifier('active')}`);
    const out = spliceQuery(
      {
        sql: 'SELECT * FROM `main`.`Deal` WHERE `main`.`Deal`.`id` = ?',
        args: [tokenOnly.id.equals],
        argTypes: [{ arity: 'scalar', scalarType: 'string' }],
      },
      'sqlite',
    );
    expect(out.sql).toContain('"active"');

    expectRawWhereError(
      () => rawWhere(Prisma.sql`${self}."note" = ${`${SENTINEL_PREFIX}smuggled`}`),
      'invalid_value',
    );
    expectRawWhereError(
      () => rawWhere(Prisma.sql`${self}."tags" && ${[`${SENTINEL_PREFIX}smuggled`]}`),
      'invalid_value',
    );
  });

  test('positional splicing builds SQL, args, and argTypes in one forward pass and is double-splice idempotent', () => {
    const leaf1 = rawWhere(
      Prisma.sql`${self}.${identifier('spent')} > ${100} AND ${self}.${identifier('title')} <> ${'a?b'}`,
    );
    const leaf2 = rawWhere(Prisma.sql`${self}.${identifier('active')} = ${true}`);

    for (const provider of ['mysql', 'sqlite'] as const) {
      const sql =
        provider === 'mysql'
          ? 'SELECT `app`.`Deal`.`id` FROM `app`.`Deal` WHERE (`app`.`Deal`.`organizationId` = ? AND `app`.`Deal`.`id` = ? AND `app`.`Deal`.`tier` >= ? AND `app`.`Deal`.`id` = ? AND `app`.`Deal`.`title` <> ?)'
          : 'SELECT `main`.`Deal`.`id` FROM `main`.`Deal` WHERE (`main`.`Deal`.`organizationId` = ? AND `main`.`Deal`.`id` = ? AND `main`.`Deal`.`tier` >= ? AND `main`.`Deal`.`id` = ? AND `main`.`Deal`.`title` <> ?)';

      const once = spliceQuery(
        {
          sql,
          args: ['org-1', leaf1.id.equals, 2, leaf2.id.equals, 'skip'],
          argTypes: [
            { arity: 'scalar', scalarType: 'string' },
            { arity: 'scalar', scalarType: 'string' },
            { arity: 'scalar', scalarType: 'int' },
            { arity: 'scalar', scalarType: 'string' },
            { arity: 'scalar', scalarType: 'string' },
          ],
        },
        provider,
      );

      expect(once.args).toEqual(['org-1', 100, 'a?b', 2, true, 'skip']);
      expect(once.argTypes).toEqual([
        { arity: 'scalar', scalarType: 'string' },
        { arity: 'scalar', scalarType: 'int' },
        { arity: 'scalar', scalarType: 'string' },
        { arity: 'scalar', scalarType: 'int' },
        { arity: 'scalar', scalarType: 'boolean' },
        { arity: 'scalar', scalarType: 'string' },
      ]);
      expect(once.sql).not.toContain('IS NOT NULL');
      expect(spliceQuery(once, provider)).toBe(once);
    }
  });

  test('uses COALESCE(..., 0) under SQLite NOT and IS TRUE under MySQL NOT while respecting provider lexing', () => {
    const leaf = rawWhere(Prisma.sql`${self}.${identifier('flag')} = ${1}`);
    const sentinel = leaf.id.equals;
    const argTypes = [{ arity: 'scalar' as const, scalarType: 'string' as const }];

    // SQLite: negated wraps in COALESCE(..., 0), positive stays bare, [col] and `col` are opaque
    const sqliteNeg =
      'SELECT `main`.`Deal`.`id` FROM `main`.`Deal` WHERE (NOT `main`.`Deal`.`id` = ?)';
    const sqliteNegOut = spliceQuery({ sql: sqliteNeg, args: [sentinel], argTypes }, 'sqlite');
    expect(sqliteNegOut.sql).toContain('COALESCE((\n`main`.`Deal`."flag" = ?\n), 0)');
    expect(sqliteNegOut.sql).not.toContain('IS TRUE');

    const sqlitePos =
      'SELECT `main`.`Deal`.`id` FROM `main`.`Deal` WHERE ([NOT] = 1 AND `main`.`Deal`.`id` = ?)';
    const sqlitePosOut = spliceQuery({ sql: sqlitePos, args: [sentinel], argTypes }, 'sqlite');
    expect(sqlitePosOut.sql).not.toContain('COALESCE');

    // MySQL: negated wraps in IS TRUE, `a--b` is arithmetic (not comment), # is comment, \' escapes quote
    const mysqlNeg =
      "SELECT `app`.`Deal`.`id` FROM `app`.`Deal` WHERE (`app`.`Deal`.`note` = 'it\\'s NOT' AND `app`.`Deal`.`a`--`app`.`Deal`.`b` > 0 AND NOT `app`.`Deal`.`id` = ?)";
    const mysqlNegOut = spliceQuery({ sql: mysqlNeg, args: [sentinel], argTypes }, 'mysql');
    expect(mysqlNegOut.sql).toContain('IS TRUE');

    const mysqlHashPos =
      'SELECT `app`.`Deal`.`id` FROM `app`.`Deal` WHERE # NOT\n`app`.`Deal`.`id` = ?';
    const mysqlHashOut = spliceQuery({ sql: mysqlHashPos, args: [sentinel], argTypes }, 'mysql');
    expect(mysqlHashOut.sql).not.toContain('IS TRUE');
  });

  test('rejects unsupported placeholders, executable comments, unclosed quotes, SET/VALUES clauses, and provider-incompatible params', () => {
    const leaf = rawWhere(Prisma.sql`${self}.${identifier('x')} = ${1}`);
    const sentinel = leaf.id.equals;
    const argTypes = [{ arity: 'scalar' as const, scalarType: 'string' as const }];

    // SQLite numbered & named placeholders
    expectRawWhereError(
      () =>
        spliceQuery(
          {
            sql: 'SELECT * FROM `main`.`Deal` WHERE `main`.`Deal`.`id` = ?1',
            args: [sentinel],
            argTypes,
          },
          'sqlite',
        ),
      'pattern_mismatch',
    );
    expectRawWhereError(
      () =>
        spliceQuery(
          {
            sql: 'SELECT * FROM `main`.`Deal` WHERE `main`.`Deal`.`a` = :foo AND `main`.`Deal`.`id` = ?',
            args: [sentinel],
            argTypes,
          },
          'sqlite',
        ),
      'pattern_mismatch',
    );

    // MySQL executable comments
    expectRawWhereError(
      () =>
        spliceQuery(
          {
            sql: 'SELECT * FROM `app`.`Deal` WHERE /*!50000 NOT */ `app`.`Deal`.`id` = ?',
            args: [sentinel],
            argTypes,
          },
          'mysql',
        ),
      'pattern_mismatch',
    );
    expectRawWhereError(
      () =>
        spliceQuery(
          {
            sql: 'SELECT * FROM `app`.`Deal` WHERE /*M! NOT */ `app`.`Deal`.`id` = ?',
            args: [sentinel],
            argTypes,
          },
          'mysql',
        ),
      'pattern_mismatch',
    );

    // Sentinel inside UPDATE SET clause (even if qualified)
    expectRawWhereError(
      () =>
        spliceQuery(
          {
            sql: 'UPDATE `app`.`Deal` SET `app`.`Deal`.`id` = ? WHERE `app`.`Deal`.`tier` = ?',
            args: [sentinel, 1],
            argTypes: [
              { arity: 'scalar', scalarType: 'string' },
              { arity: 'scalar', scalarType: 'int' },
            ],
          },
          'mysql',
        ),
      'pattern_mismatch',
    );

    // Fragment raw placeholder & unclosed quote / comment
    const rawPlaceholderLeaf = rawWhere(Prisma.sql`${self}.${identifier('x')} > ?`);
    expectRawWhereError(
      () =>
        spliceQuery(
          {
            sql: 'SELECT * FROM `app`.`Deal` WHERE `app`.`Deal`.`id` = ?',
            args: [rawPlaceholderLeaf.id.equals],
            argTypes,
          },
          'mysql',
        ),
      'invalid_fragment',
    );

    const rawPgPlaceholder = rawWhere(Prisma.sql`${self}."x" > $1`);
    expectRawWhereError(
      () =>
        spliceQuery(
          {
            sql: 'SELECT * FROM "public"."Deal" WHERE "public"."Deal"."id" = $1',
            args: [rawPgPlaceholder.id.equals],
            argTypes,
          },
          'postgres',
        ),
      'invalid_fragment',
    );

    const unclosedQuote = rawWhere({ strings: ["'unclosed ", "'"], values: [1] });
    expectRawWhereError(
      () =>
        spliceQuery(
          {
            sql: 'SELECT * FROM `app`.`Deal` WHERE `app`.`Deal`.`id` = ?',
            args: [unclosedQuote.id.equals],
            argTypes,
          },
          'mysql',
        ),
      'invalid_fragment',
    );

    const unclosedLineComment = rawWhere({ strings: ['-- comment ', ' = 1'], values: [1] });
    expectRawWhereError(
      () =>
        spliceQuery(
          {
            sql: 'SELECT * FROM `app`.`Deal` WHERE `app`.`Deal`.`id` = ?',
            args: [unclosedLineComment.id.equals],
            argTypes,
          },
          'mysql',
        ),
      'invalid_fragment',
    );

    // Provider-specific Date ArgType + Array/Decimal/BigInt64 guards
    const dateLeaf = rawWhere(
      Prisma.sql`${self}.${identifier('startsAt')} >= ${new Date('2026-10-05T10:00:00Z')}`,
    );
    const pgDate = spliceQuery(
      {
        sql: 'SELECT * FROM "public"."Event" WHERE "public"."Event"."id" = $1',
        args: [dateLeaf.id.equals],
        argTypes,
      },
      'postgres',
    );
    expect(pgDate.argTypes[1]).toEqual({ arity: 'scalar', scalarType: 'string' });

    const mysqlDate = spliceQuery(
      {
        sql: 'SELECT * FROM `app`.`Event` WHERE `app`.`Event`.`id` = ?',
        args: [dateLeaf.id.equals],
        argTypes,
      },
      'mysql',
    );
    expect(mysqlDate.argTypes[0]).toEqual({ arity: 'scalar', scalarType: 'datetime' });

    const sqliteDate = spliceQuery(
      {
        sql: 'SELECT * FROM `main`.`Event` WHERE `main`.`Event`.`id` = ?',
        args: [dateLeaf.id.equals],
        argTypes,
      },
      'sqlite',
    );
    expect(sqliteDate.argTypes[0]).toEqual({ arity: 'scalar', scalarType: 'datetime' });

    const arrayLeaf = rawWhere(Prisma.sql`${self}.${identifier('tags')} && ${['a']}`);
    expectRawWhereError(
      () =>
        spliceQuery(
          {
            sql: 'SELECT * FROM `app`.`Event` WHERE `app`.`Event`.`id` = ?',
            args: [arrayLeaf.id.equals],
            argTypes,
          },
          'mysql',
        ),
      'invalid_value',
    );
    expectRawWhereError(
      () =>
        spliceQuery(
          {
            sql: 'SELECT * FROM `main`.`Event` WHERE `main`.`Event`.`id` = ?',
            args: [arrayLeaf.id.equals],
            argTypes,
          },
          'sqlite',
        ),
      'invalid_value',
    );

    const decimalLeaf = rawWhere(
      Prisma.sql`${self}.${identifier('budget')} > ${new Prisma.Decimal('10.50')}`,
    );
    expectRawWhereError(
      () =>
        spliceQuery(
          {
            sql: 'SELECT * FROM `main`.`Event` WHERE `main`.`Event`.`id` = ?',
            args: [decimalLeaf.id.equals],
            argTypes,
          },
          'sqlite',
        ),
      'invalid_value',
    );

    const hugeBigIntLeaf = rawWhere(
      Prisma.sql`${self}.${identifier('views')} > ${9223372036854775808n}`,
    );
    expectRawWhereError(
      () =>
        spliceQuery(
          {
            sql: 'SELECT * FROM `main`.`Event` WHERE `main`.`Event`.`id` = ?',
            args: [hugeBigIntLeaf.id.equals],
            argTypes,
          },
          'sqlite',
        ),
      'invalid_value',
    );
  });

  test('blocks unclosed block comments in final chunk, SQLite digit-named params, MySQL ON DUPLICATE KEY UPDATE, non-filter clauses, and comment-forged anchors', () => {
    const argTypes = [{ arity: 'scalar' as const, scalarType: 'string' as const }];

    const unclosedBlock = rawWhere({ strings: ['1 = 1 /* unclosed'], values: [] });
    const nestedUnclosed = rawWhere({ strings: ['1 = 1 /* /* */'], values: [] });
    for (const [provider, sql] of [
      ['postgres', 'SELECT * FROM "public"."Deal" WHERE "public"."Deal"."id" = $1'],
      ['mysql', 'SELECT * FROM `app`.`Deal` WHERE `app`.`Deal`.`id` = ?'],
      ['sqlite', 'SELECT * FROM `main`.`Deal` WHERE `main`.`Deal`.`id` = ?'],
    ] as const) {
      expectRawWhereError(
        () => spliceQuery({ sql, args: [unclosedBlock.id.equals], argTypes }, provider),
        'invalid_fragment',
      );
    }
    expectRawWhereError(
      () =>
        spliceQuery(
          {
            sql: 'SELECT * FROM "public"."Deal" WHERE "public"."Deal"."id" = $1',
            args: [nestedUnclosed.id.equals],
            argTypes,
          },
          'postgres',
        ),
      'invalid_fragment',
    );

    const validLeaf = rawWhere(Prisma.sql`${self}.${identifier('x')} = ${1}`);
    for (const paramToken of [':1', '$1', '@1']) {
      expectRawWhereError(
        () =>
          spliceQuery(
            {
              sql: `SELECT * FROM \`main\`.\`Deal\` WHERE \`main\`.\`Deal\`.\`a\` = ${paramToken} AND \`main\`.\`Deal\`.\`id\` = ?`,
              args: [validLeaf.id.equals],
              argTypes,
            },
            'sqlite',
          ),
        'pattern_mismatch',
      );
      const badFragment = rawWhere({ strings: [`1 = ${paramToken}`], values: [] });
      expectRawWhereError(
        () =>
          spliceQuery(
            {
              sql: 'SELECT * FROM `main`.`Deal` WHERE `main`.`Deal`.`id` = ?',
              args: [badFragment.id.equals],
              argTypes,
            },
            'sqlite',
          ),
        'invalid_fragment',
      );
    }

    const mysqlExecCommentFragment = rawWhere({ strings: ['/*!50000 1 = 1 */'], values: [] });
    expectRawWhereError(
      () =>
        spliceQuery(
          {
            sql: 'SELECT * FROM `app`.`Deal` WHERE `app`.`Deal`.`id` = ?',
            args: [mysqlExecCommentFragment.id.equals],
            argTypes,
          },
          'mysql',
        ),
      'invalid_fragment',
    );

    expectRawWhereError(
      () =>
        spliceQuery(
          {
            sql: 'INSERT INTO `app`.`Deal` (`id`, `name`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `app`.`Deal`.`id` = ?',
            args: ['d-1', 'Acme', validLeaf.id.equals],
            argTypes: [
              { arity: 'scalar', scalarType: 'string' },
              { arity: 'scalar', scalarType: 'string' },
              { arity: 'scalar', scalarType: 'string' },
            ],
          },
          'mysql',
        ),
      'pattern_mismatch',
    );
    expectRawWhereError(
      () =>
        spliceQuery(
          {
            sql: 'SELECT "public"."Deal"."id" = $1 FROM "public"."Deal"',
            args: [validLeaf.id.equals],
            argTypes,
          },
          'postgres',
        ),
      'pattern_mismatch',
    );
    expectRawWhereError(
      () =>
        spliceQuery(
          {
            sql: 'UPDATE "public"."Deal" SET "name" = \'x\' WHERE "public"."Deal"."tier" = 1 RETURNING "public"."Deal"."id" = $1',
            args: [validLeaf.id.equals],
            argTypes,
          },
          'postgres',
        ),
      'pattern_mismatch',
    );

    expectRawWhereError(
      () =>
        spliceQuery(
          {
            sql: 'SELECT * FROM "public"."Deal" WHERE -- "public"."Deal"."id" = \n $1',
            args: [validLeaf.id.equals],
            argTypes,
          },
          'postgres',
        ),
      'pattern_mismatch',
    );
    expectRawWhereError(
      () =>
        spliceQuery(
          {
            sql: 'SELECT * FROM `main`.`Deal` WHERE -- `main`.`Deal`.`id` = \n ?',
            args: [validLeaf.id.equals],
            argTypes,
          },
          'sqlite',
        ),
      'pattern_mismatch',
    );
  });
});
