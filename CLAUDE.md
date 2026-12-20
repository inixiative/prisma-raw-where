# prisma-raw-where — Agent Guide

Standalone Prisma 7 library for splicing parameterized `Prisma.sql` predicates directly into Prisma
`where` clauses across **PostgreSQL**, **MySQL / MariaDB**, and **SQLite / libSQL**.

- **One paired seam: `withRawWhere(factory, createClient)`.** Wraps `factory` (`connect`,
  `connectToShadowDb`, `queryRaw`, `executeRaw`, `startTransaction`), verifies that `createClient`
  attached the wrapped adapter, and attaches a `$extends` query extension sharing one client-private
  per-operation capability table (`Map<string, RawWhereSpec>`). Provider is inferred directly from
  `factory.provider`. Never introduce a global provider setting or custom `WhereInput` type expansion.
- **Fail closed always.** Every `rawWhere()` leaf holds an opaque `{ toJSON }` filter keyed by
  function identity in a `WeakMap`: passing a leaf to an unwrapped `PrismaClient` or `JSON.stringify`
  throws `RawWhereError('unwrapped_client')`. Inside `withRawWhere()`, each leaf lowers into an
  ephemeral `CAPABILITY_PREFIX` (`__prw_cap_<uuid>`) capability revoked in `finally` (and on
  array-form `$transaction([...])` settlement). At the adapter boundary, `rewriteQuery` refuses any
  unknown, expired, array-embedded, or substring-embedded capability (`unspliced_capability`), any
  non-boolean SQL clause outside `WHERE`/`HAVING`/`ON`, or any mismatched `<qualifier>.<anchorColumn> = <placeholder>`.
- **Two-valued logic, index preservation, and single-pass renumbering.** Positive predicates stay
  bare `(\n<rendered>\n)` to preserve B-tree / GIN / semi-join index scans; predicates under boolean
  `NOT` wrap as `((\n<rendered>\n) IS TRUE)` on Postgres/MySQL and `COALESCE((\n<rendered>\n), 0)`
  on SQLite (so a column named `true` cannot shadow `TRUE`). `rewriteQuery` rebuilds `sql`, `args`,
  and `argTypes` in one left-to-right pass (renumbering Postgres `$1..$n` sequentially).
- **Normalize and freeze at `rawWhere()`.** Snapshot `strings` and `values` on creation; preserve
  `Date` as `scalarType: 'datetime'` (mapped to `'string'` for Postgres `timestamptz` at rewrite time),
  `Decimal` and `BigInt` as strings; reject `undefined`, functions, invalid dates, heterogeneous
  arrays, unsafe integers, reserved `__prw_cap_<uuid>` strings, and unsupported symbols.
- **Keep it `json-rules`-agnostic.** This package knows nothing about `json-rules`, `field-map`, or
  app soft-delete rules.
- **Raise the `@1` in `src/leaf.ts` or `src/client.ts`** when the value that registry holds changes
  shape: every installed copy of the package shares it.
- Every exported function has a row in `docs/VERBS.md` (`test/verbs.test.ts` enforces it); no public
  or internal function name starts with `get`.

Verification: `bun run check` (Postgres, SQLite, and MySQL fixture generation, typecheck, biome,
unit + real Prisma 7 PGlite / libSQL / mysqld integration tests) and `bun run build`.
