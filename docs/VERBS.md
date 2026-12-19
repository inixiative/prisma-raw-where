# Verbs

Every operation `@inixiative/prisma-raw-where` performs has one verb, one public name, and one
implementation. `test/verbs.test.ts` enforces that every exported function appears here and no
function (public or internal) starts with `get`.

## Public API: `@inixiative/prisma-raw-where`

| Verb | Name | What it does |
| --- | --- | --- |
| configure a client | `withRawWhere` | Pairs a wrapped PostgreSQL, MySQL, or SQLite Prisma 7 `SqlDriverAdapterFactory` with a `$extends` query extension sharing one client-private per-operation capability table. Verifies adapter pairing at construction; leaves passed to any unwrapped `PrismaClient` fail closed before SQL. |
| test wrapped client | `isRawWhereClient` | Whether a Prisma 7 client (wrapped, further `$extends`, or interactive `$transaction`) was configured via `withRawWhere`, optionally asserting a specific `RawWhereProvider` (`'postgres' \| 'mysql' \| 'sqlite'`). |
| wrap a predicate | `rawWhere` | Wraps a parameterized `Prisma.sql` fragment as a reusable, Prisma-compatible `where` leaf whose leaf filter throws `unwrapped_client` if serialized outside `withRawWhere`. |
| declare a predicate | `defineRawWherePredicate` | Declares a named, reusable `rawWhere` builder function with typed parameters. |
| reference a column | `column` | Shorthand for `${self}.${identifier(name)}` — references a column on the current model's SQL table qualifier, quoted per dialect at rewrite time. |
| quote an identifier | `identifier` | Creates a deferred standalone SQL identifier token quoted per dialect at rewrite time (`"name"` on Postgres/SQLite, `` `name` `` on MySQL). |
| test a leaf | `isRawWhereLeaf` | Whether a value is a `rawWhere` leaf (matching its `anchorField`) or its leaf filter object. |
| fingerprint a leaf | `rawWhereFingerprint` | Returns a deterministic SHA-256 semantic digest of a `rawWhere` leaf or leaf filter (ignoring diagnostic `name`), or `undefined` for non-leaves. |
| fingerprint a where tree | `fingerprintRawWhereLeaves` | Recursively replaces every `rawWhere` leaf filter in an arbitrary `where` tree with an unambiguous `{ __rawWhere: '<sha256>' }` marker (escaping colliding plain-object keys and preserving `__proto__`) for deterministic cursor/cache hashing. |

Values / classes: `self` (table-qualifier marker symbol for `Prisma.sql`), `RawWhereError`.

Types: `SqlLike`, `RawWhereProvider`, `RawWhereClient`, `RawWhereColumn`, `RawWhereIdentifier`, `RawWhereOptions`, `RawWhereLeaf`, `RawWherePredicate`, `RawWhereErrorCode`.

## Internal verbs

| Verb | Only in | Note |
| --- | --- | --- |
| build SQL tokens & capability guards | `src/tokens.ts` | `column`, `identifier`, `self`, `isCapabilityString`, `isSqlToken`, `isPlainObject`, `setOwnProperty`, `globalWeakMap`, `assertNonEmptySqlName` |
| construct & fingerprint leaves | `src/leaf.ts` | Leaf `WeakMap`, `rawWhere`, `defineRawWherePredicate`, `rawWhereFingerprint`, `fingerprintRawWhereLeaves` |
| normalize & freeze SQL fragments | `src/normalize.ts` | `normalizeFragment` and `validateAnchorOptions` validate and freeze every `SqlLike` at definition time |
| pair client extension & adapter proxy | `src/client.ts` | `withRawWhere` lowers leaves into per-operation capabilities, revokes them in `finally` and on batch `$transaction` settlement, wraps adapter/transaction queries, and brands extended clients for `isRawWhereClient` |
| rewrite SQL in a single pass | `src/rewrite.ts` | `rewriteQuery` validates fragment chunks, tracks SQL clause & `NOT` polarity, matches anchor comparisons, and rebuilds `sql`/`args`/`argTypes` left-to-right |
| dialect tokenization & parameter rules | `src/dialects/postgres.ts`, `src/dialects/mysql.ts`, `src/dialects/sqlite.ts` | Isolated per-dialect lexing, identifier quoting, cast skipping, 2VL negation wrappers, and driver-adapter parameter adaptation |
