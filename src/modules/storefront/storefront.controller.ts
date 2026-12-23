import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import { CartDisplayDto } from './dto/cart-display.dto';
import { CartFieldsDto } from './dto/cart-fields.dto';
import { StorefrontService } from './storefront.service';
import { isPreview } from '../markets/preview-query';
import {
  StorefrontViewerGuard,
  Viewer,
  type StorefrontViewer,
} from './storefront-gate.service';

// Read-only public catalogue data, fetched server-side by the Next.js
// storefront — every request arrives from that one server IP, so a per-IP
// rate limit here would throttle the whole shop rather than any one visitor.
// Owner preview (SPEC §3): StorefrontViewerGuard resolves an optional
// bearer token into `@Viewer()` (never rejects); a non-LIVE store is served
// to its owner / an admin and closed to everyone else.
@SkipThrottle()
@UseGuards(StorefrontViewerGuard)
@Controller('storefront')
export class StorefrontController {
  constructor(private storefrontService: StorefrontService) {}

  // Public platform metadata (name, …) — the single source every app inherits
  // the platform name from. Declared BEFORE the :slug route so the literal
  // path wins the match.
  @Get('platform-meta')
  getPlatformMeta() {
    return this.storefrontService.getPlatformMeta();
  }

  // ?market= (markets app): the market key the proxy resolved for the host.
  // ?preview=1 (market-preview host): the market may still be DRAFT.
  @Get(':slug')
  getStore(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
    @Query('market') market?: string,
    @Query('preview') preview?: string,
  ) {
    return this.storefrontService.getStore(
      slug,
      market,
      isPreview(preview),
      viewer,
    );
  }

  // Owner preview (SPEC §3): the full store payload regardless of status,
  // for the store owner (session JWT or the dashboard's edit-hint token)
  // or an admin. Lets the web render a DRAFT store for its owner while the
  // public sees "coming soon". 401 anonymous, 403 anyone else.
  @Get(':slug/preview')
  preview(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
    @Query('market') market?: string,
  ) {
    return this.storefrontService.ownerPreview(slug, viewer, market);
  }

  // M160: guest cart titles / variant labels in the page locale. Called by
  // the browser (not the Next server), so it is throttled per visitor IP
  // despite the controller-wide skip.
  @Post(':slug/cart-display')
  @HttpCode(200)
  @SkipThrottle({ default: false })
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  getCartDisplay(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
    @Body() dto: CartDisplayDto,
  ) {
    return this.storefrontService.getCartDisplay(slug, dto, viewer);
  }

  // QShot hand-off: field definitions of cart lines that still lack required
  // personalization values, so the cart can ask for them (same budget as
  // cart-display; the storefront calls it only for such lines).
  @Post(':slug/cart-fields')
  @HttpCode(200)
  @SkipThrottle({ default: false })
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  getCartFields(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
    @Body() dto: CartFieldsDto,
  ) {
    return this.storefrontService.getCartFields(slug, dto, viewer);
  }

  // Tiny endpoint the storefront reads to decide whether to cache this store.
  @Get(':slug/cache-config')
  getCacheConfig(@Param('slug') slug: string) {
    return this.storefrontService.getCacheConfig(slug);
  }

  @Get(':slug/products')
  getProducts(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
    // Raw values (typed unknown so the global pipe does not coerce them);
    // the service normalises them and never answers 400 for them.
    @Query('page') page?: unknown,
    @Query('limit') limit?: unknown,
    @Query('sort') sort?: unknown,
    @Query('category_id') category_id?: string,
    @Query('creator_category') creator_category?: string,
    @Query('creator_category_id') creator_category_id?: string,
    @Query('search') search?: string,
    @Query('locale') locale?: string,
    @Query('market') market?: string,
    @Query('preview') preview?: string,
    // Opt-in product card data (`card=1`); anything else is ignored.
    @Query('card') card?: unknown,
    // Opt-in shopper filters and facet counts (product-list-facets.ts);
    // raw values, normalised by the service (never a 400).
    @Query('collection') collection?: unknown,
    @Query('type') type?: unknown,
    @Query('color') color?: unknown,
    @Query('size') size?: unknown,
    @Query('price_min') price_min?: unknown,
    @Query('price_max') price_max?: unknown,
    @Query('in_stock') in_stock?: unknown,
    @Query('facets') facets?: unknown,
  ) {
    return this.storefrontService.getProducts(
      slug,
      {
        page,
        limit,
        sort,
        category_id,
        creator_category,
        creator_category_id,
        search,
        locale,
        card,
        // Absent keys stay absent: the default call is unchanged.
        ...(collection !== undefined ? { collection } : {}),
        ...(type !== undefined ? { type } : {}),
        ...(color !== undefined ? { color } : {}),
        ...(size !== undefined ? { size } : {}),
        ...(price_min !== undefined ? { price_min } : {}),
        ...(price_max !== undefined ? { price_max } : {}),
        ...(in_stock !== undefined ? { in_stock } : {}),
        ...(facets !== undefined ? { facets } : {}),
      },
      market,
      isPreview(preview),
      viewer,
    );
  }

  // M161 B6: cheapest delivery rate per country for the product JSON-LD.
  // `countries` = comma list of ISO alpha-2 codes (max 10, others dropped).
  @Get(':slug/products/:productSlug/shipping-rates')
  getProductShippingRates(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
    @Param('productSlug') productSlug: string,
    @Query('countries') countries?: string,
    @Query('market') market?: string,
    @Query('preview') preview?: string,
  ) {
    return this.storefrontService.getProductShippingRates(
      slug,
      productSlug,
      countries,
      market,
      isPreview(preview),
      viewer,
    );
  }

  // M180: the product's published page content (builder sections rendered
  // inside the product template), or null. Optional viewer like getProduct:
  // the owner preview of a DRAFT product gets its published content.
  @Get(':slug/products/:productSlug/page-content')
  getProductPageContent(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
    @Param('productSlug') productSlug: string,
    @Query('locale') locale?: string,
    @Query('market') market?: string,
    @Query('preview') preview?: string,
  ) {
    return this.storefrontService.getProductPageContent(
      slug,
      productSlug,
      locale,
      market,
      isPreview(preview),
      viewer,
    );
  }

  @Get(':slug/products/:productSlug')
  getProduct(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
    @Param('productSlug') productSlug: string,
    @Query('locale') locale?: string,
    @Query('market') market?: string,
    @Query('preview') preview?: string,
  ) {
    return this.storefrontService.getProduct(
      slug,
      productSlug,
      locale,
      market,
      isPreview(preview),
      viewer,
    );
  }

  @Get(':slug/categories')
  getCategories(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
  ) {
    return this.storefrontService.getCategories(slug, viewer);
  }

  @Get(':slug/creator-categories')
  getCreatorCategories(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
  ) {
    return this.storefrontService.getCreatorCategories(slug, viewer);
  }

  // All navigation menus for the store, keyed by `key`. Chrome sections
  // (HeaderBar nav, FooterColumns, MobileBottomNav) reference a menu by key
  // and resolve its items from this payload via StoreContext.
  @Get(':slug/menus')
  getMenus(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
  ) {
    return this.storefrontService.getMenus(slug, viewer);
  }

  @Get(':slug/pages/:pageSlug')
  getPage(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
    @Param('pageSlug') pageSlug: string,
  ) {
    return this.storefrontService.getPage(slug, pageSlug, viewer);
  }

  // v2 published page snapshot — HOME or any LANDING/STATIC/PRODUCT_TEMPLATE slug.
  // Returns null when no version is published yet.
  @Get(':slug/v2/home')
  getHome(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
  ) {
    return this.storefrontService.getPublishedPage(
      slug,
      { type: 'HOME' },
      viewer,
    );
  }

  @Get(':slug/v2/product-template')
  getProductTemplate(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
  ) {
    return this.storefrontService.getPublishedPage(
      slug,
      { type: 'PRODUCT_TEMPLATE' },
      viewer,
    );
  }

  // Listing templates — published snapshots for the /products catalog and the
  // /collections/[handle] pages. Return null when nothing is published yet;
  // the storefront then renders its built-in listing markup.
  @Get(':slug/v2/catalog-template')
  getCatalogTemplate(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
  ) {
    return this.storefrontService.getPublishedPage(
      slug,
      { type: 'CATALOG_TEMPLATE' },
      viewer,
    );
  }

  @Get(':slug/v2/collection-template')
  getCollectionTemplate(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
  ) {
    return this.storefrontService.getPublishedPage(
      slug,
      { type: 'COLLECTION_TEMPLATE' },
      viewer,
    );
  }

  // M185: blog templates — published snapshots for /blog (and search),
  // /blog/<slug>, /blog/category/<slug> and /blog/tag/<slug>. Null when
  // nothing is published; the storefront then renders the built-in blog
  // pages. No app check: the web routes 404 before reading these when the
  // blog app is off.
  @Get(':slug/v2/blog-index-template')
  getBlogIndexTemplate(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
  ) {
    return this.storefrontService.getPublishedPage(
      slug,
      { type: 'BLOG_INDEX_TEMPLATE' },
      viewer,
    );
  }

  @Get(':slug/v2/blog-post-template')
  getBlogPostTemplate(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
  ) {
    return this.storefrontService.getPublishedPage(
      slug,
      { type: 'BLOG_POST_TEMPLATE' },
      viewer,
    );
  }

  @Get(':slug/v2/blog-category-template')
  getBlogCategoryTemplate(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
  ) {
    return this.storefrontService.getPublishedPage(
      slug,
      { type: 'BLOG_CATEGORY_TEMPLATE' },
      viewer,
    );
  }

  @Get(':slug/v2/blog-tag-template')
  getBlogTagTemplate(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
  ) {
    return this.storefrontService.getPublishedPage(
      slug,
      { type: 'BLOG_TAG_TEMPLATE' },
      viewer,
    );
  }

  // M186: author archive template.
  @Get(':slug/v2/blog-author-template')
  getBlogAuthorTemplate(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
  ) {
    return this.storefrontService.getPublishedPage(
      slug,
      { type: 'BLOG_AUTHOR_TEMPLATE' },
      viewer,
    );
  }

  // Store-wide chrome — published snapshots of the HEADER and FOOTER pages.
  // Returns null when the creator hasn't published the chrome yet; the
  // storefront falls back to its built-in header/footer in that case.
  @Get(':slug/v2/header')
  getHeader(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
  ) {
    return this.storefrontService.getPublishedPage(
      slug,
      { type: 'HEADER' },
      viewer,
    );
  }

  @Get(':slug/v2/footer')
  getFooter(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
  ) {
    return this.storefrontService.getPublishedPage(
      slug,
      { type: 'FOOTER' },
      viewer,
    );
  }

  @Get(':slug/v2/sample-product')
  getSampleProduct(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
  ) {
    return this.storefrontService.getSampleProduct(slug, viewer);
  }

  @Get(':slug/v2/pages/:pageSlug')
  getPublishedPage(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
    @Param('pageSlug') pageSlug: string,
    @Query('type') type?: 'STATIC' | 'LANDING',
  ) {
    // M6.6: without `type`, a slug resolves to a STATIC or a LANDING page —
    // both live at the store root now (slugs are unique per store).
    return this.storefrontService.getPublishedPage(
      slug,
      {
        type: type === 'STATIC' || type === 'LANDING' ? type : 'SLUG',
        slug: pageSlug,
      },
      viewer,
    );
  }

  // Aggregated data the storefront's sitemap.xml route needs.
  @Get(':slug/sitemap-data')
  getSitemapData(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
    @Query('market') market?: string,
    @Query('preview') preview?: string,
  ) {
    return this.storefrontService.getSitemapData(
      slug,
      market,
      isPreview(preview),
      viewer,
    );
  }
}
