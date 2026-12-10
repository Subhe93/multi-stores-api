import { Module } from '@nestjs/common';
import { SupplierAdminService } from './admin/supplier-admin.service';
import { SupplierSyncAdminController } from './admin/supplier-sync.admin.controller';
import { SupplierCategoriesService } from './categories/supplier-categories.service';
import { SupplierConnectionService } from './connection/supplier-connection.service';
import { ConnectorRegistry } from './connectors/connector-registry';
import { SupplierMediaService } from './media/supplier-media.service';
import { SupplierModelsService } from './models/supplier-models.service';
import { LedgerModelPreviewer } from './pricing/ledger-price.resolver';
import { PrismaPendingPriceStore } from './pricing/pending.store';
import {
  ModelPricePreviewer,
  PendingPriceStore,
  RuleSetStore,
  ShopPriceReader,
} from './pricing/pricing.types';
import { PrismaRuleSetStore } from './pricing/rule-set.store';
import { PrismaShopPriceReader } from './pricing/shop-price.reader';
import { StoreCurrencyReader } from './pricing/store-currency.reader';
import { SupplierPricesController } from './pricing/supplier-prices.controller';
import { SupplierPricesService } from './pricing/supplier-prices.service';
import { SupplierRunsService } from './runs/supplier-runs.service';
import { SupplierScheduleService } from './schedule/supplier-schedule.service';
import { SupplierStockService } from './stock/supplier-stock.service';
import { SupplierSyncAvailableGuard } from './storefront/supplier-available.guard';
import { SupplierFactsService } from './storefront/supplier-facts.service';
import { SupplierGoService } from './storefront/supplier-go.service';
import { SupplierStorefrontController } from './storefront/supplier-storefront.controller';
import { SupplierSyncController } from './supplier-sync.controller';
import { SupplierTextSettingsService } from './translate/supplier-text-settings.service';
import { SupplierTextController } from './translate/supplier-text.controller';

/**
 * supplier_sync app, phase 1 (plans/namez-business/PHASE1-DESIGN.md): the
 * owner routes of the supplier connection and the dry runs.
 *
 * What this module is NOT: it holds no executor, no run claiming, no timer
 * and no onModuleInit work. The live API only saves the connection, makes
 * the one small "Verify" login call, queues a run row and reads rows. Runs
 * are executed by the separate runner process (runner/supplier-runner.main).
 *
 * Phase 7 (plans/namez-business/PHASE7-DESIGN.md, sections 5.5 and 7) adds
 * two public reads for the storefront of a store with the app: the
 * article-number lookup and the supplier facts of a product page. Reads
 * only, behind their own guard (a neutral 404 without the app).
 *
 * Import writer (plans/namez-business/PHASE2-DESIGN.md, sections 9.2 and
 * 17): the run service also queues an APPLY run after its coded checks, and
 * two more owner services read and edit the app's own ledger rows (models,
 * category mapping). Still no executor, no planner and no writer here: shop
 * products are written by the runner process only.
 *
 * Sale prices (plans/namez-business/PHASE3-DESIGN.md, sections 7.9 and
 * 12): the owner routes of the price screen and the checks before a REPRICE
 * run is queued. The API saves and reads the app's own rows (rule sets,
 * pending decisions) and computes one model's before / after on demand,
 * which is a read: the stores and the two readers below. NOT here, and
 * bound in the runner module only: the price writer, the ledger price
 * writer, the REPRICE executor and the price resolver of the import. The
 * live API never writes a price.
 *
 * Phases 4, 5 and 8 (a) (PHASE4-DESIGN 14, PHASE5-DESIGN 17, PHASE8-DESIGN
 * branch (a)): owner routes of the schedules, the stock summary, the media
 * settings and the supplier-text setting, and the platform admin's
 * overview with the hold switch. Row reads and writes only. NOT here, and
 * bound in the runner module only: the stock and media executors, the
 * schedule planner and outcome recorder, the failure mailer, the retention
 * pass, the media fetcher, pipeline, store and writer, the term source.
 *
 * Prisma, Crypto, Security (ReauthService, SecurityAuditService) and
 * StoreApps (RequireAppGuard's service) are global modules.
 */
@Module({
  controllers: [
    SupplierSyncController,
    SupplierStorefrontController,
    SupplierPricesController,
    SupplierTextController,
    SupplierSyncAdminController,
  ],
  providers: [
    ConnectorRegistry,
    SupplierConnectionService,
    SupplierRunsService,
    SupplierModelsService,
    SupplierCategoriesService,
    SupplierSyncAvailableGuard,
    SupplierGoService,
    SupplierFactsService,
    // Price screen: stores of the app's own tables and two readers.
    SupplierPricesService,
    StoreCurrencyReader,
    { provide: RuleSetStore, useClass: PrismaRuleSetStore },
    { provide: PendingPriceStore, useClass: PrismaPendingPriceStore },
    { provide: ShopPriceReader, useClass: PrismaShopPriceReader },
    { provide: ModelPricePreviewer, useClass: LedgerModelPreviewer },
    // Phases 4, 5, 8 (a): owner and admin routes (reads and row writes).
    SupplierScheduleService,
    SupplierStockService,
    SupplierMediaService,
    SupplierTextSettingsService,
    SupplierAdminService,
  ],
})
export class SupplierSyncModule {}
