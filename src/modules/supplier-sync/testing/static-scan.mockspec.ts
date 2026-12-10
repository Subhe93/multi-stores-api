import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

/**
 * Small static-scan helpers shared by the phase 4, 5 and 8 isolation specs
 * (the same rules as the walker of supplier-sync.isolation.spec.ts: `import
 * type` counts, dynamic imports and require count, comments are stripped
 * before a code check).
 */

export const SRC = resolve(__dirname, '..', '..', '..');
export const MODULE_ROOT = resolve(__dirname, '..');
export const API_ROOT = resolve(SRC, '..');

export const rel = (file: string) => relative(SRC, file).replace(/\\/g, '/');
/** Path inside the supplier-sync module, forward slashes. */
export const inModule = (file: string) =>
  relative(MODULE_ROOT, file).replace(/\\/g, '/');

export function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (full.endsWith('.ts')) out.push(full);
  }
  return out;
}

export const isTestFile = (f: string) => /\.(spec|mockspec)\.ts$/.test(f);

/** Source text without comments (they may name what the code must not do). */
export function code(file: string): string {
  return readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

/** Relative imports of a file (static, dynamic and require), resolved. */
export function importsOf(file: string): {
  local: string[];
  packages: string[];
} {
  const text = readFileSync(file, 'utf8');
  const local: string[] = [];
  const packages: string[] = [];
  const re =
    /(?:from\s+|import\s*\(\s*|require\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm;
  for (const m of text.matchAll(re)) {
    const spec = m[1];
    if (!spec.startsWith('.')) {
      packages.push(spec);
      continue;
    }
    const base = resolve(dirname(file), spec);
    const hit = [`${base}.ts`, join(base, 'index.ts')].find((p) =>
      existsSync(p),
    );
    if (hit) local.push(hit);
  }
  return { local, packages };
}

/** Every source file reachable from `entry` through relative imports. */
export function graph(entry: string): Set<string> {
  const seen = new Set<string>();
  const todo = [entry];
  while (todo.length) {
    const file = todo.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    todo.push(...importsOf(file).local);
  }
  return seen;
}

/** `delegate.method` pairs of Prisma calls on prisma / tx / db / client. */
export function prismaCalls(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(
    /\b(?:prisma|tx|db|client)\s*\.\s*([a-zA-Z]+)\s*\.\s*([a-zA-Z]+)\s*\(/g,
  )) {
    out.push(`${m[1]}.${m[2]}`);
  }
  return out;
}

/** Quoted table names inside raw SQL template literals. */
export function rawSqlTables(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(
    /\$(?:executeRaw|queryRaw)(?:Unsafe)?\s*(?:<[^>]*>)?\s*`([^`]*)`/g,
  )) {
    for (const t of m[1].matchAll(/"([A-Z][A-Za-z]+)"/g)) out.push(t[1]);
  }
  for (const m of text.matchAll(/Prisma\.sql\s*`([^`]*)`/g)) {
    for (const t of m[1].matchAll(/"([A-Z][A-Za-z]+)"/g)) out.push(t[1]);
  }
  return out;
}

/**
 * The text of each `data: { ... }` object literal that follows a call on
 * `delegate` (first level only; enough for the writers, which pass flat
 * data objects).
 */
export function dataKeysOf(text: string, delegate: string): string[][] {
  const out: string[][] = [];
  const re = new RegExp(
    `\\b(?:prisma|tx|db|client)\\s*\\.\\s*${delegate}\\s*\\.\\s*(?:update|updateMany|create|createMany|upsert)\\s*\\(`,
    'g',
  );
  for (const m of text.matchAll(re)) {
    const start = m.index + m[0].length;
    let depth = 1;
    let i = start;
    while (i < text.length && depth > 0) {
      const c = text[i];
      if (c === '(') depth += 1;
      else if (c === ')') depth -= 1;
      i += 1;
    }
    const call = text.slice(start, i - 1);
    const d = /\bdata\s*:\s*\{/.exec(call);
    if (!d) {
      out.push(['<not a literal>']);
      continue;
    }
    // Split the first-level body of the data literal at top-level commas.
    let j = d.index + d[0].length;
    let level = 1;
    const parts: string[] = [''];
    while (j < call.length && level > 0) {
      const c = call[j];
      if ('{(['.includes(c)) level += 1;
      else if ('})]'.includes(c)) level -= 1;
      if (level === 1 && c === ',') parts.push('');
      else if (level > 0) parts[parts.length - 1] += c;
      j += 1;
    }
    const keys = parts
      .map((part) => /^\s*(\.\.\.)?\s*([a-zA-Z_]\w*)\s*(:|$)/.exec(part))
      .filter((hit): hit is RegExpExecArray => hit !== null)
      .map((hit) => (hit[1] ? `...${hit[2]}` : hit[2]));
    out.push(keys);
  }
  return out;
}
