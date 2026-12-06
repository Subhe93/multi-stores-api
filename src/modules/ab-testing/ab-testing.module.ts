import { Module } from '@nestjs/common';
import { AB_ATTRIBUTION_PORT } from '../../common/ports/ab-attribution.port';
import { AbAdminController } from './ab-admin.controller';
import { AbAttributionService } from './ab-attribution.service';
import { AbBeaconService } from './ab-beacon.service';
import { AbExperimentCache } from './ab-experiment-cache';
import { AbExperimentsService } from './ab-experiments.service';
import { AbOwnerController } from './ab-owner.controller';
import { AbOwnerService } from './ab-owner.service';
import { AbResultsService } from './ab-results.service';
import { AbStorefrontController } from './ab-storefront.controller';

// M181 A/B experiments on product pages (store app `ab_testing`). Imports
// only globals (Prisma, StoreApps, Revalidation, Security, Retention), so
// OrdersModule and PaymentsModule can import it for the attribution port
// without a cycle. Nest keeps one instance per provider however often the
// module is imported.
@Module({
  controllers: [AbAdminController, AbOwnerController, AbStorefrontController],
  providers: [
    AbExperimentCache,
    AbExperimentsService,
    AbOwnerService,
    AbBeaconService,
    AbAttributionService,
    AbResultsService,
    { provide: AB_ATTRIBUTION_PORT, useExisting: AbAttributionService },
  ],
  exports: [AB_ATTRIBUTION_PORT],
})
export class AbTestingModule {}
