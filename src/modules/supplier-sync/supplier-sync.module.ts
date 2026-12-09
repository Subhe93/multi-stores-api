import { Module } from '@nestjs/common';
import { SupplierConnectionService } from './connection/supplier-connection.service';
import { ConnectorRegistry } from './connectors/connector-registry';
import { SupplierRunsService } from './runs/supplier-runs.service';
import { SupplierSyncAvailableGuard } from './storefront/supplier-available.guard';
import { SupplierFactsService } from './storefront/supplier-facts.service';
import { SupplierGoService } from './storefront/supplier-go.service';
import { SupplierStorefrontController } from './storefront/supplier-storefront.controller';
import { SupplierSyncController } from './supplier-sync.controller';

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
 * Prisma, Crypto, Security (ReauthService, SecurityAuditService) and
 * StoreApps (RequireAppGuard's service) are global modules.
 */
@Module({
  controllers: [SupplierSyncController, SupplierStorefrontController],
  providers: [
    ConnectorRegistry,
    SupplierConnectionService,
    SupplierRunsService,
    SupplierSyncAvailableGuard,
    SupplierGoService,
    SupplierFactsService,
  ],
})
export class SupplierSyncModule {}
