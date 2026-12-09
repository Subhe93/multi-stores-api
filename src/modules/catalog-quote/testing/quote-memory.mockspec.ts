/*
 * In-memory stand-in of the tables the catalog-quote module touches (specs
 * only): the four Quote* tables with their unique rules, the counter upsert
 * of the two raw statements, a transaction that rolls back on a throw, and
 * read-only catalogue rows. Every write is recorded in `writes`, so a spec
 * can state exactly what a call wrote and when.
 */
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';

type Row = Record<string, unknown>;

export const STORE_ID = '11111111-1111-4111-8111-111111111111';
export const OTHER_STORE_ID = '22222222-2222-4222-8222-222222222222';
export const CREATOR_ID = 'creator-1';
export const V1 = 'aaaaaaaa-0000-4000-8000-000000000001';
export const V2 = 'aaaaaaaa-0000-4000-8000-000000000002';
export const V_INACTIVE = 'aaaaaaaa-0000-4000-8000-000000000003';
export const V_DRAFT = 'aaaaaaaa-0000-4000-8000-000000000004';
export const V_FOREIGN = 'aaaaaaaa-0000-4000-8000-000000000005';
export const V_MISSING = 'aaaaaaaa-0000-4000-8000-00000000000f';

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (cond === undefined) continue;
    if (key === 'OR') {
      if (!(cond as Row[]).some((w) => matches(row, w))) return false;
      continue;
    }
    const value = row[key];
    if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as Row;
      if ('in' in c && !(c.in as unknown[]).includes(value)) return false;
      if ('not' in c && (value ?? null) === c.not) return false;
      if ('gte' in c && !((value as Date) >= (c.gte as Date))) return false;
      if ('lte' in c && !((value as Date) <= (c.lte as Date))) return false;
      if ('lt' in c && !((value as Date) < (c.lt as Date))) return false;
      if (
        'contains' in c &&
        !String((value as string | null) ?? '')
          .toLowerCase()
          .includes(String(c.contains).toLowerCase())
      ) {
        return false;
      }
    } else if (value !== cond) return false;
  }
  return true;
}

const unique = (target: string) =>
  new Prisma.PrismaClientKnownRequestError(
    `Unique constraint failed on the fields: (${target})`,
    { code: 'P2002', clientVersion: 'spec', meta: { target } },
  );

export interface CatalogueVariant {
  id: string;
  product_id: string;
  sku?: string | null;
  external_ref?: string | null;
  is_active?: boolean;
  price_adjustment?: number;
  options?: Record<string, string>;
}

export interface CatalogueProduct {
  id: string;
  creator_id?: string;
  status?: string;
  base_price: number;
  sku?: string | null;
  mpn?: string | null;
  variant_option_config?: unknown;
  translations?: {
    locale: string;
    title: string;
    slug: string;
    variant_option_labels?: unknown;
  }[];
  images?: {
    url: string;
    variant_id: string | null;
    sort_order: number;
    is_featured: boolean;
  }[];
}

export const DEFAULT_PRODUCTS: CatalogueProduct[] = [
  {
    id: 'p1',
    base_price: 100,
    mpn: 'CA6554',
    variant_option_config: [
      { name: 'Färg', style: 'color', values: ['Röd', 'Blå'] },
      { name: 'Storlek', style: 'text', values: ['S', 'M'] },
    ],
    translations: [
      { locale: 'sv', title: 'Tröja Beagle', slug: 'troja-beagle' },
      {
        locale: 'en',
        title: 'Beagle sweater',
        slug: 'beagle-sweater',
        variant_option_labels: {
          names: { Färg: 'Colour', Storlek: 'Size' },
          values: { Färg: { Röd: 'Red' } },
        },
      },
    ],
    images: [
      {
        url: '/uploads/p1-0.webp',
        variant_id: null,
        sort_order: 0,
        is_featured: true,
      },
      {
        url: '/uploads/p1-v2.webp',
        variant_id: V2,
        sort_order: 1,
        is_featured: false,
      },
    ],
  },
  { id: 'p-draft', base_price: 10, status: 'DRAFT' },
  { id: 'p-foreign', base_price: 10, creator_id: 'creator-2' },
];

export const DEFAULT_VARIANTS: CatalogueVariant[] = [
  {
    id: V1,
    product_id: 'p1',
    external_ref: 'sup:roly:variant:CA65540102',
    options: { Färg: 'Röd', Storlek: 'S' },
  },
  {
    id: V2,
    product_id: 'p1',
    sku: 'SKU-V2',
    price_adjustment: 12.5,
    options: { Färg: 'Blå', Storlek: 'M' },
  },
  { id: V_INACTIVE, product_id: 'p1', is_active: false },
  { id: V_DRAFT, product_id: 'p-draft' },
  { id: V_FOREIGN, product_id: 'p-foreign' },
];

export interface MemoryOptions {
  products?: CatalogueProduct[];
  variants?: CatalogueVariant[];
  store?: Partial<Row> | null;
}

export function buildQuoteMemory(opts: MemoryOptions = {}) {
  const requests: Row[] = [];
  const lines: Row[] = [];
  const events: Row[] = [];
  const counters: Row[] = [];
  /** `<table>.<operation>` of every write, in order. */
  const writes: string[] = [];
  /** `<delegate>.<method>` of every call, in order. */
  const calls: string[] = [];
  const products = opts.products ?? DEFAULT_PRODUCTS;
  const variants = opts.variants ?? DEFAULT_VARIANTS;
  const storeRow: Row | null =
    opts.store === null
      ? null
      : {
          id: STORE_ID,
          slug: 'nb-catalog',
          name: 'Namez Business',
          creator_id: CREATOR_ID,
          store_type: 'INDEPENDENT',
          currency: 'SEK',
          custom_domain: 'business.example.se',
          is_active: true,
          notification_email: 'sales@store.example',
          tax_pricing_mode: 'EXCLUSIVE',
          display_prices_incl_tax: true,
          language_config: { primary_locale: 'sv' },
          creator: { user: { email: 'owner-login@store.example' } },
          ...opts.store,
        };
  let clock = Date.UTC(2026, 11, 9, 10, 0, 0);
  /** A new, strictly increasing "now" for created_at of inserted rows. */
  const tick = () => new Date((clock += 1000));

  const counterUpsert = (values: unknown[], bump: boolean): Row => {
    const [id, storeId, year, salt] = values as [
      string,
      string,
      number,
      string,
    ];
    let row = counters.find((c) => c.store_id === storeId && c.year === year);
    if (!row) {
      row = {
        id,
        store_id: storeId,
        year,
        last_no: bump ? 1 : 0,
        ip_salt: salt,
      };
      counters.push(row);
      writes.push('QuoteCounter.insert');
    } else if (bump) {
      row.last_no = (row.last_no as number) + 1;
      writes.push('QuoteCounter.update');
    }
    return row;
  };

  const withRelations = (r: Row, include?: Row): Row => {
    if (!include) return { ...r };
    const out: Row = { ...r };
    if (include.lines) {
      out.lines = lines
        .filter((l) => l.request_id === r.id)
        .sort((a, b) => (a.position as number) - (b.position as number));
    }
    if (include.events) {
      const where = (include.events as Row).where as Row | undefined;
      out.events = events.filter(
        (e) => e.request_id === r.id && matches(e, where),
      );
    }
    return out;
  };

  const track =
    <A extends unknown[], R>(name: string, fn: (...args: A) => R) =>
    (...args: A): R => {
      calls.push(name);
      return fn(...args);
    };

  const sql = (strings: TemplateStringsArray) => strings.join('?');

  let txChain: Promise<unknown> = Promise.resolve();
  async function runTransaction(arg: unknown): Promise<unknown> {
    const snapshot = {
      requests: requests.map((r) => ({ ...r })),
      lines: lines.map((r) => ({ ...r })),
      events: events.map((r) => ({ ...r })),
      counters: counters.map((r) => ({ ...r })),
      writes: writes.length,
    };
    try {
      if (typeof arg === 'function') {
        return await (arg as (tx: unknown) => Promise<unknown>)(prisma);
      }
      return await Promise.all(arg as Promise<unknown>[]);
    } catch (err) {
      requests.splice(0, requests.length, ...snapshot.requests);
      lines.splice(0, lines.length, ...snapshot.lines);
      events.splice(0, events.length, ...snapshot.events);
      counters.splice(0, counters.length, ...snapshot.counters);
      writes.splice(snapshot.writes);
      writes.push('ROLLBACK');
      throw err;
    }
  }

  const prisma = {
    $executeRaw: track(
      '$executeRaw',
      (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = sql(strings);
        if (/INSERT INTO "QuoteCounter"[\s\S]*DO NOTHING/.test(text)) {
          counterUpsert(values, false);
          return Promise.resolve(1);
        }
        if (/UPDATE "QuoteRequest" SET "ip_hash" = NULL/.test(text)) {
          const before = values[0] as Date;
          const hit = requests.filter(
            (r) => r.ip_hash != null && (r.created_at as Date) < before,
          );
          // Raw SQL: `updated_at` is not moved.
          for (const r of hit) r.ip_hash = null;
          if (hit.length) writes.push('QuoteRequest.update');
          return Promise.resolve(hit.length);
        }
        throw new Error(`unexpected raw statement: ${text}`);
      },
    ),
    $queryRaw: track(
      '$queryRaw',
      (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = sql(strings);
        if (/INSERT INTO "QuoteCounter"[\s\S]*DO UPDATE/.test(text)) {
          const row = counterUpsert(values, true);
          return Promise.resolve([{ last_no: row.last_no }]);
        }
        if (/FROM "QuoteRequest" q[\s\S]*NOT EXISTS/.test(text)) {
          const limit = values[0] as number;
          return Promise.resolve(
            requests
              .filter((r) => !storeRow || r.store_id !== storeRow.id)
              .slice(0, limit)
              .map((r) => ({ id: r.id })),
          );
        }
        throw new Error(`unexpected raw query: ${text}`);
      },
    ),
    // One transaction at a time, as the counter row lock makes it in the
    // database for the submits of one store.
    $transaction: track('$transaction', (arg: unknown) => {
      const run = txChain.then(() => runTransaction(arg));
      txChain = run.catch(() => undefined);
      return run;
    }),
    quoteCounter: {
      findUnique: track(
        'quoteCounter.findUnique',
        ({
          where,
        }: {
          where: { store_id_year: { store_id: string; year: number } };
        }) =>
          Promise.resolve(
            counters.find(
              (c) =>
                c.store_id === where.store_id_year.store_id &&
                c.year === where.store_id_year.year,
            ) ?? null,
          ),
      ),
    },
    quoteRequest: {
      findUnique: track(
        'quoteRequest.findUnique',
        ({ where, include }: { where: Row; include?: Row }) => {
          const key = where.store_id_idempotency_key as
            | { store_id: string; idempotency_key: string }
            | undefined;
          const row = key
            ? requests.find(
                (r) =>
                  r.store_id === key.store_id &&
                  r.idempotency_key === key.idempotency_key,
              )
            : requests.find((r) => r.id === where.id);
          return Promise.resolve(row ? withRelations(row, include) : null);
        },
      ),
      findFirst: track(
        'quoteRequest.findFirst',
        ({
          where,
          include,
          select,
        }: {
          where: Row;
          include?: Row;
          select?: Row;
        }) => {
          const row = requests.find((r) => matches(r, where));
          return Promise.resolve(
            row ? withRelations(row, include ?? select) : null,
          );
        },
      ),
      findMany: track(
        'quoteRequest.findMany',
        ({
          where,
          skip,
          take,
        }: {
          where?: Row;
          skip?: number;
          take?: number;
        }) => {
          const found = requests
            .filter((r) => matches(r, where))
            .sort(
              (a, b) =>
                (b.created_at as Date).getTime() -
                (a.created_at as Date).getTime(),
            );
          const from = skip ?? 0;
          return Promise.resolve(
            found.slice(from, take ? from + take : undefined).map((r) => ({
              ...r,
            })),
          );
        },
      ),
      count: track('quoteRequest.count', ({ where }: { where?: Row } = {}) =>
        Promise.resolve(requests.filter((r) => matches(r, where)).length),
      ),
      groupBy: track('quoteRequest.groupBy', ({ where }: { where?: Row }) => {
        const by = new Map<string, number>();
        for (const r of requests.filter((x) => matches(x, where))) {
          by.set(r.status as string, (by.get(r.status as string) ?? 0) + 1);
        }
        return Promise.resolve(
          [...by].map(([status, n]) => ({ status, _count: { _all: n } })),
        );
      }),
      create: track('quoteRequest.create', ({ data }: { data: Row }) => {
        if (
          requests.some(
            (r) =>
              r.store_id === data.store_id &&
              r.idempotency_key === data.idempotency_key,
          )
        ) {
          return Promise.reject(unique('store_id,idempotency_key'));
        }
        if (
          requests.some(
            (r) =>
              r.store_id === data.store_id &&
              r.seq_year === data.seq_year &&
              r.seq_no === data.seq_no,
          )
        ) {
          return Promise.reject(unique('store_id,seq_year,seq_no'));
        }
        const { lines: nestedLines, events: nestedEvents, ...own } = data;
        const now = tick();
        const row: Row = {
          status: 'NEW',
          mail_owner_status: 'PENDING',
          mail_owner_at: null,
          mail_customer_status: 'PENDING',
          mail_customer_at: null,
          internal_note: null,
          created_at: now,
          updated_at: now,
          ...own,
        };
        requests.push(row);
        writes.push('QuoteRequest.insert');
        const lineRows =
          (nestedLines as { createMany?: { data: Row[] } } | undefined)
            ?.createMany?.data ?? [];
        for (const l of lineRows) {
          lines.push({ id: randomUUID(), request_id: row.id, ...l });
        }
        if (lineRows.length) writes.push('QuoteRequestLine.insert');
        for (const e of (nestedEvents as { create?: Row[] } | undefined)
          ?.create ?? []) {
          events.push({
            id: randomUUID(),
            request_id: row.id,
            actor_id: null,
            actor_role: 'SYSTEM',
            data: null,
            created_at: tick(),
            ...e,
          });
          writes.push('QuoteRequestEvent.insert');
        }
        return Promise.resolve({ ...row });
      }),
      updateMany: track(
        'quoteRequest.updateMany',
        ({ where, data }: { where: Row; data: Row }) => {
          const hit = requests.filter((r) => matches(r, where));
          for (const r of hit) Object.assign(r, data, { updated_at: tick() });
          if (hit.length) writes.push('QuoteRequest.update');
          return Promise.resolve({ count: hit.length });
        },
      ),
      deleteMany: track(
        'quoteRequest.deleteMany',
        ({ where }: { where: Row }) => {
          const hit = requests.filter((r) => matches(r, where));
          for (const r of hit) {
            requests.splice(requests.indexOf(r), 1);
            // ON DELETE CASCADE of the two child tables.
            for (const list of [lines, events]) {
              for (let i = list.length - 1; i >= 0; i--) {
                if (list[i].request_id === r.id) list.splice(i, 1);
              }
            }
          }
          if (hit.length) writes.push('QuoteRequest.delete');
          return Promise.resolve({ count: hit.length });
        },
      ),
    },
    quoteRequestEvent: {
      create: track('quoteRequestEvent.create', ({ data }: { data: Row }) => {
        const row = {
          id: randomUUID(),
          actor_id: null,
          actor_role: 'SYSTEM',
          data: null,
          created_at: tick(),
          ...data,
        };
        events.push(row);
        writes.push('QuoteRequestEvent.insert');
        return Promise.resolve(row);
      }),
    },
    // -- Read-only platform rows ---------------------------------------------
    store: {
      findUnique: track(
        'store.findUnique',
        ({ where }: { where: { id: string } }) =>
          Promise.resolve(
            storeRow && storeRow.id === where.id ? { ...storeRow } : null,
          ),
      ),
    },
    storeDomain: {
      findMany: track('storeDomain.findMany', () => Promise.resolve([])),
    },
    platformConfig: {
      findFirst: track('platformConfig.findFirst', () =>
        Promise.resolve({ default_currency: 'EUR' }),
      ),
    },
    productMarketPrice: {
      findMany: track('productMarketPrice.findMany', () => Promise.resolve([])),
    },
    productVariant: {
      findMany: track(
        'productVariant.findMany',
        ({ where }: { where: { id: { in: string[] } } }) =>
          Promise.resolve(
            variants
              .filter((v) => where.id.in.includes(v.id))
              .map((v) => {
                const p = products.find((x) => x.id === v.product_id)!;
                return {
                  id: v.id,
                  product_id: v.product_id,
                  sku: v.sku ?? null,
                  external_ref: v.external_ref ?? null,
                  is_active: v.is_active ?? true,
                  price_adjustment: v.price_adjustment ?? 0,
                  options: v.options ?? {},
                  product: {
                    id: p.id,
                    creator_id: p.creator_id ?? CREATOR_ID,
                    status: p.status ?? 'PUBLISHED',
                    base_price: p.base_price,
                    sku: p.sku ?? null,
                    mpn: p.mpn ?? null,
                    variant_option_config: p.variant_option_config ?? null,
                    translations: p.translations ?? [
                      { locale: 'sv', title: p.id, slug: p.id },
                    ],
                    images: p.images ?? [],
                  },
                };
              }),
          ),
      ),
    },
  };

  return {
    prisma: prisma as unknown as PrismaService,
    raw: prisma,
    requests,
    lines,
    events,
    counters,
    writes,
    calls,
    /** Moves the clock of inserted rows. */
    setClock(at: Date) {
      clock = at.getTime();
    },
  };
}

export type QuoteMemory = ReturnType<typeof buildQuoteMemory>;

/** Every string inside a value (keys and values). */
export function allStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) allStrings(v, out);
  else if (value instanceof Date) out.push(value.toISOString());
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      allStrings(v, out);
    }
  }
  return out;
}

/** A mail double that records what it was asked to send. */
export function recordingMail(result: boolean | (() => boolean) = true) {
  const sent: {
    to: string;
    subject: string;
    html: string;
    text?: string;
    storeId?: string;
    event?: string;
  }[] = [];
  return {
    sent,
    send: jest.fn((opts: (typeof sent)[number]) => {
      sent.push(opts);
      const ok = typeof result === 'function' ? result() : result;
      return Promise.resolve({ sent: ok });
    }),
  };
}

/** StoreAppsService double: the app in effect with the given settings. */
export function appsDouble(settings: Record<string, unknown> | null = {}) {
  return {
    getSettings: jest.fn(() => Promise.resolve(settings)),
    isEnabled: jest.fn(() => Promise.resolve(settings !== null)),
    storeIdBySlug: jest.fn((slug: string) =>
      Promise.resolve(slug === 'nb-catalog' ? STORE_ID : null),
    ),
  };
}
