import { randomUUID } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { MarketsContextService } from '../../markets/markets-context.service';
import {
  MarketPricingService,
  type ProductMarketRows,
} from '../../markets/market-pricing.service';
import type { MarketContext } from '../../markets/market-context';
import { facetKey } from '../../storefront/product-list-facets';
import { compareName, type ListKey } from '../../storefront/product-list-query';
import {
  BASE_MARKET_KEY,
  NO_LOCALE,
  buildProductEntry,
  buildTitleRows,
  marketFingerprint,
  type FacetLabelCandidate,
} from './listing-index.rows';

/**
 * Writer of the listing index of a `supplier_sync` store (plans/
 * namez-business/LISTING-FIX-DESIGN.md, section 9).
 *
 * Triggers: the supplier sync (per product batch `rebuildProducts`, at the
 * end of a run `refreshRanks`), a reprice run (`rebuildPrices`) and an
 * explicit rebuild (`rebuildStore`). Dashboard edits are not a trigger, by
 * owner decision: filters lag behind a manual edit until the next rebuild.
 *
 * It writes the five SupplierListing* tables only. Every existing table is
 * read-only here: it never writes Product, ProductVariant (so never `sku`),
 * `cost_price` or anything else, and it selects neither `sku` nor
 * `cost_price`.
 *
 * Plain constructor arguments, so a script can build it without the HTTP
 * application.
 */

const WALK_BATCH = 100;
const PRICE_BATCH = 500;

export const LISTING_STATE_BUILDING = 'BUILDING';
export const LISTING_STATE_READY = 'READY';

const productSelect = {
  id: true,
  created_at: true,
  updated_at: true,
  base_price: true,
  compare_at_price: true,
  track_inventory: true,
  stock_quantity: true,
  category_id: true,
  variant_option_config: true,
  variants: {
    where: { is_active: true },
    select: { options: true, stock_quantity: true, is_active: true },
  },
  creator_categories: { select: { creator_category_id: true } },
  translations: {
    select: { locale: true, title: true, variant_option_labels: true },
  },
} satisfies Prisma.ProductSelect;

type SourceRow = Prisma.ProductGetPayload<{ select: typeof productSelect }>;

const priceSelect = {
  id: true,
  base_price: true,
  compare_at_price: true,
} satisfies Prisma.ProductSelect;

type PriceSourceRow = Prisma.ProductGetPayload<{ select: typeof priceSelect }>;

interface StoreScope {
  storeId: string;
  creatorId: string;
  /** Locales the store itself names (primary, secondary, market locales). */
  locales: string[];
  /** Every market of the store that can be priced (app on), DRAFT included. */
  markets: MarketContext[];
}

/** Newest-first choice of a facet label and, separately, of its swatch. */
interface LabelPick extends FacetLabelCandidate {
  at: number;
  id: string;
  swatchAt?: number;
  swatchId?: string;
}

/** (created_at, id) of `a` comes before `b` in "newest first, then id". */
const isNewer = (
  at: number,
  id: string,
  thanAt: number | undefined,
  thanId: string | undefined,
) =>
  thanAt === undefined ||
  thanId === undefined ||
  at > thanAt ||
  (at === thanAt && id < thanId);

export interface MarketStateEntry {
  /** marketFingerprint at build time. */
  fp: string;
  built_at: string;
}

export interface ListingRebuildResult {
  storeId: string;
  buildId: string;
  products: number;
  removed: number;
  markets: string[];
  locales: string[];
  ms: { total: number; walk: number; labels: number; ranks: number };
}

const yieldToEventLoop = () =>
  new Promise<void>((resolve) => setImmediate(resolve));

@Injectable()
export class ListingIndexRebuildService {
  private readonly logger = new Logger(ListingIndexRebuildService.name);
  /** One full rebuild per store at a time in this process. */
  private readonly running = new Map<string, Promise<ListingRebuildResult>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly markets: MarketsContextService,
    private readonly marketPricing: MarketPricingService,
  ) {}

  // ── Public API ────────────────────────────────────────────────────────

  /**
   * Rebuilds the whole index of a store: every PUBLISHED product, its
   * prices in every market, titles, facet labels and name ranks; rows of
   * products that are no longer listed are removed. The state is BUILDING
   * during the first build only (a READY index keeps answering while it is
   * refreshed) and READY at the end.
   */
  rebuildStore(storeId: string): Promise<ListingRebuildResult> {
    const active = this.running.get(storeId);
    if (active) return active;
    const run = this.runRebuildStore(storeId).finally(() => {
      this.running.delete(storeId);
    });
    this.running.set(storeId, run);
    return run;
  }

  /**
   * Re-indexes the given products of a store (the sync calls it per batch):
   * the same rows a full rebuild writes for them. Ids that are no longer
   * listed (unpublished, deleted, another store's) lose their rows. Missing
   * facet labels are added; name ranks are marked dirty (`refreshRanks`).
   */
  async rebuildProducts(
    storeId: string,
    productIds: string[],
  ): Promise<{ indexed: number; removed: number }> {
    const ids = [...new Set(productIds)];
    if (!ids.length) return { indexed: 0, removed: 0 };
    const scope = await this.scopeOf(storeId);
    const state = await this.prisma.supplierListingState.findUnique({
      where: { store_id: storeId },
      select: { build_id: true, locales: true },
    });
    if (!state) await this.markBuilding(storeId);
    const buildId = state?.build_id ?? randomUUID();
    let indexed = 0;
    let removed = 0;
    const picks = new Map<string, LabelPick>();
    for (let i = 0; i < ids.length; i += WALK_BATCH) {
      const part = ids.slice(i, i + WALK_BATCH);
      const rows = await this.prisma.product.findMany({
        where: {
          id: { in: part },
          creator_id: scope.creatorId,
          status: 'PUBLISHED',
        },
        select: productSelect,
      });
      const locales = this.localesFor(scope, state?.locales ?? [], rows);
      await this.writeBatch(scope, buildId, locales, rows, picks);
      indexed += rows.length;
      const listed = new Set(rows.map((r) => r.id));
      const gone = part.filter((id) => !listed.has(id));
      if (gone.length) {
        removed += await this.prisma.$executeRaw(
          Prisma.sql`DELETE FROM "SupplierListingItem" WHERE "store_id" = ${storeId} AND "product_id" = ANY(${gone}::text[])`,
        );
      }
      await yieldToEventLoop();
    }
    if (picks.size) {
      await this.prisma.supplierListingFacetValue.createMany({
        data: [...picks.values()].map((p) => this.labelRow(storeId, p)),
        skipDuplicates: true,
      });
    }
    await this.prisma.supplierListingState.updateMany({
      where: { store_id: storeId },
      data: { ranks_dirty: true },
    });
    return { indexed, removed };
  }

  /**
   * Recomputes the name ranks of the store: per locale the position of each
   * listed product under the storefront's `compareName` (Intl.Collator), so
   * `sort=name` in SQL gives the order of the in-memory listing. One
   * set-based update per locale, changed rows only.
   */
  async refreshRanks(storeId: string): Promise<{ locales: string[] }> {
    const rows = await this.prisma.$queryRaw<
      {
        product_id: string;
        locale: string;
        sort_title: string;
        created_at: Date;
      }[]
    >(
      Prisma.sql`SELECT t."product_id", t."locale", t."sort_title", i."product_created_at" AS created_at
        FROM "SupplierListingTitle" t
        JOIN "SupplierListingItem" i ON i."product_id" = t."product_id"
        WHERE t."store_id" = ${storeId}`,
    );
    const byLocale = new Map<string, ListKey[]>();
    for (const r of rows) {
      const list = byLocale.get(r.locale) ?? [];
      list.push({
        kind: 'p',
        id: r.product_id,
        created_at: r.created_at,
        price: 0,
        title: r.sort_title,
      });
      byLocale.set(r.locale, list);
    }
    for (const [locale, keys] of byLocale) {
      keys.sort(compareName(locale || undefined));
      const ranks = keys.map((k, i) => ({ product_id: k.id, rank: i }));
      await this.prisma.$executeRaw(
        Prisma.sql`UPDATE "SupplierListingTitle" t SET "name_rank" = r."rank"
          FROM jsonb_to_recordset(${JSON.stringify(ranks)}::jsonb) AS r("product_id" text, "rank" integer)
          WHERE t."product_id" = r."product_id" AND t."locale" = ${locale}
            AND t."name_rank" IS DISTINCT FROM r."rank"`,
      );
      await yieldToEventLoop();
    }
    // Only a locale that has a title row for EVERY listed product is
    // published: a partial rebuild can introduce a locale for its own batch
    // only, and `sort=name` in such a locale would rank the other products
    // last. An unpublished locale sorts by the ranks built without a locale
    // until a full rebuild completes it.
    const [{ n: listed }] = await this.prisma.$queryRaw<{ n: number }[]>(
      Prisma.sql`SELECT count(*)::int AS n FROM "SupplierListingItem" WHERE "store_id" = ${storeId}`,
    );
    const locales = [...byLocale.entries()]
      .filter(([locale, keys]) => locale === NO_LOCALE || keys.length >= listed)
      .map(([locale]) => locale)
      .sort();
    await this.prisma.supplierListingState.updateMany({
      where: { store_id: storeId },
      data: { ranks_dirty: false, locales },
    });
    return { locales };
  }

  /**
   * Rewrites the price rows of one market (`marketKey` = 'base' or a Market
   * id) or of all of them, and stores the market's pricing fingerprint. The
   * reprice run and the read-time self-heal call it.
   */
  async rebuildPrices(
    storeId: string,
    marketKey?: string,
  ): Promise<{ markets: string[]; products: number }> {
    const scope = await this.scopeOf(storeId);
    const targets: (MarketContext | null)[] = [null, ...scope.markets].filter(
      (m) =>
        marketKey === undefined || (m?.id ?? BASE_MARKET_KEY) === marketKey,
    );
    if (!targets.length) return { markets: [], products: 0 };
    let products = 0;
    let cursor: string | undefined;
    for (;;) {
      const rows: PriceSourceRow[] = await this.prisma.product.findMany({
        where: {
          creator_id: scope.creatorId,
          status: 'PUBLISHED',
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        select: priceSelect,
        orderBy: { id: 'asc' },
        take: PRICE_BATCH,
      });
      if (!rows.length) break;
      cursor = rows[rows.length - 1].id;
      const priceRows = await this.priceRows(scope.storeId, targets, rows);
      // Only products that are in the index get price rows (foreign key).
      await this.prisma.$executeRaw(this.upsertPrices(priceRows, true));
      products += rows.length;
      await yieldToEventLoop();
      if (rows.length < PRICE_BATCH) break;
    }
    await this.stampMarkets(storeId, targets);
    return {
      markets: targets.map((m) => m?.id ?? BASE_MARKET_KEY),
      products,
    };
  }

  // ── Full rebuild ──────────────────────────────────────────────────────

  private async runRebuildStore(
    storeId: string,
  ): Promise<ListingRebuildResult> {
    const started = Date.now();
    const buildId = randomUUID();
    try {
      const scope = await this.scopeOf(storeId);
      await this.markBuilding(storeId);
      // Database clock at the start of the run (the clock `indexed_at` is
      // stamped with), as text so no client time zone is involved.
      const [{ t: runStart }] = await this.prisma.$queryRaw<{ t: string }[]>(
        Prisma.sql`SELECT to_char(CURRENT_TIMESTAMP::timestamp(3), 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS t`,
      );
      const translated = await this.prisma.productTranslation.findMany({
        where: {
          product: { creator_id: scope.creatorId, status: 'PUBLISHED' },
        },
        distinct: ['locale'],
        select: { locale: true },
      });
      const locales = [
        ...new Set([
          NO_LOCALE,
          ...scope.locales,
          ...translated.map((t) => t.locale),
        ]),
      ];

      const picks = new Map<string, LabelPick>();
      let products = 0;
      let cursor: string | undefined;
      for (;;) {
        const rows: SourceRow[] = await this.prisma.product.findMany({
          where: {
            creator_id: scope.creatorId,
            status: 'PUBLISHED',
            ...(cursor ? { id: { gt: cursor } } : {}),
          },
          select: productSelect,
          orderBy: { id: 'asc' },
          take: WALK_BATCH,
        });
        if (!rows.length) break;
        cursor = rows[rows.length - 1].id;
        await this.writeBatch(scope, buildId, locales, rows, picks);
        products += rows.length;
        // The walk is CPU work in this process: let requests through.
        await yieldToEventLoop();
        if (rows.length < WALK_BATCH) break;
      }
      const walked = Date.now();

      // Sweep: rows this run did not write belong to products that are no
      // longer listed (prices and titles cascade). Rows written since the
      // run started by someone else (`rebuildProducts` of a sync batch, in
      // this or another process, stamps the previous build id) are fresh
      // and stay.
      const removed = await this.prisma.$executeRaw(
        Prisma.sql`DELETE FROM "SupplierListingItem" WHERE "store_id" = ${storeId} AND "build_id" <> ${buildId} AND "indexed_at" < ${runStart}::timestamp(3)`,
      );
      await this.prisma.$transaction([
        this.prisma.supplierListingFacetValue.deleteMany({
          where: { store_id: storeId },
        }),
        this.prisma.supplierListingFacetValue.createMany({
          data: [...picks.values()].map((p) => this.labelRow(storeId, p)),
        }),
      ]);
      const labelled = Date.now();

      await this.refreshRanks(storeId);
      const ranked = Date.now();

      const now = new Date();
      const markets: Record<string, MarketStateEntry> = {};
      for (const m of [null, ...scope.markets]) {
        markets[m?.id ?? BASE_MARKET_KEY] = {
          fp: marketFingerprint(m),
          built_at: now.toISOString(),
        };
      }
      await this.prisma.supplierListingState.update({
        where: { store_id: storeId },
        data: {
          status: LISTING_STATE_READY,
          build_id: buildId,
          product_count: products,
          built_at: now,
          ranks_dirty: false,
          locales: [...locales].sort(),
          markets: markets as unknown as Prisma.InputJsonValue,
          last_error: null,
        },
      });
      const result: ListingRebuildResult = {
        storeId,
        buildId,
        products,
        removed,
        markets: Object.keys(markets),
        locales: [...locales].sort(),
        ms: {
          total: Date.now() - started,
          walk: walked - started,
          labels: labelled - walked,
          ranks: ranked - labelled,
        },
      };
      this.logger.log(
        `Listing index of store ${storeId} rebuilt: ${products} products, ${removed} removed, ${result.ms.total} ms`,
      );
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `Listing index rebuild of store ${storeId} failed: ${message}`,
      );
      await this.prisma.supplierListingState
        .updateMany({
          where: { store_id: storeId },
          data: { last_error: message.slice(0, 1000) },
        })
        .catch(() => undefined);
      throw err;
    }
  }

  // ── Pieces ────────────────────────────────────────────────────────────

  /** Creates the state row as BUILDING; an existing row keeps its status. */
  private async markBuilding(storeId: string): Promise<void> {
    await this.prisma.supplierListingState.upsert({
      where: { store_id: storeId },
      create: { store_id: storeId, status: LISTING_STATE_BUILDING },
      update: {},
    });
  }

  private async scopeOf(storeId: string): Promise<StoreScope> {
    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: {
        id: true,
        creator_id: true,
        language_config: {
          select: { primary_locale: true, secondary_locales: true },
        },
        markets: { select: { key: true }, orderBy: { created_at: 'asc' } },
      },
    });
    if (!store) throw new Error(`Listing index: store ${storeId} not found`);
    const markets: MarketContext[] = [];
    for (const m of store.markets) {
      try {
        // `preview` lets a DRAFT market resolve (its preview host reads the
        // list too). Null = the markets app is off: requests then carry no
        // market context and only the base prices are read.
        const ctx = await this.markets.resolve(storeId, m.key, {
          preview: true,
        });
        if (ctx) markets.push(ctx);
      } catch (err) {
        // A market without a usable rate cannot be listed either.
        this.logger.warn(
          `Listing index: market "${m.key}" of store ${storeId} is skipped: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    const locales = new Set<string>();
    if (store.language_config) {
      locales.add(store.language_config.primary_locale);
      for (const l of store.language_config.secondary_locales) locales.add(l);
    }
    for (const m of markets) {
      locales.add(m.defaultLocale);
      for (const l of m.locales) locales.add(l);
    }
    return {
      storeId,
      creatorId: store.creator_id,
      locales: [...locales].filter(Boolean),
      markets,
    };
  }

  /** Locales of a partial rebuild: the built ones plus what the rows add. */
  private localesFor(
    scope: StoreScope,
    built: string[],
    rows: SourceRow[],
  ): string[] {
    const out = new Set<string>([NO_LOCALE, ...built, ...scope.locales]);
    for (const r of rows) for (const t of r.translations) out.add(t.locale);
    return [...out];
  }

  /** Listed price of each product in each target market. */
  private async priceRows(
    storeId: string,
    targets: (MarketContext | null)[],
    rows: PriceSourceRow[],
  ) {
    const marketIds = targets.flatMap((m) => (m ? [m.id] : []));
    const overrides = new Map<string, ProductMarketRows>();
    if (marketIds.length && rows.length) {
      // Product-level rows only: the listed price never reads a variant row.
      const found = await this.prisma.productMarketPrice.findMany({
        where: {
          market_id: { in: marketIds },
          product_id: { in: rows.map((r) => r.id) },
          variant_id: null,
        },
        select: {
          market_id: true,
          product_id: true,
          price: true,
          compare_at_price: true,
          available: true,
        },
      });
      for (const o of found) {
        overrides.set(`${o.market_id}:${o.product_id}`, {
          product: {
            price: o.price == null ? null : Number(o.price),
            compare_at_price:
              o.compare_at_price == null ? null : Number(o.compare_at_price),
            available: o.available,
          },
          variants: new Map(),
        });
      }
    }
    const out: {
      product_id: string;
      market_key: string;
      store_id: string;
      price: number;
      hidden: boolean;
    }[] = [];
    for (const p of rows) {
      const base = Number(p.base_price);
      for (const m of targets) {
        if (!m) {
          out.push({
            product_id: p.id,
            market_key: BASE_MARKET_KEY,
            store_id: storeId,
            price: base,
            hidden: false,
          });
          continue;
        }
        // The storefront's own pricing function: same price, same hiding.
        const priced = this.marketPricing.priceProduct(
          m,
          {
            id: p.id,
            base_price: base,
            compare_at_price: p.compare_at_price
              ? Number(p.compare_at_price)
              : null,
            variants: [],
          },
          overrides.get(`${m.id}:${p.id}`),
        );
        out.push({
          product_id: p.id,
          market_key: m.id,
          store_id: storeId,
          price: priced.base_price,
          hidden: priced.hidden,
        });
      }
    }
    return out;
  }

  /** Index rows of a batch of products, in one transaction. */
  private async writeBatch(
    scope: StoreScope,
    buildId: string,
    locales: string[],
    rows: SourceRow[],
    picks: Map<string, LabelPick>,
  ): Promise<void> {
    if (!rows.length) return;
    const categoryKeys = await this.categoryKeys(rows);
    const items: Record<string, unknown>[] = [];
    const titles: Record<string, unknown>[] = [];
    for (const p of rows) {
      const entry = buildProductEntry({
        id: p.id,
        created_at: p.created_at,
        category_id: p.category_id,
        track_inventory: p.track_inventory,
        stock_quantity: p.stock_quantity,
        variant_option_config: p.variant_option_config,
        variants: p.variants,
        links: p.creator_categories.map((l) => l.creator_category_id),
        translations: p.translations,
      });
      items.push({
        product_id: p.id,
        store_id: scope.storeId,
        product_created_at: p.created_at.toISOString(),
        category_id: p.category_id,
        category_key: p.category_id
          ? (categoryKeys.get(p.category_id) ?? null)
          : null,
        ...entry.arrays,
        link_ids: p.creator_categories.map((l) => l.creator_category_id),
        build_id: buildId,
        source_updated_at: p.updated_at.toISOString(),
      });
      for (const t of buildTitleRows(p.translations, locales)) {
        titles.push({ product_id: p.id, store_id: scope.storeId, ...t });
      }
      // Facet labels: the newest product that carries the key decides
      // (created_at descending, then id), so the choice is deterministic.
      const at = p.created_at.getTime();
      for (const c of entry.labels) {
        const k = `${c.dim}\n${c.locale}\n${c.key}`;
        let pick = picks.get(k);
        if (!pick) {
          pick = { ...c, swatch: undefined, swatch2: undefined, at, id: p.id };
          picks.set(k, pick);
        } else if (isNewer(at, p.id, pick.at, pick.id)) {
          pick.label = c.label;
          pick.at = at;
          pick.id = p.id;
        }
        // The swatch comes from the newest product that sets one.
        if (c.swatch && isNewer(at, p.id, pick.swatchAt, pick.swatchId)) {
          pick.swatch = c.swatch;
          pick.swatch2 = c.swatch2;
          pick.swatchAt = at;
          pick.swatchId = p.id;
        }
      }
    }
    const prices = await this.priceRows(
      scope.storeId,
      [null, ...scope.markets],
      rows,
    );
    const ids = rows.map((r) => r.id);
    const marketKeys = [BASE_MARKET_KEY, ...scope.markets.map((m) => m.id)];
    await this.prisma.$transaction([
      this.prisma.$executeRaw(this.upsertItems(items)),
      this.prisma.$executeRaw(
        Prisma.sql`DELETE FROM "SupplierListingPrice" WHERE "product_id" = ANY(${ids}::text[]) AND "market_key" <> ALL(${marketKeys}::text[])`,
      ),
      this.prisma.$executeRaw(
        Prisma.sql`DELETE FROM "SupplierListingTitle" WHERE "product_id" = ANY(${ids}::text[]) AND "locale" <> ALL(${locales}::text[])`,
      ),
      this.prisma.$executeRaw(this.upsertPrices(prices, false)),
      this.prisma.$executeRaw(this.upsertTitles(titles)),
    ]);
  }

  /** facetKey(slug) of the platform categories a batch uses. */
  private async categoryKeys(rows: SourceRow[]): Promise<Map<string, string>> {
    const ids = [
      ...new Set(
        rows.map((r) => r.category_id).filter((x): x is string => !!x),
      ),
    ];
    if (!ids.length) return new Map();
    const cats = await this.prisma.category.findMany({
      where: { id: { in: ids } },
      select: { id: true, slug: true },
    });
    return new Map(cats.map((c) => [c.id, facetKey(c.slug)]));
  }

  private labelRow(storeId: string, p: LabelPick) {
    return {
      store_id: storeId,
      dim: p.dim,
      key: p.key,
      locale: p.locale,
      label: p.label,
      swatch: p.locale === NO_LOCALE ? (p.swatch ?? null) : null,
      swatch2: p.locale === NO_LOCALE ? (p.swatch2 ?? null) : null,
    };
  }

  private async stampMarkets(
    storeId: string,
    targets: (MarketContext | null)[],
  ): Promise<void> {
    const state = await this.prisma.supplierListingState.findUnique({
      where: { store_id: storeId },
      select: { markets: true },
    });
    if (!state) return;
    const markets = {
      ...((state.markets ?? {}) as unknown as Record<string, MarketStateEntry>),
    };
    const built_at = new Date().toISOString();
    for (const m of targets) {
      markets[m?.id ?? BASE_MARKET_KEY] = {
        fp: marketFingerprint(m),
        built_at,
      };
    }
    await this.prisma.supplierListingState.update({
      where: { store_id: storeId },
      data: { markets: markets as unknown as Prisma.InputJsonValue },
    });
  }

  // ── Statements (values are one bound jsonb parameter each) ────────────

  private upsertItems(rows: Record<string, unknown>[]): Prisma.Sql {
    return Prisma.sql`INSERT INTO "SupplierListingItem"
      ("product_id", "store_id", "product_created_at", "category_id", "category_key",
       "has_variants", "in_stock", "link_ids", "color_keys", "size_keys", "pair_keys",
       "color_keys_in", "size_keys_in", "pair_keys_in", "build_id", "source_updated_at", "indexed_at")
      SELECT r."product_id", r."store_id", r."product_created_at", r."category_id", r."category_key",
             r."has_variants", r."in_stock", r."link_ids", r."color_keys", r."size_keys", r."pair_keys",
             r."color_keys_in", r."size_keys_in", r."pair_keys_in", r."build_id", r."source_updated_at", CURRENT_TIMESTAMP
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(
        "product_id" text, "store_id" text, "product_created_at" timestamp(3), "category_id" text, "category_key" text,
        "has_variants" boolean, "in_stock" boolean, "link_ids" text[], "color_keys" text[], "size_keys" text[], "pair_keys" text[],
        "color_keys_in" text[], "size_keys_in" text[], "pair_keys_in" text[], "build_id" text, "source_updated_at" timestamp(3))
      ON CONFLICT ("product_id") DO UPDATE SET
        "store_id" = EXCLUDED."store_id",
        "product_created_at" = EXCLUDED."product_created_at",
        "category_id" = EXCLUDED."category_id",
        "category_key" = EXCLUDED."category_key",
        "has_variants" = EXCLUDED."has_variants",
        "in_stock" = EXCLUDED."in_stock",
        "link_ids" = EXCLUDED."link_ids",
        "color_keys" = EXCLUDED."color_keys",
        "size_keys" = EXCLUDED."size_keys",
        "pair_keys" = EXCLUDED."pair_keys",
        "color_keys_in" = EXCLUDED."color_keys_in",
        "size_keys_in" = EXCLUDED."size_keys_in",
        "pair_keys_in" = EXCLUDED."pair_keys_in",
        "build_id" = EXCLUDED."build_id",
        "source_updated_at" = EXCLUDED."source_updated_at",
        "indexed_at" = EXCLUDED."indexed_at"`;
  }

  /** `onlyIndexed`: skip products that have no item row (reprice path). */
  private upsertPrices(
    rows: Record<string, unknown>[],
    onlyIndexed: boolean,
  ): Prisma.Sql {
    const guard = onlyIndexed
      ? Prisma.sql`WHERE EXISTS (SELECT 1 FROM "SupplierListingItem" i WHERE i."product_id" = r."product_id")`
      : Prisma.empty;
    return Prisma.sql`INSERT INTO "SupplierListingPrice"
      ("product_id", "market_key", "store_id", "price", "hidden", "indexed_at")
      SELECT r."product_id", r."market_key", r."store_id", r."price", r."hidden", CURRENT_TIMESTAMP
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(
        "product_id" text, "market_key" text, "store_id" text, "price" numeric(14,3), "hidden" boolean)
      ${guard}
      ON CONFLICT ("product_id", "market_key") DO UPDATE SET
        "store_id" = EXCLUDED."store_id",
        "price" = EXCLUDED."price",
        "hidden" = EXCLUDED."hidden",
        "indexed_at" = EXCLUDED."indexed_at"`;
  }

  /** The stored rank is kept: `refreshRanks` rewrites what changed. */
  private upsertTitles(rows: Record<string, unknown>[]): Prisma.Sql {
    return Prisma.sql`INSERT INTO "SupplierListingTitle"
      ("product_id", "locale", "store_id", "title", "sort_title")
      SELECT r."product_id", r."locale", r."store_id", r."title", r."sort_title"
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(
        "product_id" text, "locale" varchar(10), "store_id" text, "title" text, "sort_title" text)
      ON CONFLICT ("product_id", "locale") DO UPDATE SET
        "store_id" = EXCLUDED."store_id",
        "title" = EXCLUDED."title",
        "sort_title" = EXCLUDED."sort_title"`;
  }
}
