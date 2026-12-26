/**
 * The one statement that answers a filtered product list from the listing
 * index: build state, total, page ids, every facet count and the facet
 * labels, as one jsonb value. Pure: it only assembles `Prisma.sql`.
 *
 * Safety: the statement text is assembled from the fixed fragments in this
 * file only. Every value of the request (ids, keys, numbers, the search
 * pattern or the ranked search ids, limit and offset) is a bound parameter; the ORDER BY comes from
 * the closed `ORDER` map, never from request text.
 *
 * Semantics (same as product-list-facets.ts `runFacets`): several values of
 * one facet are OR (array overlap), facets are AND, colour / size / stock
 * must hold on the same variant (`pair_keys`, the `*_in` arrays), and each
 * facet's counts apply every OTHER filter (one boolean per facet in the
 * materialized `base`, each count aggregates with the others' flags).
 */
import { Prisma } from '@prisma/client';

/** Separator of a colour + size pair key (U+001F, never in a facet key). */
export const PAIR_SEPARATOR = '\u001f';

export type ListingOrder =
  | { kind: 'created' }
  | { kind: 'price_asc' }
  | { kind: 'price_desc' }
  /**
   * `locale`: the request locale ('' = none). The ranks of that locale are
   * used when the store has them, else the ranks built without a locale.
   */
  | { kind: 'name'; locale: string; storeId: string }
  /** Drag order of a MANUAL base collection (read live from the link table). */
  | { kind: 'manual'; collectionId: string }
  /**
   * Search relevance (smart_search app): position in `ids`, the ranked ids
   * of the search answer (product-list-query.ts compareRelevance).
   */
  | { kind: 'relevance'; ids: string[] };

export interface ListingSqlInput {
  storeId: string;
  /** 'base' or a Market id. */
  marketKey: string;
  /** Link ids of the base collection (own id, or its tags); null = none. */
  baseLinks: string[] | null;
  categoryId: string | null;
  /** ILIKE pattern of the search; null = none. */
  searchPattern: string | null;
  /**
   * Ranked product ids of the smart_search app; null or absent = none.
   * When set, the caller passes `searchPattern: null`: the ids replace the
   * title search. Empty = a search that matches nothing.
   */
  searchIds?: string[] | null;
  /**
   * Link ids of the selected public collections; null = no `collection`
   * filter. Empty = a filter that matches nothing.
   */
  selectedLinks: string[] | null;
  types: string[];
  priceMin?: number;
  priceMax?: number;
  colors: string[];
  sizes: string[];
  inStock: boolean;
  order: ListingOrder;
  limit: number;
  offset: number;
  /** Also answer the facet counts and labels. */
  facets: boolean;
  /** `match_tags` of each public TAGS collection (facets only). */
  tagCollections: string[][];
  /** Locales of the facet labels to return ('' = as typed). */
  labelLocales: string[];
}

const TRUE = Prisma.sql`true`;
const textArray = (values: string[]) => Prisma.sql`${values}::text[]`;

/** Cross product of the chosen colours and sizes as pair keys. */
export function pairKeys(colors: string[], sizes: string[]): string[] {
  const out: string[] = [];
  for (const c of colors)
    for (const s of sizes) out.push(c + PAIR_SEPARATOR + s);
  return out;
}

const TAIL = Prisma.sql`m.created_at DESC, m.product_id COLLATE "C" ASC`;

/** Closed map of the orders (see product-list-query.ts comparators). */
function orderOf(order: ListingOrder): { join: Prisma.Sql; by: Prisma.Sql } {
  switch (order.kind) {
    case 'price_asc':
      return { join: Prisma.empty, by: Prisma.sql`m.price ASC, ${TAIL}` };
    case 'price_desc':
      return { join: Prisma.empty, by: Prisma.sql`m.price DESC, ${TAIL}` };
    case 'name':
      return {
        join:
          order.locale === ''
            ? Prisma.sql`LEFT JOIN "SupplierListingTitle" t ON t.product_id = m.product_id AND t.locale = ''`
            : Prisma.sql`LEFT JOIN "SupplierListingTitle" t ON t.product_id = m.product_id AND t.locale = (CASE WHEN ${order.locale} = ANY(COALESCE((SELECT rs.locales FROM "SupplierListingState" rs WHERE rs.store_id = ${order.storeId}), '{}'::text[])) THEN ${order.locale} ELSE '' END)`,
        by: Prisma.sql`t.name_rank ASC NULLS LAST, ${TAIL}`,
      };
    case 'manual':
      return {
        join: Prisma.sql`LEFT JOIN "ProductCreatorCategory" l ON l.product_id = m.product_id AND l.creator_category_id = ${order.collectionId}`,
        by: Prisma.sql`COALESCE(l.sort_order, 2147483647) ASC, ${TAIL}`,
      };
    case 'relevance':
      return {
        join: Prisma.empty,
        by: Prisma.sql`array_position(${textArray(order.ids)}, m.product_id) ASC NULLS LAST, ${TAIL}`,
      };
    default:
      return { join: Prisma.empty, by: TAIL };
  }
}

export function buildListingStatement(input: ListingSqlInput): Prisma.Sql {
  const colorOn = input.colors.length > 0;
  const sizeOn = input.sizes.length > 0;

  const pColl =
    input.selectedLinks === null
      ? TRUE
      : Prisma.sql`(i.link_ids && ${textArray(input.selectedLinks)})`;
  const pType =
    input.types.length === 0
      ? TRUE
      : Prisma.sql`(i.category_key = ANY(${textArray(input.types)}))`;
  const pPrice =
    input.priceMin === undefined && input.priceMax === undefined
      ? TRUE
      : input.priceMin !== undefined && input.priceMax !== undefined
        ? Prisma.sql`(pr.price >= ${input.priceMin}::numeric AND pr.price <= ${input.priceMax}::numeric)`
        : input.priceMin !== undefined
          ? Prisma.sql`(pr.price >= ${input.priceMin}::numeric)`
          : Prisma.sql`(pr.price <= ${input.priceMax}::numeric)`;

  // Colour / size / stock on the same variant.
  const options = (stock: boolean): Prisma.Sql => {
    if (colorOn && sizeOn) {
      const pairs = textArray(pairKeys(input.colors, input.sizes));
      return stock
        ? Prisma.sql`(i.pair_keys_in && ${pairs})`
        : Prisma.sql`(i.pair_keys && ${pairs})`;
    }
    if (colorOn) {
      const colors = textArray(input.colors);
      return stock
        ? Prisma.sql`(i.color_keys_in && ${colors})`
        : Prisma.sql`(i.color_keys && ${colors})`;
    }
    if (sizeOn) {
      const sizes = textArray(input.sizes);
      return stock
        ? Prisma.sql`(i.size_keys_in && ${sizes})`
        : Prisma.sql`(i.size_keys && ${sizes})`;
    }
    return stock ? Prisma.sql`i.in_stock` : TRUE;
  };
  const oFull = options(input.inStock);
  const oStock = options(true);

  const baseWhere: Prisma.Sql[] = [Prisma.sql`i.store_id = ${input.storeId}`];
  if (input.baseLinks !== null) {
    baseWhere.push(Prisma.sql`i.link_ids && ${textArray(input.baseLinks)}`);
  }
  if (input.categoryId !== null) {
    baseWhere.push(Prisma.sql`i.category_id = ${input.categoryId}`);
  }
  if (input.searchPattern !== null) {
    baseWhere.push(
      Prisma.sql`EXISTS (SELECT 1 FROM "SupplierListingTitle" st WHERE st.product_id = i.product_id AND st.title ILIKE ${input.searchPattern})`,
    );
  }

  if (input.searchIds != null) {
    baseWhere.push(
      Prisma.sql`i.product_id = ANY(${textArray(input.searchIds)})`,
    );
  }

  const { join, by } = orderOf(input.order);

  const parts: Prisma.Sql[] = [
    Prisma.sql`'state', (SELECT jsonb_build_object('status', s.status, 'markets', s.markets, 'locales', s.locales) FROM "SupplierListingState" s WHERE s.store_id = ${input.storeId})`,
    Prisma.sql`'total', (SELECT count(*) FROM matched)`,
    Prisma.sql`'ids', (SELECT to_jsonb(ARRAY(SELECT m.product_id FROM matched m ${join} ORDER BY ${by} LIMIT ${input.limit} OFFSET ${input.offset})))`,
  ];

  if (input.facets) {
    const colorCounts = sizeOn
      ? Prisma.sql`(SELECT jsonb_object_agg(s.k, s.n) FROM (SELECT x.k, count(*) AS n FROM base b CROSS JOIN LATERAL (SELECT DISTINCT split_part(p, chr(31), 1) AS k FROM unnest(${input.inStock ? Prisma.sql`b.pair_keys_in` : Prisma.sql`b.pair_keys`}) p WHERE split_part(p, chr(31), 2) = ANY(${textArray(input.sizes)}) AND split_part(p, chr(31), 1) <> '') x WHERE b.p_coll AND b.p_type AND b.p_price GROUP BY x.k) s)`
      : Prisma.sql`(SELECT jsonb_object_agg(s.k, s.n) FROM (SELECT k, count(*) AS n FROM base, unnest(${input.inStock ? Prisma.sql`color_keys_in` : Prisma.sql`color_keys`}) k WHERE p_coll AND p_type AND p_price GROUP BY k) s)`;
    const sizeCounts = colorOn
      ? Prisma.sql`(SELECT jsonb_object_agg(s.k, s.n) FROM (SELECT x.k, count(*) AS n FROM base b CROSS JOIN LATERAL (SELECT DISTINCT split_part(p, chr(31), 2) AS k FROM unnest(${input.inStock ? Prisma.sql`b.pair_keys_in` : Prisma.sql`b.pair_keys`}) p WHERE split_part(p, chr(31), 1) = ANY(${textArray(input.colors)}) AND split_part(p, chr(31), 2) <> '') x WHERE b.p_coll AND b.p_type AND b.p_price GROUP BY x.k) s)`
      : Prisma.sql`(SELECT jsonb_object_agg(s.k, s.n) FROM (SELECT k, count(*) AS n FROM base, unnest(${input.inStock ? Prisma.sql`size_keys_in` : Prisma.sql`size_keys`}) k WHERE p_coll AND p_type AND p_price GROUP BY k) s)`;
    const tagPairs = input.tagCollections.map((tags) => {
      const t = textArray(tags);
      return Prisma.sql`count(*) FILTER (WHERE link_ids && ${t}), count(*) FILTER (WHERE link_ids && ${t} AND p_type AND p_price AND o_full)`;
    });
    parts.push(
      Prisma.sql`'links', (SELECT jsonb_object_agg(s.k, jsonb_build_array(s.nb, s.n)) FROM (SELECT k, count(*) AS nb, count(*) FILTER (WHERE p_type AND p_price AND o_full) AS n FROM base, unnest(link_ids) k GROUP BY k) s)`,
      tagPairs.length
        ? // An ARRAY constructor: no limit on the number of TAGS collections.
          Prisma.sql`'tags', (SELECT to_jsonb(ARRAY[${Prisma.join(tagPairs, ', ')}]) FROM base)`
        : Prisma.sql`'tags', '[]'::jsonb`,
      Prisma.sql`'types', (SELECT jsonb_object_agg(s.category_id, jsonb_build_array(s.nb, s.n)) FROM (SELECT category_id, count(*) AS nb, count(*) FILTER (WHERE p_coll AND p_price AND o_full) AS n FROM base WHERE category_id IS NOT NULL GROUP BY category_id) s)`,
      Prisma.sql`'color_all', (SELECT to_jsonb(ARRAY(SELECT DISTINCT k FROM base, unnest(color_keys) k ORDER BY k)))`,
      Prisma.sql`'colors', ${colorCounts}`,
      Prisma.sql`'size_all', (SELECT to_jsonb(ARRAY(SELECT DISTINCT k FROM base, unnest(size_keys) k ORDER BY k)))`,
      Prisma.sql`'sizes', ${sizeCounts}`,
      Prisma.sql`'price', (SELECT jsonb_build_array(min(price), max(price)) FROM base WHERE p_coll AND p_type AND o_full)`,
      Prisma.sql`'in_stock', (SELECT count(*) FROM base WHERE p_coll AND p_type AND p_price AND o_stock)`,
      Prisma.sql`'labels', (SELECT jsonb_agg(jsonb_build_array(f.dim, f.key, f.locale, f.label, f.swatch, f.swatch2)) FROM "SupplierListingFacetValue" f WHERE f.store_id = ${input.storeId} AND f.locale = ANY(${textArray(input.labelLocales)}))`,
    );
  }

  return Prisma.sql`WITH base AS MATERIALIZED (
  SELECT i.product_id, i.product_created_at AS created_at, i.category_id, i.in_stock,
         i.link_ids, i.color_keys, i.size_keys, i.pair_keys,
         i.color_keys_in, i.size_keys_in, i.pair_keys_in,
         pr.price,
         ${pColl} AS p_coll,
         ${pType} AS p_type,
         ${pPrice} AS p_price,
         ${oFull} AS o_full,
         ${oStock} AS o_stock
  FROM "SupplierListingItem" i
  JOIN "SupplierListingPrice" pr
    ON pr.product_id = i.product_id AND pr.market_key = ${input.marketKey} AND NOT pr.hidden
  WHERE ${Prisma.join(baseWhere, ' AND ')}
),
matched AS (
  SELECT product_id, price, created_at FROM base
  WHERE p_coll AND p_type AND p_price AND o_full
)
SELECT jsonb_build_object(
  ${Prisma.join(parts, ',\n  ')}
) AS answer`;
}

/** The jsonb value of the statement. */
export interface ListingSqlAnswer {
  state: {
    status: string;
    markets: Record<string, { fp?: string } | undefined> | null;
    locales: string[] | null;
  } | null;
  total: number;
  ids: string[];
  links?: Record<string, [number, number]> | null;
  tags?: number[];
  types?: Record<string, [number, number]> | null;
  color_all?: string[];
  colors?: Record<string, number> | null;
  size_all?: string[];
  sizes?: Record<string, number> | null;
  price?: [number | null, number | null];
  in_stock?: number;
  labels?:
    | [string, string, string, string, string | null, string | null][]
    | null;
}
