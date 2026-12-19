# prisma-raw-where — Agent Guide

Standalone Prisma 7 `SqlDriverAdapter` library for splicing parameterized `Prisma.sql` predicates
directly into Prisma `where` clauses.

- **One seam: `SqlDriverAdapter`.** Prisma 7 clones `args` before `$extends` hooks run, so all
  splicing happens in `createRawWhereAdapter` (`queryRaw`, `executeRaw`, and `startTransaction`
  transactions). Never introduce a second splicing path or custom `WhereInput` type expansion.
- **Fail closed always.** Any query arg carrying `SENTINEL_PREFIX` (`__prw_sentinel_`) that is not
  registered or does not match exactly one `<qualifier>."<anchorColumn>" = $k` predicate must throw
  `RawWhereError` before hitting Postgres. An unspliced sentinel under `NOT` / `every` / `none`
  would fail open.
- **Two-valued logic, index preservation, and placeholder stability.** Replace positive predicates
  with `($k::text IS NOT NULL AND (\n<rendered>\n))` so Postgres constant-folds `$k::text IS NOT NULL`
  and keeps full B-tree / GIN / semi-join index scans; apply `IS TRUE` (`((\n<rendered>\n) IS TRUE)`)
  when `isNegatedInWhere` detects a boolean `NOT` in the same `WHERE` (`NOT`, `every`, `isNot`).
  Reset `argTypes[k-1]` to `string` and scrub `args[k-1] = ''`. Never drop `$k` or regex-renumber.
- **Normalize and freeze at `rawWhere()`.** Snapshot `strings` and `values` on creation; convert
  `Date` to ISO-8601 UTC (`toISOString()`), `Decimal` and `BigInt` to strings; reject `undefined`,
  functions, invalid dates, and non-`self` symbols.
- **Keep it `json-rules`-agnostic.** This package knows nothing about `json-rules`, `field-map`, or
  app soft-delete rules.
- Every exported function has a row in `docs/VERBS.md` (`test/verbs.test.ts` enforces it); no public
  name starts with `get`.

Verification: `bun run check` (fixture generation, typecheck, biome, unit + real Prisma 7 +
`PrismaPg` + PGlite integration tests) and `bun run build`.
