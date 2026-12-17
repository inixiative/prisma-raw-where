import type { ArgType, SqlDriverAdapterFactory } from '@prisma/driver-adapter-utils';

/**
 * Any parameterized SQL template object carrying parallel `strings` and `values`
 * arrays — matches `Prisma.sql`, `Prisma.join`, `Prisma.raw`, and `sql-template-tag`.
 */
export type SqlLike = {
  readonly strings: readonly string[];
  readonly values: readonly unknown[];
};

export type RawWhereOptions<AnchorField extends string = 'id'> = {
  /**
   * Prisma model field used as the sentinel carrier in `where`. Must be a
   * non-null `String` column on the target model. Defaults to `'id'`.
   */
  readonly anchorField?: AnchorField;
  /**
   * Physical database column name for `anchorField` when `@map(...)` renames it.
   * Defaults to `anchorField`.
   */
  readonly anchorColumn?: string;
  /** Optional predicate label included in diagnostic errors. */
  readonly name?: string;
};

/**
 * A Prisma-compatible `where` leaf carrying an opaque per-predicate sentinel.
 * Assignable directly into any model's `WhereInput` at root, `AND`, `OR`, `NOT`,
 * `some`, `every`, `none`, `is`, `isNot`, `include.where`, `count`, `aggregate`,
 * `groupBy`, `update`, `updateMany`, `delete`, and `deleteMany`.
 */
export type RawWhereLeaf<AnchorField extends string = 'id'> = {
  readonly [K in AnchorField]: { readonly equals: string };
};

export type NormalizedParam =
  | { readonly kind: 'self' }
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

export type RawWhereAdapterFactoryConstraint = SqlDriverAdapterFactory;
