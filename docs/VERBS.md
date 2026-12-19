# Verbs

Every operation `@inixiative/prisma-raw-where` performs has one verb, one public name, and one
implementation. `test/verbs.test.ts` enforces that every exported function appears here and no
function (public or internal) starts with `get`.

## Public API: `@inixiative/prisma-raw-where`

| Verb | Name | What it does |
| --- | --- | --- |
| wrap an adapter | `createRawWhereAdapter` | Wraps a PostgreSQL, MySQL, or SQLite Prisma 7 `SqlDriverAdapterFactory` so every `queryRaw`, `executeRaw`, shadow DB connection, and interactive transaction splices registered `rawWhere` sentinels using `factory.provider` and refuses unspliced ones. |
| test client capability | `isRawWhereClient` | Whether a Prisma 7 client (base, `$extends`, or interactive `$transaction` client) is backed by `createRawWhereAdapter`, optionally asserting a specific `RawWhereProvider` (`'postgres' \| 'mysql' \| 'sqlite'`). |
| wrap a predicate | `rawWhere` | Wraps a parameterized `Prisma.sql` fragment as a Prisma-compatible `where` leaf carrying a registered opaque sentinel. |
| declare a predicate | `defineRawWherePredicate` | Declares a named, reusable `rawWhere` builder function with typed parameters. |
| quote an identifier | `identifier` | Creates a deferred SQL identifier token quoted for the executing adapter's provider at splice time (`"name"` on Postgres/SQLite, `` `name` `` on MySQL). |
| test a leaf | `isRawWhereLeaf` | Whether a value is a registered `rawWhere` leaf (matching its `anchorField`) or its inner filter object. |
| fingerprint a leaf | `rawWhereFingerprint` | Returns a deterministic SHA-256 semantic digest of a registered `rawWhere` leaf (ignoring its random wire sentinel and diagnostic `name`) for cursor and cache hashing, or `undefined` for non-leaves. |

Values / classes: `self` (table-qualifier marker symbol for `Prisma.sql`), `RawWhereError`.

Types: `SqlLike`, `RawWhereProvider`, `RawWhereIdentifier`, `RawWhereOptions`, `RawWhereLeaf`, `RawWherePredicate`, `RawWhereErrorCode`.

## Internal verbs

| Verb | Only in | Note |
| --- | --- | --- |
| normalize & freeze SQL fragments | `src/normalize.ts` | `normalizeFragment` and `validateAnchorOptions` validate and freeze every `SqlLike` at definition time |
| scan SQL, anchors & position | `src/sqlScan.ts` | Unified provider-aware lexical scanner for executable tokens, placeholders, token-stream anchor matching (`matchAnchorAt`), fragment validation (`validateFragmentSql`), and enclosing clause/negation analysis (`analyzeTokenPosition`, `analyzeSqlPosition`) |
| splice sentinel predicates into SQL | `src/splice.ts` | `spliceQuery` owns unified sentinel planning, provider-aware parameter encoding, conditional `IS TRUE` / `COALESCE(..., 0)` wrapping, sentinel scrubbing/removal, and the unspliced-sentinel guard |
| track leaf registry | `src/registry.ts` | `globalThis`-backed `Map` + `FinalizationRegistry` + strong pin ring and timed in-flight retention |
