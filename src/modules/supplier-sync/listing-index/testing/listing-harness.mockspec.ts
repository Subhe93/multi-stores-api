/*
 * Real service graph of the storefront product list on a guarded client:
 * StoreAppsService, MarketsContextService, MarketPricingService, TaxService
 * and StorefrontService exactly as the API builds them, minus the HTTP
 * layer, the LISTEN connections and the optional personalization /
 * designer / gate / shipping services (none of them issues a query on a
 * product list of the stores used here).
 *
 * `port` is whatever the caller binds to LISTING_INDEX_PORT (undefined = no
 * port, the service as it is without the supplier_sync module). The
 * constructor is called through a rest-args cast so this file also compiles
 * against a checkout that predates the port parameter (baseline recording).
 */
import type { PrismaClient } from '@prisma/client';
import type { PrismaService } from '../../../../prisma/prisma.service';
import type { RevalidationService } from '../../../../common/revalidation/revalidation.service';
import { StoreAppsService } from '../../../store-apps/store-apps.service';
import { MarketsContextService } from '../../../markets/markets-context.service';
import { MarketPricingService } from '../../../markets/market-pricing.service';
import { FxService } from '../../../markets/fx.service';
import { TaxService } from '../../../taxes/tax.service';
import { StorefrontService } from '../../../storefront/storefront.service';

export interface ListingServices {
  prisma: PrismaService;
  storeApps: StoreAppsService;
  markets: MarketsContextService;
  marketPricing: MarketPricingService;
  storefront: StorefrontService;
}

export type PortFactory = (s: Omit<ListingServices, 'storefront'>) => unknown;

/** A fresh graph: every cache is empty. */
export function buildListingServices(
  client: PrismaClient,
  portFactory?: PortFactory,
  /** Bound to PRODUCT_SEARCH_PORT (smart_search app); absent = no port. */
  searchPort?: unknown,
): ListingServices {
  const prisma = client as unknown as PrismaService;
  const revalidation = {
    revalidateStoreById: () => Promise.resolve(),
    revalidateStore: () => Promise.resolve(),
  } as unknown as RevalidationService;
  const storeApps = new StoreAppsService(prisma, revalidation);
  const fx = new FxService(prisma);
  const markets = new MarketsContextService(prisma, storeApps, fx);
  const marketPricing = new MarketPricingService(prisma);
  const tax = new TaxService(prisma);
  const port = portFactory?.({ prisma, storeApps, markets, marketPricing });
  const Ctor = StorefrontService as unknown as new (
    ...args: unknown[]
  ) => StorefrontService;
  const storefront = new Ctor(
    prisma,
    storeApps,
    markets,
    marketPricing,
    tax,
    undefined,
    undefined,
    undefined,
    undefined,
    port,
    searchPort,
  );
  return { prisma, storeApps, markets, marketPricing, storefront };
}

/** One request of the product list. */
export interface ListingRequest {
  name: string;
  filters: Record<string, unknown>;
  market?: string;
  preview?: boolean;
}

export function runListing(
  s: ListingServices,
  slug: string,
  r: ListingRequest,
): Promise<unknown> {
  return s.storefront.getProducts(slug, r.filters, r.market, r.preview);
}

/**
 * The request matrix of the isolation and parity specs: every mode, every
 * card value, each filter alone and all together, the five orders, a MANUAL
 * and a TAGS base collection, search, and (with `markets`) a converted and
 * a fixed-rule market.
 */
export function listingMatrix(opts: {
  markets: boolean;
  collectionId: string;
  categoryId: string;
}): ListingRequest[] {
  const out: ListingRequest[] = [];
  const add = (
    name: string,
    filters: Record<string, unknown>,
    market?: string,
    preview?: boolean,
  ) => out.push({ name, filters, market, preview });

  // Modes and card values, no filter.
  add('all', {});
  add('all card=1', { card: '1' });
  add('all card=2', { card: '2' });
  add('all card=x', { card: 'x' });
  add('limit', { limit: '5' });
  add('limit card=2', { limit: '5', card: '2' });
  add('paged p1', { page: '1', limit: '4' });
  add('paged p2 card=1', { page: '2', limit: '4', card: '1' });
  add('paged default size card=2', { page: '1', card: '2' });
  add('paged past the end', { page: '9', limit: '4' });
  // Orders.
  for (const sort of ['newest', 'price_asc', 'price_desc', 'name']) {
    add(`paged sort=${sort}`, { page: '1', limit: '6', sort, locale: 'sv' });
    add(`faceted sort=${sort}`, {
      page: '1',
      limit: '6',
      sort,
      locale: 'sv',
      facets: '1',
    });
  }
  add('paged sort=name en', {
    page: '1',
    limit: '20',
    sort: 'name',
    locale: 'en',
  });
  add('faceted sort=name en', {
    page: '1',
    limit: '20',
    sort: 'name',
    locale: 'en',
    in_stock: '1',
  });
  add('faceted sort=name de', {
    page: '1',
    limit: '20',
    sort: 'name',
    locale: 'de',
    facets: '1',
  });
  // Base collections, search, category.
  add('manual collection all', { creator_category: 'nyheter' });
  add('manual collection paged', {
    creator_category: 'nyheter',
    page: '1',
    limit: '3',
  });
  add('manual collection facets', {
    creator_category: 'nyheter',
    page: '1',
    limit: '3',
    facets: '1',
    card: '1',
  });
  add('manual collection facets p2', {
    creator_category: 'nyheter',
    page: '2',
    limit: '3',
    facets: '1',
  });
  add('manual collection by id', {
    creator_category_id: opts.collectionId,
    limit: '10',
    in_stock: '1',
  });
  add('tags collection', { creator_category: 'kampanj', page: '1' });
  add('tags collection facets', {
    creator_category: 'kampanj',
    page: '1',
    facets: '1',
    locale: 'sv',
  });
  add('unknown collection', {
    creator_category: 'nope',
    page: '1',
    facets: '1',
  });
  add('search', { search: 'tröja', page: '1' });
  add('search facets', {
    search: 'TRÖJA',
    page: '1',
    facets: '1',
    locale: 'sv',
  });
  add('search nothing', { search: 'zzzz', page: '1', facets: '1' });
  add('category', { category_id: opts.categoryId, page: '1', facets: '1' });
  // Filters: each alone, then together.
  const f = (name: string, filters: Record<string, unknown>) =>
    add(name, {
      page: '1',
      limit: '24',
      facets: '1',
      locale: 'sv',
      ...filters,
    });
  f('facets only', {});
  f('facets en', { locale: 'en' });
  f('facets no locale', { locale: undefined });
  f('facets card=2', { card: '2' });
  f('filter collection', { collection: 'nyheter' });
  f('filter collection two', { collection: 'rea,kampanj' });
  f('filter collection unknown', { collection: 'finns-inte' });
  f('filter type', { type: 'nb-edge-tops' });
  f('filter type two', { type: ['nb-edge-tops', 'nb-edge-bags'] });
  f('filter color', { color: 'röd' });
  f('filter color two', { color: 'navy blue,gul' });
  f('filter color unknown', { color: 'rosa' });
  f('filter size', { size: 's' });
  f('filter size two', { size: 'm,l' });
  f('filter color+size', { color: 'röd', size: 'm' });
  f('filter color+size two', { color: 'röd,navy blue,svart/vit', size: 's,l' });
  f('filter price min', { price_min: '100' });
  f('filter price max', { price_max: '100' });
  f('filter price range', { price_min: '80', price_max: '180' });
  f('filter price reversed', { price_min: '180', price_max: '80' });
  f('filter stock', { in_stock: '1' });
  f('filter stock+color', { in_stock: '1', color: 'röd,navy blue' });
  f('filter stock+size', { in_stock: '1', size: 'm' });
  f('filter stock+color+size', {
    in_stock: '1',
    color: 'röd,svart/vit',
    size: 'm,l',
  });
  f('filter all', {
    collection: 'nyheter',
    type: 'nb-edge-tops',
    color: 'röd,gul',
    size: 's,l',
    price_min: '50',
    price_max: '400',
    in_stock: '1',
    sort: 'price_desc',
  });
  f('filter all card=1', {
    collection: 'nyheter,rea',
    color: 'röd',
    price_max: '400',
    card: '1',
    sort: 'name',
  });
  // Filters outside paged mode (no facets in the answer).
  add('filter all-mode', { color: 'röd' });
  add('filter limit-mode', { size: 's', limit: '2', sort: 'price_asc' });
  add('facets all-mode', { facets: '1' });
  if (opts.markets) {
    add('market eu all', {}, 'eu');
    add('market eu paged price', { page: '1', sort: 'price_asc' }, 'eu');
    add('market eu facets', { page: '1', facets: '1', locale: 'en' }, 'eu');
    add(
      'market eu filters',
      {
        page: '1',
        facets: '1',
        price_min: '9',
        price_max: '12',
        in_stock: '1',
      },
      'eu',
    );
    add('market eu card=2', { page: '1', facets: '1', card: '2' }, 'eu');
    add('market fx preview', { page: '1', facets: '1' }, 'fx', true);
    add(
      'market fx preview price',
      { page: '1', sort: 'price_desc', color: 'röd' },
      'fx',
      true,
    );
    add('market default named', { page: '1', facets: '1' }, 'default');
  }
  return out;
}
