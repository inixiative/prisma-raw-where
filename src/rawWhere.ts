import { RawWhereError } from './errors';
import { normalizeFragment, validateAnchorOptions } from './normalize';
import { registerRawWhereLeaf } from './registry';
import type { RawWhereLeaf, RawWhereOptions, RawWherePredicate, SqlLike } from './types';

/**
 * Wrap a parameterized `Prisma.sql` predicate as a standard Prisma `where` leaf
 * (`{ [anchorField]: { equals: string } }`). Interpolate `self` wherever the
 * current model's SQL qualifier/alias belongs.
 */
export function rawWhere(
  fragment: SqlLike,
  options?: Omit<RawWhereOptions<'id'>, 'anchorField'> & { readonly anchorField?: 'id' },
): RawWhereLeaf<'id'>;
export function rawWhere<const AnchorField extends string>(
  fragment: SqlLike,
  options: RawWhereOptions<AnchorField> & { readonly anchorField: AnchorField },
): RawWhereLeaf<AnchorField>;
export function rawWhere<AnchorField extends string = 'id'>(
  fragment: SqlLike,
  options?: RawWhereOptions<AnchorField>,
): RawWhereLeaf<AnchorField>;
export function rawWhere(
  fragment: SqlLike,
  options?: RawWhereOptions<string>,
): RawWhereLeaf<string> {
  const spec = normalizeFragment(fragment, options);
  const filter: { equals?: string } = {};
  const sentinel = registerRawWhereLeaf(spec, filter);
  filter.equals = sentinel;
  Object.freeze(filter);
  return Object.freeze({ [spec.anchorField]: filter }) as RawWhereLeaf<string>;
}

/**
 * Declare a reusable, named SQL predicate builder backed by `rawWhere()`.
 * Useful for centralizing reviewed SQL predicates in a DB layer.
 */
export function defineRawWherePredicate<Params = void>(
  name: string,
  build: (params: Params) => SqlLike,
  options?: Omit<RawWhereOptions<'id'>, 'name' | 'anchorField'> & { readonly anchorField?: 'id' },
): RawWherePredicate<Params, 'id'>;
export function defineRawWherePredicate<Params = void, const AnchorField extends string = 'id'>(
  name: string,
  build: (params: Params) => SqlLike,
  options: Omit<RawWhereOptions<AnchorField>, 'name'> & { readonly anchorField: AnchorField },
): RawWherePredicate<Params, AnchorField>;
export function defineRawWherePredicate<Params = void, AnchorField extends string = 'id'>(
  name: string,
  build: (params: Params) => SqlLike,
  options?: Omit<RawWhereOptions<AnchorField>, 'name'>,
): RawWherePredicate<Params, AnchorField>;
export function defineRawWherePredicate<Params = void>(
  name: string,
  build: (params: Params) => SqlLike,
  options?: Omit<RawWhereOptions<string>, 'name'>,
): RawWherePredicate<Params, string> {
  if (!name?.trim()) {
    throw new RawWhereError(
      'invalid_options',
      'defineRawWherePredicate: name must be a non-empty string',
    );
  }
  // Snapshot and validate anchor options at definition time so later mutations cannot drift.
  const { anchorField, anchorColumn } = validateAnchorOptions(options, name);
  const frozenOptions = Object.freeze({ anchorField, anchorColumn, name });
  return (params: Params) => rawWhere(build(params), frozenOptions);
}
