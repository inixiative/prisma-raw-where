import { expect } from 'bun:test';
import {
  identifier,
  isRawWhereClient,
  type RawWhereProvider,
  rawWhere,
  type SqlLike,
  self,
} from '../../src/index';

type ExecutableClient = {
  $executeRawUnsafe: (query: string) => Promise<unknown>;
};

type RelationalTestClient = {
  $extends: (ext: Record<string, never>) => unknown;
  $transaction: <T>(fn: (tx: unknown) => Promise<T>) => Promise<T>;
  event: {
    findMany: (args: {
      where?: Record<string, unknown>;
      orderBy?: { id: 'asc' | 'desc' };
    }) => Promise<Array<{ id: string }>>;
  };
  organization: {
    updateMany: (args: {
      where?: Record<string, unknown>;
      data: { name: string };
    }) => Promise<{ count: number }>;
  };
};

export const execDdl = async (prisma: ExecutableClient, ddl: string): Promise<void> => {
  const statements = ddl
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const stmt of statements) {
    await prisma.$executeRawUnsafe(stmt);
  }
};

export const assertProviderCapability = async (
  prisma: RelationalTestClient,
  plainPrisma: unknown,
  provider: RawWhereProvider,
): Promise<void> => {
  const ext = prisma.$extends({});
  const otherProviders = (['postgres', 'mysql', 'sqlite'] as const).filter((p) => p !== provider);

  expect(isRawWhereClient(prisma)).toBe(true);
  expect(isRawWhereClient(prisma, provider)).toBe(true);
  for (const other of otherProviders) {
    expect(isRawWhereClient(prisma, other)).toBe(false);
  }
  expect(isRawWhereClient(ext, provider)).toBe(true);
  expect(isRawWhereClient(plainPrisma)).toBe(false);

  await prisma.$transaction(async (tx) => {
    expect(isRawWhereClient(tx, provider)).toBe(true);
    for (const other of otherProviders) {
      expect(isRawWhereClient(tx, other)).toBe(false);
    }
  });
};

export const assertRelationTwoValuedLogic = async (
  prisma: RelationalTestClient,
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => SqlLike,
): Promise<void> => {
  const notOverBudget = await prisma.event.findMany({
    where: {
      NOT: rawWhere(sql`${self}.${identifier('spent')} > ${self}.${identifier('budget')}`),
    },
    orderBy: { id: 'asc' },
  });
  expect(notOverBudget.map((r) => r.id)).toEqual(['ev-null', 'ev-under']);

  const someHighPriority = await prisma.event.findMany({
    where: {
      tasks: {
        some: rawWhere(sql`${self}.${identifier('priority')} >= ${10}`),
      },
    },
    orderBy: { id: 'asc' },
  });
  expect(someHighPriority.map((e) => e.id)).toEqual(['ev-over']);

  const noneHighPriority = await prisma.event.findMany({
    where: {
      tasks: {
        none: rawWhere(sql`${self}.${identifier('priority')} >= ${10}`),
      },
    },
    orderBy: { id: 'asc' },
  });
  expect(noneHighPriority.map((e) => e.id)).toEqual(['ev-null', 'ev-under']);

  const everyDone = await prisma.event.findMany({
    where: {
      tasks: {
        every: rawWhere(sql`${self}.${identifier('done')} = ${true}`),
      },
    },
    orderBy: { id: 'asc' },
  });
  expect(everyDone.map((e) => e.id)).toEqual(['ev-null', 'ev-under']);

  const sponsorNotTier2 = await prisma.event.findMany({
    where: {
      sponsor: {
        isNot: rawWhere(sql`${self}.${identifier('tier')} >= ${2}`),
      },
    },
    orderBy: { id: 'asc' },
  });
  expect(sponsorNotTier2.map((e) => e.id)).toEqual(['ev-over', 'ev-under']);
};

export const assertUpdateSetSentinelRefused = async (
  prisma: RelationalTestClient,
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => SqlLike,
): Promise<void> => {
  const leaf = rawWhere(sql`${self}.${identifier('tier')} = ${1}`);
  let caught: unknown;
  try {
    await prisma.organization.updateMany({
      where: { id: 'org-1' },
      data: { name: leaf.id.equals },
    });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeDefined();
  expect(String(caught)).toContain('Refusing to execute unspliced SQL');
};
