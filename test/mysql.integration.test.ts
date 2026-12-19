import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { createDB } from 'mysql-memory-server';
import {
  column,
  identifier,
  type RawWhereClient,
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
import { Prisma, PrismaClient } from './fixtures-mysql/generated/client';

const MYSQL_VERSION = '8.4.11';
const DDL = readFileSync(join(import.meta.dir, 'fixtures-mysql/generated/schema.sql'), 'utf8');

const MYSQL_META: Record<string, Prisma.NullableJsonNullValueInput | Prisma.InputJsonValue> = {
  'ev-over': { tier: 'gold', flags: ['vip'] },
  'ev-under': { tier: 'free' },
  'ev-null': Prisma.JsonNull,
};

describe('MySQL real mysqld + Prisma 7 + PrismaMariaDb integration', () => {
  let db: Awaited<ReturnType<typeof createDB>>;
  let prisma: RawWhereClient<PrismaClient>;
  let plainPrisma: PrismaClient;

  beforeAll(async () => {
    db = await createDB({ version: MYSQL_VERSION, downloadBinaryOnce: true, logLevel: 'ERROR' });
    const config = {
      host: '127.0.0.1',
      port: db.port,
      user: db.username,
      database: db.dbName,
      connectionLimit: 5,
    };

    prisma = withRawWhere(new PrismaMariaDb(config), (adapter) => new PrismaClient({ adapter }));
    plainPrisma = new PrismaClient({ adapter: new PrismaMariaDb(config) });

    await execDdl(prisma, DDL);
    await seedRelationalData(prisma, (event) => ({
      ...event,
      budget: event.budget === null ? null : new Prisma.Decimal(event.budget.toFixed(2)),
      spent:
        event.spent === null
          ? null
          : new Prisma.Decimal(event.id === 'ev-over' ? '150.50' : event.spent.toFixed(2)),
      meta: MYSQL_META[event.id] ?? Prisma.JsonNull,
    }));
  }, 60_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await plainPrisma?.$disconnect();
    await db?.stop();
  });

  test('provider-aware isRawWhereClient distinguishes wrapped mysql, extensions, transactions, and plain clients', async () => {
    await assertRawWhereClientProvider(prisma, plainPrisma, 'mysql');
  });

  test('column comparisons, identifier(), Date, Decimal, BigInt, Boolean, Bytes, JSON, and multiple leaves', async () => {
    const rows = await prisma.event.findMany({
      where: {
        organizationId: 'org-1',
        AND: [
          rawWhere(Prisma.sql`${column('spent')} > ${column('budget')}`),
          rawWhere(
            Prisma.sql`${self}.${identifier('startsAt')} = ${new Date('2026-06-10T12:00:00.000Z')} AND ${self}.${identifier('spent')} = ${new Prisma.Decimal('150.50')} AND ${self}.${identifier('views')} = ${9007199254740993n} AND ${self}.${identifier('active')} = ${true} AND ${self}.${identifier('payload')} = ${new Uint8Array([1, 2, 3])} AND JSON_CONTAINS(${self}.${identifier('meta')}, CAST(${{ tier: 'gold' }} AS JSON))`,
          ),
        ],
      },
      orderBy: { id: 'asc' },
    });
    expect(rows.map((e) => e.id)).toEqual(['ev-over']);
  });

  test('2VL NULL safety across NOT, some, none, every, and isNot', async () => {
    await assertRelationTwoValuedLogic(prisma, Prisma.sql);
  });

  test('updateMany, deleteMany, $extends, $transaction, and update data leaf refusal', async () => {
    const ext = prisma.$extends({});
    const updated = await ext.event.updateMany({
      where: rawWhere(Prisma.sql`${self}.${identifier('spent')} > ${self}.${identifier('budget')}`),
      data: { title: 'Flagged' },
    });
    expect(updated.count).toBe(1);

    await prisma.$transaction(async (tx) => {
      const deleted = await tx.task.deleteMany({
        where: rawWhere(Prisma.sql`${self}.${identifier('priority')} = ${2}`),
      });
      expect(deleted.count).toBe(1);
    });

    await assertUpdateDataLeafRefused(prisma, Prisma.sql);
  });
});
