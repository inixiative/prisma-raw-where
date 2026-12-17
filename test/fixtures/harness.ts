import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { PrismaPg } from '@prisma/adapter-pg';
import { createRawWhereAdapter } from '../../src/index';
import { PrismaClient } from './generated/client';

const GENERATED = join(import.meta.dir, 'generated');

export const SEED_SQL = `
INSERT INTO "public"."Organization" (id, name, plan, tier, "deletedAt") VALUES
  ('org-1', 'Acme', 'pro', 3, NULL),
  ('org-2', 'Beta', 'free', 1, NULL),
  ('org-3', 'Ghost', 'pro', 5, '2026-01-01 00:00:00');

INSERT INTO "public"."Event" (id, "organizationId", "sponsorId", title, "startsAt", "endsAt", "scheduledAt", budget, spent, views, tags, meta, payload, status, "deletedAt") VALUES
  ('ev-1', 'org-1', 'org-1', 'Launch', '2026-10-01 10:00:00', '2026-10-05 10:00:00', '2026-10-01 10:00:00+00', 1000.00, 250.50, 5000000000, ARRAY['launch','vip'], '{"tier":"gold","score":10}', decode('deadbeef', 'hex'), 'active', NULL),
  ('ev-2', 'org-1', 'org-2', 'Retro',  '2026-10-10 10:00:00', '2026-10-11 10:00:00', '2026-10-10 10:00:00+00',  500.00, 600.00,        100, ARRAY['internal'],     '{"tier":"silver","score":3}', decode('cafe', 'hex'), 'active', NULL),
  ('ev-3', 'org-1', NULL,    'Open',   '2026-10-15 10:00:00', NULL,                  NULL,                        NULL,   NULL,       NULL, ARRAY[]::text[],       NULL, NULL, 'draft', NULL),
  ('ev-4', 'org-2', NULL,    'Summit', '2026-10-20 10:00:00', '2026-10-30 10:00:00', '2026-10-20 15:00:00+00', 2000.00, 1990.00, 9000000000, ARRAY['vip','public'], '{"tier":"gold","score":20}', NULL, 'archived', NULL),
  ('ev-5', 'org-1', 'org-1', 'Gone',   '2026-10-01 10:00:00', '2026-10-08 10:00:00', '2026-10-01 10:00:00+00', 1000.00, 100.00,         50, ARRAY['launch'],       '{"tier":"gold"}', NULL, 'active', '2026-10-02 00:00:00');

INSERT INTO "public"."Task" (id, "eventId", title, priority, done, "dueAt") VALUES
  ('t-1', 'ev-1', 'Ship docs',    1, true,  '2026-10-02 10:00:00'),
  ('t-2', 'ev-1', 'Announce',     2, true,  '2026-10-03 10:00:00'),
  ('t-3', 'ev-1', 'Follow up',    3, false, '2026-10-04 10:00:00'),
  ('t-4', 'ev-2', 'Write notes',  1, true,  '2026-10-10 12:00:00'),
  ('t-5', 'ev-2', 'No deadline',  2, false, NULL),
  ('t-6', 'ev-4', 'Book venue',   5, true,  '2026-10-25 10:00:00');

INSERT INTO "public"."UuidRecord" (id, label, score, cap) VALUES
  ('11111111-1111-4111-8111-111111111111', 'under', 10, 20),
  ('22222222-2222-4222-8222-222222222222', 'over',  30, 20),
  ('33333333-3333-4333-8333-333333333333', 'equal', 20, 20);

INSERT INTO "public"."mapped_items" (item_code, item_amount, item_limit) VALUES
  ('m-1', 5, 10),
  ('m-2', 15, 10),
  ('m-3', 10, 10);

INSERT INTO "audit"."AuditEntry" (id, action, weight, "minRef") VALUES
  ('a-1', 'login',  5, 10),
  ('a-2', 'export', 25, 10);
`;

export const TRUNCATE_SQL = `
TRUNCATE "public"."Task", "public"."Event", "public"."Organization", "public"."UuidRecord", "public"."mapped_items", "audit"."AuditEntry";
`;

export const startTestHarness = async () => {
  const db = new PGlite();
  await db.exec(readFileSync(join(GENERATED, 'schema.sql'), 'utf8'));
  const dir = mkdtempSync('/tmp/prw-');
  const server = new PGLiteSocketServer({ db, path: join(dir, '.s.PGSQL.5432') });
  await server.start();

  const connectionString = `postgresql://postgres@localhost/postgres?host=${dir}`;
  const adapter = createRawWhereAdapter(new PrismaPg({ connectionString, max: 1 }));
  const prisma = new PrismaClient({ adapter });

  const reset = async () => {
    await db.exec(`${TRUNCATE_SQL}${SEED_SQL}`);
  };

  const close = async () => {
    await prisma.$disconnect();
    await server.stop();
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  };

  await reset();
  return { db, prisma, connectionString, reset, close };
};
