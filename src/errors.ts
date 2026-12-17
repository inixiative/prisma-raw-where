export type RawWhereErrorCode =
  | 'empty_fragment'
  | 'invalid_fragment'
  | 'invalid_value'
  | 'invalid_options'
  | 'unspliced_sentinel'
  | 'pattern_mismatch';

export class RawWhereError extends Error {
  readonly code: RawWhereErrorCode;

  constructor(code: RawWhereErrorCode, message: string) {
    super(message);
    this.name = 'RawWhereError';
    this.code = code;
  }
}
