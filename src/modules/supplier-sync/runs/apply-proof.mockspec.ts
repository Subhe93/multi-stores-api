/*
 * Helpers of the proof specs of the import writer (apply.pilot.db.spec.ts,
 * apply.bystander.db.spec.ts, apply.e2e.db.spec.ts): what the import wrote
 * for a store in a form two stores can be compared by, the row versions of
 * a creator's shop rows, and a recorder of statement parameters.
 *
 * Only ever used on a client opened by `openGuardedPrisma` (the throwaway
 * load-test database). Raw SQL here is test code: it reads, it never writes.
 */
import type { PrismaClient } from '@prisma/client';

/** One row of a shop table: its id, its row version and every column. */
export interface VersionedRow {
  id: string;
  /** PostgreSQL row version: changes on any update of the row. */
  xmin: string;
  row: unknown;
}

/**
 * Every shop row of a creator, with its row version: products, their
 * variants, texts, images and collection links, the collections and their
 * names. Any insert, update or delete of one of these rows changes the
 * answer; `updated_at` is part of each row.
 */
export async function creatorShopRows(
  prisma: PrismaClient,
  creatorId: string,
): Promise<Record<string, VersionedRow[]>> {
  const read = (table: string, key: string, where: string) =>
    prisma.$queryRawUnsafe<VersionedRow[]>(
      `SELECT ${key} AS id, t.xmin::text AS xmin, to_jsonb(t) AS row
         FROM "${table}" t WHERE ${where} ORDER BY 1`,
      creatorId,
    );
  const ofProduct = `t."product_id" IN (SELECT p."id" FROM "Product" p WHERE p."creator_id" = $1)`;
  const ofCollection = `t."creator_category_id" IN (SELECT c."id" FROM "CreatorCategory" c WHERE c."creator_id" = $1)`;
  return {
    Product: await read('Product', 't."id"', `t."creator_id" = $1`),
    ProductTranslation: await read('ProductTranslation', 't."id"', ofProduct),
    ProductVariant: await read('ProductVariant', 't."id"', ofProduct),
    ProductImage: await read('ProductImage', 't."id"', ofProduct),
    ProductCreatorCategory: await read(
      'ProductCreatorCategory',
      `t."product_id" || ':' || t."creator_category_id"`,
      ofProduct,
    ),
    CreatorCategory: await read(
      'CreatorCategory',
      't."id"',
      `t."creator_id" = $1`,
    ),
    CreatorCategoryTranslation: await read(
      'CreatorCategoryTranslation',
      't."id"',
      ofCollection,
    ),
  };
}

/** `creatorShopRows` as one comparable text. */
export async function creatorShopDigest(
  prisma: PrismaClient,
  creatorId: string,
): Promise<string> {
  return JSON.stringify(await creatorShopRows(prisma, creatorId));
}

/** id -> row version of every row of `creatorShopRows`. */
export function versionsOf(
  rows: Record<string, VersionedRow[]>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [table, list] of Object.entries(rows)) {
    for (const r of list) out[`${table}:${r.id}`] = r.xmin;
  }
  return out;
}

/**
 * What the import wrote for a creator, by reference and without ids, dates
 * or the store's own platform category: two stores that imported the same
 * ledger give the same answer.
 */
export async function importedShop(
  prisma: PrismaClient,
  creatorId: string,
): Promise<unknown> {
  const collections = await prisma.creatorCategory.findMany({
    where: { creator_id: creatorId },
    orderBy: { external_ref: 'asc' },
    select: {
      id: true,
      external_ref: true,
      slug: true,
      parent_id: true,
      visibility: true,
      match_rule: true,
      noindex_when_empty: true,
      translations: {
        orderBy: { locale: 'asc' },
        select: { locale: true, name: true },
      },
    },
  });
  const refOf = new Map(collections.map((c) => [c.id, c.external_ref]));
  const products = await prisma.product.findMany({
    where: { creator_id: creatorId },
    orderBy: { external_ref: 'asc' },
    select: {
      external_ref: true,
      status: true,
      product_type: true,
      track_inventory: true,
      brand: true,
      mpn: true,
      base_price: true,
      variant_option_config: true,
      primary_creator_category_id: true,
      translations: {
        orderBy: { locale: 'asc' },
        select: { locale: true, title: true, slug: true, description: true },
      },
      variants: {
        orderBy: { external_ref: 'asc' },
        select: {
          external_ref: true,
          options: true,
          is_active: true,
          price_adjustment: true,
          stock_quantity: true,
        },
      },
      images: { select: { url: true } },
      creator_categories: { select: { creator_category_id: true } },
    },
  });
  return JSON.parse(
    JSON.stringify({
      collections: collections.map(({ id: _id, parent_id, ...c }) => ({
        ...c,
        parent_ref: parent_id ? (refOf.get(parent_id) ?? '?') : null,
      })),
      products: products.map(
        ({ primary_creator_category_id, creator_categories, ...p }) => ({
          ...p,
          primary_ref: primary_creator_category_id
            ? (refOf.get(primary_creator_category_id) ?? '?')
            : null,
          links: creator_categories
            .map((l) => refOf.get(l.creator_category_id) ?? '?')
            .sort(),
        }),
      ),
    }),
  );
}

/** Columns the import must leave empty, counted over a creator's rows. */
export async function forbiddenColumnCounts(
  prisma: PrismaClient,
  creatorId: string,
): Promise<Record<string, number>> {
  const one = async (sqlText: string) => {
    const rows = await prisma.$queryRawUnsafe<{ n: bigint }[]>(
      sqlText,
      creatorId,
    );
    return Number(rows[0].n);
  };
  const variants = `FROM "ProductVariant" v JOIN "Product" p ON p."id" = v."product_id" WHERE p."creator_id" = $1`;
  const products = `FROM "Product" p WHERE p."creator_id" = $1`;
  return {
    variant_sku: await one(
      `SELECT count(*) AS n ${variants} AND v."sku" IS NOT NULL`,
    ),
    variant_compare_at: await one(
      `SELECT count(*) AS n ${variants} AND v."compare_at_price" IS NOT NULL`,
    ),
    variant_stock: await one(
      `SELECT count(*) AS n ${variants} AND v."stock_quantity" IS NOT NULL`,
    ),
    variant_price: await one(
      `SELECT count(*) AS n ${variants} AND v."price_adjustment" <> 0`,
    ),
    product_sku: await one(
      `SELECT count(*) AS n ${products} AND p."sku" IS NOT NULL`,
    ),
    product_cost: await one(
      `SELECT count(*) AS n ${products} AND p."cost_price" IS NOT NULL`,
    ),
    product_compare_at: await one(
      `SELECT count(*) AS n ${products} AND p."compare_at_price" IS NOT NULL`,
    ),
    product_gtin: await one(
      `SELECT count(*) AS n ${products} AND p."gtin" IS NOT NULL`,
    ),
    product_stock: await one(
      `SELECT count(*) AS n ${products} AND p."stock_quantity" IS NOT NULL`,
    ),
    product_weight: await one(
      `SELECT count(*) AS n ${products} AND p."weight" IS NOT NULL`,
    ),
    product_price: await one(
      `SELECT count(*) AS n ${products} AND p."base_price" <> 0`,
    ),
  };
}

/** Every key of a JSON value, at any depth. */
export function jsonKeys(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const v of value) jsonKeys(v, out);
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      jsonKeys(v, out);
    }
  }
  return out;
}

/** Keys an apply report, an issue or a progress row must never hold (R14). */
export const MONEY_KEYS = [
  'cost',
  'cost_amount',
  'cost_price',
  'cost_currency',
  'price_base_amount',
  'price_detail',
  'base_price',
  'price_adjustment',
  'ean',
];

export interface StatementRecorder {
  /** Statements since the last `take()`, with their bound parameters. */
  take(): { query: string; params: string }[];
}

/**
 * Records every statement of the client together with its parameters (the
 * guarded client's own log keeps the SQL text only). The parameters are
 * ids and values of the spec's own invented rows.
 */
export function recordStatements(prisma: PrismaClient): StatementRecorder {
  let seen: { query: string; params: string }[] = [];
  (
    prisma as unknown as {
      $on(
        event: 'query',
        cb: (e: { query: string; params: string }) => void,
      ): void;
    }
  ).$on('query', (e) => {
    seen.push({ query: e.query, params: e.params });
  });
  return {
    take() {
      const out = seen;
      seen = [];
      return out;
    },
  };
}
