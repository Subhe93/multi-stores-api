/*
 * A small in-memory double of the Prisma delegates the supplier_sync API
 * services use. It knows ONLY the store row and the supplier tables: touching
 * any other model throws, which is what the service specs rely on to prove
 * that no product, order or storefront table is reached.
 */
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

function isPlain(v: unknown): v is Record<string, unknown> {
  return (
    v !== null &&
    typeof v === 'object' &&
    !(v instanceof Date) &&
    !Array.isArray(v)
  );
}

function cmp(a: unknown, b: unknown): number {
  const x = a instanceof Date ? a.getTime() : (a as number | string);
  const y = b instanceof Date ? b.getTime() : (b as number | string);
  return x < y ? -1 : x > y ? 1 : 0;
}

function matches(row: Row, where: Where | undefined): boolean {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (key === 'OR') {
      if (!(cond as Where[]).some((w) => matches(row, w))) return false;
      continue;
    }
    if (key === 'store_id_connector_key') {
      if (!matches(row, cond as Where)) return false;
      continue;
    }
    const value = row[key] ?? null;
    if (isPlain(cond)) {
      if ('in' in cond && !(cond.in as unknown[]).includes(value)) return false;
      if ('notIn' in cond && (cond.notIn as unknown[]).includes(value)) {
        return false;
      }
      if ('lt' in cond && !(value !== null && cmp(value, cond.lt) < 0)) {
        return false;
      }
      if ('gt' in cond && !(value !== null && cmp(value, cond.gt) > 0)) {
        return false;
      }
    } else if (cond instanceof Date) {
      if (!(value instanceof Date) || value.getTime() !== cond.getTime()) {
        return false;
      }
    } else if (value !== (cond ?? null)) {
      return false;
    }
  }
  return true;
}

function project(row: Row, select?: Record<string, boolean>): Row {
  if (!select) {
    // Like the real client with PRISMA_GLOBAL_OMIT: the secret is left out.
    const { credentials_enc: _omitted, ...rest } = row;
    return { ...rest };
  }
  const out: Row = {};
  for (const [k, on] of Object.entries(select)) if (on) out[k] = row[k] ?? null;
  return out;
}

function clean(data: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(data)) {
    out[k] = v === Prisma.DbNull || v === Prisma.JsonNull ? null : v;
  }
  return out;
}

interface Args {
  where?: Where;
  select?: Record<string, boolean>;
  data?: Row;
  orderBy?: Record<string, 'asc' | 'desc'> | Record<string, 'asc' | 'desc'>[];
  skip?: number;
  take?: number;
}

class Table {
  rows: Row[] = [];
  private seq = 0;
  /** Every write, in order (for "what was written" assertions). */
  readonly writes: { op: string; data: Row }[] = [];

  constructor(
    private readonly name: string,
    private readonly defaults: () => Row,
    private readonly unique: (row: Row, others: Row[]) => boolean = () => true,
  ) {}

  private sorted(args: Args): Row[] {
    const rows = this.rows.filter((r) => matches(r, args.where));
    const order = Array.isArray(args.orderBy)
      ? args.orderBy
      : args.orderBy
        ? [args.orderBy]
        : [];
    rows.sort((a, b) => {
      for (const o of order) {
        const [k, dir] = Object.entries(o)[0];
        const c = cmp(a[k], b[k]);
        if (c !== 0) return dir === 'desc' ? -c : c;
      }
      return 0;
    });
    return rows;
  }

  findFirst = (args: Args = {}) => {
    const row = this.sorted(args)[0];
    return Promise.resolve(row ? project(row, args.select) : null);
  };

  findUnique = (args: Args) => this.findFirst(args);

  findMany = (args: Args = {}) => {
    const rows = this.sorted(args);
    const from = args.skip ?? 0;
    return Promise.resolve(
      rows
        .slice(from, args.take === undefined ? undefined : from + args.take)
        .map((r) => project(r, args.select)),
    );
  };

  count = (args: Args = {}) =>
    Promise.resolve(this.rows.filter((r) => matches(r, args.where)).length);

  create = (args: Args) => {
    this.seq += 1;
    const row: Row = {
      id: `${this.name}-${this.seq}`,
      // Distinct, increasing timestamps keep "latest" deterministic.
      created_at: new Date(Date.now() + this.seq),
      ...this.defaults(),
      ...clean(args.data ?? {}),
    };
    if (!this.unique(row, this.rows)) {
      return Promise.reject(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: 'test',
        }),
      );
    }
    this.rows.push(row);
    this.writes.push({ op: 'create', data: args.data ?? {} });
    return Promise.resolve(project(row, args.select));
  };

  update = (args: Args) => {
    const row = this.rows.find((r) => matches(r, args.where));
    if (!row) return Promise.reject(new Error(`${this.name}: row not found`));
    Object.assign(row, clean(args.data ?? {}));
    this.writes.push({ op: 'update', data: args.data ?? {} });
    return Promise.resolve(project(row, args.select));
  };

  updateMany = (args: Args) => {
    const rows = this.rows.filter((r) => matches(r, args.where));
    for (const row of rows) Object.assign(row, clean(args.data ?? {}));
    if (rows.length)
      this.writes.push({ op: 'updateMany', data: args.data ?? {} });
    return Promise.resolve({ count: rows.length });
  };

  aggregate = (args: Args & { _max?: Record<string, boolean> }) => {
    const rows = this.rows.filter((r) => matches(r, args.where));
    const max: Row = {};
    for (const k of Object.keys(args._max ?? {})) {
      const values = rows.map((r) => r[k]).filter((v) => v != null);
      max[k] = values.length ? values.sort(cmp)[values.length - 1] : null;
    }
    return Promise.resolve({ _max: max });
  };
}

const ACTIVE = ['QUEUED', 'RUNNING'];

export class MemoryPrisma {
  readonly stores = new Map<string, { store_type: string }>();

  readonly supplierConnection = new Table(
    'conn',
    () => ({
      status: 'UNVERIFIED',
      credentials_enc: null,
      credentials_hint: null,
      credentials_set_at: null,
      last_verified_at: null,
      last_check_at: null,
      last_error_code: null,
      verify_info: null,
      lock_until: null,
      config: {},
    }),
    (row, others) =>
      !others.some(
        (o) =>
          o.store_id === row.store_id && o.connector_key === row.connector_key,
      ),
  );

  readonly supplierSyncRun = new Table(
    'run',
    () => ({
      options: {},
      progress: null,
      stats: null,
      report: null,
      report_bytes: null,
      issue_count: 0,
      error: null,
      attempt: 0,
      heartbeat_at: null,
      started_at: null,
      finished_at: null,
      cancel_requested_at: null,
    }),
    // The partial unique index: one active run per connection.
    (row, others) =>
      !ACTIVE.includes(row.status as string) ||
      !others.some(
        (o) =>
          o.connection_id === row.connection_id &&
          ACTIVE.includes(o.status as string),
      ),
  );

  readonly supplierSyncIssue = new Table('issue', () => ({
    supplier_ref: null,
  }));

  // The ledger, for the one thing the API process does to it: marking its
  // rows MISSING when the environment of the connection changes.
  readonly supplierModel = new Table('model', () => ({
    state: 'ACTIVE',
    missing_count: 0,
  }));
  readonly supplierVariant = new Table('variant', () => ({ state: 'ACTIVE' }));
  readonly supplierCategoryMap = new Table('category', () => ({
    state: 'ACTIVE',
  }));

  /** Reads of the store row: `store_type` only. */
  readonly storeSelects: unknown[] = [];

  readonly store = {
    findUnique: (args: { where: { id: string }; select?: unknown }) => {
      this.storeSelects.push(args.select);
      return Promise.resolve(this.stores.get(args.where.id) ?? null);
    },
  };

  /** The service under test sees a PrismaService; anything else throws. */
  asService(): PrismaService {
    const known = new Set([
      'store',
      'supplierConnection',
      'supplierSyncRun',
      'supplierSyncIssue',
      'supplierModel',
      'supplierVariant',
      'supplierCategoryMap',
    ]);
    return new Proxy(this, {
      get(target, prop: string | symbol) {
        if (typeof prop === 'symbol' || prop === 'then') return undefined;
        if (!known.has(prop)) {
          throw new Error(`MemoryPrisma: unexpected access to prisma.${prop}`);
        }
        return (target as unknown as Record<string, unknown>)[prop];
      },
    }) as unknown as PrismaService;
  }
}
