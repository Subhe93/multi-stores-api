import { Global, Module } from '@nestjs/common';
import { CATALOG_MODE_PORT } from '../../common/ports/catalog-mode.port';
import { TurnstileService } from '../../common/security/turnstile.service';
import { MarketsModule } from '../markets/markets.module';
import { CatalogModeService } from './catalog-mode.service';
import { CatalogQuoteAvailableGuard } from './catalog-quote-available.guard';
import { CatalogQuoteOwnerController } from './catalog-quote.owner.controller';
import { CatalogQuotePricingService } from './catalog-quote-pricing.service';
import { CatalogQuoteRetentionService } from './catalog-quote-retention.service';
import { CatalogQuoteStorefrontController } from './catalog-quote.storefront.controller';
import { QuoteMailService } from './quote-mail.service';
import { QuoteRequestsService } from './quote-requests.service';
import { QuoteSubmitService } from './quote-submit.service';

/**
 * catalog_quote store app (plans/namez-business/PHASE6-DESIGN.md): catalog
 * mode and quote requests.
 *
 * Global so OrdersService can inject CATALOG_MODE_PORT `@Optional()` without
 * OrdersModule importing anything of the app. Imports MarketsModule only
 * (market context and market prices of a request); Prisma, StoreApps, Mail,
 * Retention and Config are global modules. No orders, payments, storefront
 * or cart module is imported, so there is no cycle.
 *
 * The providers do no work at load: no query, no timer, no listener. The one
 * onModuleInit (retention) writes an entry into the in-memory task map of
 * the generic retention job. TurnstileService is stateless (config only),
 * provided here as in AuthModule and ReviewsModule.
 */
@Global()
@Module({
  imports: [MarketsModule],
  controllers: [CatalogQuoteStorefrontController, CatalogQuoteOwnerController],
  providers: [
    CatalogModeService,
    { provide: CATALOG_MODE_PORT, useExisting: CatalogModeService },
    CatalogQuoteAvailableGuard,
    CatalogQuotePricingService,
    QuoteMailService,
    QuoteSubmitService,
    QuoteRequestsService,
    CatalogQuoteRetentionService,
    TurnstileService,
  ],
  exports: [CATALOG_MODE_PORT],
})
export class CatalogQuoteModule {}
