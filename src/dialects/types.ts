import type { ArgType } from '@prisma/driver-adapter-utils';
import type { RawWhereErrorCode } from '../errors';
import type { RawWhereProvider } from '../types';

export type TokenKind = 'word' | 'identifier' | 'param' | 'punct' | 'literal' | 'comment';

export type SqlToken = {
  readonly kind: TokenKind;
  readonly start: number;
  readonly end: number;
  readonly text: string;
  /** Unquoted identifier name (for `identifier` tokens). */
  readonly identifierName?: string;
  /** 0-based argument index (for numbered `param` tokens like Postgres `$1`). */
  readonly paramIndex?: number;
};

export type ScanOptions = {
  readonly errorCode: RawWhereErrorCode;
  readonly label: string;
  readonly rejectUnclosedLineComment?: boolean;
  readonly isFragment?: boolean;
};

export type SqlDialect = {
  readonly provider: RawWhereProvider;
  readonly numbered: boolean;
  /** Whether an emitted placeholder (`$1`, `?`) merges with an immediately following ASCII digit (`$10`, `?1`). */
  readonly placeholderConsumesDigits: boolean;
  readonly nestedBlockComments: boolean;
  /** Whether a standalone carriage return (`\r`) terminates a `--` line comment in this dialect. */
  readonly crTerminatesLineComment: boolean;
  quoteIdentifier(name: string): string;
  placeholder(index1Based: number): string;
  /** Scan one dialect-specific token at `pos`, or return `undefined` to fall back to shared SQL rules. */
  scanSpecialToken(sql: string, pos: number, options: ScanOptions): SqlToken | undefined;
  /** Return the token index immediately past any trailing cast (`::type`, `CAST(... AS type)`). */
  skipTrailingCast(
    tokens: readonly SqlToken[],
    afterParameterIndex: number,
    inCastCall: boolean,
  ): number;
  /** Wrap a rendered predicate for 2VL NULL safety when placed under boolean negation. */
  wrapNegated(renderedSql: string): string;
  /** Validate and adapt a normalized parameter + ArgType for this provider's driver adapter. */
  adaptParam(
    value: unknown,
    argType: ArgType,
    label: string,
  ): { readonly value: unknown; readonly argType: ArgType };
};
