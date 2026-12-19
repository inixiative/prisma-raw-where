# @inixiative/prisma-raw-where

> One of the [inixiative](https://www.inixiative.com) building blocks.

Splice parameterized `Prisma.sql` predicates directly into Prisma 7 `where` clauses via `SqlDriverAdapter` — supporting **PostgreSQL**, **MySQL / MariaDB**, and **SQLite / libSQL** with one line of setup, zero `$extends` ordering rules, zero `WhereInput` type changes, and zero ID-list memory blowup.

## Why

Prisma 7’s `where` cannot express cross-column arithmetic (`endsAt > startsAt + interval '2 days'`), regex (`~*`, `REGEXP_LIKE`), correlated `EXISTS` / `OFFSET` semi-joins, or provider-specific JSON/array operators without abandoning Prisma for `$queryRaw`.

`@inixiative/prisma-raw-where` bridges that gap cleanly:

- Uses Prisma’s own `Prisma.sql` / `Prisma.join` / `Prisma.raw` tagged templates.
- Interpolates the exported `self` symbol wherever the current model’s SQL table qualifier belongs (`"public"."Event"`, `` `app`.`Event` ``, `` `t0` ``), and `identifier('col')` for provider-safe identifier quoting (`"col"` on Postgres/SQLite, `` `col` `` on MySQL).
- One-line setup: wrap your `PrismaPg`, `PrismaMariaDb`, `PrismaLibSql`, or `PrismaBetterSqlite3` adapter with `createRawWhereAdapter(...)`. The provider is inferred automatically per adapter from `factory.provider` — mixed-provider processes stay isolated with zero global provider config.
- Returns a standard `{ id: { equals: string } }` leaf — works natively at root, `AND`, `OR`, `NOT`, `some`, `every`, `none`, `is`, `isNot`, `include.where`, `_count`, `count`, `aggregate`, `groupBy`, `findUnique`, `update`, `updateMany`, `delete`, and `deleteMany`.
- Fails closed at the adapter: any unspliced sentinel reaching `queryRaw` / `executeRaw` (including forged user input, mismatched anchor columns, or `UPDATE SET` / `VALUES` clauses) throws before touching the database, and spliced sentinels are scrubbed or removed from wire arguments so live tokens never appear in DB logs.

## Quick Start

```ts
import { PrismaPg } from '@prisma/adapter-pg';
import {
  createRawWhereAdapter,
  defineRawWherePredicate,
  identifier,
  rawWhere,
  self,
} from '@inixiative/prisma-raw-where';
import { Prisma, PrismaClient } from './generated/client';

// 1. Wrap your Prisma 7 driver adapter once at client creation (PrismaPg, PrismaMariaDb, PrismaLibSql, PrismaBetterSqlite3)
const adapter = createRawWhereAdapter(new PrismaPg({ connectionString }));
const prisma = new PrismaClient({ adapter });

// 2. Use directly inside any Prisma `where`
const rows = await prisma.event.findMany({
  where: {
    organizationId,
    AND: [
      rawWhere(Prisma.sql`${self}.${identifier('spent')} > ${self}.${identifier('budget')}`),
    ],
    tasks: {
      every: rawWhere(Prisma.sql`${self}.${identifier('dueAt')} > ${new Date('2026-10-01T00:00:00Z')}`),
    },
  },
  take: 20,
});

// 3. Or declare named, reusable predicates
const overBudgetBy = defineRawWherePredicate(
  'overBudgetBy',
  ({ margin }: { margin: number }) =>
    Prisma.sql`${self}.${identifier('spent')} > ${self}.${identifier('budget')} + ${margin}`,
);
```

## Notes & Sharp Edges

- **Prisma version & supported providers:** Targets Prisma 7 (`@prisma/client` `>=7.0.0 <8.0.0`) with **PostgreSQL** (`@prisma/adapter-pg`), **MySQL / MariaDB** (`@prisma/adapter-mariadb`), and **SQLite / libSQL** (`@prisma/adapter-libsql`, `@prisma/adapter-better-sqlite3`). Unsupported providers (such as `sqlserver`) are rejected immediately by `createRawWhereAdapter`.
- **Always wrap your adapter (per-client + provider-aware capability):** Because Prisma 7 clones `args` before `$extends` hooks run, splicing happens solely at `SqlDriverAdapter`. A standalone `rawWhere()` leaf is a plain `{ [anchorField]: { equals: '__prw_sentinel_...' } }` object — on its own it cannot prevent a caller from passing it to an unwrapped `PrismaClient` (or a client for a different SQL provider) in the same process, where an unwrapped client would treat the sentinel as a literal string (0 rows in positive `WHERE`, **all rows under `NOT`/`every`**). Query executors should verify `isRawWhereClient(client, 'postgres' | 'mysql' | 'sqlite')` (which checks the client's backing adapter and provider across base, `$extends`, and `$transaction` clients) before materializing leaves, and do not persist serialized leaves across processes (leaves are reclaimed via `FinalizationRegistry` once dropped, after an in-flight retention window).
- **Cursor & cache hashing (`rawWhereFingerprint`):** Wire sentinels use a fresh `randomUUID()` per call so user input can never forge a registered predicate. When hashing a Prisma `where` for cursor pagination or cache keys, pass a replacer using `rawWhereFingerprint(value)` — identical SQL + bound values produce identical SHA-256 digests across requests while distinct bound values hash differently.
- **Two-valued logic & full index scans:** In positive `WHERE` positions, spliced predicates stay bare so databases keep full B-tree, GIN (`@>`, `&&`), `EXISTS` semi-join, and `UNION IN` index plans (verified via `EXPLAIN` on Postgres). When a predicate sits under a boolean `NOT` (`NOT`, `every`, `isNot`), it is automatically wrapped as `((<sql>) IS TRUE)` on Postgres/MySQL and `COALESCE((<sql>), 0)` on SQLite (avoiding SQLite's quirk where a column named `true` shadows the `TRUE` keyword) so SQL `NULL` behaves deterministically.
- **Non-`id` or `@map`ped anchor columns:** Pass `{ anchorField: 'code', anchorColumn: 'item_code' }` when the model uses a non-`id` non-null `String` column.
- **Provider parameter rules:**
  - **Arrays (`arity: 'list'`):** Supported on PostgreSQL (`= ANY(${ids})`, `&& ${tags}`). Rejected on MySQL and SQLite — use `Prisma.join(...)` for `IN (...)` or `JSON.stringify(...)` for JSON arrays.
  - **JSON:** Plain objects serialize as JSON (`${{ tier: 'gold' }}::jsonb` on Postgres; `CAST(${{ tier: 'gold' }} AS JSON)` on MySQL).
  - **`Date`:** Encoded with `scalarType: 'string'` (UTC ISO-8601) on Postgres so non-UTC `TimeZone` sessions parse `timestamptz` cleanly, and `scalarType: 'datetime'` on MySQL and SQLite so each adapter emits its native wire format (including SQLite's `iso8601` `+00:00` and `unixepoch-ms` formats).
  - **SQLite `Decimal` & `BigInt`:** `Decimal` parameters are refused on SQLite because Prisma's SQLite adapters convert decimals via lossy `parseFloat` (pass an explicit `number` or `string` instead). `BigInt` parameters on SQLite must fit within signed 64-bit integer range.
  - **Untyped `NULL`s:** SQL `col = ${null}` evaluates to `UNKNOWN`, not `col IS NULL`; on Postgres, untyped `${null}` in expressions like `${null} IS NULL` requires an explicit cast (`${null}::text IS NULL`).
- **Subqueries & scoping extensions:** Root scoping extensions (such as soft-delete) compose around the spliced predicate automatically, but subqueries inside your SQL fragment read raw tables directly — include any soft-delete or tenant predicates inside subqueries as needed.

## Development

```bash
bun run check   # generate PG/SQLite/MySQL fixtures + typecheck + biome lint + unit & live DB integration tests
bun run build   # bundle ESM/CJS + types via tsup
```

## License

MIT
