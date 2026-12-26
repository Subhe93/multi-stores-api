import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { PrismaModule } from './prisma/prisma.module';
import { CryptoModule } from './common/crypto/crypto.module';
import { SecurityModule } from './modules/security/security.module';
import { RevalidationModule } from './common/revalidation/revalidation.module';
import { CorsModule } from './common/cors/cors.module';
import { StoreAppsModule } from './modules/store-apps/store-apps.module';
import { MarketsModule } from './modules/markets/markets.module';
import { RedirectsModule } from './modules/redirects/redirects.module';
import { ImporterModule } from './modules/importer/importer.module';
import { OccasionConversionModule } from './modules/occasion-conversion/occasion-conversion.module';
import { B2bModule } from './modules/b2b/b2b.module';
import { InvoicesModule } from './modules/invoices/invoices.module';
import { AuthModule } from './modules/auth/auth.module';
import { ProvidersModule } from './modules/providers/providers.module';
import { CreatorsModule } from './modules/creators/creators.module';
import { CustomersModule } from './modules/customers/customers.module';
import { UsersModule } from './modules/users/users.module';
import { CategoriesModule } from './modules/categories/categories.module';
import { CreatorCategoriesModule } from './modules/creator-categories/creator-categories.module';
import { AttributesModule } from './modules/attributes/attributes.module';
import { ProductsModule } from './modules/products/products.module';
import { VariantsModule } from './modules/variants/variants.module';
import { ShippingModule } from './modules/shipping/shipping.module';
import { CartModule } from './modules/cart/cart.module';
import { OrdersModule } from './modules/orders/orders.module';
import { TaxesModule } from './modules/taxes/taxes.module';
import { CommissionsModule } from './modules/commissions/commissions.module';
import { StoresModule } from './modules/stores/stores.module';
import { StorefrontModule } from './modules/storefront/storefront.module';
import { UploadsModule } from './modules/uploads/uploads.module';
import { CustomProductsModule } from './modules/custom-products/custom-products.module';
import { CustomFieldsModule } from './modules/custom-fields/custom-fields.module';
import { ProductFaqsModule } from './modules/product-faqs/product-faqs.module';
import { PromotionsModule } from './modules/promotions/promotions.module';
import { BundlesModule } from './modules/bundles/bundles.module';
import { TranslationsModule } from './modules/translations/translations.module';
import { PagesModule } from './modules/pages/pages.module';
import { PageBuilderModule } from './modules/page-builder/page-builder.module';
import { PagesV2Module } from './modules/pages-v2/pages-v2.module';
import { TemplatesModule } from './modules/templates/templates.module';
import { ThemesModule } from './modules/themes/themes.module';
import { MenusModule } from './modules/menus/menus.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { DevicesModule } from './modules/devices/devices.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { OwnKeyModule } from './modules/payments/own-key/own-key.module';
import { MailModule } from './modules/mail/mail.module';
import { LegalModule } from './modules/legal/legal.module';
import { NotificationTemplatesModule } from './modules/notification-templates/notification-templates.module';
import { BackupsModule } from './modules/backups/backups.module';
import { PrivateStorageModule } from './common/storage/private-storage.module';
import { StorageModule } from './modules/storage/storage.module';
import { RetentionModule } from './modules/retention/retention.module';
import { CustomerUploadsModule } from './modules/customer-uploads/customer-uploads.module';
import { ProductionModule } from './modules/production/production.module';
import { DesignerModule } from './modules/designer/designer.module';
import { OpsModule } from './modules/ops/ops.module';
import { FeedsModule } from './modules/feeds/feeds.module';
import { ReviewsModule } from './modules/reviews/reviews.module';
import { BlogModule } from './modules/blog/blog.module';
import { AbTestingModule } from './modules/ab-testing/ab-testing.module';
import { SupplierListingModule } from './modules/supplier-sync/listing-index/supplier-listing.module';
import { SupplierSyncModule } from './modules/supplier-sync/supplier-sync.module';
import { CatalogQuoteModule } from './modules/catalog-quote/catalog-quote.module';
import { SmartSearchModule } from './modules/smart-search/smart-search.module';
import { SmartSearchSuggestModule } from './modules/smart-search/smart-search-suggest.module';
import { ZohoMailModule } from './modules/zoho-mail/zoho-mail.module';
import { OverviewModule } from './modules/overview/overview.module';
import { StoreCustomersModule } from './modules/store-customers/store-customers.module';
import { HealthModule } from './modules/health/health.module';
import { CspReportModule } from './modules/csp-report/csp-report.module';
import { ConsentLogModule } from './modules/consent-log/consent-log.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    // Generous global backstop against runaway clients. It is deliberately not
    // the real defence — sensitive routes carry their own tight @Throttle, and
    // storefront reads / Stripe webhooks are exempt (both legitimately arrive
    // in bursts from a single IP).
    ThrottlerModule.forRoot([{ ttl: 60000, limit: 300 }]),
    PrismaModule,
    // Object storage (local disk or S3 by STORAGE_DRIVER): media, private, backups.
    StorageModule,
    CryptoModule,
    SecurityModule,
    RevalidationModule,
    StoreAppsModule,
    MarketsModule,
    RedirectsModule,
    B2bModule,
    InvoicesModule,
    CorsModule,
    AuthModule,
    UsersModule,
    ProvidersModule,
    CreatorsModule,
    CustomersModule,
    CategoriesModule,
    CreatorCategoriesModule,
    AttributesModule,
    ProductsModule,
    VariantsModule,
    ShippingModule,
    CartModule,
    OrdersModule,
    TaxesModule,
    CommissionsModule,
    StoresModule,
    StorefrontModule,
    UploadsModule,
    CustomProductsModule,
    CustomFieldsModule,
    ProductFaqsModule,
    PromotionsModule,
    BundlesModule,
    TranslationsModule,
    PagesModule,
    PageBuilderModule,
    PagesV2Module,
    TemplatesModule,
    ThemesModule,
    MenusModule,
    NotificationsModule,
    // M191: push devices of the ShopsDoor Orders app (POST / DELETE /devices).
    DevicesModule,
    // Global: provides OWN_KEY_API to the payment flow (restricted keys).
    OwnKeyModule,
    PaymentsModule,
    MailModule,
    LegalModule,
    NotificationTemplatesModule,
    BackupsModule,
    PrivateStorageModule,
    RetentionModule,
    CustomerUploadsModule,
    // M4.3 production app: routes + status automation (the core module is
    // imported by OrdersModule).
    ProductionModule,
    // M4.4 importer app (worker off with IMPORTER_WORKER=off).
    ImporterModule,
    // Namez go-live Phase 1: sub-collections → root occasion pages (admin only).
    OccasionConversionModule,
    // M4.2 designer app (P3: storage, template assets, fonts, signed links).
    DesignerModule,
    // M5 W1-C operability: /admin/ops/status, job tick sink, WORKERS switch.
    OpsModule,
    // M5.6 feeds app: Google Merchant / Meta catalog feeds (public token URLs).
    FeedsModule,
    // Zoho Mail app: store email through the store's own Zoho mailbox.
    ZohoMailModule,
    OverviewModule,
    StoreCustomersModule,
    HealthModule,
    // Security audit M6: CSP violation reports (POST /api/csp-report).
    CspReportModule,
    // Consent v2: cookie consent log (POST /storefront/:slug/consent + owner reads).
    ConsentLogModule,
    // M171 reviews app: verified-buyer product reviews (storefront + owner).
    ReviewsModule,
    // M184 store blog.
    BlogModule,
    // M181: A/B experiments on product pages (store app ab_testing).
    AbTestingModule,
    // supplier_sync app: listing index of a synced catalog. Global: it binds
    // LISTING_INDEX_PORT, which StorefrontService injects optionally.
    SupplierListingModule,
    // supplier_sync app, phase 1: supplier connection and dry-run routes under
    // stores/my/supplier-sync (behind RequireAppGuard). Queue and read only:
    // no executor, no timer, no work at load. Runs are executed by the
    // separate runner process (runner/supplier-runner.main.ts).
    SupplierSyncModule,
    // catalog_quote app (Namez Business phase 6): quote requests and catalog
    // mode. Global: it binds CATALOG_MODE_PORT, which OrdersService injects
    // optionally. No work at load.
    CatalogQuoteModule,
    // smart_search app (plans/smart-search): per-store search index. Global:
    // it binds PRODUCT_SEARCH_PORT and SEARCH_DIRTY_PORT, injected optionally.
    // Its index worker arms one timer unless SEARCH_INDEX_WORKER=off.
    SmartSearchModule,
    // Suggest route of the same app (GET /storefront/:slug/search/suggest).
    // Imports the storefront module for the listing; nothing imports it.
    SmartSearchSuggestModule,
  ],
  providers: [
    // ThrottlerModule alone throttles nothing — only routes that explicitly
    // used ThrottlerGuard were covered, leaving login, register, coupon
    // validation and checkout open to brute force and cost abuse.
    { provide: APP_GUARD, useClass: ThrottlerGuard },
  ],
})
export class AppModule {}
