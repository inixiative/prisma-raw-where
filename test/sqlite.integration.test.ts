import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaLibSql } from '@prisma/adapter-libsql';
import { activeCapabilityCount } from '../src/client';
import {
  column,
  identifier,
  type RawWhereClient,
  RawWhereError,
  rawWhere,
  self,
  withRawWhere,
} from '../src/index';
import {
  assertRawWhereClientProvider,
  assertRelationTwoValuedLogic,
  assertUpdateDataLeafRefused,
  execDdl,
  seedRelationalData,
} from './fixtures/sqlAssertions';
import { Prisma, PrismaClient } from './fixtures-sqlite/generated/client';

const DDL = readFileSync(join(import.meta.dir, 'fixtures-sqlite/generated/schema.sql'), 'utf8');
const exec = <T>(thenable: PromiseLike<T>): Promise<T> => Promise.resolve(thenable);

const seedSqlite = async (prisma: RawWhereClient<PrismaClient>): Promise<void> => {
  await seedRelationalData(prisma);
  await prisma.flagRecord.createMany({
    data: [
      { id: 'f-1', flag: 1, true: 0 },
      { id: 'f-2', flag: null, true: null },
    ],
  });
};

describe('SQLite real Prisma 7 + PrismaLibSql integration', () => {
  let tmpDir: string;
  let prisma: RawWhereClient<PrismaClient>;
  let plainPrisma: PrismaClient;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'prw-sqlite-'));
    const dbUrl = `file:${join(tmpDir, 'main.db')}`;
    prisma = withRawWhere(
      new PrismaLibSql({ url: dbUrl, intMode: 'bigint' }),
      (adapter) => new PrismaClient({ adapter }),
    );
    await execDdl(prisma, DDL);
    await seedSqlite(prisma);

    plainPrisma = new PrismaClient({
      adapter: new PrismaLibSql({ url: dbUrl, intMode: 'bigint' }),
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await plainPrisma.$disconnect();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test('provider-aware isRawWhereClient distinguishes wrapped sqlite, extensions, transactions, and plain clients', async () => {
    await assertRawWhereClientProvider(prisma, plainPrisma, 'sqlite');
  });

  test('column comparisons, identifier(), Date (iso8601), BigInt, Boolean, Bytes, and multiple leaves', async () => {
    const overBudget = await prisma.event.findMany({
      where: {
        organizationId: 'org-1',
        AND: [
          rawWhere(Prisma.sql`${column('spent')} > ${column('budget')}`),
          rawWhere(
            Prisma.sql`${self}.${identifier('startsAt')} = ${new Date('2026-06-10T12:00:00.000Z')} AND ${self}.${identifier('views')} = ${9007199254740993n} AND ${self}.${identifier('active')} = ${true} AND ${self}.${identifier('payload')} = ${new Uint8Array([1, 2, 3])}`,
          ),
        ],
      },
      orderBy: { id: 'asc' },
    });
    expect(overBudget.map((e) => e.id)).toEqual(['ev-over']);
  });

  test('unixepoch-ms timestampFormat matches Date parameters accurately', async () => {
    const msPrisma = withRawWhere(
      new PrismaLibSql({ url: ':memory:', intMode: 'bigint' }, { timestampFormat: 'unixepoch-ms' }),
      (adapter) => new PrismaClient({ adapter }),
    );
    try {
      await execDdl(msPrisma, DDL);
      await seedSqlite(msPrisma);
      const rows = await msPrisma.event.findMany({
        where: rawWhere(
          Prisma.sql`${self}.${identifier('startsAt')} = ${new Date('2026-06-20T12:00:00.000Z')}`,
        ),
      });
      expect(rows.map((r) => r.id)).toEqual(['ev-under']);
    } finally {
      await msPrisma.$disconnect();
    }
  });

  test('COALESCE((pred), 0) avoids SQLite column-named-true bug under NOT and preserves 2VL across NOT, every, none, some, isNot', async () => {
    const negatedFlags = await prisma.flagRecord.findMany({
      where: {
        NOT: rawWhere(Prisma.sql`${self}.${identifier('flag')} = ${1}`),
      },
      orderBy: { id: 'asc' },
    });
    expect(negatedFlags.map((r) => r.id)).toEqual(['f-2']);

    await assertRelationTwoValuedLogic(prisma, Prisma.sql);
  });

  test('SQLite CR line comments, numeric/unicode named params, and trailing-digit placeholder adjacency all fail closed before modifying rows', async () => {
    const crWhere = rawWhere(Prisma.sql`1 = 1 -- note\r AND id = ${'f-1'}`);
    await expect(exec(prisma.flagRecord.deleteMany({ where: crWhere }))).rejects.toThrow(
      /unterminated line comment/i,
    );

    const dollarParamWhere = rawWhere(Prisma.sql`flag = $1 OR ${1} IS NULL`);
    await expect(
      exec(prisma.flagRecord.updateMany({ where: dollarParamWhere, data: { true: 4 } })),
    ).rejects.toThrow(/bare parameter placeholder '\$1'/i);

    for (const badParam of [
      rawWhere(Prisma.sql`flag = $::name OR ${2} IS NULL`),
      rawWhere(Prisma.sql`flag = @::name OR ${2} IS NULL`),
      rawWhere(Prisma.sql`flag = #name OR ${2} IS NULL`),
      rawWhere(Prisma.sql`flag = :$ OR ${2} IS NULL`),
      rawWhere(Prisma.sql`flag = @$ OR ${2} IS NULL`),
      rawWhere(Prisma.sql`flag = #$ OR ${2} IS NULL`),
      rawWhere(Prisma.sql`flag = $$ OR ${2} IS NULL`),
    ]) {
      await expect(
        exec(prisma.flagRecord.updateMany({ where: badParam, data: { true: 7 } })),
      ).rejects.toThrow(/bare parameter placeholder/i);
    }

    const adjacentDigitWhere = rawWhere(Prisma.sql`flag = ${1}1`);
    await expect(
      exec(prisma.flagRecord.updateMany({ where: adjacentDigitWhere, data: { true: 2 } })),
    ).rejects.toThrow(/cannot be immediately followed by a digit/i);

    // Discarded capability placements (`omit: leaf`) and `.in` extraction fail closed before modifying rows.
    const validLeaf = rawWhere(Prisma.sql`flag = ${2}`);
    await expect(
      exec(
        prisma.flagRecord.updateManyAndReturn({
          omit: validLeaf as unknown as Record<string, boolean>,
          data: { true: 7 },
        }),
      ),
    ).rejects.toThrow(/not permitted in this Prisma operation clause/i);
    expect(() => validLeaf.id.in).toThrow(RawWhereError);

    // Zero rows deleted or modified across all three rejected queries
    const rows = await prisma.flagRecord.findMany({ orderBy: { id: 'asc' } });
    expect(rows).toEqual([
      { id: 'f-1', flag: 1, true: 0 },
      { id: 'f-2', flag: null, true: null },
    ]);
    expect(activeCapabilityCount(prisma)).toBe(0);
  });

  test('rejects unpaired client passed to withRawWhere and cleans up delayed async sibling in failed batch $transaction', async () => {
    const rawFactory = new PrismaLibSql({ url: ':memory:', intMode: 'bigint' });
    const existingBase = new PrismaClient({ adapter: rawFactory });
    try {
      expect(() => withRawWhere(rawFactory, () => existingBase)).toThrow(RawWhereError);
    } finally {
      await existingBase.$disconnect();
    }

    // Delayed async extension sibling in failed batch $transaction cannot leak after settlement.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const delayUrl = `file:${join(tmpDir, 'delay.db')}`;
    const delayedClient = withRawWhere(
      new PrismaLibSql({ url: delayUrl, intMode: 'bigint' }),
      (adapter) =>
        new PrismaClient({ adapter }).$extends({
          name: 'delay-sibling',
          query: {
            flagRecord: {
              async findMany({ args, query }) {
                if (args.where && 'id' in args.where) await gate;
                return query(args);
              },
            },
          },
        }),
    );
    try {
      await execDdl(delayedClient, DDL);
      const leaf = rawWhere(Prisma.sql`1 = 1`);
      await expect(
        delayedClient.$transaction([
          delayedClient.flagRecord.findMany({ where: leaf }),
          (
            delayedClient.flagRecord.findMany as unknown as (args: Record<string, unknown>) => never
          )({ select: { id: true }, include: {} }),
        ]),
      ).rejects.toThrow();

      expect(activeCapabilityCount(delayedClient)).toBe(0);
      release();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(activeCapabilityCount(delayedClient)).toBe(0);
    } finally {
      await delayedClient.$disconnect();
    }
  });

  test('updateMany, deleteMany, $extends, $transaction, and update data leaf refusal', async () => {
    const txUrl = `file:${join(tmpDir, 'tx.db')}`;
    const db = withRawWhere(
      new PrismaLibSql({ url: txUrl, intMode: 'bigint' }),
      (adapter) => new PrismaClient({ adapter }),
    );
    try {
      await execDdl(db, DDL);
      await seedSqlite(db);

      const ext = db.$extends({});
      const updated = await ext.event.updateMany({
        where: rawWhere(
          Prisma.sql`${self}.${identifier('spent')} > ${self}.${identifier('budget')}`,
        ),
        data: { title: 'Flagged' },
      });
      expect(updated.count).toBe(1);

      await db.$transaction(async (tx) => {
        const deletedTasks = await tx.task.deleteMany({
          where: rawWhere(Prisma.sql`${self}.${identifier('priority')} >= ${5}`),
        });
        expect(deletedTasks.count).toBe(2);

        const deletedEvents = await tx.event.deleteMany({
          where: rawWhere(Prisma.sql`${self}.${identifier('title')} = ${'Flagged'}`),
        });
        expect(deletedEvents.count).toBe(1);
      });

      const remaining = await db.event.findMany({ orderBy: { id: 'asc' } });
      expect(remaining.map((e) => e.id)).toEqual(['ev-null', 'ev-under']);

      await assertUpdateDataLeafRefused(db, Prisma.sql);
    } finally {
      await db.$disconnect();
    }
  });
});
