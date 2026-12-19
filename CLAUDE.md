# prisma-raw-where — Agent Guide

Standalone Prisma 7 `SqlDriverAdapter` library for splicing parameterized `Prisma.sql` predicates
directly into Prisma `where` clauses across **PostgreSQL**, **MySQL / MariaDB**, and **SQLite / libSQL**.

- **One seam: `SqlDriverAdapter`.** Prisma 7 clones `args` before `$extends` hooks run, so all
  splicing happens in `createRawWhereAdapter` (`queryRaw`, `executeRaw`, `connectToShadowDb`, and
  `startTransaction` transactions), inferring `provider` directly from `factory.provider`. Never
  introduce a second splicing path, a global provider setting, or custom `WhereInput` type expansion.
- **Fail closed always.** Any query parameter carrying `SENTINEL_PREFIX` (`__prw_sentinel_`) that is
  not registered, sits outside an allowed boolean clause (`WHERE`, `HAVING`, `ON`), or does not match
  an executable `<qualifier>.<anchorColumn> = <placeholder>` token sequence must throw `RawWhereError`
  before reaching the database. An unspliced sentinel under `NOT` / `every` / `none` would fail open.
- **Two-valued logic, index preservation, and placeholder stability.** Positive predicates stay bare
  `(\n<rendered>\n)` to preserve B-tree / GIN / semi-join index scans; predicates under boolean `NOT`
  wrap as `((\n<rendered>\n) IS TRUE)` on Postgres/MySQL and `COALESCE((\n<rendered>\n), 0)` on SQLite
  (so a column named `true` cannot shadow `TRUE`). Postgres keeps `$k::text IS NOT NULL AND ...` and
  scrubs `args[k-1] = ''`; MySQL and SQLite remove the sentinel parameter in one positional forward pass.
- **Normalize and freeze at `rawWhere()`.** Snapshot `strings` and `values` on creation; preserve
  `Date` as `scalarType: 'datetime'` (mapped to `'string'` for Postgres `timestamptz` at splice time),
  `Decimal` and `BigInt` as strings; reject `undefined`, functions, invalid dates, reserved sentinel
  prefixes, and unsupported symbols.
- **Keep it `json-rules`-agnostic.** This package knows nothing about `json-rules`, `field-map`, or
  app soft-delete rules.
- Every exported function has a row in `docs/VERBS.md` (`test/verbs.test.ts` enforces it); no public
  or internal function name starts with `get`.

Verification: `bun run check` (Postgres, SQLite, and MySQL fixture generation, typecheck, biome,
unit + real Prisma 7 PGlite / libSQL / mysqld integration tests) and `bun run build`.
