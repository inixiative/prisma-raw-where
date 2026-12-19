import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { createDB } from 'mysql-memory-server';
import { createRawWhereAdapter, identifier, rawWhere, self } from '../src/index';
import {
  assertProviderCapability,
  assertRelationTwoValuedLogic,
  assertUpdateSetSentinelRefused,
  execDdl,
} from './fixtures/sqlAssertions';
import { Prisma, PrismaClient } from './fixtures-mysql/generated/client';

const MYSQL_VERSION = '8.4.11';
const DDL = readFileSync(join(import.meta.dir, 'fixtures-mysql/generated/schema.sql'), 'utf8');

describe('MySQL real mysqld + Prisma 7 + PrismaMariaDb integration', () => {
  let db: Awaited<ReturnType<typeof createDB>>;
  let prisma: PrismaClient;
  let doublePrisma: PrismaClient;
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

    prisma = new PrismaClient({ adapter: createRawWhereAdapter(new PrismaMariaDb(config)) });
    doublePrisma = new PrismaClient({
      adapter: createRawWhereAdapter(createRawWhereAdapter(new PrismaMariaDb(config))),
    });
    plainPrisma = new PrismaClient({ adapter: new PrismaMariaDb(config) });

    await execDdl(prisma, DDL);

    await prisma.organization.createMany({
      data: [
        { id: 'org-1', name: 'Acme', tier: 2 },
        { id: 'org-2', name: 'Beta', tier: 1 },
      ],
    });

    await prisma.event.createMany({
      data: [
        {
          id: 'ev-over',
          organizationId: 'org-1',
          sponsorId: 'org-2',
          title: 'Over Budget',
          startsAt: new Date('2026-06-10T12:00:00.000Z'),
          endsAt: new Date('2026-06-11T12:00:00.000Z'),
          budget: new Prisma.Decimal('100.00'),
          spent: new Prisma.Decimal('150.50'),
          views: 9007199254740993n,
          active: true,
          meta: { tier: 'gold', flags: ['vip'] },
          payload: Buffer.from([1, 2, 3]),
        },
        {
          id: 'ev-under',
          organizationId: 'org-1',
          sponsorId: null,
          title: 'Under Budget',
          startsAt: new Date('2026-06-20T12:00:00.000Z'),
          endsAt: new Date('2026-06-21T12:00:00.000Z'),
          budget: new Prisma.Decimal('200.00'),
          spent: new Prisma.Decimal('50.00'),
          views: 10n,
          active: false,
          meta: { tier: 'free' },
          payload: Buffer.from([4, 5]),
        },
        {
          id: 'ev-null',
          organizationId: 'org-2',
          sponsorId: 'org-1',
          title: 'Nullable Metrics',
          startsAt: new Date('2026-06-15T12:00:00.000Z'),
          endsAt: null,
          budget: null,
          spent: null,
          views: null,
          active: true,
          meta: Prisma.JsonNull,
          payload: null,
        },
      ],
    });

    await prisma.task.createMany({
      data: [
        { id: 't-1', eventId: 'ev-over', title: 'Urgent', priority: 10, done: false },
        { id: 't-2', eventId: 'ev-over', title: 'Normal', priority: 5, done: true },
        { id: 't-3', eventId: 'ev-under', title: 'Low', priority: 2, done: true },
      ],
    });
  }, 60_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await doublePrisma?.$disconnect();
    await plainPrisma?.$disconnect();
    await db?.stop();
  });

  test('provider-aware isRawWhereClient distinguishes wrapped mysql, extensions, transactions, and plain clients', async () => {
    await assertProviderCapability(prisma, plainPrisma, 'mysql');
  });

  test('column comparisons, identifier(), Date, Decimal, BigInt, Boolean, Bytes, JSON, and multiple sentinels', async () => {
    const rows = await doublePrisma.event.findMany({
      where: {
        organizationId: 'org-1',
        AND: [
          rawWhere(Prisma.sql`${self}.${identifier('spent')} > ${self}.${identifier('budget')}`),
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

  test('updateMany, deleteMany, $extends, $transaction, and SET sentinel refusal', async () => {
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

    await assertUpdateSetSentinelRefused(prisma, Prisma.sql);
  });
});
