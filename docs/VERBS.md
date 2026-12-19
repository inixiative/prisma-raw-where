# Verbs

Every operation `@inixiative/prisma-raw-where` performs has one verb, one public name, and one
implementation. `test/verbs.test.ts` enforces that every exported function appears here and no
function (public or internal) starts with `get`.

## Public API: `@inixiative/prisma-raw-where`

| Verb | Name | What it does |
| --- | --- | --- |
| wrap an adapter | `createRawWhereAdapter` | Wraps a PostgreSQL Prisma 7 `SqlDriverAdapterFactory` so every `queryRaw`, `executeRaw`, shadow DB connection, and interactive transaction splices registered `rawWhere` sentinels and refuses unspliced ones. |
| test client capability | `isRawWhereClient` | Whether a Prisma 7 client (base, `$extends`, or interactive `$transaction` client) is backed by `createRawWhereAdapter` — prevents a second unwrapped client in the same process from executing sentinels as literals. |
| wrap a predicate | `rawWhere` | Wraps a parameterized `Prisma.sql` fragment as a Prisma-compatible `where` leaf carrying a registered opaque sentinel. |
| declare a predicate | `defineRawWherePredicate` | Declares a named, reusable `rawWhere` builder function with typed parameters. |
| test a leaf | `isRawWhereLeaf` | Whether a value is a registered `rawWhere` leaf (matching its `anchorField`) or its inner filter object. |

Values / classes: `self` (table-qualifier marker symbol for `Prisma.sql`), `RawWhereError`.

Types: `SqlLike`, `RawWhereOptions`, `RawWhereLeaf`, `RawWherePredicate`, `RawWhereErrorCode`.

## Internal verbs

| Verb | Only in | Note |
| --- | --- | --- |
| normalize & freeze SQL fragments | `src/normalize.ts` | `normalizeFragment` and `validateAnchorOptions` validate and freeze every `SqlLike` at definition time |
| detect negated WHERE position | `src/negation.ts` | `isNegatedInWhere` lexically scans SQL up to the splice offset so `IS TRUE` wraps only predicates under boolean `NOT` |
| splice sentinel predicates into SQL | `src/splice.ts` | `spliceQuery` owns `anchorPredicatePatternFor`, conditional `IS TRUE` wrapping, sentinel scrubbing, and the unspliced-sentinel guard |
| track leaf registry | `src/registry.ts` | `globalThis`-backed `Map` + `FinalizationRegistry` + strong pin ring and timed in-flight retention |
