export type RawWhereErrorCode =
  | 'empty_fragment'
  | 'invalid_fragment'
  | 'invalid_options'
  | 'invalid_value'
  | 'pattern_mismatch'
  | 'unspliced_sentinel';

export class RawWhereError extends Error {
  readonly code: RawWhereErrorCode;

  constructor(code: RawWhereErrorCode, message: string) {
    super(message);
    this.name = 'RawWhereError';
    this.code = code;
  }
}

export const rawWhereLabelPrefix = (name: string | undefined): string =>
  name ? `rawWhere('${name}'): ` : 'rawWhere: ';
