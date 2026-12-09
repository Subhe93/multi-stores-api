import type { PrismaService } from '../../../prisma/prisma.service';
import type {
  LedgerCategory,
  LedgerModel,
  LedgerScope,
  LedgerVariant,
  LedgerWriter,
} from '../runs/ledger-writer';
import { emptyDiff, type DiffCounts } from '../runs/run-state';

/*
 * In-memory double of what the dry-run executor touches: the run row, its
 * issues and the three ledger tables. It lets the executor run end to end
 * against the local fake supplier without a database. The SQL of the real
 * LedgerWriter is covered by the database spec (dry-run.executor.db.spec.ts).
 *
 * A transaction is a snapshot: a callback that throws restores every table,
 * as a rolled back transaction does. Any other model, and any write this
 * double does not know, throws.
 */

export type Row = Record<string, unknown>;

function isRecord(value: unknown): value is Row {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !(value instanceof Date)
  );
}

/** The subset of Prisma's `where` the executor and the writer use. */
function matches(row: Row, where: unknown): boolean {
  if (!isRecord(where)) return true;
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return (cond as unknown[]).some((c) => matches(row, c));
    const value = row[key] ?? null;
    if (isRecord(cond)) {
      if ('in' in cond) return (cond.in as unknown[]).includes(value);
      if ('not' in cond) return value !== cond.not;
      throw new Error(`memory ledger: unsupported filter on "${key}"`);
    }
    return value === cond;
  });
}

const clone = <T>(value: T): T => structuredClone(value);

const TABLES = ['runs', 'issues', 'models', 'variants', 'categories'] as const;
type TableName = (typeof TABLES)[number];

export class MemoryLedgerDb {
  runs: Row[] = [];
  issues: Row[] = [];
  models: Row[] = [];
  variants: Row[] = [];
  categories: Row[] = [];
  /** Committed transactions. */
  commits = 0;
  private seq = 0;

  nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}-${String(this.seq).padStart(8, '0')}`;
  }

  private reads(name: TableName) {
    return {
      findMany: (args: {
        where?: unknown;
        take?: number;
        cursor?: { id: string };
        skip?: number;
      }) => {
        let rows = this[name]
          .filter((r) => matches(r, args?.where))
          .sort((a, b) => String(a.id).localeCompare(String(b.id)));
        if (args?.cursor) {
          const at = rows.findIndex((r) => r.id === args.cursor!.id);
          rows = rows.slice(at < 0 ? rows.length : at + (args.skip ?? 0));
        }
        if (typeof args?.take === 'number') rows = rows.slice(0, args.take);
        return Promise.resolve(clone(rows));
      },
    };
  }

  /** The Prisma surface of the executor; every other member throws. */
  asService(): PrismaService {
    const surface: Record<string, unknown> = {
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
        const before = TABLES.map((t) => clone(this[t]));
        try {
          const out = await fn(service);
          this.commits += 1;
          return out;
        } catch (e) {
          TABLES.forEach((t, i) => {
            this[t] = before[i];
          });
          throw e;
        }
      },
      supplierSyncRun: {
        findUnique: (args: { where: { id: string } }) =>
          Promise.resolve(
            clone(this.runs.find((r) => r.id === args.where.id) ?? null),
          ),
        // The one list read of the executor: earlier SUCCEEDED runs of the
        // connection, latest first.
        findMany: (args: {
          where: { connection_id: string; status: string; id: { not: string } };
          take?: number;
        }) =>
          Promise.resolve(
            this.runs
              .filter(
                (r) =>
                  r.connection_id === args.where.connection_id &&
                  r.status === args.where.status &&
                  r.id !== args.where.id.not,
              )
              .reverse()
              .slice(0, args.take ?? 100)
              .map((r) => clone(r)),
          ),
        updateMany: (args: { where: Row; data: Row }) => {
          const hit = this.runs.filter((r) => matches(r, args.where));
          // Detached: the executor goes on changing its counters.
          for (const row of hit) Object.assign(row, clone(args.data));
          return Promise.resolve({ count: hit.length });
        },
      },
      supplierSyncIssue: {
        createMany: (args: { data: Row[] }) => {
          for (const data of args.data) {
            this.issues.push({ id: this.nextId('issue'), ...clone(data) });
          }
          return Promise.resolve({ count: args.data.length });
        },
        create: (args: { data: Row }) => {
          const row = { id: this.nextId('issue'), ...clone(args.data) };
          this.issues.push(row);
          return Promise.resolve(row);
        },
        findFirst: (args: { where: Row }) =>
          Promise.resolve(
            this.issues.find((r) => matches(r, args.where)) ?? null,
          ),
        delete: (args: { where: { id: string } }) => {
          this.issues = this.issues.filter((r) => r.id !== args.where.id);
          return Promise.resolve({});
        },
      },
      supplierModel: this.reads('models'),
      supplierVariant: this.reads('variants'),
      supplierCategoryMap: this.reads('categories'),
    };
    const service = new Proxy(surface, {
      get(target, name) {
        if (typeof name !== 'string' || name === 'then') return undefined;
        if (name in target) return target[name];
        throw new Error(`memory ledger: prisma.${name} is not expected here`);
      },
    }) as unknown as PrismaService;
    return service;
  }

  /** A LedgerWriter with the semantics of the real one, on the arrays. */
  writer(): LedgerWriter {
    const upsert = <T extends { source_hash: string }>(
      table: 'models' | 'variants' | 'categories',
      keyField: string,
      scope: LedgerScope,
      rows: T[],
      keyOf: (row: T) => string,
      columns: (row: T) => Row,
      onInsert: Row = {},
    ): DiffCounts => {
      const out = emptyDiff();
      for (const row of rows) {
        const key = keyOf(row);
        const old = this[table].find(
          (r) => r.connection_id === scope.connectionId && r[keyField] === key,
        );
        if (!old) out.new += 1;
        else if (old.source_hash !== row.source_hash) out.changed += 1;
        else out.unchanged += 1;
        const data = {
          ...clone(columns(row)),
          source_hash: row.source_hash,
          state: 'ACTIVE',
          last_seen_run_id: scope.runId,
        };
        if (old) Object.assign(old, data);
        else {
          this[table].push({
            id: this.nextId(table),
            connection_id: scope.connectionId,
            store_id: scope.storeId,
            [keyField]: key,
            ...onInsert,
            ...data,
          });
        }
      }
      return out;
    };
    const markMissing = (
      table: 'models' | 'variants' | 'categories',
      scope: LedgerScope,
    ): number => {
      let n = 0;
      for (const row of this[table]) {
        if (
          row.connection_id !== scope.connectionId ||
          row.state !== 'ACTIVE' ||
          row.last_seen_run_id === scope.runId
        ) {
          continue;
        }
        row.state = 'MISSING';
        if (table === 'models') {
          row.missing_count = ((row.missing_count as number) ?? 0) + 1;
        }
        n += 1;
      }
      return n;
    };
    const writer = {
      writeCategories: (
        _tx: unknown,
        scope: LedgerScope,
        rows: LedgerCategory[],
      ) =>
        Promise.resolve(
          upsert(
            'categories',
            'supplier_cat_id',
            scope,
            rows,
            (r) => r.supplier_cat_id,
            (r) => ({
              parent_cat_id: r.parent_cat_id,
              name_src: r.name_src,
              brand: r.brand,
              sort_order: r.sort_order,
            }),
          ),
        ),
      writeModels: (_tx: unknown, scope: LedgerScope, rows: LedgerModel[]) =>
        Promise.resolve(
          upsert(
            'models',
            'supplier_code',
            scope,
            rows,
            (r) => r.supplier_code,
            (r) => ({
              model_id: r.model_id,
              origin: r.origin,
              gender: r.gender,
              family: r.family,
              sibling_key: r.sibling_key,
              source_modified: r.source_modified,
              raw: r.raw,
              variant_count: r.variant_count,
              missing_count: 0,
            }),
            { first_seen_run_id: scope.runId },
          ),
        ),
      writeVariants: (
        _tx: unknown,
        scope: LedgerScope,
        rows: LedgerVariant[],
      ) => {
        const duplicates: string[] = [];
        const fresh = rows.filter((r) => {
          const old = this.variants.find(
            (v) =>
              v.connection_id === scope.connectionId &&
              v.supplier_sku === r.supplier_sku,
          );
          if (old?.last_seen_run_id !== scope.runId) return true;
          duplicates.push(r.supplier_sku);
          return false;
        });
        const diff = upsert(
          'variants',
          'supplier_sku',
          scope,
          fresh,
          (r) => r.supplier_sku,
          (r) => ({
            model_code: r.model_code,
            color_code: r.color_code,
            size_code: r.size_code,
            ean: r.ean,
            cost_amount: r.cost_amount,
            cost_currency: r.cost_currency,
            price_base_amount: r.price_base_amount,
            price_detail: r.price_detail ?? null,
            raw: r.raw,
          }),
        );
        return Promise.resolve({ diff, duplicates });
      },
      markMissing: (_tx: unknown, scope: LedgerScope) =>
        Promise.resolve({
          models: markMissing('models', scope),
          variants: markMissing('variants', scope),
          categories: markMissing('categories', scope),
        }),
    };
    return writer as unknown as LedgerWriter;
  }
}
