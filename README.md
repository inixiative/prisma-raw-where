# @inixiative/prisma-raw-where

Parameterized `Prisma.sql` predicates spliced directly into Prisma 7 `where` clauses via a paired `$extends` query extension and `SqlDriverAdapter` wrapper — with zero changes to Prisma's generated `WhereInput` types.

Supports **PostgreSQL** (`@prisma/adapter-pg`), **MySQL / MariaDB** (`@prisma/adapter-mariadb`), and **SQLite / libSQL** (`@prisma/adapter-libsql`). Provider is inferred automatically from `factory.provider`.

## Quick start

```ts
import { PrismaPg } from '@prisma/adapter-pg';
import { column, fingerprintRawWhereLeaves, rawWhere, withRawWhere } from '@inixiative/prisma-raw-where';
import { Prisma, PrismaClient } from './generated/client';

const prisma = withRawWhere(
  new PrismaPg({ connectionString: process.env.DATABASE_URL }),
  (adapter) => new PrismaClient({ adapter }),
);

// Column arithmetic, pg_trgm, JSONB, arrays, custom SQL — all parameterized
// (for plain same-type column comparisons like `spent > budget`, use Prisma's built-in `prisma.event.fields.budget`):
const overBudgetWithBuffer = rawWhere(Prisma.sql`${column('spent')} > ${column('budget')} * ${1.1}`);

const [items, total] = await Promise.all([
  prisma.event.findMany({ where: { AND: [{ status: 'active' }, overBudgetWithBuffer] } }),
  prisma.event.count({ where: { AND: [{ status: 'active' }, overBudgetWithBuffer] } }),
]);
```

## How it works

1. **`rawWhere(Prisma.sql\`...\`, options?)`** freezes your SQL template and returns a reusable `where` leaf whose leaf filter throws `RawWhereError('unwrapped_client')` if serialized outside a `withRawWhere` client.
2. **`withRawWhere(factory, createClient)`** pairs a `$extends` query hook with a `Proxy` around `factory` (verifying at construction that `createClient` attached the wrapped adapter) sharing one client-private per-operation capability map:
   - Before each Prisma operation, the extension lowers each leaf into `{ equals: '<ephemeral-uuid-capability>' }` (rejecting reserved `__prw_cap_<uuid>` strings in ordinary arguments).
   - The adapter proxy rewrites that anchor comparison in a single left-to-right pass, substituting the real table qualifier/alias Prisma generated (`"public"."Event"`, `"t1"`, `` `Event` ``, `j0`), rendering `column('x')` / `self` / `identifier('x')`, adapting parameters per dialect, and wrapping negated positions (`NOT`, `every`, `isNot`) in `IS TRUE` (Postgres/MySQL) or `COALESCE(..., 0)` (SQLite) for 2-valued NULL safety while keeping positive `WHERE` predicates directly indexable (B-tree, GIN JSONB, `gin_trgm_ops`).
   - In `finally` (and on array-form `$transaction([...])` settlement), ephemeral capabilities are revoked immediately.
3. **Plain clients fail closed automatically:** passing a `rawWhere` leaf to an unwrapped `PrismaClient` in the same process throws before any SQL is generated.
4. **Deterministic hashing:** `rawWhereFingerprint(leaf)` and `fingerprintRawWhereLeaves(where)` produce deterministic SHA-256 digests for cursor/cache keys without weakening ephemeral random wire capabilities.

## API

- `withRawWhere(factory, createClient)` — configure a Prisma 7 client with paired adapter + extension support.
- `isRawWhereClient(client, provider?)` — check whether a wrapped, further `$extends`, or interactive `$transaction` client was configured via `withRawWhere`.
- `rawWhere(fragment, options?)` — wrap a parameterized `Prisma.sql` predicate (`anchorField` defaults to `'id'`; `anchorColumn` defaults to `anchorField`; optional diagnostic `name`).
- `defineRawWherePredicate(name, build, options?)` — declare a named reusable predicate builder.
- `column(name)` — shorthand for `${self}.${identifier(name)}` (current-model column quoted for the active provider).
- `self` — table-qualifier marker symbol for the current model.
- `identifier(name)` — standalone provider-quoted SQL identifier.
- `isRawWhereLeaf(value)` — type guard for a `rawWhere` leaf or its leaf filter.
- `rawWhereFingerprint(value)` — deterministic SHA-256 digest of a leaf or leaf filter.
- `fingerprintRawWhereLeaves(value)` — recursively replace all leaves in an arbitrary `where` tree with unambiguous `{ __rawWhere: '<sha256>' }` markers.
- `RawWhereError` — typed error with `code` (`empty_fragment`, `invalid_fragment`, `invalid_options`, `invalid_value`, `pattern_mismatch`, `unspliced_capability`, `unsupported_provider`, `unwrapped_client`).

## Notes & limitations

- **Compose via `AND: [...]`, never object spread:** a leaf is keyed by its `anchorField` (default `'id'`). Spreading two leaves (`{ ...scopeLeaf, ...filterLeaf }`) or spreading a leaf alongside `{ id: ... }` silently overwrites that key; always combine predicates in `AND: [...]`.
- **Extension stacking order:** Prisma executes the first-applied `$extends` callback outermost. Apply any extension that injects `rawWhere` leaves (e.g., row-level scope or soft-delete extensions) **inside `createClient`** before `withRawWhere` attaches its lowering extension. Extensions applied *after* `withRawWhere` run after lowering; any leaf they inject will fail closed with `unwrapped_client`.
- **Trusted SQL & identifiers:** static SQL chunks (`Prisma.sql` / `Prisma.raw`) and `column()` / `identifier()` names are trusted SQL structure, not an untrusted SQL sandbox. Interpolate all user values as `${value}` parameters, and select column/identifier names only from application allowlists.
- **Anchor field:** the target model needs a non-null `String` (or `@db.Uuid`) column as `anchorField` (defaults to `'id'`). The exact 46-character token format `__prw_cap_<uuid>` is reserved.
- **MySQL session modes:** MySQL lexing assumes standard Prisma/MySQL defaults (backslash escapes enabled, no `ANSI_QUOTES` double-quoted identifiers inside fragments, no `/*! ... */` executable comments inside fragments).
- **Logging & hashing `where` objects:** calling `JSON.stringify(where)` directly throws `RawWhereError('unwrapped_client')` by design; pass `where` through `fingerprintRawWhereLeaves(where)` first for logging, cache keys, or pagination cursors.
- **Prisma `relationJoins`:** when using Prisma's `relationJoins` preview feature on nested `include`s, Prisma may project only selected columns into a derived table; use `relationLoadStrategy: 'query'` on queries combining `relationJoins` with custom-column `include.where` raw predicates.
- **One runtime dependency:** [`@inixiative/globals`](https://www.npmjs.com/package/@inixiative/globals), so ESM and CommonJS copies share one registry of leaves and clients.
