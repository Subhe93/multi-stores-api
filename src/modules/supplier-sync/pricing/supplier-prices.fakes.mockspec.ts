/*
 * In-memory doubles of the three ports the price routes use (RuleSetStore,
 * PendingPriceStore, ModelPricePreviewer), for the specs of the API side
 * (supplier-prices.service.spec.ts, supplier-prices.controller.spec.ts and
 * runs/supplier-runs.service.spec.ts). They follow the contract text of
 * pricing.types.ts and record every call, so a spec can say what the API
 * asked of a store and under which connection.
 */
import type { PrismaService } from '../../../prisma/prisma.service';
import type { WriteScope } from '../apply/apply.types';
import { SupplierConnectionService } from '../connection/supplier-connection.service';
import { ConnectorRegistry } from '../connectors/connector-registry';
import { SupplierRunsService } from '../runs/supplier-runs.service';
import { MemoryPrisma } from '../testing/memory-prisma.mockspec';
import { allStrings } from '../testing/supplier-harness.mockspec';
import {
  DEFAULT_RULE_SET,
  type PendingDecision,
  type PendingStatus,
  type RuleSetStatus,
} from './pricing.constants';
import {
  ModelPricePreviewer,
  PendingPriceStore,
  RuleSetStore,
  type ModelPreviewRequest,
  type ModelPricePlan,
  type PendingRow,
  type RuleSet,
  type RuleSetRow,
} from './pricing.types';
import { StoreCurrencyReader } from './store-currency.reader';
import { SupplierPricesService } from './supplier-prices.service';

/** A fresh, editable copy of the default rule set. */
export const defaultRules = (): RuleSet =>
  structuredClone(DEFAULT_RULE_SET) as RuleSet;

export class MemoryRuleSets extends RuleSetStore {
  rows: RuleSetRow[] = [];
  /** Every call, as "<method>:<connection>[:<version>]". */
  readonly calls: string[] = [];
  /** Set to make `unfinishedVersion` answer a version. */
  unfinished: number | null = null;
  /** Runs right after `freeze`, to play an edit that slipped in. */
  afterFreeze: (() => void) | null = null;
  private seq = 0;

  /** Writes a row straight into the table (no call is recorded). */
  seed(
    connectionId: string,
    data: Partial<RuleSetRow> & { status: RuleSetStatus },
  ): RuleSetRow {
    this.seq += 1;
    const version =
      data.version ??
      Math.max(0, ...this.of(connectionId).map((r) => r.version)) + 1;
    const row: RuleSetRow = {
      id: `ruleset-${this.seq}`,
      connection_id: connectionId,
      store_id: 'store-a',
      version,
      rules: defaultRules(),
      fingerprint: `fp-${connectionId}-${version}`,
      note: null,
      created_by: 'user-1',
      created_at: new Date(Date.UTC(2026, 11, 1, 0, 0, this.seq)),
      updated_at: new Date(Date.UTC(2026, 11, 1, 0, 0, this.seq)),
      frozen_at: null,
      applied_at: null,
      applied_run_id: null,
      ...data,
    };
    this.rows.push(row);
    return row;
  }

  private of(connectionId: string): RuleSetRow[] {
    return this.rows.filter((r) => r.connection_id === connectionId);
  }

  private byStatus(connectionId: string, status: RuleSetStatus) {
    return this.of(connectionId).find((r) => r.status === status) ?? null;
  }

  /** A read answers a copy, as a database does: a later write is not in it. */
  private static copy(row: RuleSetRow | null): RuleSetRow | null {
    return row ? { ...row } : null;
  }

  applied(connectionId: string): Promise<RuleSetRow | null> {
    this.calls.push(`applied:${connectionId}`);
    return Promise.resolve(
      MemoryRuleSets.copy(this.byStatus(connectionId, 'APPLIED')),
    );
  }

  draft(connectionId: string): Promise<RuleSetRow | null> {
    this.calls.push(`draft:${connectionId}`);
    return Promise.resolve(
      MemoryRuleSets.copy(this.byStatus(connectionId, 'DRAFT')),
    );
  }

  byVersion(connectionId: string, version: number): Promise<RuleSetRow | null> {
    this.calls.push(`byVersion:${connectionId}:${version}`);
    return Promise.resolve(
      MemoryRuleSets.copy(
        this.of(connectionId).find((r) => r.version === version) ?? null,
      ),
    );
  }

  history(connectionId: string, limit: number): Promise<RuleSetRow[]> {
    this.calls.push(`history:${connectionId}:${limit}`);
    return Promise.resolve(
      this.of(connectionId)
        .sort((a, b) => b.version - a.version)
        .slice(0, limit)
        .map((r) => ({ ...r })),
    );
  }

  saveDraft(input: {
    connection_id: string;
    store_id: string;
    rule_set: RuleSet;
    fingerprint: string;
    note: string | null;
    user_id: string | null;
  }): Promise<RuleSetRow> {
    this.calls.push(`saveDraft:${input.connection_id}`);
    const draft = this.byStatus(input.connection_id, 'DRAFT');
    if (draft && draft.frozen_at === null) {
      draft.rules = input.rule_set;
      draft.fingerprint = input.fingerprint;
      draft.note = input.note;
      draft.created_by = input.user_id;
      return Promise.resolve({ ...draft });
    }
    if (draft) draft.status = 'DISCARDED';
    return Promise.resolve({
      ...this.seed(input.connection_id, {
        status: 'DRAFT',
        store_id: input.store_id,
        rules: input.rule_set,
        fingerprint: input.fingerprint,
        note: input.note,
        created_by: input.user_id,
      }),
    });
  }

  discardDraft(connectionId: string): Promise<boolean> {
    this.calls.push(`discardDraft:${connectionId}`);
    const draft = this.byStatus(connectionId, 'DRAFT');
    if (!draft) return Promise.resolve(false);
    draft.status = 'DISCARDED';
    return Promise.resolve(true);
  }

  freeze(connectionId: string, version: number): Promise<void> {
    this.calls.push(`freeze:${connectionId}:${version}`);
    const row = this.of(connectionId).find((r) => r.version === version);
    if (row && row.frozen_at === null) row.frozen_at = new Date();
    this.afterFreeze?.();
    return Promise.resolve();
  }

  markApplied(scope: WriteScope, version: number): Promise<void> {
    this.calls.push(`markApplied:${version}`);
    void scope;
    return Promise.reject(new Error('the API never marks a set applied'));
  }

  unfinishedVersion(connectionId: string): Promise<number | null> {
    this.calls.push(`unfinishedVersion:${connectionId}`);
    return Promise.resolve(this.unfinished);
  }
}

export type MemoryPendingRow = PendingRow & { connection_id: string };

export class MemoryPending extends PendingPriceStore {
  rows: MemoryPendingRow[] = [];
  readonly decisions: {
    connection_id: string;
    skus: string[] | 'all';
    decision: PendingDecision;
    user_id: string | null;
  }[] = [];
  readonly lists: {
    connection_id: string;
    status: PendingStatus | null;
    page: number;
    limit: number;
  }[] = [];
  private seq = 0;

  seed(
    connectionId: string,
    sku: string,
    data: Partial<MemoryPendingRow> = {},
  ): MemoryPendingRow {
    this.seq += 1;
    const row: MemoryPendingRow = {
      id: `pending-${this.seq}`,
      connection_id: connectionId,
      supplier_sku: sku,
      model_code: 'CA6554',
      currency: 'SEK',
      old_amount: '76.00',
      new_amount: '98.00',
      change_pct: '28.95',
      status: 'PENDING',
      run_id: 'run-9',
      decided_by: null,
      decided_at: null,
      created_at: new Date(Date.UTC(2026, 11, 2, 0, 0, this.seq)),
      updated_at: new Date(Date.UTC(2026, 11, 2, 0, 0, this.seq)),
      ...data,
    };
    this.rows.push(row);
    return row;
  }

  list(input: {
    connection_id: string;
    status: PendingStatus | null;
    page: number;
    limit: number;
  }): Promise<{ rows: PendingRow[]; total: number }> {
    this.lists.push(input);
    const hits = this.rows
      .filter(
        (r) =>
          r.connection_id === input.connection_id &&
          (input.status === null || r.status === input.status),
      )
      .sort(
        (a, b) =>
          b.updated_at.getTime() - a.updated_at.getTime() ||
          (a.supplier_sku < b.supplier_sku ? -1 : 1),
      );
    const from = (input.page - 1) * input.limit;
    return Promise.resolve({
      // The store answers rows WITHOUT the connection id, as the port says.
      rows: hits
        .slice(from, from + input.limit)
        .map(({ connection_id: _c, ...row }) => row),
      total: hits.length,
    });
  }

  counts(
    connectionId: string,
  ): Promise<Partial<Record<PendingStatus, number>>> {
    const out: Partial<Record<PendingStatus, number>> = {};
    for (const r of this.rows) {
      if (r.connection_id !== connectionId) continue;
      out[r.status] = (out[r.status] ?? 0) + 1;
    }
    return Promise.resolve(out);
  }

  decide(input: {
    connection_id: string;
    skus: string[] | 'all';
    decision: PendingDecision;
    user_id: string | null;
  }): Promise<number> {
    this.decisions.push(input);
    let changed = 0;
    for (const r of this.rows) {
      if (r.connection_id !== input.connection_id) continue;
      if (r.status !== 'PENDING') continue;
      if (input.skus !== 'all' && !input.skus.includes(r.supplier_sku)) {
        continue;
      }
      r.status = input.decision === 'approve' ? 'APPROVED' : 'REJECTED';
      r.decided_by = input.user_id;
      r.decided_at = new Date();
      changed += 1;
    }
    return Promise.resolve(changed);
  }
}

export class FakePreviewer extends ModelPricePreviewer {
  readonly requests: ModelPreviewRequest[] = [];
  /** The plan answered; null = no such model in the ledger. */
  plan: ModelPricePlan | null = null;

  previewModel(request: ModelPreviewRequest): Promise<ModelPricePlan | null> {
    this.requests.push(request);
    return Promise.resolve(this.plan);
  }
}

/** What the price routes read besides the supplier tables. */
export interface PriceShop {
  /** Platform default currency; null = no platform row. */
  platform_currency: string | null;
  /** Shop products: id -> creator and stored base price. */
  products: Map<string, { creator_id: string; base_price: string }>;
  /** Shop variants: id -> product and active flag. */
  variants: Map<string, { product_id: string; is_active: boolean }>;
  /** Every read of a table that is not a supplier table. */
  reads: { call: string; args: unknown }[];
}

export const emptyPriceShop = (): PriceShop => ({
  platform_currency: 'EUR',
  products: new Map(),
  variants: new Map(),
  reads: [],
});

type Row = Record<string, unknown>;
interface CountArgs {
  where?: Row;
}

/**
 * A PrismaService for the price routes over a MemoryPrisma-like base: adds
 * the platform row, the two READS of shop price columns, and the one filter
 * MemoryPrisma does not know (`product_id: { not: null }` of the model
 * count). Any write to a shop table, and any other table, still throws.
 */
export function pricePrisma(
  base: PrismaService,
  shop: PriceShop,
): PrismaService {
  const read = (call: string, args: unknown) => shop.reads.push({ call, args });
  const inner = base as unknown as Record<string, Record<string, unknown>>;
  const models = inner.supplierModel;
  const extra: Record<string, unknown> = {
    platformConfig: {
      findFirst: (args: unknown) => {
        read('platformConfig.findFirst', args);
        return Promise.resolve(
          shop.platform_currency === null
            ? null
            : { default_currency: shop.platform_currency },
        );
      },
    },
    product: {
      findFirst: (args: { where: Row; select: Row }) => {
        read('product.findFirst', args);
        const row = shop.products.get(args.where.id as string);
        return Promise.resolve(
          row && row.creator_id === args.where.creator_id
            ? { id: args.where.id, base_price: row.base_price }
            : null,
        );
      },
    },
    productVariant: {
      findMany: (args: { where: Row; select: Row }) => {
        read('productVariant.findMany', args);
        return Promise.resolve(
          [...shop.variants]
            .filter(([, v]) => v.product_id === args.where.product_id)
            .map(([id, v]) => ({ id, is_active: v.is_active })),
        );
      },
    },
    supplierModel: new Proxy(models, {
      get(target, prop: string | symbol) {
        if (prop !== 'count') return target[prop as string];
        return (args: CountArgs = {}) => {
          const { product_id: linked, ...rest } = args.where ?? {};
          const wantsLinked =
            typeof linked === 'object' &&
            linked !== null &&
            'not' in linked &&
            (linked as { not: unknown }).not === null;
          if (!wantsLinked) {
            return (target.count as (a: CountArgs) => Promise<number>)(args);
          }
          return (target.findMany as (a: CountArgs) => Promise<Row[]>)({
            where: rest,
          }).then((rows) => rows.filter((r) => r.product_id != null).length);
        };
      },
    }),
  };
  return new Proxy(inner, {
    get(target, prop: string | symbol) {
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      if (prop in extra) return extra[prop];
      return target[prop];
    },
  }) as unknown as PrismaService;
}

// -- A wired price service over the doubles ------------------------------------

export const PRICE_STORE = 'store-a';
export const PRICE_OTHER_STORE = 'store-b';
export const PRICE_CREATOR = 'creator-a';

/** A whole successful production read, as the runner leaves its stats. */
export const WHOLE_PRODUCTION_READ = {
  calls: { total: 90 },
  listed: 30,
  missing_sweep: 'done',
  read: { environment: 'production', brand: 'roly_stamina' },
};

export interface PriceHarness {
  db: MemoryPrisma;
  shop: PriceShop;
  ruleSets: MemoryRuleSets;
  pending: MemoryPending;
  previewer: FakePreviewer;
  runs: SupplierRunsService;
  service: SupplierPricesService;
  /** Adds the connection of a store; answers its id. */
  connect(storeId: string, config?: object): Promise<string>;
  /** Adds a finished run row of a connection; answers its id. */
  addRun(connectionId: string, data?: Row): Promise<string>;
}

/**
 * The price service with the real connection and run services over the
 * in-memory tables, and the three ports as doubles. Two independent stores
 * exist; each sells in SEK.
 */
export function priceHarness(): PriceHarness {
  const db = new MemoryPrisma();
  for (const [id, creator] of [
    [PRICE_STORE, PRICE_CREATOR],
    [PRICE_OTHER_STORE, 'creator-b'],
  ]) {
    db.stores.set(id, {
      store_type: 'INDEPENDENT',
      currency: 'SEK',
      creator_id: creator,
    } as never);
  }
  const shop = emptyPriceShop();
  const prisma = pricePrisma(db.asService(), shop);
  const registry = new ConnectorRegistry();
  const connections = new SupplierConnectionService(
    prisma,
    null as never,
    null as never,
    null as never,
    registry,
  );
  const ruleSets = new MemoryRuleSets();
  const pending = new MemoryPending();
  const previewer = new FakePreviewer();
  const storeCurrency = new StoreCurrencyReader(prisma);
  const runs = new SupplierRunsService(
    prisma,
    connections,
    registry,
    ruleSets,
    storeCurrency,
  );
  const service = new SupplierPricesService(
    prisma,
    connections,
    registry,
    runs,
    storeCurrency,
    ruleSets,
    pending,
    previewer,
  );
  return {
    db,
    shop,
    ruleSets,
    pending,
    previewer,
    runs,
    service,
    connect: async (storeId, config = { environment: 'production' }) =>
      (
        await db.supplierConnection.create({
          data: {
            store_id: storeId,
            connector_key: 'roly',
            status: 'ACTIVE',
            config,
            credentials_enc: 'v1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
            credentials_set_at: new Date(),
          },
        })
      ).id as string,
    addRun: async (connectionId, data = {}) =>
      (
        await db.supplierSyncRun.create({
          data: {
            connection_id: connectionId,
            store_id: PRICE_STORE,
            kind: 'IMPORT',
            mode: 'DRY_RUN',
            status: 'SUCCEEDED',
            finished_at: new Date(),
            stats: WHOLE_PRODUCTION_READ,
            ...data,
          },
        })
      ).id as string,
  };
}

/** Status and body of a coded refusal. */
export async function priceFailure(p: Promise<unknown>): Promise<{
  status: number;
  body: Record<string, unknown> & { code: string; message: string };
}> {
  try {
    await p;
  } catch (e) {
    const err = e as {
      getStatus(): number;
      getResponse(): Record<string, unknown> & {
        code: string;
        message: string;
      };
    };
    return { status: err.getStatus(), body: err.getResponse() };
  }
  throw new Error('expected a rejection');
}

// -- What may leave the API ----------------------------------------------------

// Supplier amounts a plan carries next to the sale prices. None of them may
// appear in an answer: each is a value no sale price of the fixtures has.
export const PRIVATE_AMOUNTS = {
  base: '3.1337',
  sale_base: '2.9917',
  cost: '2.7183',
  pending_base: '4.6692',
};

/** The plan of a two-variant model, as the previewer answers it. */
export const planOf = (extra: Partial<ModelPricePlan> = {}): ModelPricePlan =>
  ({
    supplier_code: 'CA6554',
    product_id: 'prod-1',
    action: 'PRICE',
    priced: true,
    base_price: '70.00',
    base_price_changed: true,
    variants: [
      {
        supplier_sku: 'CA6554-01-M',
        variant_id: 'var-1',
        state: 'PRICED',
        change: 'up',
        target: '70.00',
        old_amount: '66.00',
        change_pct: '6.06',
        price_adjustment: '0.00',
        set_active: null,
        hide: false,
        alt: { EUR: '7.85' },
        below_cost: true,
        held: null,
        ledger: {
          supplier_sku: 'CA6554-01-M',
          sale_amount: '70.00',
          sale_base: PRIVATE_AMOUNTS.sale_base,
          sale_rule_version: 1,
          sale_state: 'PRICED',
          sale_alt: { EUR: '7.85' },
          sync_deactivated: null,
        },
      },
      {
        supplier_sku: 'CA6554-01-4XL',
        variant_id: 'var-2',
        state: 'UNPRICED',
        change: 'hidden',
        target: null,
        old_amount: '66.00',
        change_pct: null,
        price_adjustment: '-4.00',
        set_active: false,
        hide: true,
        alt: {},
        below_cost: false,
        held: null,
        ledger: null,
      },
      {
        supplier_sku: 'CA6554-01-5XL',
        variant_id: null,
        state: 'HELD',
        change: 'unlinked',
        target: null,
        old_amount: null,
        change_pct: null,
        price_adjustment: null,
        set_active: null,
        hide: false,
        alt: {},
        below_cost: false,
        held: { old_amount: '66.00', new_amount: '99.00', change_pct: '50.00' },
        ledger: null,
      },
    ],
    zero_guard: false,
    writes: true,
    public_change: true,
    index_change: true,
    next_state: {
      v: 1,
      rule_version: 1,
      base_price: '70.00',
      manual: null,
      zero_guard: null,
    },
    counts: {},
    issues: [{ code: 'PRICE_MISSING', ref: 'CA6554-01-4XL', word: 'zero' }],
    // What a careless spread of a ledger row would drag along.
    base: PRIVATE_AMOUNTS.base,
    cost: PRIVATE_AMOUNTS.cost,
    ...extra,
  }) as unknown as ModelPricePlan;

/** Every key of an answer, at any depth. */
function keysOf(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const v of value) keysOf(v, out);
  else if (value && typeof value === 'object' && !(value instanceof Date)) {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      keysOf(v, out);
    }
  }
  return out;
}

/**
 * No key of an answer may name a supplier amount. `base` and `cost` may
 * appear only in the keys that are a sale price or the owner's own setting.
 */
export function expectNoPrivateKeys(answer: unknown): void {
  const allowed = new Set([
    'base_price_before',
    'base_price_after',
    'base_currency',
    // A yes / no of the policy, not an amount.
    'allow_below_cost',
  ]);
  for (const key of keysOf(answer)) {
    expect([
      key,
      /base|cost|detail|margin/i.test(key) && !allowed.has(key),
    ]).toEqual([key, false]);
  }
  const text = allStrings(answer).join('\n');
  for (const secret of Object.values(PRIVATE_AMOUNTS)) {
    expect(text.includes(secret)).toBe(false);
  }
}
