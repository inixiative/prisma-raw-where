import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaLibSql } from '@prisma/adapter-libsql';
import { execDdl } from './fixtures/sqlAssertions';
import { Prisma, PrismaClient } from './fixtures-sqlite/generated/client';

const DIST = join(import.meta.dir, '../dist');
const DDL = readFileSync(join(import.meta.dir, 'fixtures-sqlite/generated/schema.sql'), 'utf8');

type Package = typeof import('../src/index');
const esm = (await import(join(DIST, 'index.js'))) as Package;
const cjs = require(join(DIST, 'index.cjs')) as Package;

test('the built ESM and CJS copies share leaves and client brands', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'prw-bundle-'));
  const prisma = esm.withRawWhere(
    new PrismaLibSql({ url: `file:${join(directory, 'main.db')}`, intMode: 'bigint' }),
    (adapter) => new PrismaClient({ adapter }),
  );
  try {
    await execDdl(prisma, DDL);
    await prisma.flagRecord.createMany({
      data: [
        { id: 'f-1', flag: 1, true: 0 },
        { id: 'f-2', flag: 0, true: 0 },
      ],
    });

    expect(cjs.rawWhere).not.toBe(esm.rawWhere);
    const leaf = cjs.rawWhere(Prisma.sql`${cjs.column('flag')} = ${1}`);
    expect(esm.isRawWhereLeaf(leaf)).toBe(true);
    expect(cjs.isRawWhereClient(prisma, 'sqlite')).toBe(true);
    const found = await prisma.flagRecord.findMany({ where: leaf });
    expect(found.map((record) => record.id)).toEqual(['f-1']);
  } finally {
    await prisma.$disconnect();
    rmSync(directory, { recursive: true, force: true });
  }
});
