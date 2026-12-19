import type { ArgType } from '@prisma/driver-adapter-utils';

/** Prisma 7 driver-adapter SQL providers supported by `withRawWhere`. */
export type RawWhereProvider = 'postgres' | 'mysql' | 'sqlite';

/** Deferred standalone SQL identifier returned by `identifier(name)`, quoted per dialect at rewrite time. */
export type RawWhereIdentifier = {
  readonly kind: 'rawWhereIdentifier';
  readonly name: string;
};

/** Deferred table-qualified column reference returned by `column(name)` (shorthand for `${self}.${identifier(name)}`). */
export type RawWhereColumn = {
  readonly kind: 'rawWhereColumn';
  readonly name: string;
};

/** Any parameterized SQL template object (`Prisma.sql`, `Prisma.join`, `Prisma.raw`, `sql-template-tag`). */
export type SqlLike = {
  readonly strings: readonly string[];
  readonly values: readonly unknown[];
};

export type RawWhereOptions<AnchorField extends string = 'id'> = {
  /** Prisma model field used as the anchor in `where`. Must be a non-null `String` column. Defaults to `'id'`. */
  readonly anchorField?: AnchorField;
  /** Physical database column name for `anchorField` when `@map(...)` renames it. Defaults to `anchorField`. */
  readonly anchorColumn?: string;
  /** Optional predicate label included in diagnostic errors. */
  readonly name?: string;
};

declare const RAW_WHERE_LEAF_BRAND: unique symbol;

/**
 * Prisma-compatible `where` leaf accepted directly by any model's `WhereInput`
 * (root, `AND`/`OR`/`NOT`, `some`/`every`/`none`/`is`/`isNot`, `include.where`,
 * `count`, `aggregate`, `groupBy`, `update`, `updateMany`, `delete`, `deleteMany`).
 *
 * The inner leaf filter is opaque: reading `.equals` fails at both compile time and runtime.
 */
export type RawWhereLeaf<AnchorField extends string = 'id'> = {
  readonly [K in AnchorField]: {
    readonly [RAW_WHERE_LEAF_BRAND]: true;
    // why: sharing optional `in?: never` with Prisma's StringFilter satisfies TypeScript weak-type
    // assignability while ensuring `leaf.id.equals` produces TS2339 at compile time.
    readonly in?: never;
  };
};

/** Extended Prisma client returned by `withRawWhere()` (`$on` is not available on extended Prisma clients). */
export type RawWhereClient<Client> = Omit<Client, '$on'>;

export type NormalizedParam =
  | { readonly kind: 'self' }
  | { readonly kind: 'identifier'; readonly name: string }
  | { readonly kind: 'column'; readonly name: string }
  | { readonly kind: 'value'; readonly value: unknown; readonly argType: ArgType };

export type RawWhereSpec = {
  readonly strings: readonly string[];
  readonly params: readonly NormalizedParam[];
  readonly anchorField: string;
  readonly anchorColumn: string;
  readonly name?: string;
};

export type RawWherePredicate<Params, AnchorField extends string = 'id'> = (
  params: Params,
) => RawWhereLeaf<AnchorField>;
