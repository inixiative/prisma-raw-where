type Frame = {
  isSubquery: boolean;
  isCase: boolean;
  negated: boolean;
  inBetween: boolean;
  previousWord: string;
};

const NEGATION_RESET_WORDS = new Set([
  'AND',
  'OR',
  'WHERE',
  'FROM',
  'ON',
  'HAVING',
  'SELECT',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'WHEN',
  'THEN',
  'ELSE',
]);

const NON_PREFIX_NOT_FOLLOWERS = new Set(['IN', 'LIKE', 'ILIKE', 'BETWEEN', 'SIMILAR']);

const newFrame = (isCase = false): Frame => ({
  isSubquery: false,
  isCase,
  negated: false,
  inBetween: false,
  previousWord: isCase ? 'CASE' : '',
});

const isWordStart = (code: number): boolean =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;

const isIdentPart = (code: number): boolean => isWordStart(code) || (code >= 48 && code <= 57);

const isWordPart = (code: number): boolean => isIdentPart(code) || code === 36;

const readWordEnd = (sql: string, start: number, limit: number): number => {
  let end = start + 1;
  while (end < limit && isWordPart(sql.charCodeAt(end))) end++;
  return end;
};

const skipBlockComment = (sql: string, start: number, limit: number): number => {
  let i = start + 2;
  let depth = 1;
  while (i < limit && depth > 0) {
    if (sql[i] === '/' && sql[i + 1] === '*') {
      depth++;
      i += 2;
    } else if (sql[i] === '*' && sql[i + 1] === '/') {
      depth--;
      i += 2;
    } else {
      i++;
    }
  }
  return Math.min(limit, i);
};

const skipTrivia = (sql: string, start: number, limit: number): number => {
  let i = start;
  while (i < limit) {
    const ch = sql[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < limit && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i = skipBlockComment(sql, i, limit);
      continue;
    }
    break;
  }
  return i;
};

const skipQuotedLiteral = (sql: string, start: number, limit: number): number => {
  const quote = sql[start];
  const isEscapeString =
    quote === "'" &&
    start > 0 &&
    (sql[start - 1] === 'E' || sql[start - 1] === 'e') &&
    (start === 1 || !isWordPart(sql.charCodeAt(start - 2)));

  let i = start + 1;
  while (i < limit) {
    if (isEscapeString && sql[i] === '\\') {
      i += 2;
      continue;
    }
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  return limit;
};

const matchDollarQuoteTag = (sql: string, start: number, limit: number): string | null => {
  if (sql[start] !== '$') return null;
  let j = start + 1;
  if (j < limit && sql[j] === '$') return '$$';
  if (j >= limit || !isWordStart(sql.charCodeAt(j))) return null;
  j++;
  while (j < limit && isIdentPart(sql.charCodeAt(j))) j++;
  return j < limit && sql[j] === '$' ? sql.slice(start, j + 1) : null;
};

const skipDollarQuotedLiteral = (sql: string, start: number, limit: number): number | null => {
  const tag = matchDollarQuoteTag(sql, start, limit);
  if (tag === null) return null;
  const close = sql.indexOf(tag, start + tag.length);
  return close === -1 || close >= limit ? limit : close + tag.length;
};

const peekNextWord = (sql: string, start: number, limit: number): string => {
  const i = skipTrivia(sql, start, limit);
  if (i >= limit || !isWordStart(sql.charCodeAt(i))) return '';
  return sql.slice(i, readWordEnd(sql, i, limit)).toUpperCase();
};

const popCaseFrame = (stack: Frame[]): void => {
  for (let idx = stack.length - 1; idx > 0; idx--) {
    if (stack[idx]?.isCase) {
      stack.length = idx;
      break;
    }
  }
  const top = stack[stack.length - 1];
  if (top) top.previousWord = '';
};

const applyKeyword = (
  stack: Frame[],
  upper: string,
  sql: string,
  end: number,
  offset: number,
): void => {
  if (upper === 'CASE') {
    stack.push(newFrame(true));
    return;
  }
  if (upper === 'END') {
    popCaseFrame(stack);
    return;
  }
  const top = stack[stack.length - 1];
  if (!top) return;

  if (stack.length > 1 && !top.isCase && (upper === 'SELECT' || upper === 'WITH')) {
    top.isSubquery = true;
  }
  if (upper === 'BETWEEN') {
    top.inBetween = true;
  } else if (upper === 'AND' && top.inBetween) {
    top.inBetween = false;
  } else if (NEGATION_RESET_WORDS.has(upper)) {
    top.negated = false;
    top.inBetween = false;
  } else if (upper === 'NOT' && top.previousWord !== 'IS') {
    if (!NON_PREFIX_NOT_FOLLOWERS.has(peekNextWord(sql, end, offset))) {
      top.negated = true;
    }
  }
  top.previousWord = upper;
};

// why: `(expr) IS TRUE` forces Postgres to abandon B-tree, GIN, and EXISTS semi-join indexes
// for a Seq Scan, yet positive WHERE positions already treat SQL NULL as falsy. Only predicates
// inside a boolean `NOT` in the same WHERE clause (NOT, every, isNot) need `IS TRUE` for 2VL.
export const isNegatedInWhere = (sql: string, offset: number): boolean => {
  const stack: Frame[] = [newFrame()];

  for (let i = skipTrivia(sql, 0, offset); i < offset; i = skipTrivia(sql, i, offset)) {
    const ch = sql[i];
    const top = stack[stack.length - 1];

    if (ch === "'" || ch === '"') {
      i = skipQuotedLiteral(sql, i, offset);
      if (top) top.previousWord = '';
      continue;
    }
    if (ch === '$') {
      const next = skipDollarQuotedLiteral(sql, i, offset);
      if (next !== null) {
        i = next;
        if (top) top.previousWord = '';
        continue;
      }
    }
    if (ch === '(') {
      stack.push(newFrame());
      i++;
      continue;
    }
    if (ch === ')') {
      if (stack.length > 1) stack.pop();
      const parent = stack[stack.length - 1];
      if (parent) parent.previousWord = '';
      i++;
      continue;
    }
    if (isWordStart(sql.charCodeAt(i))) {
      const end = readWordEnd(sql, i, offset);
      applyKeyword(stack, sql.slice(i, end).toUpperCase(), sql, end, offset);
      i = end;
      continue;
    }
    if (top) {
      if (ch === ',') {
        top.negated = false;
        top.inBetween = false;
      }
      top.previousWord = '';
    }
    i++;
  }

  for (let idx = stack.length - 1; idx >= 0; idx--) {
    const frame = stack[idx];
    if (!frame) continue;
    if (frame.negated) return true;
    if (frame.isSubquery) return false;
  }
  return false;
};
