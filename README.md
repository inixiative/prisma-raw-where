# @inixiative/prisma-raw-where

> One of the [inixiative](https://www.inixiative.com) building blocks.

Splice parameterized `Prisma.sql` predicates directly into Prisma 7 `where` clauses via `SqlDriverAdapter` — one line of setup, zero `$extends` ordering rules, zero `WhereInput` type changes, and zero ID-list memory blowup.

## Why

Prisma 7’s `where` cannot express cross-column arithmetic (`endsAt > startsAt + interval '2 days'`), regex (`~*`), correlated `EXISTS` / `OFFSET` semi-joins, JSONB operators (`@>`), or Postgres-specific predicates without abandoning Prisma for `$queryRaw`.

`@inixiative/prisma-raw-where` bridges that gap in ~300 lines:

- Uses Prisma’s own `Prisma.sql` / `Prisma.join` / `Prisma.raw` tagged templates.
- Interpolates the exported `self` symbol wherever the current model’s SQL table qualifier belongs (`"public"."Event"`, `"t0"`, `"j0"`).
- One-line setup: wrap your `PrismaPg` adapter with `createRawWhereAdapter(...)`. No `$extends` hook required, so it works automatically across unextended clients, stacked `$extends` hooks, interactive transactions, and batch transactions.
- Returns a standard `{ id: { equals: string } }` leaf — works natively at root, `AND`, `OR`, `NOT`, `some`, `every`, `none`, `is`, `isNot`, `include.where`, `_count`, `count`, `aggregate`, `groupBy`, `findUnique`, `update`, `updateMany`, `delete`, and `deleteMany`.
- Fails closed at the adapter: any unspliced sentinel reaching `queryRaw` / `executeRaw` (including forged user input or mismatched anchor columns) throws before touching Postgres, and spliced sentinels are scrubbed from wire arguments so live tokens never appear in Postgres logs.

## Quick Start

```ts
import { PrismaPg } from '@prisma/adapter-pg';
import {
  createRawWhereAdapter,
  defineRawWherePredicate,
  rawWhere,
  self,
} from '@inixiative/prisma-raw-where';
import { Prisma, PrismaClient } from './generated/client';

// 1. Wrap your PrismaPg adapter once at client creation
const adapter = createRawWhereAdapter(new PrismaPg({ connectionString }));
const prisma = new PrismaClient({ adapter });

// 2. Use directly inside any Prisma `where`
const rows = await prisma.event.findMany({
  where: {
    organizationId,
    AND: [
      rawWhere(Prisma.sql`${self}."endsAt" > ${self}."startsAt" + make_interval(days => ${2})`),
    ],
    tasks: {
      every: rawWhere(Prisma.sql`${self}."dueAt" > ${new Date('2026-10-01T00:00:00Z')}`),
    },
  },
  take: 20,
});

// 3. Or declare named, reusable predicates
const longerThanDays = defineRawWherePredicate(
  'longerThanDays',
  ({ days }: { days: number }) =>
    Prisma.sql`${self}."endsAt" > ${self}."startsAt" + make_interval(days => ${days})`,
);
```

## Notes & Sharp Edges

- **Prisma version & provider:** Targets Prisma 7 (`@prisma/client` `>=7.0.0 <8.0.0`) with PostgreSQL driver adapters (`@prisma/adapter-pg`). Non-Postgres adapters are rejected immediately.
- **Always wrap your adapter (per-client capability):** Because Prisma 7 clones `args` before `$extends` hooks run, splicing happens solely at `SqlDriverAdapter`. A standalone `rawWhere()` leaf is a plain `{ [anchorField]: { equals: '__prw_v1_...' } }` object — on its own it cannot prevent a caller from passing it to a second, unwrapped `PrismaClient` in the same process, where it would be treated as an ordinary string literal (0 rows in positive `WHERE`, **all rows under `NOT`/`every`**). Never pass `rawWhere()` leaves to an unwrapped client; query executors should verify `isRawWhereClient(client)` (which checks the client's backing adapter across base, `$extends`, and `$transaction` clients) before materializing leaves, and do not persist serialized leaves across processes (leaves are reclaimed via `FinalizationRegistry` once dropped, after an in-flight retention window).
- **Two-valued logic & full index scans:** In positive `WHERE` positions, spliced predicates omit `IS TRUE` so Postgres keeps full B-tree, GIN (`@>`, `&&`), `EXISTS` semi-join, and `UNION IN` index plans (verified via `EXPLAIN`). When a predicate sits under a boolean `NOT` (`NOT`, `every`, `isNot`), it is automatically wrapped as `((<sql>) IS TRUE)` so SQL `NULL` behaves deterministically.
- **Non-`id` or `@map`ped anchor columns:** Pass `{ anchorField: 'code', anchorColumn: 'item_code' }` when the model uses a non-`id` non-null `String` column.
- **Postgres arrays vs. JSON:** JS arrays bind as Postgres array literals (`= ANY(${ids})`, `&& ${tags}`). Plain objects serialize as JSON (`${{ tier: 'gold' }}::jsonb`); for JSONB arrays, pass `${JSON.stringify(arr)}::jsonb`.
- **Untyped `NULL`s:** Expressions like `${null} IS NULL` need an explicit cast (`${null}::text IS NULL`) so Postgres can infer the parameter type.
- **Subqueries & scoping extensions:** Root scoping extensions (such as soft-delete) compose around the spliced predicate automatically, but subqueries inside your SQL fragment read raw tables directly—include any soft-delete or tenant predicates inside subqueries as needed.

## Development

```bash
bun run check   # generate fixtures + typecheck + biome lint + unit & PGlite integration tests
bun run build   # bundle ESM/CJS + types via tsup
```

## License

MIT
