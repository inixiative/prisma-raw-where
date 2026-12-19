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

type SeedOrgRow = { id: string; name: string; tier: number };
type SeedTaskRow = { id: string; eventId: string; title: string; priority: number; done: boolean };

type SeedableClient<EventRow = SeedEventInput> = {
  organization: { createMany: (args: { data: SeedOrgRow[] }) => Promise<unknown> };
  event: { createMany: (args: { data: EventRow[] }) => Promise<unknown> };
  task: { createMany: (args: { data: SeedTaskRow[] }) => Promise<unknown> };
};

export type SeedEventInput = {
  id: string;
  organizationId: string;
  sponsorId: string | null;
  title: string;
  startsAt: Date;
  endsAt: Date | null;
  budget: number | null;
  spent: number | null;
  views: bigint | null;
  active: boolean;
  payload: Uint8Array<ArrayBuffer> | null;
};

const BASE_EVENTS: readonly SeedEventInput[] = [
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
    payload: new Uint8Array([1, 2, 3]),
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
    payload: new Uint8Array([4, 5]),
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
];

export const seedRelationalData = async <EventRow = SeedEventInput>(
  prisma: SeedableClient<EventRow>,
  mapEvent?: (event: SeedEventInput) => EventRow,
): Promise<void> => {
  await prisma.organization.createMany({
    data: [
      { id: 'org-1', name: 'Acme', tier: 2 },
      { id: 'org-2', name: 'Beta', tier: 1 },
    ],
  });
  await prisma.event.createMany({
    data: BASE_EVENTS.map((event) =>
      mapEvent ? mapEvent(event) : ({ ...event } as unknown as EventRow),
    ),
  });
  await prisma.task.createMany({
    data: [
      { id: 't-1', eventId: 'ev-over', title: 'Urgent', priority: 10, done: false },
      { id: 't-2', eventId: 'ev-over', title: 'Normal', priority: 5, done: true },
      { id: 't-3', eventId: 'ev-under', title: 'Low', priority: 2, done: true },
    ],
  });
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

export const assertRawWhereClientProvider = async (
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

export const assertUpdateDataLeafRefused = async (
  prisma: RelationalTestClient,
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => SqlLike,
): Promise<void> => {
  const leaf = rawWhere(sql`${self}.${identifier('tier')} = ${1}`, { anchorField: 'name' });
  let caught: unknown;
  try {
    await prisma.organization.updateMany({
      where: { id: 'org-1' },
      data: { name: leaf.name as unknown as string },
    });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeDefined();
};
