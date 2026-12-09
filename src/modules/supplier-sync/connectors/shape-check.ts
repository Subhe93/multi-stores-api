import { hasOwn, jsonTypeOf, setOwn } from './normalize.util';
import type {
  ConnectorContext,
  ShapeGroup,
  ShapeObservation,
} from './supplier-connector';
import { SupplierShapeError, type ShapeMismatch } from './supplier-errors';

// Shape checks shared by every connector (design 2.3, two tiers). A message
// built here holds paths, field names and JSON type names, NEVER a value.

export type JsonType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'null'
  | 'object'
  | 'array';

export interface FieldRule {
  /** Allowed JSON types of the value. */
  types: JsonType[];
  /** A row without it (or with a wrong type) is skipped. */
  required?: boolean;
}

export interface LevelShape {
  /** Report name of the level, e.g. 'products[]'. */
  level: string;
  group: ShapeGroup;
  fields: Record<string, FieldRule>;
  /**
   * Field names are matched without regard to case (a level whose spelling
   * is known from a manual only, or differs between two schemas). The
   * checked row carries the table's names.
   */
  caseInsensitive?: boolean;
}

/** More bad rows than this share of one answer (and at least 5) is fatal. */
export const BAD_ROW_SHARE = 0.02;
export const BAD_ROW_MIN = 5;

/**
 * Envelope tier: the body is an object and every declared key is an array.
 * Throws SupplierShapeError (fatal for the run) otherwise.
 */
export function checkEnvelope(
  where: string,
  body: unknown,
  arrayKeys: string[],
): Record<string, unknown[]> {
  const rootType = jsonTypeOf(body);
  if (rootType !== 'object') {
    throw new SupplierShapeError({
      where,
      path: '$',
      expected: 'object',
      actual: rootType,
    });
  }
  const obj = body as Record<string, unknown>;
  const out: Record<string, unknown[]> = {};
  for (const key of arrayKeys) {
    const actual = hasOwn(obj, key) ? jsonTypeOf(obj[key]) : 'missing';
    if (actual !== 'array') {
      throw new SupplierShapeError({
        where,
        path: `$.${key}`,
        expected: 'array',
        actual,
        keys_found: Object.keys(obj),
      });
    }
    out[key] = obj[key] as unknown[];
  }
  return out;
}

type Sink = Pick<ConnectorContext, 'issue' | 'observe'>;

/**
 * Row tier, one row at a time (so a streamed list can use it). Findings are
 * buffered and handed to the context by `finish`, so a retried call leaves
 * no trace of its failed attempt.
 */
export class RowChecker {
  private rows = 0;
  private bad = 0;
  private readonly fieldStats = new Map<
    string,
    { count: number; types: Set<string> }
  >();
  private readonly pending: ShapeObservation[] = [];
  private readonly issues: { ref: string | null; message: string }[] = [];
  /** Lower-case name -> table name, for a case-insensitive level. */
  private readonly canonical: Map<string, string> | null;
  /** Table name -> spelling seen first (case-insensitive level only). */
  private readonly spelling = new Map<string, string>();

  constructor(
    private readonly where: string,
    private readonly shape: LevelShape,
    /** Field used as the issue reference when present (e.g. the sku). */
    private readonly refField?: string,
  ) {
    this.canonical = shape.caseInsensitive
      ? new Map(Object.keys(shape.fields).map((f) => [f.toLowerCase(), f]))
      : null;
  }

  /** The table's name of a field of the answer. */
  private nameOf(sent: string): string {
    const known = this.canonical?.get(sent.toLowerCase());
    if (known === undefined) return sent;
    if (!this.spelling.has(known)) this.spelling.set(known, sent);
    return known;
  }

  /** The row when usable (optional fields of a wrong type removed), else null. */
  check(row: unknown, index: number): Record<string, unknown> | null {
    this.rows += 1;
    const { level, group, fields } = this.shape;
    const base = level.replace(/\[\]$/, '');
    const rowType = jsonTypeOf(row);
    if (rowType !== 'object') {
      this.fail(group, true, null, {
        where: this.where,
        path: `${base}[${index}]`,
        expected: 'object',
        actual: rowType,
      });
      return null;
    }
    const sent = row as Record<string, unknown>;
    // The row under the table's names (the same object unless the level is
    // case-insensitive; the first spelling of a name wins).
    let src = sent;
    if (this.canonical) {
      src = {};
      for (const [name, value] of Object.entries(sent)) {
        const known = this.nameOf(name);
        if (!hasOwn(src, known)) setOwn(src, known, value);
      }
    }
    const out: Record<string, unknown> = {};
    let skip = false;
    const refValue =
      this.refField && hasOwn(src, this.refField)
        ? src[this.refField]
        : undefined;
    const ref =
      typeof refValue === 'string' || typeof refValue === 'number'
        ? String(refValue).slice(0, 128)
        : null;
    for (const [name, value] of Object.entries(src)) {
      const type = jsonTypeOf(value);
      const stat = this.fieldStats.get(name) ?? {
        count: 0,
        types: new Set<string>(),
      };
      stat.count += 1;
      stat.types.add(type);
      this.fieldStats.set(name, stat);
      // Own keys only: a supplier key named like an Object.prototype member
      // (`constructor`, `toString`, `__proto__`) is an unknown field.
      const rule = hasOwn(fields, name) ? fields[name] : undefined;
      if (!rule) {
        // Unknown field: kept for the caller's `extra`, never an error.
        setOwn(out, name, value);
        continue;
      }
      if ((rule.types as string[]).includes(type)) {
        setOwn(out, name, value);
        continue;
      }
      const mismatch: ShapeMismatch = {
        where: this.where,
        path: `${base}[${index}].${name}`,
        expected: rule.types.join('|'),
        actual: type,
      };
      if (rule.required) skip = true;
      this.fail(group, !!rule.required, ref, mismatch);
    }
    for (const [name, rule] of Object.entries(fields)) {
      if (!rule.required || hasOwn(src, name)) continue;
      skip = true;
      this.fail(group, true, ref, {
        where: this.where,
        path: `${base}[${index}].${name}`,
        expected: rule.types.join('|'),
        actual: 'missing',
      });
    }
    if (skip) {
      this.bad += 1;
      return null;
    }
    return out;
  }

  private fail(
    group: ShapeGroup,
    skipped: boolean,
    ref: string | null,
    mismatch: ShapeMismatch,
  ): void {
    this.pending.push({ kind: 'row_mismatch', group, skipped, mismatch });
    if (skipped) {
      this.issues.push({
        ref,
        message: `${mismatch.where}: ${mismatch.path} expected ${mismatch.expected}, got ${mismatch.actual}`,
      });
    }
  }

  /** Emits the findings; throws when too many rows of the answer were bad. */
  finish(ctx: Sink): void {
    const { level, fields } = this.shape;
    for (const o of this.pending) ctx.observe(o);
    if (this.canonical && this.rows > 0) {
      // How the supplier really spells the names the manual prints.
      for (const [field, sent] of this.spelling) {
        if (sent === field) continue;
        ctx.observe({
          kind: 'fact',
          topic: 'field_case',
          key: `${level}.${field}`,
          value: sent,
        });
      }
    }
    for (const [field, stat] of this.fieldStats) {
      ctx.observe({
        kind: 'field',
        level,
        field,
        known: hasOwn(fields, field),
        count: stat.count,
        types: [...stat.types].sort(),
      });
    }
    ctx.observe({
      kind: 'level',
      level,
      rows: this.rows,
      expected: Object.entries(fields)
        .filter(([, rule]) => !rule.required)
        .map(([name]) => name),
    });
    for (const i of this.issues) {
      ctx.issue({
        level: 'ERROR',
        code: 'ROW_SHAPE',
        ref: i.ref,
        message: i.message,
      });
    }
    const tooMany =
      this.bad >= BAD_ROW_MIN && this.bad > this.rows * BAD_ROW_SHARE;
    // A small answer (fewer than 5 rows) where no row at all fits is just as
    // unusable: e.g. a renamed required field in a run with a model limit.
    const allBad = this.rows > 0 && this.bad === this.rows;
    if (tooMany || allBad) {
      throw new SupplierShapeError({
        where: this.where,
        path: level,
        expected: allBad
          ? 'at least one row that fits'
          : `at most ${BAD_ROW_SHARE * 100}% rows that do not fit`,
        actual: `${this.bad} of ${this.rows} rows`,
      });
    }
  }
}

/** Row tier over a whole array. */
export function checkRows(
  where: string,
  shape: LevelShape,
  rows: unknown[],
  ctx: Sink,
  refField?: string,
): Record<string, unknown>[] {
  const checker = new RowChecker(where, shape, refField);
  const out: Record<string, unknown>[] = [];
  rows.forEach((row, i) => {
    const ok = checker.check(row, i);
    if (ok) out.push(ok);
  });
  checker.finish(ctx);
  return out;
}
