import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import * as api from '../src/index';

const ROOT = join(import.meta.dir, '..');

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return walk(path);
    return path.endsWith('.ts') ? [relative(ROOT, path)] : [];
  });

describe('verbs', () => {
  const doc = readFileSync(join(ROOT, 'docs/VERBS.md'), 'utf8');
  const exportedFunctions = Object.keys(api).filter(
    (name) =>
      typeof (api as Record<string, unknown>)[name] === 'function' && name !== 'RawWhereError',
  );

  test('every exported function is documented in docs/VERBS.md', () => {
    const missing = exportedFunctions.filter((name) => !doc.includes(`\`${name}\``));
    expect(missing).toEqual([]);
  });

  test('no public or internal function name starts with get', () => {
    expect(Object.keys(api).filter((name) => /^get[A-Z]/.test(name))).toEqual([]);
    const internalGet = /\b(?:const|function)\s+(get[A-Z]\w*)\b/g;
    const offenders: string[] = [];
    for (const file of walk(join(ROOT, 'src'))) {
      const content = readFileSync(join(ROOT, file), 'utf8');
      for (const match of content.matchAll(internalGet)) {
        offenders.push(`${file}:${match[1]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test('every internal verb module in docs/VERBS.md exists', () => {
    for (const modulePath of [
      'src/tokens.ts',
      'src/leaf.ts',
      'src/normalize.ts',
      'src/client.ts',
      'src/rewrite.ts',
      'src/dialects/postgres.ts',
      'src/dialects/mysql.ts',
      'src/dialects/sqlite.ts',
    ]) {
      expect(doc).toContain(`\`${modulePath}\``);
      expect(existsSync(join(ROOT, modulePath))).toBe(true);
    }
  });
});
