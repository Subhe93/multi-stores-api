/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return -- in-memory Prisma fake rows are untyped in tests */
/**
 * In-memory Prisma double of the A/B experiment specs (M181). It implements
 * only the calls the ab-testing services make, with the semantics the code
 * relies on: guarded `updateMany` counts, `createMany({ skipDuplicates })`,
 * the composite keys, the partial unique indexes on `active` rows (P2002),
 * and transactions that roll back on a throw.
 *
 * Reads ignore `select` and return full rows with their relations: the
 * services pick the fields they answer with explicitly.
 */
import { Prisma } from '@prisma/client';

type Row = Record<string, any>;
type Where = Record<string, any>;

export const IDS = {
  storeA: '11111111-1111-4111-8111-111111111111',
  storeB: '22222222-2222-4222-8222-222222222222',
  creatorA: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  creatorB: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  ownerA: 'a0a0a0a0-a0a0-4a0a-8a0a-a0a0a0a0a0a0',
  ownerB: 'b0b0b0b0-b0b0-4b0b-8b0b-b0b0b0b0b0b0',
  admin: 'ad000000-0000-4000-8000-0000000000ad',
  mug: 'c0000000-0000-4000-8000-000000000001',
  poster: 'c0000000-0000-4000-8000-000000000002',
  draftProduct: 'c0000000-0000-4000-8000-000000000003',
  otherStoreProduct: 'c0000000-0000-4000-8000-000000000004',
  customTee: 'd0000000-0000-4000-8000-000000000001',
  customTeeBase: 'c0000000-0000-4000-8000-000000000009',
} as const;

export interface FakeDb {
  store: Row[];
  storeApp: Row[];
  storeLanguageConfig: Row[];
  creator: Row[];
  product: Row[];
  customProduct: Row[];
  page: Row[];
  platformConfig: Row[];
  order: Row[];
  kustomCheckoutSession: Row[];
  abExperiment: Row[];
  abExperimentProduct: Row[];
  abExperimentDaily: Row[];
  abVisitorEvent: Row[];
  abOrderAttribution: Row[];
}

let seq = 0;
const nextId = () => {
  seq += 1;
  return `e0000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
};

/** Two stores; store A has the app available and enabled. */
export function seedWorld(): FakeDb {
  const product = (
    id: string,
    creator: string,
    slug: string,
    status = 'PUBLISHED',
  ) => ({
    id,
    creator_id: creator,
    status,
    updated_at: new Date('2026-11-01T00:00:00Z'),
    translations: [
      { locale: 'en', title: `Title ${slug}`, slug },
      { locale: 'sv', title: `Titel ${slug}`, slug: `${slug}-sv` },
    ],
    images: [{ url: `/uploads/${slug}.jpg`, is_featured: true, sort_order: 0 }],
  });
  return {
    store: [
      {
        id: IDS.storeA,
        slug: 'alpha',
        custom_domain: 'Alpha.Example.com',
        name: 'Alpha Store',
        creator_id: IDS.creatorA,
        store_type: 'INDEPENDENT',
        currency: 'SEK',
        is_active: true,
      },
      {
        id: IDS.storeB,
        slug: 'beta',
        name: 'Beta Store',
        creator_id: IDS.creatorB,
        store_type: 'MARKETPLACE',
        currency: null,
        is_active: true,
      },
    ],
    storeApp: [
      {
        store_id: IDS.storeA,
        app_key: 'ab_testing',
        available: true,
        enabled: true,
        settings: {},
      },
    ],
    storeLanguageConfig: [{ store_id: IDS.storeA, primary_locale: 'sv' }],
    creator: [
      { id: IDS.creatorA, user_id: IDS.ownerA },
      { id: IDS.creatorB, user_id: IDS.ownerB },
    ],
    product: [
      product(IDS.mug, IDS.creatorA, 'mug'),
      product(IDS.poster, IDS.creatorA, 'poster'),
      product(IDS.draftProduct, IDS.creatorA, 'draft', 'DRAFT'),
      product(IDS.otherStoreProduct, IDS.creatorB, 'other'),
      product(IDS.customTeeBase, 'provider', 'tee-base'),
    ],
    customProduct: [
      {
        id: IDS.customTee,
        creator_id: IDS.creatorB,
        product_id: IDS.customTeeBase,
        status: 'PUBLISHED',
        updated_at: new Date('2026-11-01T00:00:00Z'),
        translations: [
          { locale: 'en', title: 'Custom tee', slug: 'custom-tee' },
        ],
        mockup_images: [{ url: '/uploads/tee.jpg', sort_order: 0 }],
      },
    ],
    page: [],
    platformConfig: [{ default_currency: 'EUR' }],
    order: [],
    kustomCheckoutSession: [],
    abExperiment: [],
    abExperimentProduct: [],
    abExperimentDaily: [],
    abVisitorEvent: [],
    abOrderAttribution: [],
  };
}

export function p2002(target: string): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError(
    `Unique constraint failed on the fields: (${target})`,
    { code: 'P2002', clientVersion: 'test', meta: { target } },
  );
}

const sameDate = (a: unknown, b: unknown) =>
  a instanceof Date && b instanceof Date
    ? a.getTime() === b.getTime()
    : a === b;

function fieldMatches(value: unknown, cond: unknown): boolean {
  if (cond === null) return value === null || value === undefined;
  if (cond instanceof Date) return sameDate(value, cond);
  if (typeof cond !== 'object') return value === cond;
  const c = cond as Record<string, unknown>;
  if ('in' in c) return (c.in as unknown[]).includes(value);
  if ('not' in c) {
    return c.not === null
      ? value !== null && value !== undefined
      : !fieldMatches(value, c.not);
  }
  if ('lt' in c) {
    return value instanceof Date && value.getTime() < (c.lt as Date).getTime();
  }
  if ('contains' in c) {
    const hay = typeof value === 'string' ? value : '';
    const needle = String(c.contains);
    return c.mode === 'insensitive'
      ? hay.toLowerCase().includes(needle.toLowerCase())
      : hay.includes(needle);
  }
  if ('equals' in c) return value === c.equals;
  throw new Error(`fake db: unsupported condition ${JSON.stringify(cond)}`);
}

export class FakePrisma {
  /** Set to make the next call of `<model>.<method>` reject once. */
  failNext: string | null = null;
  /** The error that `failNext` throws (default: a plain Error). */
  failNextError: Error | null = null;

  constructor(public db: FakeDb) {}

  private maybeFail(name: string): void {
    if (this.failNext === name) {
      this.failNext = null;
      const err = this.failNextError ?? new Error(`fake db: ${name} failed`);
      this.failNextError = null;
      throw err;
    }
  }

  // -- Relation views --------------------------------------------------------

  private experimentView = (row: Row): Row => {
    const products = this.db.abExperimentProduct
      .filter((p) => p.experiment_id === row.id)
      .sort((a, b) => String(a.id).localeCompare(String(b.id)))
      .map(this.experimentProductLeaf);
    const store = this.db.store.find((s) => s.id === row.store_id);
    return {
      ...row,
      products,
      _count: { products: products.length },
      store: store
        ? {
            ...store,
            language_config:
              this.db.storeLanguageConfig.find(
                (c) => c.store_id === store.id,
              ) ?? null,
          }
        : null,
    };
  };

  private experimentProductLeaf = (row: Row): Row => ({
    ...row,
    product: row.product_id
      ? (this.db.product.find((p) => p.id === row.product_id) ?? null)
      : null,
    custom_product: row.custom_product_id
      ? this.customProductView(
          this.db.customProduct.find((p) => p.id === row.custom_product_id),
        )
      : null,
  });

  private customProductView = (row: Row | undefined): Row | null =>
    row
      ? {
          ...row,
          product: this.db.product.find((p) => p.id === row.product_id) ?? {
            translations: [],
            images: [],
          },
        }
      : null;

  private match(model: keyof FakeDb, row: Row, where: Where = {}): boolean {
    for (const [key, cond] of Object.entries(where)) {
      if (cond === undefined) continue;
      if (key === 'OR') {
        if (!(cond as Where[]).some((w) => this.match(model, row, w))) {
          return false;
        }
        continue;
      }
      if (key === 'experiment' && model !== 'abExperiment') {
        const exp = this.db.abExperiment.find(
          (e) => e.id === row.experiment_id,
        );
        if (!exp || !this.match('abExperiment', exp, cond as Where))
          return false;
        continue;
      }
      if (key === 'translations') {
        const some = (cond as { some: Where }).some;
        const rows = (row.translations ?? []) as Row[];
        if (
          !rows.some((t) =>
            Object.entries(some).every(([k, c]) => fieldMatches(t[k], c)),
          )
        ) {
          return false;
        }
        continue;
      }
      if (key === 'visitors' && model === 'abExperiment') {
        if (!this.db.abVisitorEvent.some((v) => v.experiment_id === row.id)) {
          return false;
        }
        continue;
      }
      if (key === 'store_id_app_key') {
        const k = cond as Row;
        if (row.store_id !== k.store_id || row.app_key !== k.app_key)
          return false;
        continue;
      }
      if (key === 'experiment_id_variant_day') {
        const k = cond as Row;
        if (
          row.experiment_id !== k.experiment_id ||
          row.variant !== k.variant ||
          !sameDate(row.day, k.day)
        ) {
          return false;
        }
        continue;
      }
      if (!fieldMatches(row[key], cond)) return false;
    }
    return true;
  }

  private sorted(rows: Row[], orderBy: unknown): Row[] {
    const list = Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : [];
    const out = [...rows];
    out.sort((a, b) => {
      for (const o of list as Record<string, 'asc' | 'desc'>[]) {
        const [key, dir] = Object.entries(o)[0];
        const av = a[key] instanceof Date ? a[key].getTime() : a[key];
        const bv = b[key] instanceof Date ? b[key].getTime() : b[key];
        if (av === bv) continue;
        const cmp = av < bv ? -1 : 1;
        return dir === 'desc' ? -cmp : cmp;
      }
      return 0;
    });
    return out;
  }

  private table(
    model: keyof FakeDb,
    view: (row: Row) => Row | null = (row) => ({ ...row }),
  ) {
    const rows = () => this.db[model];
    const find = (
      args: {
        where?: Where;
        orderBy?: unknown;
        skip?: number;
        take?: number;
      } = {},
    ) => {
      const matched = this.sorted(
        rows().filter((r) => this.match(model, r, args.where)),
        args.orderBy,
      );
      const from = args.skip ?? 0;
      return matched.slice(from, args.take ? from + args.take : undefined);
    };
    return {
      findUnique: (args: { where: Where }) => {
        this.maybeFail(`${model}.findUnique`);
        const row = find({ where: args.where })[0];
        return Promise.resolve(row ? view(row) : null);
      },
      findFirst: (args: { where?: Where; orderBy?: unknown } = {}) => {
        this.maybeFail(`${model}.findFirst`);
        const row = find(args)[0];
        return Promise.resolve(row ? view(row) : null);
      },
      findMany: (
        args: {
          where?: Where;
          orderBy?: unknown;
          skip?: number;
          take?: number;
        } = {},
      ) => {
        this.maybeFail(`${model}.findMany`);
        return Promise.resolve(find(args).map((r) => view(r) as Row));
      },
      count: (args: { where?: Where } = {}) =>
        Promise.resolve(find({ where: args.where }).length),
      updateMany: (args: { where?: Where; data: Row }) => {
        this.maybeFail(`${model}.updateMany`);
        const hit = find({ where: args.where });
        for (const row of hit) Object.assign(row, args.data);
        if (model === 'abExperiment') {
          for (const row of hit) row.updated_at = new Date();
        }
        if (model === 'abExperimentProduct') this.checkSlots();
        return Promise.resolve({ count: hit.length });
      },
      deleteMany: (args: { where?: Where } = {}) => {
        this.maybeFail(`${model}.deleteMany`);
        const hit = new Set(find({ where: args.where }));
        this.db[model] = rows().filter((r) => !hit.has(r));
        if (model === 'abExperiment') {
          const ids = new Set([...hit].map((r) => r.id));
          for (const child of [
            'abExperimentProduct',
            'abExperimentDaily',
            'abVisitorEvent',
            'abOrderAttribution',
          ] as const) {
            this.db[child] = this.db[child].filter(
              (r) => !ids.has(r.experiment_id),
            );
          }
        }
        return Promise.resolve({ count: hit.size });
      },
    };
  }

  /** The partial unique indexes: one active row per product. */
  private checkSlots(): void {
    for (const column of ['product_id', 'custom_product_id'] as const) {
      const seen = new Set<string>();
      for (const row of this.db.abExperimentProduct) {
        if (!row.active || !row[column]) continue;
        if (seen.has(row[column])) throw p2002(column);
        seen.add(row[column]);
      }
    }
  }

  // -- Models ----------------------------------------------------------------

  store = this.table('store', (row) => ({
    ...row,
    language_config:
      this.db.storeLanguageConfig.find((c) => c.store_id === row.id) ?? null,
  }));
  storeApp = this.table('storeApp');
  storeLanguageConfig = this.table('storeLanguageConfig');
  product = this.table('product');
  customProduct = this.table('customProduct', (row) =>
    this.customProductView(row),
  );
  page = this.table('page');
  platformConfig = this.table('platformConfig');
  order = this.table('order');
  kustomCheckoutSession = this.table('kustomCheckoutSession');

  creator = {
    findUnique: (args: { where: { user_id: string } }) => {
      const row = this.db.creator.find((c) => c.user_id === args.where.user_id);
      return Promise.resolve(row ? { ...row } : null);
    },
  };

  abExperiment = {
    ...this.table('abExperiment', this.experimentView),
    create: (args: { data: Row }) => {
      const { products, ...data } = args.data;
      const now = new Date();
      const row: Row = {
        id: nextId(),
        notes: null,
        status: 'DRAFT',
        split_b: 50,
        goal: 'add_to_cart',
        css: '',
        js: '',
        targets: [],
        started_at: null,
        paused_at: null,
        ended_at: null,
        code_changed_at: null,
        created_by: null,
        updated_by: null,
        ended_by: null,
        ended_by_role: null,
        created_at: now,
        updated_at: now,
        ...data,
      };
      if (
        this.db.abExperiment.some((e) => e.preview_token === row.preview_token)
      ) {
        throw p2002('preview_token');
      }
      this.db.abExperiment.push(row);
      for (const p of (products?.create ?? []) as Row[]) {
        this.db.abExperimentProduct.push({
          id: nextId(),
          experiment_id: row.id,
          active: false,
          ...p,
        });
      }
      return Promise.resolve(this.experimentView(row));
    },
  };

  abExperimentProduct = {
    ...this.table('abExperimentProduct', (row) => ({
      ...this.experimentProductLeaf(row),
      experiment: this.db.abExperiment.find((e) => e.id === row.experiment_id),
    })),
    createMany: (args: { data: Row[] }) => {
      for (const data of args.data) {
        this.db.abExperimentProduct.push({
          id: nextId(),
          active: false,
          ...data,
        });
      }
      this.checkSlots();
      return Promise.resolve({ count: args.data.length });
    },
  };

  abExperimentDaily = {
    ...this.table('abExperimentDaily'),
    upsert: (args: { where: Where; create: Row; update: Row }) => {
      this.maybeFail('abExperimentDaily.upsert');
      const row = this.db.abExperimentDaily.find((r) =>
        this.match('abExperimentDaily', r, args.where),
      );
      if (!row) {
        const created: Row = {
          visitors: 0,
          add_to_cart: 0,
          checkout_started: 0,
          orders: 0,
          revenue: 0,
          target_missing: 0,
          js_errors: 0,
          capped: 0,
          ...args.create,
        };
        this.db.abExperimentDaily.push(created);
        return Promise.resolve({ ...created });
      }
      for (const [key, value] of Object.entries(args.update)) {
        const inc = (value as { increment?: number }).increment;
        // Money stays exact in cents, like the Decimal column.
        row[key] =
          key === 'revenue'
            ? Math.round((Number(row[key]) + Number(inc)) * 100) / 100
            : Number(row[key]) + Number(inc);
      }
      return Promise.resolve({ ...row });
    },
    groupBy: (args: { where?: Where }) => {
      const groups = new Map<string, Row>();
      for (const row of this.db.abExperimentDaily) {
        if (!this.match('abExperimentDaily', row, args.where)) continue;
        const key = `${row.experiment_id}|${row.variant}`;
        const g = groups.get(key) ?? {
          experiment_id: row.experiment_id,
          variant: row.variant,
          _sum: { visitors: 0 },
        };
        g._sum.visitors += row.visitors;
        groups.set(key, g);
      }
      return Promise.resolve([...groups.values()]);
    },
  };

  abVisitorEvent = {
    ...this.table('abVisitorEvent'),
    createMany: (args: { data: Row[]; skipDuplicates?: boolean }) => {
      this.maybeFail('abVisitorEvent.createMany');
      let count = 0;
      for (const data of args.data) {
        const exists = this.db.abVisitorEvent.some(
          (r) =>
            r.experiment_id === data.experiment_id &&
            r.visitor_hash === data.visitor_hash &&
            r.event === data.event,
        );
        if (exists) {
          if (!args.skipDuplicates)
            throw p2002('experiment_id,visitor_hash,event');
          continue;
        }
        this.db.abVisitorEvent.push({ created_at: new Date(), ...data });
        count += 1;
      }
      return Promise.resolve({ count });
    },
  };

  abOrderAttribution = {
    ...this.table('abOrderAttribution', (row) => ({
      ...row,
      experiment: this.experimentView(
        this.db.abExperiment.find((e) => e.id === row.experiment_id) as Row,
      ),
    })),
    createMany: (args: { data: Row[]; skipDuplicates?: boolean }) => {
      this.maybeFail('abOrderAttribution.createMany');
      let count = 0;
      for (const data of args.data) {
        const exists = this.db.abOrderAttribution.some(
          (r) =>
            r.experiment_id === data.experiment_id &&
            ((data.order_id && r.order_id === data.order_id) ||
              (data.kustom_session_id &&
                r.kustom_session_id === data.kustom_session_id)),
        );
        if (exists) {
          if (!args.skipDuplicates) throw p2002('experiment_id,order_id');
          continue;
        }
        this.db.abOrderAttribution.push({
          id: nextId(),
          kustom_session_id: null,
          order_id: null,
          counted_at: null,
          revenue: null,
          created_at: new Date(),
          ...data,
        });
        count += 1;
      }
      return Promise.resolve({ count });
    },
  };

  /** Runs `fn` on this client; a throw restores every table (rollback). */
  async $transaction<T>(fn: (tx: FakePrisma) => Promise<T>): Promise<T> {
    this.maybeFail('$transaction');
    const snapshot = structuredClone(this.db);
    try {
      return await fn(this);
    } catch (err) {
      for (const key of Object.keys(snapshot) as (keyof FakeDb)[]) {
        this.db[key] = snapshot[key];
      }
      throw err;
    }
  }
}

/** StoreAppsService double over the fake rows (no cache). */
export function fakeStoreApps(prisma: FakePrisma) {
  const row = (storeId: string, key: string) =>
    prisma.db.storeApp.find((r) => r.store_id === storeId && r.app_key === key);
  const inEffect = (storeId: string, key: string) => {
    const r = row(storeId, key);
    return !!r && r.available === true && r.enabled === true;
  };
  return {
    unreadable: false,
    isEnabled: jest.fn((storeId: string, key: string) =>
      Promise.resolve(inEffect(storeId, key)),
    ),
    enabledOrUnknown: jest.fn(function (
      this: { unreadable: boolean },
      storeId: string,
      key: string,
    ) {
      return Promise.resolve(this.unreadable ? null : inEffect(storeId, key));
    }),
    getSettings: jest.fn((storeId: string, key: string) =>
      Promise.resolve(
        inEffect(storeId, key) ? (row(storeId, key)?.settings ?? {}) : null,
      ),
    ),
    storeOfCreator: jest.fn((userId: string) => {
      const creator = prisma.db.creator.find((c) => c.user_id === userId);
      const store = prisma.db.store.find((s) => s.creator_id === creator?.id);
      if (!store) {
        return Promise.reject(
          Object.assign(new Error('Store not found'), { status: 404 }),
        );
      }
      return Promise.resolve({ id: store.id, store_type: store.store_type });
    }),
    updateSettings: jest.fn(
      (storeId: string, key: string, settings: Row): Promise<boolean> => {
        const r = row(storeId, key);
        if (!r || !r.available) {
          return Promise.reject(
            Object.assign(new Error('not available'), {
              response: { code: 'STORE_APP_NOT_AVAILABLE' },
            }),
          );
        }
        r.settings = settings;
        return Promise.resolve(true);
      },
    ),
    settingsChanged: jest.fn((_storeId: string) => Promise.resolve()),
  };
}

/** Sets the app row of a store (creates it when missing). */
export function setApp(
  db: FakeDb,
  storeId: string,
  state: { available?: boolean; enabled?: boolean; settings?: Row },
): void {
  let row = db.storeApp.find(
    (r) => r.store_id === storeId && r.app_key === 'ab_testing',
  );
  if (!row) {
    row = {
      store_id: storeId,
      app_key: 'ab_testing',
      available: false,
      enabled: false,
      settings: {},
    };
    db.storeApp.push(row);
  }
  Object.assign(row, state);
}

/**
 * Slug lookup used in place of `resolveProductTargetBySlug` (the specs mock
 * the storefront service module): own PUBLISHED products of the store's
 * creator first, then custom products on a non-INDEPENDENT store.
 */
export function fakeResolveProductTargetBySlug(
  prisma: FakePrisma,
  store: { creator_id: string; store_type: string },
  productSlug: string,
) {
  const has = (row: Row) =>
    row.creator_id === store.creator_id &&
    row.status === 'PUBLISHED' &&
    (row.translations as Row[]).some((t) => t.slug === productSlug);
  const own = prisma.db.product.find(has);
  if (own) return Promise.resolve({ kind: 'product' as const, id: own.id });
  if (store.store_type !== 'INDEPENDENT') {
    const custom = prisma.db.customProduct.find(has);
    if (custom) {
      return Promise.resolve({
        kind: 'custom_product' as const,
        id: custom.id,
      });
    }
  }
  return Promise.resolve(null);
}
