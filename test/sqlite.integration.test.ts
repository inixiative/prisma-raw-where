import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaLibSql } from '@prisma/adapter-libsql';
import { createRawWhereAdapter, identifier, rawWhere, self } from '../src/index';
import {
  assertProviderCapability,
  assertRelationTwoValuedLogic,
  assertUpdateSetSentinelRefused,
  execDdl,
} from './fixtures/sqlAssertions';
import { Prisma, PrismaClient } from './fixtures-sqlite/generated/client';

const DDL = readFileSync(join(import.meta.dir, 'fixtures-sqlite/generated/schema.sql'), 'utf8');

const seedSqlite = async (prisma: PrismaClient): Promise<void> => {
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
        budget: 100,
        spent: 150,
        views: 9007199254740993n,
        active: true,
        payload: Buffer.from([1, 2, 3]),
      },
      {
        id: 'ev-under',
        organizationId: 'org-1',
        sponsorId: null,
        title: 'Under Budget',
        startsAt: new Date('2026-06-20T12:00:00.000Z'),
        endsAt: new Date('2026-06-21T12:00:00.000Z'),
        budget: 200,
        spent: 50,
        views: 10n,
        active: false,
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

  await prisma.flagRecord.createMany({
    data: [
      { id: 'f-1', flag: 1, true: 0 },
      { id: 'f-2', flag: null, true: null },
    ],
  });
};

describe('SQLite real Prisma 7 + PrismaLibSql integration', () => {
  let tmpDir: string;
  let prisma: PrismaClient;
  let plainPrisma: PrismaClient;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'prw-sqlite-'));
    const dbUrl = `file:${join(tmpDir, 'main.db')}`;
    const adapter = createRawWhereAdapter(new PrismaLibSql({ url: dbUrl, intMode: 'bigint' }));
    prisma = new PrismaClient({ adapter });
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
    await assertProviderCapability(prisma, plainPrisma, 'sqlite');
  });

  test('column comparisons, identifier(), Date (iso8601), BigInt, Boolean, Bytes, and multiple sentinels', async () => {
    const overBudget = await prisma.event.findMany({
      where: {
        organizationId: 'org-1',
        AND: [
          rawWhere(Prisma.sql`${self}.${identifier('spent')} > ${self}.${identifier('budget')}`),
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
    const msAdapter = createRawWhereAdapter(
      new PrismaLibSql({ url: ':memory:', intMode: 'bigint' }, { timestampFormat: 'unixepoch-ms' }),
    );
    const msPrisma = new PrismaClient({ adapter: msAdapter });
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
    // Regression: table has a column literally named `true` set to 0/NULL.
    // `NOT ((flag = 1) IS TRUE)` would return f-1; `NOT COALESCE((flag = 1), 0)` returns f-2.
    const negatedFlags = await prisma.flagRecord.findMany({
      where: {
        NOT: rawWhere(Prisma.sql`${self}.${identifier('flag')} = ${1}`),
      },
      orderBy: { id: 'asc' },
    });
    expect(negatedFlags.map((r) => r.id)).toEqual(['f-2']);

    await assertRelationTwoValuedLogic(prisma, Prisma.sql);
  });

  test('updateMany, deleteMany, $extends, $transaction, double-wrap, and SET sentinel refusal', async () => {
    const txUrl = `file:${join(tmpDir, 'tx.db')}`;
    const doubleAdapter = createRawWhereAdapter(
      createRawWhereAdapter(new PrismaLibSql({ url: txUrl, intMode: 'bigint' })),
    );
    const db = new PrismaClient({ adapter: doubleAdapter });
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

      await assertUpdateSetSentinelRefused(db, Prisma.sql);
    } finally {
      await db.$disconnect();
    }
  });
});
