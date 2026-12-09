/*
 * In-memory doubles for the specs of the product writer, the shop reader and
 * the transaction runner: a client that records every statement and answers
 * from a table of handlers. No database, no clock, no network.
 */
import type { Prisma } from '@prisma/client';
import type {
  ApplyTxRunner,
  ModelPlan,
  ShopProduct,
  WriteScope,
} from './apply.types';

export interface Call {
  model: string;
  method: string;

  args: any;
}

export type Handlers = Record<string, (args: any, nth: number) => unknown>;

function defaultAnswer(method: string, args: unknown): unknown {
  const data = (args as { data?: unknown } | undefined)?.data;
  switch (method) {
    case 'findMany':
      return [];
    case 'findFirst':
    case 'findUnique':
      return null;
    case 'createMany':
      return { count: Array.isArray(data) ? data.length : 0 };
    case 'create':
      return { id: (data as { id?: string } | undefined)?.id ?? 'new-id' };
    default:
      return { count: 1 };
  }
}

/** A recording client; `handlers['product.updateMany']` overrides an answer. */
export function fakeClient(handlers: Handlers = {}) {
  const calls: Call[] = [];
  const seen = new Map<string, number>();
  const answer = (model: string, method: string, args: unknown) => {
    calls.push({ model, method, args });
    const key = `${model}.${method}`;
    const nth = seen.get(key) ?? 0;
    seen.set(key, nth + 1);
    try {
      const h = handlers[key];
      return Promise.resolve(h ? h(args, nth) : defaultAnswer(method, args));
    } catch (err) {
      return Promise.reject(err as Error);
    }
  };
  const delegates = new Map<string, object>();
  const client = new Proxy(
    {},
    {
      get(_t, prop) {
        if (typeof prop !== 'string' || prop === 'then') return undefined;
        if (prop === '$executeRaw' || prop === '$queryRaw') {
          return (...args: unknown[]) => answer('$raw', prop, args);
        }
        let d = delegates.get(prop);
        if (!d) {
          d = new Proxy(
            {},
            {
              get(_d, method) {
                if (typeof method !== 'string') return undefined;
                return (args: unknown) => answer(prop, method, args);
              },
            },
          );
          delegates.set(prop, d);
        }
        return d;
      },
    },
  );
  return {
    calls,
    tx: client as unknown as Prisma.TransactionClient,
    of: (model: string, method?: string) =>
      calls.filter(
        (c) => c.model === model && (method ? c.method === method : true),
      ),
  };
}

/** A runner that hands the fake client to the writer, or fails first. */
export function fakeRunner(
  tx: Prisma.TransactionClient,
  fail?: () => Error,
): ApplyTxRunner & { runs: number } {
  const runner = {
    runs: 0,
    async run<T>(
      _scope: WriteScope,
      fn: (tx: Prisma.TransactionClient) => Promise<T>,
    ): Promise<T> {
      runner.runs += 1;
      if (fail) throw fail();
      return fn(tx);
    },
  };
  return runner;
}

export const SCOPE: WriteScope = {
  run_id: 'run-1',
  owner: 'runner-1#123',
  connection_id: 'conn-1',
  connector_key: 'roly',
  store_id: 'store-1',
  creator_id: 'creator-1',
  primary_locale: 'sv',
};

export const COLOR = 'Färg';
export const SIZE = 'Storlek';

export function basePlan(over: Partial<ModelPlan> = {}): ModelPlan {
  return {
    supplier_code: 'CA6554',
    action: 'UPDATE',
    write: true,
    product_id: 'prod-1',
    variants: { create: [], activate: [], deactivate: [], relink: [] },
    links: { add: [], remove: [] },
    locks_new: [],
    ledger: {},
    issues: [],
    preview: { before: null, after: null },
    ...over,
  };
}

export function createPlan(variants = 3): ModelPlan {
  const sizes = ['S', 'M', 'L', 'XL', 'XXL'];
  return basePlan({
    action: 'CREATE',
    product_id: null,
    product: {
      create: {
        external_ref: 'sup:roly:model:CA6554',
        category_id: 'platform-cat',
        product_type: 'TRADITIONAL',
        base_price: '0',
        track_inventory: true,
        brand: 'Roly',
        mpn: 'CA6554',
        variant_option_config: [
          {
            name: COLOR,
            style: 'color',
            values: ['White'],
            colorMap: { White: '#ffffff' },
          },
          { name: SIZE, style: 'text', values: sizes.slice(0, variants) },
        ],
        status: 'DRAFT',
        primary_creator_category_id: 'col-1',
      },
    },
    text: {
      create: {
        locale: 'sv',
        title: 'Beagle T-shirt',
        description: '<p>Text</p>',
        slug_base: 'beagle-ca6554',
      },
    },
    variants: {
      create: Array.from({ length: variants }, (_x, i) => ({
        supplier_sku: `CA6554-01-${i}`,
        external_ref: `sup:roly:variant:CA6554-01-${i}`,
        options: { [COLOR]: 'White', [SIZE]: sizes[i % sizes.length] },
        price_adjustment: '0',
        is_active: i !== 1,
        sync_deactivated: i === 1,
        recreated: false,
      })),
      activate: [],
      deactivate: [],
      relink: [],
    },
    links: { add: ['col-1', 'col-2'], remove: [] },
    ledger: {
      applied: {
        v: 1,
        product: null,
      },
      applied_hash: 'h'.repeat(64),
    },
  });
}

export function shopProduct(over: Partial<ShopProduct> = {}): ShopProduct {
  return {
    id: 'prod-1',
    external_ref: 'sup:roly:model:CA6554',
    status: 'DRAFT',
    brand: 'Roly',
    mpn: 'CA6554',
    base_price: '0',
    variant_option_config: [
      { name: COLOR, style: 'color', values: ['White', 'Black'] },
      { name: SIZE, style: 'text', values: ['S', 'M'] },
    ],
    primary_creator_category_id: null,
    translation: {
      locale: 'sv',
      title: 'Beagle T-shirt',
      description: '<p>Text</p>',
      slug: 'beagle-ca6554',
    },
    variants: [
      {
        id: 'var-1',
        external_ref: 'sup:roly:variant:CA6554-01-0',
        options: { [COLOR]: 'White', [SIZE]: 'S' },
        is_active: true,
        price_adjustment: '0',
      },
      {
        id: 'var-2',
        external_ref: 'sup:roly:variant:CA6554-02-0',
        options: { [COLOR]: 'Black', [SIZE]: 'S' },
        is_active: false,
        price_adjustment: '0',
      },
    ],
    link_ids: ['col-1'],
    images: [],
    ...over,
  };
}

/** Every object key used anywhere inside a recorded value. */
export function keysOf(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const v of value) keysOf(v, out);
  } else if (value && typeof value === 'object' && !(value instanceof Date)) {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      keysOf(v, out);
    }
  }
  return out;
}
