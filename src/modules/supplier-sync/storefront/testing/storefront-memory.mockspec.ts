import type { PrismaService } from '../../../../prisma/prisma.service';

/*
 * In-memory double of the seven tables the public supplier reads touch
 * (PHASE7-DESIGN.md, sections 5.5 and 7). It answers the `find*` calls of
 * the two services, records every call and throws on anything else, so a
 * write or a new table shows up as a failing test.
 *
 * Rows are returned whole (a `select` is not applied): a row here carries
 * cost, stock and login fields on purpose, and the specs assert none of them
 * reaches an answer.
 */

export type Row = Record<string, unknown>;

export interface StorefrontTables {
  store: Row[];
  supplierConnection: Row[];
  product: Row[];
  productVariant: Row[];
  supplierModel: Row[];
  supplierVariant: Row[];
  /** Phase 4: the STOCK schedule row (the facts' stock stamp). */
  supplierSyncSchedule?: Row[];
}

const READS = new Set(['findUnique', 'findFirst', 'findMany']);

function isRecord(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** The subset of Prisma's `where` the two services use. */
export function matches(row: Row, where: unknown): boolean {
  if (!isRecord(where)) return true;
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') {
      return (cond as unknown[]).some((c) => matches(row, c));
    }
    if (key === 'AND') {
      return (cond as unknown[]).every((c) => matches(row, c));
    }
    const value = row[key];
    if (isRecord(cond)) {
      if ('in' in cond) return (cond.in as unknown[]).includes(value);
      if ('not' in cond) return value !== cond.not;
      throw new Error(`memory double: unsupported filter on "${key}"`);
    }
    return value === cond;
  });
}

export interface MemoryStorefront {
  prisma: PrismaService;
  /** Every database call, in order: 'product.findFirst'. */
  calls: string[];
  tables: StorefrontTables;
}

export function memoryStorefront(
  seed: Partial<StorefrontTables> = {},
): MemoryStorefront {
  const tables: StorefrontTables = {
    store: [],
    supplierConnection: [],
    product: [],
    productVariant: [],
    supplierModel: [],
    supplierVariant: [],
    supplierSyncSchedule: [],
    ...seed,
  };
  const calls: string[] = [];

  const delegate = (name: keyof StorefrontTables) =>
    new Proxy(
      {},
      {
        get(_t, method) {
          if (typeof method !== 'string') return undefined;
          if (!READS.has(method)) {
            throw new Error(`memory double: ${name}.${method} is not a read`);
          }
          return (args: { where?: unknown; select?: Row; take?: number }) => {
            calls.push(`${name}.${method}`);
            let rows = (tables[name] ?? []).filter((r) =>
              matches(r, args?.where),
            );
            // A nested `variants: { where }` of a product read.
            const nested = isRecord(args?.select?.variants)
              ? (args.select.variants as { where?: unknown }).where
              : undefined;
            if (name === 'product') {
              rows = rows.map((r) => ({
                ...r,
                variants: tables.productVariant.filter(
                  (v) => v.product_id === r.id && matches(v, nested),
                ),
              }));
            }
            if (typeof args?.take === 'number') rows = rows.slice(0, args.take);
            return Promise.resolve(
              method === 'findMany' ? rows : (rows[0] ?? null),
            );
          };
        },
      },
    );

  const prisma = new Proxy(
    {},
    {
      get(_t, name) {
        if (typeof name !== 'string') return undefined;
        if (name in tables) return delegate(name as keyof StorefrontTables);
        throw new Error(`memory double: prisma.${name} is not expected here`);
      },
    },
  ) as unknown as PrismaService;

  return { prisma, calls, tables };
}

// -- A small synthetic catalogue ---------------------------------------------------

export const STORE_ID = 'store-1';
export const CREATOR_ID = 'creator-1';
export const OTHER_STORE_ID = 'store-2';
export const OTHER_CREATOR_ID = 'creator-2';
export const CONNECTION_ID = 'conn-1';
export const OTHER_CONNECTION_ID = 'conn-2';

export const PRODUCT_ID = '11111111-1111-4111-8111-111111111111';
export const SIBLING_PRODUCT_ID = '22222222-2222-4222-8222-222222222222';
export const DRAFT_PRODUCT_ID = '33333333-3333-4333-8333-333333333333';
export const HANDMADE_PRODUCT_ID = '44444444-4444-4444-8444-444444444444';
export const OTHER_STORE_PRODUCT_ID = '55555555-5555-4555-8555-555555555555';
export const VARIANT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const INACTIVE_VARIANT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

/**
 * The supplier's API has no field that links the versions of a design, so
 * every ledger model has a null sibling key today. This gives the models of
 * the catalogue one key, as a later import step may.
 */
export function withSiblingKeys(
  tables: StorefrontTables,
  key = 'BEAGLE-VERSIONS',
): StorefrontTables {
  for (const model of tables.supplierModel) model.sibling_key = key;
  return tables;
}

/** Values that must never appear in a public answer. */
export const SECRET_MARKERS = [
  'SECRET-LOGIN',
  '12.3456',
  '23.4567',
  'RAW-ONLY-FIELD',
];

const translations = (slug: string, title: string) => [
  { locale: 'sv', slug: `${slug}-sv`, title: `${title} (sv)` },
  { locale: 'en', slug: `${slug}-en`, title: `${title} (en)` },
];

export function syntheticCatalogue(): StorefrontTables {
  return {
    store: [
      {
        id: STORE_ID,
        creator_id: CREATOR_ID,
        is_active: true,
        language_config: { primary_locale: 'sv' },
      },
      {
        id: OTHER_STORE_ID,
        creator_id: OTHER_CREATOR_ID,
        is_active: true,
        language_config: { primary_locale: 'sv' },
      },
    ],
    supplierConnection: [
      {
        id: CONNECTION_ID,
        store_id: STORE_ID,
        connector_key: 'roly',
        credentials_enc: 'SECRET-LOGIN',
      },
      {
        id: OTHER_CONNECTION_ID,
        store_id: OTHER_STORE_ID,
        connector_key: 'roly',
        credentials_enc: 'SECRET-LOGIN',
      },
    ],
    product: [
      {
        id: PRODUCT_ID,
        creator_id: CREATOR_ID,
        status: 'PUBLISHED',
        external_ref: 'sup:roly:model:CA6502',
        mpn: null,
        sku: null,
        translations: translations('beagle', 'Beagle'),
        images: [{ url: '/uploads/p/beagle.jpg' }],
      },
      {
        id: SIBLING_PRODUCT_ID,
        creator_id: CREATOR_ID,
        status: 'PUBLISHED',
        external_ref: 'sup:roly:model:CA6627',
        mpn: null,
        sku: null,
        translations: translations('jamaica', 'Jamaica'),
        images: [{ url: '/uploads/p/jamaica.jpg' }],
      },
      {
        id: DRAFT_PRODUCT_ID,
        creator_id: CREATOR_ID,
        status: 'DRAFT',
        external_ref: 'sup:roly:model:CA9999',
        mpn: 'DRAFT-MPN-1',
        sku: null,
        translations: translations('draft', 'Draft'),
        images: [],
      },
      {
        id: HANDMADE_PRODUCT_ID,
        creator_id: CREATOR_ID,
        status: 'PUBLISHED',
        external_ref: null,
        mpn: 'HM-1001',
        sku: 'OWN-SKU-7',
        translations: translations('handmade', 'Handmade'),
        images: [],
      },
      {
        id: OTHER_STORE_PRODUCT_ID,
        creator_id: OTHER_CREATOR_ID,
        status: 'PUBLISHED',
        external_ref: 'sup:roly:model:CA7000',
        mpn: 'OTHER-MPN-1',
        sku: null,
        translations: translations('other-store', 'Other store'),
        images: [],
      },
    ],
    productVariant: [
      {
        id: VARIANT_ID,
        product_id: PRODUCT_ID,
        external_ref: 'sup:roly:variant:CA6502-01-3',
        is_active: true,
        cost_price: '12.3456',
      },
      {
        id: INACTIVE_VARIANT_ID,
        product_id: PRODUCT_ID,
        external_ref: 'sup:roly:variant:CA6502-02-3',
        is_active: false,
        cost_price: '12.3456',
      },
    ],
    supplierModel: [
      {
        id: 'm1',
        connection_id: CONNECTION_ID,
        store_id: STORE_ID,
        supplier_code: 'CA6502',
        model_id: '6502',
        sibling_key: null,
        origin: 'roly',
        gender: 'men',
        family: 'BEAGLE',
        state: 'ACTIVE',
        raw: {
          text: {
            sv: { composition: '100 % bomull', observations: 'Tvätt 40' },
            en: { composition: '100 % cotton', observations: 'Wash 40' },
          },
          measure_images: [
            '/uploads/sizecharts/ca6502.png',
            'https://supplier.example/measure/ca6502.png',
          ],
          extra: { secret: 'RAW-ONLY-FIELD' },
        },
      },
      {
        // Sibling (once it has the key): another gender, published in the shop.
        id: 'm2',
        connection_id: CONNECTION_ID,
        store_id: STORE_ID,
        supplier_code: 'CA6627',
        model_id: '6627',
        sibling_key: null,
        origin: 'roly',
        gender: 'women',
        family: 'BEAGLE',
        state: 'ACTIVE',
        raw: {},
      },
      {
        // Sibling whose shop product is a draft: left out.
        id: 'm3',
        connection_id: CONNECTION_ID,
        store_id: STORE_ID,
        supplier_code: 'CA9999',
        model_id: '9999',
        sibling_key: null,
        origin: 'roly',
        gender: 'kids',
        family: 'BEAGLE',
        state: 'ACTIVE',
        raw: {},
      },
      {
        // The same gender: not "another version".
        id: 'm4',
        connection_id: CONNECTION_ID,
        store_id: STORE_ID,
        supplier_code: 'CA6503',
        model_id: '6503',
        sibling_key: null,
        origin: 'roly',
        gender: 'men',
        family: 'BEAGLE',
        state: 'ACTIVE',
        raw: {},
      },
      {
        // Gone from the supplier's catalogue.
        id: 'm5',
        connection_id: CONNECTION_ID,
        store_id: STORE_ID,
        supplier_code: 'CA6700',
        model_id: '6700',
        sibling_key: null,
        origin: 'roly',
        gender: 'unisex',
        family: 'BEAGLE',
        state: 'MISSING',
        raw: {},
      },
      {
        // The other store's ledger.
        id: 'm6',
        connection_id: OTHER_CONNECTION_ID,
        store_id: OTHER_STORE_ID,
        supplier_code: 'CA7000',
        model_id: '7000',
        sibling_key: null,
        origin: 'roly',
        gender: 'men',
        family: 'BEAGLE',
        state: 'ACTIVE',
        raw: {},
      },
    ],
    supplierVariant: [
      {
        id: 'v1',
        connection_id: CONNECTION_ID,
        model_code: 'CA6502',
        supplier_sku: 'CA6502-01-3',
        state: 'ACTIVE',
        cost_amount: '12.3456',
        price_base_amount: '23.4567',
        price_detail: {
          conf: { box: '23.4567' },
          customer: { box: '12.3456' },
        },
        raw: {
          weight: '0.16',
          weight_unit: 'kg',
          pack_units: 5,
          box_units: '50',
          moq: 1,
          step_qty: 1,
          extra: { secret: 'RAW-ONLY-FIELD' },
        },
      },
      {
        id: 'v2',
        connection_id: CONNECTION_ID,
        model_code: 'CA6502',
        supplier_sku: 'CA6502-02-3',
        state: 'ACTIVE',
        cost_amount: '12.3456',
        price_base_amount: '23.4567',
        raw: {
          weight: '0,18',
          weight_unit: 'kg',
          pack_units: 10,
          box_units: 25,
          moq: 1,
          step_qty: 1,
        },
      },
      {
        // The ledger knows this article, the shop has no product for it.
        id: 'v3',
        connection_id: CONNECTION_ID,
        model_code: 'CA8888',
        supplier_sku: 'CA8888-01-1',
        state: 'ACTIVE',
        cost_amount: '12.3456',
        raw: {},
      },
      {
        id: 'v4',
        connection_id: OTHER_CONNECTION_ID,
        model_code: 'CA7000',
        supplier_sku: 'CA7000-01-1',
        state: 'ACTIVE',
        cost_amount: '12.3456',
        raw: {},
      },
    ],
  };
}
