import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PrismaPg } from '@prisma/adapter-pg';
import { activeCapabilityCount } from '../src/client';
import {
  column,
  defineRawWherePredicate,
  isRawWhereClient,
  type RawWhereLeaf,
  rawWhere,
  self,
  withRawWhere,
} from '../src/index';
import { leafFilterSpec } from '../src/leaf';
import { CAPABILITY_PREFIX } from '../src/tokens';
import { Prisma, PrismaClient } from './fixtures/generated/client';
import { startTestHarness } from './fixtures/harness';

let harness: Awaited<ReturnType<typeof startTestHarness>>;

beforeAll(async () => {
  harness = await startTestHarness();
});

beforeEach(async () => {
  await harness.reset();
});

afterAll(async () => {
  await harness.close();
});

const ids = (rows: Array<{ id: string }>): string[] => rows.map((r) => r.id).sort();
const exec = <T>(thenable: PromiseLike<T>): Promise<T> => Promise.resolve(thenable);

describe('Prisma 7 + PrismaPg + PGlite integration', () => {
  describe('relative comparisons, arithmetic, regex, JSON, arrays, subqueries', () => {
    test('relative date comparison with make_interval arithmetic', async () => {
      // Duration > 2 days: ev-1 (4d), ev-4 (10d), ev-5 (7d). ev-2 is 1d, ev-3 has NULL endsAt.
      const longerThanDays = defineRawWherePredicate(
        'longerThanDays',
        ({ days }: { days: number }) =>
          Prisma.sql`${self}."endsAt" > ${self}."startsAt" + make_interval(days => ${days})`,
      );

      const rows = await harness.prisma.event.findMany({
        where: { deletedAt: null, AND: [longerThanDays({ days: 2 })] },
        select: { id: true },
      });
      expect(ids(rows)).toEqual(['ev-1', 'ev-4']);
    });

    test('nested Prisma.sql composition, Prisma.join, and column() helper', async () => {
      const budgetGap = Prisma.sql`${column('budget')} - ${column('spent')}`;
      const statuses = ['active', 'archived'];

      // ev-1: 1000 - 250.5 = 749.5 (> 100), active
      // ev-2: 500 - 600 = -100
      // ev-4: 2000 - 1990 = 10
      const rows = await harness.prisma.event.findMany({
        where: {
          deletedAt: null,
          AND: [
            rawWhere(
              Prisma.sql`${budgetGap} > ${new Prisma.Decimal('100.00')} AND ${column('status')}::text IN (${Prisma.join(statuses)})`,
            ),
          ],
        },
        select: { id: true },
      });
      expect(ids(rows)).toEqual(['ev-1']);

      // README Quick Start: column arithmetic with parameterized multiplier (`spent > budget * 1.1`)
      // ev-2: 600 > 500 * 1.1 (550); ev-1: 250.5 <= 1100; ev-4: 1990 <= 2200
      const overBudgetWithBuffer = rawWhere(
        Prisma.sql`${column('spent')} > ${column('budget')} * ${1.1}`,
      );
      const [overItems, overTotal] = await Promise.all([
        harness.prisma.event.findMany({
          where: { AND: [{ status: 'active' }, overBudgetWithBuffer] },
          select: { id: true },
        }),
        harness.prisma.event.count({
          where: { AND: [{ status: 'active' }, overBudgetWithBuffer] },
        }),
      ]);
      expect(ids(overItems)).toEqual(['ev-2']);
      expect(overTotal).toBe(1);
    });

    test('regex (~*), JSONB extraction, and Postgres array membership', async () => {
      const rows = await harness.prisma.event.findMany({
        where: {
          deletedAt: null,
          AND: [
            rawWhere(Prisma.sql`${self}."title" ~* ${'^(launch|summit)$'}`),
            rawWhere(Prisma.sql`${self}."meta"->>'tier' = ${'gold'}`),
            rawWhere(Prisma.sql`${'vip'} = ANY(${self}."tags")`),
          ],
        },
        select: { id: true },
      });
      expect(ids(rows)).toEqual(['ev-1', 'ev-4']);
    });

    test('correlated EXISTS for cross-relation comparison and atLeast N (OFFSET N-1)', async () => {
      // Events whose parent org has tier >= 3 AND have at least 2 tasks
      const rows = await harness.prisma.event.findMany({
        where: {
          deletedAt: null,
          AND: [
            rawWhere(
              Prisma.sql`EXISTS (SELECT 1 FROM "public"."Organization" o WHERE o."id" = ${self}."organizationId" AND o."deletedAt" IS NULL AND o."tier" >= ${3})`,
            ),
            rawWhere(
              Prisma.sql`EXISTS (SELECT 1 FROM "public"."Task" t WHERE t."eventId" = ${self}."id" OFFSET ${1})`,
            ),
          ],
        },
        select: { id: true },
      });
      expect(ids(rows)).toEqual(['ev-1', 'ev-2']);
    });
  });

  describe('every Prisma query position, boolean combinator, and 3VL semantics', () => {
    test('NOT enforces two-valued logic on NULL rows via IS TRUE (bare, AND, OR)', async () => {
      // startsAt < endsAt is TRUE for ev-1, ev-2, ev-4, ev-5, and SQL NULL for ev-3 (endsAt IS NULL).
      // Under NOT, ev-3 MUST match because ((NULL) IS TRUE) is FALSE -> NOT FALSE is TRUE.
      const hasDuration = rawWhere(Prisma.sql`${self}."endsAt" > ${self}."startsAt"`);
      const rows = await harness.prisma.event.findMany({
        where: { NOT: hasDuration },
        select: { id: true },
      });
      expect(ids(rows)).toEqual(['ev-3']);

      // NOT { AND: [active, hasDuration] }: ev-3 is draft+NULL -> matches; ev-4 is archived -> matches
      const notActiveWithDuration = await harness.prisma.event.findMany({
        where: {
          deletedAt: null,
          NOT: { AND: [{ status: 'active' }, hasDuration] },
        },
        select: { id: true },
      });
      expect(ids(notActiveWithDuration)).toEqual(['ev-3', 'ev-4']);

      // NOT { OR: [status = 'archived', hasDuration] }: only ev-3 (draft + NULL endsAt) matches!
      // Without IS TRUE, (FALSE OR NULL) is NULL -> NOT NULL is NULL -> ev-3 would be DROPPED!
      const notArchivedOrHasDuration = await harness.prisma.event.findMany({
        where: {
          deletedAt: null,
          NOT: { OR: [{ status: 'archived' }, hasDuration] },
        },
        select: { id: true },
      });
      expect(ids(notArchivedOrHasDuration)).toEqual(['ev-3']);
    });

    test('OR mixes rawWhere with standard Prisma filters', async () => {
      const rows = await harness.prisma.event.findMany({
        where: {
          deletedAt: null,
          OR: [
            rawWhere(Prisma.sql`${self}."spent" > ${self}."budget"`), // ev-2
            { status: 'draft' }, // ev-3
          ],
        },
        select: { id: true },
      });
      expect(ids(rows)).toEqual(['ev-2', 'ev-3']);
    });

    test('AND combines rawWhere with an explicit id equality and reuses the same leaf twice', async () => {
      const highViews = rawWhere(Prisma.sql`${self}."views" >= ${1000}`);
      const rows = await harness.prisma.event.findMany({
        where: {
          AND: [{ id: 'ev-1' }, highViews, highViews],
        },
        select: { id: true },
      });
      expect(ids(rows)).toEqual(['ev-1']);
    });

    test('to-many some, every (critical 3VL NULL check!), and none', async () => {
      const dueAfterOct1 = rawWhere(
        Prisma.sql`${self}."dueAt" > ${new Date('2026-10-01T00:00:00Z')}`,
      );

      // some: ev-1 (t-1..3), ev-2 (t-4), ev-4 (t-6)
      const someRows = await harness.prisma.event.findMany({
        where: { deletedAt: null, tasks: { some: dueAfterOct1 } },
        select: { id: true },
      });
      expect(ids(someRows)).toEqual(['ev-1', 'ev-2', 'ev-4']);

      // every: ev-2 has t-5 with dueAt = NULL!
      // Without `IS TRUE`, NOT (NULL) would be falsy and ev-2 would WRONGLY pass `every`.
      // With `IS TRUE`, ev-2 is excluded; ev-1, ev-3 (0 tasks = vacuously true), ev-4 pass.
      const everyRows = await harness.prisma.event.findMany({
        where: { deletedAt: null, tasks: { every: dueAfterOct1 } },
        select: { id: true },
      });
      expect(ids(everyRows)).toEqual(['ev-1', 'ev-3', 'ev-4']);

      // Compound `every: { OR: [...] }` with NULL child row must also keep 2VL via `IS TRUE`.
      const everyOrRows = await harness.prisma.event.findMany({
        where: { deletedAt: null, tasks: { every: { OR: [dueAfterOct1, { priority: 999 }] } } },
        select: { id: true },
      });
      expect(ids(everyOrRows)).toEqual(['ev-1', 'ev-3', 'ev-4']);

      // none: ev-3 has 0 tasks; test 3VL NULL on none as well:
      // For `dueAt < 2026-10-01`, all non-null dueAts are > Oct 1 (FALSE) and t-5 is NULL (IS TRUE -> FALSE),
      // so ALL non-deleted events match `none`.
      const noneRows = await harness.prisma.event.findMany({
        where: { deletedAt: null, tasks: { none: dueAfterOct1 } },
        select: { id: true },
      });
      expect(ids(noneRows)).toEqual(['ev-3']);

      const dueBeforeOct1 = rawWhere(
        Prisma.sql`${self}."dueAt" < ${new Date('2026-10-01T00:00:00Z')}`,
      );
      const noneWithNullChild = await harness.prisma.event.findMany({
        where: { deletedAt: null, tasks: { none: dueBeforeOct1 } },
        select: { id: true },
      });
      expect(ids(noneWithNullChild)).toEqual(['ev-1', 'ev-2', 'ev-3', 'ev-4']);
    });

    test('nested to-many inside to-many (Organization -> Event -> Task)', async () => {
      const rows = await harness.prisma.organization.findMany({
        where: {
          events: {
            some: {
              tasks: {
                some: rawWhere(Prisma.sql`${self}."priority" >= ${5} AND ${self}."done" = ${true}`),
              },
            },
          },
        },
        select: { id: true },
      });
      expect(ids(rows)).toEqual(['org-2']);
    });

    test('optional to-one relation is and isNot (with NULL FK and 3VL)', async () => {
      // ev-1 -> sponsor org-1 (tier 3), ev-2 -> sponsor org-2 (tier 1), ev-3/ev-4 -> sponsor NULL
      const highTier = rawWhere(Prisma.sql`${self}."tier" >= ${3}`);
      const withHighSponsor = await harness.prisma.event.findMany({
        where: { deletedAt: null, sponsor: { is: highTier } },
        select: { id: true },
      });
      expect(ids(withHighSponsor)).toEqual(['ev-1']);

      // isNot matches rows with a sponsor NOT matching highTier AND rows with NULL sponsor
      const notHighSponsor = await harness.prisma.event.findMany({
        where: { deletedAt: null, sponsor: { isNot: highTier } },
        select: { id: true },
      });
      expect(ids(notHighSponsor)).toEqual(['ev-2', 'ev-3', 'ev-4']);

      // isNot with a predicate that evaluates to SQL NULL must still include rows (2VL via `IS TRUE`)
      const notNullEvalSponsor = await harness.prisma.event.findMany({
        where: {
          deletedAt: null,
          sponsor: { isNot: rawWhere(Prisma.sql`${self}."tier" > NULL::int`) },
        },
        select: { id: true },
      });
      expect(ids(notNullEvalSponsor)).toEqual(['ev-1', 'ev-2', 'ev-3', 'ev-4']);
    });

    test('findUnique with AND, findFirst, filtered _count, and guarded delete', async () => {
      const overBudget = rawWhere(Prisma.sql`${self}."spent" > ${self}."budget"`);

      const uniqueMatch = await harness.prisma.event.findUnique({
        where: { id: 'ev-2', AND: [overBudget] },
        select: { id: true },
      });
      expect(uniqueMatch).toEqual({ id: 'ev-2' });

      const uniqueMiss = await harness.prisma.event.findUnique({
        where: { id: 'ev-1', AND: [overBudget] },
        select: { id: true },
      });
      expect(uniqueMiss).toBeNull();

      const first = await harness.prisma.event.findFirst({
        where: overBudget,
        select: { id: true },
      });
      expect(first).toEqual({ id: 'ev-2' });

      // Filtered _count on to-many relation
      const counted = await harness.prisma.event.findMany({
        where: { id: { in: ['ev-1', 'ev-2'] } },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          _count: {
            select: {
              tasks: {
                where: rawWhere(
                  Prisma.sql`${self}."priority" <= ${2} AND ${self}."done" = ${true}`,
                ),
              },
            },
          },
        },
      });
      expect(counted).toEqual([
        { id: 'ev-1', _count: { tasks: 2 } },
        { id: 'ev-2', _count: { tasks: 1 } },
      ]);

      // Guarded delete: fails when predicate does not match, succeeds when it does
      await expect(
        exec(
          harness.prisma.task.delete({
            where: {
              id: 't-1',
              AND: [rawWhere(Prisma.sql`${self}."priority" > ${10}`)],
            },
          }),
        ),
      ).rejects.toThrow();

      const deleted = await harness.prisma.task.delete({
        where: {
          id: 't-5',
          AND: [rawWhere(Prisma.sql`${self}."dueAt" IS NULL`)],
        },
        select: { id: true },
      });
      expect(deleted).toEqual({ id: 't-5' });
    });

    test('to-one relation filter (Prisma LEFT JOIN j0)', async () => {
      const rows = await harness.prisma.event.findMany({
        where: {
          deletedAt: null,
          organization: rawWhere(Prisma.sql`${self}."tier" * 2 >= ${6}`),
        },
        select: { id: true },
      });
      expect(ids(rows)).toEqual(['ev-1', 'ev-2', 'ev-3']);
    });

    test('include child where works both with matching parents and 0 parents', async () => {
      const urgentTask = rawWhere(
        Prisma.sql`${self}."priority" <= ${2} AND ${self}."done" = ${true}`,
      );

      const withParents = await harness.prisma.event.findMany({
        where: { id: { in: ['ev-1', 'ev-2'] } },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          tasks: { where: urgentTask, select: { id: true }, orderBy: { id: 'asc' } },
        },
      });
      expect(withParents).toEqual([
        { id: 'ev-1', tasks: [{ id: 't-1' }, { id: 't-2' }] },
        { id: 'ev-2', tasks: [{ id: 't-4' }] },
      ]);

      // 0 parents: child include query legitimately never runs.
      const noParents = await harness.prisma.event.findMany({
        where: { id: 'does-not-exist' },
        select: { id: true, tasks: { where: urgentTask, select: { id: true } } },
      });
      expect(noParents).toEqual([]);
    });

    test('reused where across Promise.all([findMany, count]), cursor pagination, aggregate, and groupBy', async () => {
      const where = {
        deletedAt: null,
        AND: [
          rawWhere(
            Prisma.sql`${self}."endsAt" IS NOT NULL AND ${self}."endsAt" > ${self}."startsAt"`,
          ),
        ],
      };

      const [page1, total] = await Promise.all([
        harness.prisma.event.findMany({
          where,
          orderBy: { id: 'asc' },
          take: 2,
          select: { id: true },
        }),
        harness.prisma.event.count({ where }),
      ]);
      expect(page1.map((r) => r.id)).toEqual(['ev-1', 'ev-2']);
      expect(total).toBe(3);

      const second = page1[1];
      if (!second) throw new Error('expected page1 to have 2 items');
      const page2 = await harness.prisma.event.findMany({
        where,
        orderBy: { id: 'asc' },
        cursor: { id: second.id },
        skip: 1,
        take: 2,
        select: { id: true },
      });
      expect(page2.map((r) => r.id)).toEqual(['ev-4']);

      const agg = await harness.prisma.event.aggregate({ where, _count: { id: true } });
      expect(agg._count.id).toBe(3);

      const grouped = await harness.prisma.event.groupBy({
        by: ['organizationId'],
        where,
        _count: { id: true },
        orderBy: { organizationId: 'asc' },
      });
      expect(grouped).toEqual([
        { organizationId: 'org-1', _count: { id: 2 } },
        { organizationId: 'org-2', _count: { id: 1 } },
      ]);
    });

    test('writes: guarded update, updateMany, updateManyAndReturn, deleteMany', async () => {
      const overBudget = rawWhere(Prisma.sql`${self}."spent" > ${self}."budget"`);

      // Guarded update succeeds when predicate holds (ev-2: 600 > 500)
      const updated = await harness.prisma.event.update({
        where: { id: 'ev-2', AND: [overBudget] },
        data: { title: 'Retro Over Budget' },
        select: { id: true, title: true },
      });
      expect(updated).toEqual({ id: 'ev-2', title: 'Retro Over Budget' });

      // Guarded update fails with P2025 when predicate does not hold (ev-1: 250.5 <= 1000)
      await expect(
        exec(
          harness.prisma.event.update({
            where: { id: 'ev-1', AND: [overBudget] },
            data: { title: 'Should Not Update' },
          }),
        ),
      ).rejects.toThrow();

      // updateManyAndReturn
      const returned = await harness.prisma.event.updateManyAndReturn({
        where: { deletedAt: null, AND: [rawWhere(Prisma.sql`${self}."views" >= ${5000000000n}`)] },
        data: { title: 'Viral' },
        select: { id: true, title: true },
      });
      expect(ids(returned)).toEqual(['ev-1', 'ev-4']);

      // updateMany
      const many = await harness.prisma.event.updateMany({
        where: rawWhere(Prisma.sql`${self}."endsAt" IS NULL`),
        data: { title: 'Still Open' },
      });
      expect(many.count).toBe(1);

      // deleteMany
      const deletedTasks = await harness.prisma.task.deleteMany({
        where: rawWhere(Prisma.sql`${self}."dueAt" IS NULL`),
      });
      expect(deletedTasks.count).toBe(1);
    });

    test('interactive $transaction (commit and rollback) and batch $transaction', async () => {
      const overBudget = rawWhere(Prisma.sql`${self}."spent" > ${self}."budget"`);

      // Interactive commit
      const txIds = await harness.prisma.$transaction(async (tx) => {
        const found = await tx.event.findMany({ where: overBudget, select: { id: true } });
        await tx.event.updateMany({ where: overBudget, data: { title: 'Flagged in TX' } });
        return ids(found);
      });
      expect(txIds).toEqual(['ev-2']);
      const afterCommit = await harness.prisma.event.findUnique({
        where: { id: 'ev-2' },
        select: { title: true },
      });
      expect(afterCommit?.title).toBe('Flagged in TX');

      // Interactive rollback
      await expect(
        harness.prisma.$transaction(async (tx) => {
          await tx.event.updateMany({ where: overBudget, data: { title: 'Rolled Back' } });
          throw new Error('force rollback');
        }),
      ).rejects.toThrow('force rollback');
      const afterRollback = await harness.prisma.event.findUnique({
        where: { id: 'ev-2' },
        select: { title: true },
      });
      expect(afterRollback?.title).toBe('Flagged in TX');

      // Batch $transaction([findMany, count])
      const [batchRows, batchCount] = await harness.prisma.$transaction([
        harness.prisma.event.findMany({ where: overBudget, select: { id: true } }),
        harness.prisma.event.count({ where: overBudget }),
      ]);
      expect(ids(batchRows)).toEqual(['ev-2']);
      expect(batchCount).toBe(1);
    });
  });

  describe('schema edge cases: @db.Uuid, @@map/@map anchor, non-public schema, softDeleteScope', () => {
    test('@db.Uuid primary key splices cleanly with text capability', async () => {
      const rows = await harness.prisma.uuidRecord.findMany({
        where: rawWhere(Prisma.sql`${self}."score" > ${self}."cap"`),
        select: { id: true, label: true },
      });
      expect(rows).toEqual([{ id: '22222222-2222-4222-8222-222222222222', label: 'over' }]);
    });

    test('@@map table and @map non-id anchor column', async () => {
      const rows = await harness.prisma.mappedItem.findMany({
        where: rawWhere(Prisma.sql`${self}."item_amount" >= ${self}."item_limit"`, {
          anchorField: 'code',
          anchorColumn: 'item_code',
        }),
        select: { code: true },
        orderBy: { code: 'asc' },
      });
      expect(rows.map((r) => r.code)).toEqual(['m-2', 'm-3']);
    });

    test('non-public Postgres schema (@@schema("audit"))', async () => {
      const rows = await harness.prisma.auditEntry.findMany({
        where: rawWhere(Prisma.sql`${self}."weight" > ${self}."minRef"`),
        select: { id: true, action: true },
      });
      expect(rows).toEqual([{ id: 'a-2', action: 'export' }]);
    });

    test('composes cleanly with stacked soft-delete extension (even under OR)', async () => {
      const softDeleteExt = Prisma.defineExtension({
        name: 'softDelete',
        query: {
          $allModels: {
            async $allOperations({ model, args, query }) {
              if (model !== 'Event') return query(args);
              const next = { ...(args as Record<string, unknown>) };
              next.where = next.where
                ? { AND: [next.where, { deletedAt: null }] }
                : { deletedAt: null };
              return query(next as typeof args);
            },
          },
        },
      });

      const scopedClient = harness.prisma.$extends(softDeleteExt);

      // ev-5 is soft-deleted and matches startsAt < endsAt; must still be filtered out!
      const rows = await scopedClient.event.findMany({
        where: {
          OR: [rawWhere(Prisma.sql`${self}."endsAt" > ${self}."startsAt"`), { title: 'Gone' }],
        },
        select: { id: true },
      });
      expect(ids(rows)).toEqual(['ev-1', 'ev-2', 'ev-4']);
    });

    test('handles >10 parameters without $1 colliding with $10/$11 and nested-write where', async () => {
      // Force >10 SQL parameters before and after the capability so $1 vs $10/$11 is exercised.
      const rows = await harness.prisma.event.findMany({
        where: {
          id: { in: ['ev-1', 'ev-2', 'ev-3', 'ev-4', 'x1', 'x2', 'x3', 'x4', 'x5'] },
          AND: [
            rawWhere(Prisma.sql`${self}."budget" > ${100}`),
            rawWhere(Prisma.sql`${self}."spent" < ${500}`),
          ],
          deletedAt: null,
        },
        select: { id: true },
      });
      expect(ids(rows)).toEqual(['ev-1']);

      // Nested write with rawWhere inside child updateMany
      await harness.prisma.organization.update({
        where: { id: 'org-1' },
        data: {
          events: {
            updateMany: {
              where: rawWhere(Prisma.sql`${self}."spent" > ${self}."budget"`),
              data: { title: 'Nested Flagged' },
            },
          },
        },
      });
      const updated = await harness.prisma.event.findMany({
        where: { title: 'Nested Flagged' },
        select: { id: true },
      });
      expect(ids(updated)).toEqual(['ev-2']);
    });
  });

  describe('value serialization under non-UTC session timezones', () => {
    test('Date against timestamp and timestamptz stays exact under America/New_York and Pacific/Kiritimati', async () => {
      const cutoff = new Date('2026-10-05T00:00:00.000Z');
      for (const tz of ['America/New_York', 'Pacific/Kiritimati', 'UTC']) {
        await harness.db.exec(`SET TIME ZONE '${tz}'`);
        // ev-1 startsAt 2026-10-01 10:00, ev-5 startsAt 2026-10-01 10:00 (deleted)
        const byTimestamp = await harness.prisma.event.findMany({
          where: {
            deletedAt: null,
            AND: [rawWhere(Prisma.sql`${self}."startsAt" < ${cutoff}`)],
          },
          select: { id: true },
        });
        expect(ids(byTimestamp)).toEqual(['ev-1']);

        // ev-4 scheduledAt is 2026-10-20 15:00:00+00
        const byTimestamptz = await harness.prisma.event.findMany({
          where: {
            deletedAt: null,
            AND: [
              rawWhere(Prisma.sql`${self}."scheduledAt" = ${new Date('2026-10-20T15:00:00.000Z')}`),
            ],
          },
          select: { id: true },
        });
        expect(ids(byTimestamptz)).toEqual(['ev-4']);
      }
      await harness.db.exec(`SET TIME ZONE 'UTC'`);
    });

    test('Decimal, BigInt, Bytes (Uint8Array), Postgres arrays (including empty & typed), plain JSON object, and cast NULL', async () => {
      const rows = await harness.prisma.event.findMany({
        where: {
          deletedAt: null,
          AND: [
            rawWhere(Prisma.sql`${self}."budget" = ${new Prisma.Decimal('1000.00')}`),
            rawWhere(Prisma.sql`${self}."views" = ${5000000000n}`),
            rawWhere(Prisma.sql`${self}."payload" = ${new Uint8Array([0xde, 0xad, 0xbe, 0xef])}`),
            rawWhere(Prisma.sql`${self}."tags" && ${['vip', 'missing']}`),
            rawWhere(Prisma.sql`NOT (${self}."tags" && ${[]})`),
            rawWhere(
              Prisma.sql`${self}."budget" = ANY(${[new Prisma.Decimal('1000.00'), new Prisma.Decimal('999.00')]})`,
            ),
            rawWhere(Prisma.sql`${self}."views" = ANY(${[5000000000n, 1n]})`),
            rawWhere(Prisma.sql`${self}."meta" @> ${{ tier: 'gold' }}::jsonb`),
            rawWhere(Prisma.sql`${null}::text IS NULL`),
          ],
        },
        select: { id: true },
      });
      expect(ids(rows)).toEqual(['ev-1']);
    });
  });

  describe('security and fail-closed guarantees', () => {
    test('trailing SQL line comment (--) does not swallow closing IS TRUE wrapper', async () => {
      const rows = await harness.prisma.event.findMany({
        where: {
          deletedAt: null,
          AND: [rawWhere(Prisma.sql`${self}."spent" > ${self}."budget" -- trailing comment`)],
        },
        select: { id: true },
      });
      expect(ids(rows)).toEqual(['ev-2']);
    });

    test('a value in the reserved capability format throws invalid_value while ordinary __prw_cap_ text passes through', async () => {
      const forged = `${CAPABILITY_PREFIX}11111111-2222-4333-8444-555555555555`;

      for (const run of [
        () => harness.prisma.event.findMany({ where: { id: forged } }),
        () => harness.prisma.event.findMany({ where: { NOT: { id: forged } } }),
        () => harness.prisma.event.findMany({ where: { title: forged } }),
        () => harness.prisma.event.findMany({ where: { id: { in: [forged] } } }),
      ]) {
        await expect(exec(run())).rejects.toMatchObject({ code: 'invalid_value' });
      }

      // Ordinary user text starting with __prw_cap_ (not a full UUID) is allowed.
      const ordinary = await harness.prisma.event.findMany({
        where: { title: `${CAPABILITY_PREFIX}docs` },
        select: { id: true },
      });
      expect(ordinary).toEqual([]);
      expect(activeCapabilityCount(harness.prisma)).toBe(0);
    });

    test('capability cleanup on mid-walk error and failed batch $transaction (both lowerArgs error and Prisma validation error)', async () => {
      const leaf = rawWhere(Prisma.sql`${column('spent')} > ${column('budget')}`);
      const forged = `${CAPABILITY_PREFIX}11111111-2222-4333-8444-555555555555`;

      // Mid-walk lowerArgs error after minting leaf 1
      await expect(
        exec(harness.prisma.event.findMany({ where: { AND: [leaf, { title: forged }] } })),
      ).rejects.toThrow();
      expect(activeCapabilityCount(harness.prisma)).toBe(0);

      // Failed batch $transaction: sibling fails in lowerArgs
      await expect(
        harness.prisma.$transaction([
          harness.prisma.event.findMany({ where: leaf, select: { id: true } }),
          harness.prisma.event.findMany({ where: { title: forged }, select: { id: true } }),
        ]),
      ).rejects.toThrow();
      expect(activeCapabilityCount(harness.prisma)).toBe(0);

      // Failed batch $transaction: sibling fails Prisma select+include validation
      await expect(
        harness.prisma.$transaction([
          harness.prisma.event.findMany({ where: leaf, select: { id: true } }),
          (harness.prisma.event.findMany as unknown as (args: Record<string, unknown>) => never)({
            select: { id: true },
            include: { tasks: true },
          }),
        ]),
      ).rejects.toThrow();
      expect(activeCapabilityCount(harness.prisma)).toBe(0);
    });

    test('rejects leaves placed in JSON mutation data and negated JSON equals before SQL executes', async () => {
      const leaf = rawWhere(Prisma.sql`1 = 1`);

      await expect(
        exec(
          harness.prisma.event.updateMany({
            where: { id: 'ev-1' },
            data: { meta: leaf as unknown as Prisma.InputJsonValue },
          }),
        ),
      ).rejects.toThrow(/embeds an active rawWhere capability/i);
      expect(activeCapabilityCount(harness.prisma)).toBe(0);

      await expect(
        exec(
          harness.prisma.event.deleteMany({
            where: {
              NOT: {
                meta: {
                  equals: leaf as unknown as Prisma.InputJsonValue,
                },
              },
            },
          }),
        ),
      ).rejects.toThrow(/embeds an active rawWhere capability/i);
      expect(activeCapabilityCount(harness.prisma)).toBe(0);

      // Confirm zero rows were modified or deleted
      const count = await harness.prisma.event.count();
      expect(count).toBe(5);
    });

    test('captured base client fails isRawWhereClient, and extension stacking order works when leaf-injecting extension runs inside createClient', async () => {
      let capturedBase: PrismaClient | undefined;
      const injectOverBudget = Prisma.defineExtension({
        name: 'inject-over-budget',
        query: {
          event: {
            findMany({ args, query }) {
              return query({
                ...args,
                where: {
                  AND: [
                    ...(args.where ? [args.where] : []),
                    rawWhere(Prisma.sql`${column('spent')} > ${column('budget')}`),
                  ],
                },
              });
            },
          },
        },
      });

      const secondHarness = await startTestHarness();
      // Disconnect secondHarness's own client so PGLiteSocketServer's single socket is free for innerFirst.
      await secondHarness.prisma.$disconnect();
      const innerFirst = withRawWhere(
        new PrismaPg({ connectionString: secondHarness.connectionString, max: 1 }),
        (adapter) => {
          capturedBase = new PrismaClient({ adapter });
          return capturedBase.$extends(injectOverBudget);
        },
      );

      try {
        expect(isRawWhereClient(capturedBase)).toBe(false);
        expect(isRawWhereClient(innerFirst, 'postgres')).toBe(true);

        // Extension applied INSIDE createClient runs before withRawWhere lowers leaves -> succeeds!
        const rows = await innerFirst.event.findMany({ select: { id: true } });
        expect(ids(rows)).toEqual(['ev-2']);
        expect(activeCapabilityCount(innerFirst)).toBe(0);

        // Extension applied AFTER withRawWhere injects a leaf too late -> fails closed!
        const afterExt = harness.prisma.$extends(injectOverBudget);
        await expect(exec(afterExt.event.findMany({ select: { id: true } }))).rejects.toThrow(
          /rawWhere leaf cannot be serialized/,
        );
      } finally {
        await capturedBase?.$disconnect();
        await secondHarness.close();
      }
    });

    test('reuses one leaf concurrently across two wrapped clients and interactive transactions with zero leaks', async () => {
      const secondHarness = await startTestHarness();
      try {
        const overBudget = rawWhere(Prisma.sql`${column('spent')} > ${column('budget')}`);
        const [a, b, c] = await Promise.all([
          harness.prisma.event.findMany({ where: overBudget, select: { id: true } }),
          secondHarness.prisma.event.findMany({ where: overBudget, select: { id: true } }),
          secondHarness.prisma.$transaction((tx) =>
            tx.event.findMany({ where: overBudget, select: { id: true } }),
          ),
        ]);
        expect(ids(a)).toEqual(['ev-2']);
        expect(ids(b)).toEqual(['ev-2']);
        expect(ids(c)).toEqual(['ev-2']);
        expect(activeCapabilityCount(harness.prisma)).toBe(0);
        expect(activeCapabilityCount(secondHarness.prisma)).toBe(0);
      } finally {
        await secondHarness.close();
      }
    });

    test('wrong anchorColumn throws pattern_mismatch and rolls back an interactive $transaction', async () => {
      const wrongCol = rawWhere(Prisma.sql`${self}."spent" > ${self}."budget"`, {
        anchorField: 'id',
        anchorColumn: 'wrong_column',
      });
      await expect(exec(harness.prisma.event.findMany({ where: wrongCol }))).rejects.toThrow(
        /expected anchor column 'wrong_column'/i,
      );

      await expect(
        harness.prisma.$transaction(async (tx) => {
          await tx.event.update({ where: { id: 'ev-1' }, data: { title: 'Should Rollback' } });
          await tx.event.findMany({ where: wrongCol });
        }),
      ).rejects.toThrow(/expected anchor column 'wrong_column'/i);

      const ev1 = await harness.prisma.event.findUnique({
        where: { id: 'ev-1' },
        select: { title: true },
      });
      expect(ev1?.title).toBe('Launch');
    });

    test('isRawWhereClient distinguishes wrapped Client A from plain Client B, and plain Client B fails closed before SQL', async () => {
      const plainClientB = new PrismaClient({
        adapter: new PrismaPg({ connectionString: harness.connectionString, max: 1 }),
      });
      const extendedA = harness.prisma.$extends({
        name: 'scope',
        query: { $allModels: { $allOperations: ({ args, query }) => query(args) } },
      });
      const extendedB = plainClientB.$extends({
        name: 'scope',
        query: { $allModels: { $allOperations: ({ args, query }) => query(args) } },
      });

      expect(isRawWhereClient(harness.prisma)).toBe(true);
      expect(isRawWhereClient(extendedA)).toBe(true);
      expect(isRawWhereClient(plainClientB)).toBe(false);
      expect(isRawWhereClient(extendedB)).toBe(false);

      const overBudget = rawWhere(Prisma.sql`${column('spent')} > ${column('budget')}`);
      await expect(exec(plainClientB.event.findMany({ where: overBudget }))).rejects.toThrow();
      await expect(
        exec(plainClientB.event.findMany({ where: { NOT: overBudget } })),
      ).rejects.toThrow();

      await extendedA.$transaction(async (tx) => {
        expect(isRawWhereClient(tx)).toBe(true);
        const found = await tx.event.findMany({
          where: overBudget,
          select: { id: true },
        });
        expect(ids(found)).toEqual(['ev-2']);
      });

      await plainClientB.$disconnect();
    });
  });

  describe('Postgres query planner index preservation (EXPLAIN)', () => {
    test('positive rawWhere predicates preserve B-tree, GIN JSONB, GIN array, EXISTS, and UNION IN index scans', async () => {
      const { PGlite } = await import('@electric-sql/pglite');
      const { postgresDialect } = await import('../src/dialects/postgres');
      const { rewriteQuery } = await import('../src/rewrite');

      const benchDb = new PGlite();
      try {
        await benchDb.exec(`
          CREATE TABLE "Event" (
            id TEXT PRIMARY KEY,
            "organizationId" TEXT NOT NULL,
            budget NUMERIC(12,2),
            tags TEXT[] NOT NULL,
            meta JSONB NOT NULL
          );
          CREATE TABLE "Task" (
            id TEXT PRIMARY KEY,
            "eventId" TEXT NOT NULL,
            priority INT NOT NULL
          );
          INSERT INTO "Event" (id, "organizationId", budget, tags, meta)
          SELECT
            'ev-' || g,
            'org-' || (g % 500),
            (g % 10000)::numeric(12,2),
            CASE WHEN g % 500 = 0 THEN ARRAY['vip','launch'] ELSE ARRAY['normal'] END,
            CASE WHEN g % 500 = 0 THEN '{"tier":"gold"}'::jsonb ELSE '{"tier":"free"}'::jsonb END
          FROM generate_series(1, 10000) AS g;
          INSERT INTO "Task" (id, "eventId", priority)
          SELECT 't-' || g, 'ev-' || g, CASE WHEN g % 1000 = 0 THEN 99 ELSE 1 END
          FROM generate_series(1, 10000) AS g;
          CREATE INDEX idx_ev_org ON "Event" ("organizationId");
          CREATE INDEX idx_ev_budget ON "Event" (budget);
          CREATE INDEX idx_ev_tags ON "Event" USING GIN (tags);
          CREATE INDEX idx_ev_meta ON "Event" USING GIN (meta);
          CREATE INDEX idx_task_prio ON "Task" (priority);
          ANALYZE "Event";
          ANALYZE "Task";
        `);

        const planFor = async (leaf: RawWhereLeaf) => {
          const spec = leafFilterSpec(leaf.id);
          if (!spec) throw new Error('expected rawWhere spec');
          const cap = `${CAPABILITY_PREFIX}00000000-0000-4000-8000-000000000099`;
          const rewritten = rewriteQuery(
            {
              sql: 'SELECT "public"."Event"."id" FROM "public"."Event" WHERE "public"."Event"."id" = $1',
              args: [cap],
              argTypes: [{ arity: 'scalar', scalarType: 'string' }],
            },
            new Map([[cap, spec]]),
            postgresDialect,
          );
          const res = await benchDb.query<{ 'QUERY PLAN': string }>(
            `EXPLAIN (COSTS OFF) ${rewritten.sql}`,
            rewritten.args,
          );
          return res.rows.map((r) => r['QUERY PLAN']).join('\n');
        };

        const btreePlan = await planFor(
          rawWhere(Prisma.sql`${self}."budget" = ${new Prisma.Decimal('42.00')}`),
        );
        expect(btreePlan).toContain('Index Scan');
        expect(btreePlan).not.toContain('Seq Scan on "Event"');

        const ginJsonPlan = await planFor(
          rawWhere(Prisma.sql`${self}."meta" @> ${{ tier: 'gold' }}::jsonb`),
        );
        expect(ginJsonPlan).toContain('Bitmap Index Scan on idx_ev_meta');

        const ginArrayPlan = await planFor(rawWhere(Prisma.sql`${self}."tags" && ${['vip']}`));
        expect(ginArrayPlan).toContain('Bitmap Index Scan on idx_ev_tags');

        const existsPlan = await planFor(
          rawWhere(
            Prisma.sql`EXISTS (SELECT 1 FROM "Task" t WHERE t."eventId" = ${self}."id" AND t.priority = ${99})`,
          ),
        );
        expect(existsPlan).toContain('Index Scan using idx_task_prio');
        expect(existsPlan).not.toContain('Seq Scan on "Event"');

        const unionPlan = await planFor(
          rawWhere(
            Prisma.sql`${self}."id" IN (SELECT id FROM "Event" WHERE "organizationId" = ${'org-7'} UNION SELECT "eventId" FROM "Task" WHERE priority = ${99})`,
          ),
        );
        expect(unionPlan).toContain('idx_ev_org');
        expect(unionPlan).toContain('idx_task_prio');
        expect(unionPlan).not.toContain('Seq Scan on "Event"');
      } finally {
        await benchDb.close();
      }
    });
  });
});
