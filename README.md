# @inixiative/prisma-raw-where

> One of the [inixiative](https://www.inixiative.com) building blocks. Stop rediscovering what you need to build. See [all the projects](https://github.com/inixiative).

**Parameterized `Prisma.sql` predicates spliced directly into Prisma 7 `where` clauses across PostgreSQL, MySQL/MariaDB, and SQLite/libSQL, with zero changes to Prisma's generated `WhereInput` types.**

Prisma's typed `where` grammar covers single-column filters and same-type column comparisons (Prisma's `fields` references), then stops. Queries that need column arithmetic (`spent > budget * 1.1`), SQL functions and operators (`make_interval`, regex `~*`), JSONB containment (`@>`), array membership (`ANY`), or correlated `EXISTS` subqueries normally force a drop to `$queryRaw`, losing typed `include`, `select`, `orderBy`, cursor pagination, `count`/`updateMany`, and `AND`/`OR`/`NOT` composition. `@inixiative/prisma-raw-where` splices parameterized SQL leaves into any Prisma predicate slot and still lets PostgreSQL use your indexes; under `NOT`, rows with `NULL` columns are not dropped ([details](#index-preservation-and-two-valued-null-safety)).

[How the splice works](#how-the-splice-works) | [Dialects and client requirements](#dialects-and-client-requirements) | [Exports](#exports) | [Verb catalog](./docs/VERBS.md)

## Install

```bash
bun add @inixiative/prisma-raw-where
# or
npm install @inixiative/prisma-raw-where
```

Requires Prisma 7 (`@prisma/client` and `@prisma/driver-adapter-utils` `>=7.0.0 <8.0.0` are optional peer dependencies) and a supported driver adapter: `@prisma/adapter-pg` (PostgreSQL), `@prisma/adapter-mariadb` (MySQL / MariaDB), or `@prisma/adapter-libsql` (SQLite / libSQL). `@inixiative/globals` installs automatically as the sole runtime dependency so the ESM and CommonJS builds of this package recognize each other's objects.

## Quick start

The examples below run against a PostgreSQL schema with four Prisma models (`Organization`, `Event`, `Task`, and `MappedItem`):

```prisma
generator client {
  provider = "prisma-client"
  output   = "./generated"
}

datasource db {
  provider = "postgresql"
}

enum EventStatus {
  draft
  active
  archived
}

model Organization {
  id     String  @id
  tier   Int     @default(1)
  events Event[]
}

model Event {
  id             String       @id
  organizationId String
  organization   Organization @relation(fields: [organizationId], references: [id])
  title          String
  startsAt       DateTime
  endsAt         DateTime?
  budget         Decimal?     @db.Decimal(12, 2)
  spent          Decimal?     @db.Decimal(12, 2)
  tags           String[]
  meta           Json?
  status         EventStatus  @default(draft)
  deletedAt      DateTime?
  tasks          Task[]
}

model Task {
  id       String    @id
  eventId  String
  event    Event     @relation(fields: [eventId], references: [id])
  title    String
  priority Int
  done     Boolean   @default(false)
  dueAt    DateTime?
}

model MappedItem {
  code   String @id @map("item_code")
  amount Int    @map("item_amount")
  limit  Int    @map("item_limit")

  @@map("mapped_items")
}
```

Wrap your Prisma 7 driver adapter factory and client constructor with `withRawWhere`, then pass `` rawWhere(Prisma.sql`...`) `` leaves into normal Prisma queries:

```ts
import { column, rawWhere, withRawWhere } from '@inixiative/prisma-raw-where';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from './generated/client';

const prisma = withRawWhere(
  new PrismaPg({ connectionString: process.env.DATABASE_URL }),
  (adapter) => new PrismaClient({ adapter }),
);

// Column arithmetic with a bound parameter (for plain same-type column
// comparisons like `spent > budget`, use `prisma.event.fields.budget`):
const overBudgetWithBuffer = rawWhere(
  Prisma.sql`${column('spent')} > ${column('budget')} * ${1.1}`,
);

const [items, total] = await Promise.all([
  prisma.event.findMany({
    where: { deletedAt: null, AND: [{ status: 'active' }, overBudgetWithBuffer] },
    orderBy: { id: 'asc' },
    select: { id: true, title: true },
  }),
  prisma.event.count({
    where: { deletedAt: null, AND: [{ status: 'active' }, overBudgetWithBuffer] },
  }),
]);
```

- **`withRawWhere(factory, createClient)`:** Wraps `factory` in a proxy, verifies that `createClient` attached the wrapped adapter, infers the SQL dialect from `factory.provider`, and attaches a paired `$extends` query hook.
- **`column(name)`:** Emits the current model's SQL table qualifier followed by the dialect-quoted database column name (`"public"."Event"."spent"` on PostgreSQL, `` `Event`.`spent` `` on MySQL, `` `main`.`Event`."spent" `` on SQLite). Pass the physical database column name (after `@map`), not the Prisma model field name.
- **Bound parameters:** Every interpolated value (`${1.1}`) becomes a native SQL parameter (`$1` or `?`), never concatenated SQL text.
- **Compose with `AND: [...]`, never object spread:** `rawWhere()` returns the object `{ id: <opaque filter> }` by default, so spreading two leaves (`{ ...a, ...b }`) or spreading a leaf beside `{ id: ... }` overwrites `id`. Combine predicates inside `AND: [...]` or `OR: [...]`.

Later examples reuse names imported or defined in earlier blocks and import only newly introduced helpers.

## Expressions, functions, and reusable predicates

Use `defineRawWherePredicate` for parameterized, named predicates, `column` for current-model columns, and `self` plus `identifier` when a SQL expression needs the bare table qualifier or a standalone quoted identifier (such as joining an inner subquery alias to the outer model):

```ts
import { defineRawWherePredicate, identifier, self } from '@inixiative/prisma-raw-where';

const longerThanDays = defineRawWherePredicate(
  'longerThanDays',
  ({ days }: { days: number }) =>
    Prisma.sql`${column('endsAt')} > ${column('startsAt')} + make_interval(days => ${days})`,
);

const goldTierMeta = rawWhere(Prisma.sql`${column('meta')} @> ${{ tier: 'gold' }}::jsonb`);
const hasVipTag = rawWhere(Prisma.sql`${'vip'} = ANY(${column('tags')})`);
const matchesTitle = rawWhere(Prisma.sql`${column('title')} ~* ${'^(launch|summit)$'}`);
const hasOpenTask = rawWhere(
  Prisma.sql`EXISTS (SELECT 1 FROM "public"."Task" t WHERE t.${identifier('eventId')} = ${self}."id" AND t.${identifier('done')} = ${false})`,
);

const matchingEvents = await prisma.event.findMany({
  where: {
    deletedAt: null,
    AND: [longerThanDays({ days: 2 }), goldTierMeta, hasVipTag, matchesTitle, hasOpenTask],
  },
  orderBy: { id: 'asc' },
  select: { id: true, title: true },
});
```

- **`defineRawWherePredicate(name, build, options?)`:** Freezes optional anchor settings (`anchorField` / `anchorColumn`, needed only when the model's key field is not `id`) at definition time and prefixes error messages with `[rawWhere:<name>]`.
- **`self` and `identifier(name)`:** `column('tags')` is shorthand for `${self}.${identifier('tags')}`. Use `self` for correlated subqueries (`t."eventId" = ${self}."id"`) and `identifier(name)` for standalone database column or table names quoted for the active provider.
- **Trusted SQL structure vs. user values:** Static SQL chunks (`Prisma.sql` / `Prisma.raw`) and `column()`/`identifier()` names are trusted SQL structure, not an untrusted SQL sandbox. Interpolate every user value as `${value}` and select column or identifier names only from application allowlists.

## How the splice works

For the Quick Start `findMany` query, Prisma generates an equality check against an ephemeral capability string, and the adapter proxy replaces that anchor comparison with your parameterized SQL before it reaches the database:

```sql
-- Before rewrite (lowered by the $extends hook):
SELECT "public"."Event"."id", "public"."Event"."title"
FROM "public"."Event"
WHERE ("public"."Event"."deletedAt" IS NULL
  AND "public"."Event"."status" = CAST($1::text AS "public"."EventStatus")
  AND "public"."Event"."id" = $2)
ORDER BY "public"."Event"."id" ASC OFFSET $3
-- args: ['active', '__prw_cap_9f1c...', '0']

-- After rewrite (spliced by the adapter proxy):
SELECT "public"."Event"."id", "public"."Event"."title"
FROM "public"."Event"
WHERE ("public"."Event"."deletedAt" IS NULL
  AND "public"."Event"."status" = CAST($1::text AS "public"."EventStatus")
  AND (
"public"."Event"."spent" > "public"."Event"."budget" * $2
))
ORDER BY "public"."Event"."id" ASC OFFSET $3
-- args: ['active', 1.1, '0']
```

1. **Frozen opaque leaves:** `rawWhere(fragment)` snapshots and freezes the fragment and its normalized parameters. TypeScript rejects `leaf.id.equals` at compile time. Code that reads any Prisma `StringFilter` property (`.equals`, `.in`, and so on) on that filter anyway, through `any` or plain JavaScript, or that passes the leaf to an unwrapped `PrismaClient`, throws `RawWhereError('unwrapped_client')`.
2. **Per-operation capability lowering and revocation:** Before each model query, the `$extends` hook walks predicate clauses (`where`, `having`, and nested-write `data`/`create`/`update`), rejects leaves in non-predicate clauses such as `select` and `omit` (`pattern_mismatch`; a leaf interpolated into `$queryRaw` fails closed with `unwrapped_client` when Prisma serializes it), lowers each leaf to `{ equals: '<ephemeral-capability>' }` in a client-private map, and revokes every minted capability in `finally` (and on batch `$transaction([...])` settlement).
3. **Single-pass SQL rewrite:** The adapter proxy intercepts `queryRaw`, `executeRaw`, and `startTransaction`. Queries with no capability arguments return immediately with zero allocations. Otherwise, a single left-to-right dialect lexer locates the anchor equality inside `WHERE`, `HAVING`, or `ON`, splices the rendered predicate with the real table qualifier, and renumbers PostgreSQL `$1..$n` placeholders.

### Index preservation and two-valued `NULL` safety

In SQL three-valued logic, `NOT (NULL)` evaluates to `NULL` rather than `TRUE`. With three events (`a` with `spent=20, budget=10`; `b` with `spent=5, budget=10`; and `c` with `spent=NULL, budget=10`), Prisma's own `NOT: { spent: { gt: prisma.event.fields.budget } }` emits a bare `NOT (spent > budget)` and returns only `[b]`, dropping `c`. Wrapping the negated predicate in `IS TRUE` returns `[b, c]`. Conversely, wrapping positive `WHERE` predicates in `(...) IS TRUE` prevents PostgreSQL from using B-tree or GIN indexes on the expression.

```sql
-- prisma.event.findMany({ where: { NOT: rawWhere(Prisma.sql`${column('spent')} > ${column('budget')}`) } })
WHERE (NOT ((
"public"."Event"."spent" > "public"."Event"."budget"
) IS TRUE))
```

The rewriter tracks boolean negation polarity across parentheses and subqueries:

- **Positive positions** (`WHERE`, `EXISTS`, `NOT EXISTS`, double negation) emit your SQL on its own lines inside `( ... )` (so a trailing `--` comment cannot swallow the closing parenthesis) while keeping B-tree, GIN JSONB, GIN array, and `EXISTS` semi-join index scans intact (verified with `EXPLAIN` in `test/integration.test.ts`).
- **Negated positions** (`NOT`, `every`, `isNot`) emit your SQL on its own lines inside `(( ... ) IS TRUE)` on PostgreSQL and MySQL, and `COALESCE(( ... ), 0)` on SQLite (because SQLite lets a column named `true` shadow the `TRUE` keyword).

## Nested relations and negation

Because the rewriter reads the table alias Prisma generated at each predicate site (`"public"."Event"`, `"t1"`, `"j0"`), the same `rawWhere` leaves work inside to-one filters, to-many `some`/`every`/`none`, `is`/`isNot`, `NOT`, `include.where`, `_count`, `findFirst`, `findUnique` (place the leaf inside `AND` beside the unique key, because `findUnique` requires a unique field at the top level), `aggregate`, `groupBy`, cursor pagination, `update`/`updateMany`/`delete`/`deleteMany`, nested writes, and interactive or batch `$transaction`:

```ts
const highTierOrg = rawWhere(Prisma.sql`${column('tier')} * 2 >= ${6}`);
const dueAfterOct1 = rawWhere(
  Prisma.sql`${column('dueAt')} > ${new Date('2026-10-01T00:00:00Z')}`,
);
const urgentDone = rawWhere(
  Prisma.sql`${column('priority')} <= ${2} AND ${column('done')} = ${true}`,
);
const overBudget = rawWhere(Prisma.sql`${column('spent')} > ${column('budget')}`);

const events = await prisma.event.findMany({
  where: {
    deletedAt: null,
    organization: highTierOrg,
    tasks: { every: dueAfterOct1 },
    NOT: overBudget,
  },
  include: {
    tasks: { where: urgentDone, orderBy: { id: 'asc' }, select: { id: true, title: true } },
  },
  orderBy: { id: 'asc' },
  take: 20,
});
```

In this query, `highTierOrg` resolves `column('tier')` against the joined `Organization` alias, `dueAfterOct1` resolves `column('dueAt')` inside Prisma's `every` subquery on `Task`, `urgentDone` filters the child `include` query on `Task`, and `NOT: overBudget` keeps rows whose `spent` or `budget` is `NULL` ([why](#index-preservation-and-two-valued-null-safety)).

## Custom anchor columns

Every target model needs a non-null `String` field as `anchorField` (default `'id'`; UUID columns declared as `id String @id @db.Uuid` work as well). When a model uses a different key name or renames the column with `@map(...)`, pass `anchorField` and `anchorColumn`:

```ts
const overLimit = rawWhere(Prisma.sql`${column('item_amount')} * ${2} >= ${column('item_limit')}`, {
  anchorField: 'code',
  anchorColumn: 'item_code',
  name: 'mappedItemOverLimit',
});

const mappedRows = await prisma.mappedItem.findMany({
  where: overLimit,
  orderBy: { code: 'asc' },
});
```

## Logging and cache keys

Calling `JSON.stringify(where)` directly throws `RawWhereError('unwrapped_client')` by design; pass `where` through `fingerprintRawWhereLeaves` before logging, caching, or encoding pagination cursors:

```ts
import { fingerprintRawWhereLeaves, isRawWhereLeaf, rawWhereFingerprint } from '@inixiative/prisma-raw-where';

isRawWhereLeaf(overLimit); // true
const leafDigest = rawWhereFingerprint(overLimit); // deterministic 64-char hex SHA-256
const cacheKey = JSON.stringify(fingerprintRawWhereLeaves({ AND: [overLimit] }));
// {"AND":[{"code":{"__rawWhere":"<sha256>"}}]}
```

- **`rawWhereFingerprint(value)`:** Returns a deterministic SHA-256 hex digest of a leaf or leaf filter (ignoring diagnostic `name`), or `undefined` for non-leaves.
- **`fingerprintRawWhereLeaves(value)`:** Recursively replaces every leaf filter in an arbitrary `where` tree with `{ __rawWhere: '<sha256>' }`, escaping any colliding plain-object keys (`__rawWhere` / `__rawWhere_esc_*`) and preserving `__proto__` as an own property.

## Extension stacking order

Prisma runs the first-applied `$extends` callback outermost. Apply any extension that injects `rawWhere` leaves inside `createClient` so it executes before `withRawWhere` lowers leaves. Extensions that only add standard Prisma filters (such as `{ deletedAt: null }`) can be applied outside `withRawWhere`:

```ts
const injectOverBudget = Prisma.defineExtension({
  name: 'inject-over-budget',
  query: {
    event: {
      findMany({ args, query }) {
        const extra = rawWhere(Prisma.sql`${column('spent')} > ${column('budget')} * ${1.1}`);
        return query({
          ...args,
          where: args.where ? { AND: [args.where, extra] } : extra,
        });
      },
    },
  },
});

const scopedPrisma = withRawWhere(
  new PrismaPg({ connectionString: process.env.DATABASE_URL }),
  (adapter) => new PrismaClient({ adapter }).$extends(injectOverBudget),
);
```

An extension applied *after* `withRawWhere` that injects a `rawWhere` leaf runs after lowering, so the leaf fails closed with `RawWhereError('unwrapped_client')`.

## Dialects and client requirements

| Database | Prisma 7 adapter | Identifier quoting | Wrapper under `NOT` | Parameter rules |
| --- | --- | --- | --- | --- |
| PostgreSQL (`postgres`) | `@prisma/adapter-pg` | `"name"` | `(( ... ) IS TRUE)` | Homogeneous arrays supported (`&&`, `ANY(...)`); `Date` adapts to UTC ISO-8601 `string` for timezone-safe `timestamptz` |
| MySQL / MariaDB (`mysql`) | `@prisma/adapter-mariadb` | `` `name` `` | `(( ... ) IS TRUE)` | No array parameters (use `Prisma.join(...)` for `IN` or `JSON.stringify(...)` for JSON) |
| SQLite / libSQL (`sqlite`) | `@prisma/adapter-libsql` | `"name"` | `COALESCE(( ... ), 0)` | No array parameters; refuses `Decimal` (lossy driver float conversion) and `BigInt` outside signed 64-bit range |

- **Reserved capability format:** Ordinary query values or fragment parameters matching the exact 46-character format `__prw_cap_<uuid>` are rejected with `RawWhereError('invalid_value')` (ordinary strings starting with `__prw_cap_` without a UUID pass through).
- **MySQL session modes:** Lexing assumes Prisma/MySQL defaults (backslash escapes enabled, no `ANSI_QUOTES` double-quoted identifiers inside fragments, no `/*! ... */` executable comments inside fragments).

## Composing with `@inixiative/json-rules` without coupling

`@inixiative/prisma-raw-where` has zero dependency on `@inixiative/json-rules`. Install both alongside this package (`bun add @inixiative/json-rules @inixiative/globals`), then inject the runtime once at server boot through [`@inixiative/globals`](https://github.com/inixiative/globals):

```ts
import { engineGlobals } from '@inixiative/globals';
import { executePrismaPlan, Operator, toPrisma } from '@inixiative/json-rules';
import { isRawWhereClient } from '@inixiative/prisma-raw-where';
// Generated by `bunx @inixiative/field-map generate --client ./generated --out ./generated/prismaMap.gen.ts`
import { prismaMap } from './generated/prismaMap.gen';

isRawWhereClient(prisma, 'postgres'); // true (also on `$extends` and `$transaction` clients; false on any plain `new PrismaClient(...)`, including the one built inside `createClient`)

engineGlobals.set('jsonRules.prismaOptions.rawWhere', {
  rawWhere,
  self,
  isRawWhereClient,
});

const plan = toPrisma(
  { field: 'title', operator: Operator.matches, value: '^(Launch|Summit)$' },
  { map: prismaMap, model: 'Event' },
);
const where = await executePrismaPlan(plan, prisma);
const matched = await prisma.event.findMany({ where });
```

`toPrisma` compiles operators Prisma lacks (`Operator.matches` regex, weekday `DateOperator.dayIn`) into a plan. When the plan holds a raw SQL leaf, `executePrismaPlan(plan, prisma)` refuses any client where `isRawWhereClient(prisma, 'postgres')` is `false` (it also refuses when no runtime is set in `jsonRules.prismaOptions.rawWhere`); otherwise it returns a `where` holding real `rawWhere` leaves, ready for `prisma.event.findMany({ where })`.

## Exports

Every exported function has a row in the [verb catalog (`docs/VERBS.md`)](./docs/VERBS.md), enforced by `test/verbs.test.ts`; `self` and `RawWhereError` are listed there too:

| Export | Kind | Role |
| --- | --- | --- |
| `withRawWhere` | Function | Configure a Prisma 7 client with paired adapter and extension support |
| `isRawWhereClient` | Function | Check whether a client (or extended / `$transaction` client) is wrapped |
| `rawWhere` | Function | Wrap a parameterized `Prisma.sql` fragment (any `{ strings, values }` template, typed `SqlLike`) as a fail-closed `where` leaf |
| `defineRawWherePredicate` | Function | Declare a named, reusable predicate builder |
| `column` | Function | Reference a database column on the current model's table qualifier |
| `identifier` | Function | Quote a standalone database identifier for the active dialect |
| `self` | Symbol | Placeholder for the current model's table qualifier in `Prisma.sql` |
| `isRawWhereLeaf` | Function | Check whether a value is a `rawWhere` leaf or its inner filter |
| `rawWhereFingerprint` | Function | Deterministic SHA-256 digest of a single leaf |
| `fingerprintRawWhereLeaves` | Function | Replace leaves in a `where` tree with `{ __rawWhere }` hash markers |
| `RawWhereError` | Class | Error with typed `code: RawWhereErrorCode` (`empty_fragment`, `invalid_fragment`, `invalid_options`, `invalid_value`, `pattern_mismatch`, `unspliced_capability`, `unsupported_provider`, `unwrapped_client`) |

**Exported types:** `SqlLike`, `RawWhereProvider`, `RawWhereClient`, `RawWhereColumn`, `RawWhereIdentifier`, `RawWhereOptions`, `RawWhereLeaf`, `RawWherePredicate`, `RawWhereErrorCode`.

**Footprint (`v0.2.2`):** 1,944 lines (65.5 KB) of production TypeScript across 14 files in `src/`; 2,688 lines (98.4 KB) of TypeScript under `test/` (67 tests, 421 assertions across 6 test files covering unit rewrites, ESM/CJS bundle sharing, and live PostgreSQL, MySQL, and SQLite databases); 23.1 KB minified ESM bundle (`dist/index.js`) and 23.2 KB CJS bundle (`dist/index.cjs`).

## Contributing

Contributions are welcome. Read the [contributing guide](https://github.com/inixiative/.github/blob/main/CONTRIBUTING.md) before you open a pull request. Aron Greenspan and the inixiative project own inixiative. You keep ownership of what you contribute and give them full rights to use it under the contributor agreement.

## License

MIT
