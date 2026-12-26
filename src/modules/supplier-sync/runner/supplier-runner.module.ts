import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { CryptoModule } from '../../../common/crypto/crypto.module';
import { CryptoService } from '../../../common/crypto/crypto.service';
import { SEARCH_DIRTY_PORT } from '../../../common/ports/product-search.port';
import { RevalidationService } from '../../../common/revalidation/revalidation.service';
import { PrismaModule } from '../../../prisma/prisma.module';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  ApplyCollectionRules,
  ApplyCollectionWriter,
  ApplyPlanner,
  ApplyProductWriter,
  ApplyShopReader,
  ApplyTxRunner,
  PriceResolver,
} from '../apply/apply.types';
import { CollectionRules } from '../apply/collection-rules';
import { CollectionWriter } from '../apply/collection-writer';
import { ModelPlanner } from '../apply/model-planner';
import { ProductWriter } from '../apply/product-writer';
import { ShopReader } from '../apply/shop-reader';
import { ApplyTx } from '../apply/tx';
import { ConnectorRegistry } from '../connectors/connector-registry';
import {
  LedgerPriceReader,
  LedgerPriceResolver,
  LedgerPriceWriter,
} from '../pricing/ledger-price.resolver';
import { ModelPriceWriter } from '../pricing/price-writer';
import {
  MarketPriceWriter,
  NoMarketPriceWriter,
  PriceLedgerReader,
  PriceLedgerWriter,
  PriceWriter,
  RepriceListingIndex,
  RuleSetStore,
  ShopPriceReader,
} from '../pricing/pricing.types';
import { RunnerRepriceIndex } from '../pricing/reprice-index.adapter';
import { PrismaRuleSetStore } from '../pricing/rule-set.store';
import { PrismaShopPriceReader } from '../pricing/shop-price.reader';
import { SearchDirtyService } from '../../smart-search/search-dirty.service';
import { ApplyListingIndex, ApplyRevalidation } from '../runs/apply-effects';
import { ApplyRunStore } from '../runs/apply-run.store';
import { ApplyExecutor } from '../runs/apply.executor';
import { DryRunExecutor } from '../runs/dry-run.executor';
import { LedgerWriter } from '../runs/ledger-writer';
import { RepriceRunStore } from '../runs/reprice-run.store';
import { RepriceExecutor } from '../runs/reprice.executor';
import { RunClaimService } from '../runs/run-claim.service';
import { buildRunnerMailPort } from '../mail/runner-mail';
import { SyncMailService } from '../mail/sync-mail.service';
import { SyncFailureMailer, SyncMailPort } from '../mail/sync-mail.types';
import { SupplierMaintenance } from '../maintenance/supplier-maintenance';
import { SupplierMaintenancePort } from '../maintenance/maintenance.types';
import { SharpImagePipeline } from '../media/image-pipeline';
import { MediaHttp } from '../media/media-http';
import { PrismaMediaLedger } from '../media/media-ledger';
import { MediaShopReader } from '../media/media-shop-reader';
import { PublicMediaStore } from '../media/media-store';
import { MediaWriter } from '../media/media-writer';
import {
  ImagePipeline,
  MediaFetcher,
  MediaLedger,
  MediaShopWriter,
  MediaStore,
} from '../media/media.types';
import { MediaRunExecutor } from '../media/media-run-executor';
import { MediaPurge } from '../runs/media-purge';
import { MediaRunStore } from '../runs/media-run.store';
import { MediaExecutor } from '../runs/media.executor';
import { OutcomeRecorder } from '../schedule/outcome-recorder';
import { SchedulePlanner } from '../schedule/schedule-planner';
import { SupplierScheduleStore } from '../schedule/schedule.store';
import {
  SupplierOutcomeRecorder,
  SupplierSchedulePlanner,
} from '../schedule/schedule.types';
import { PrismaStockLedgerStore, StockRunStore } from '../stock/stock-ledger';
import { PrismaStockShopWriter } from '../stock/stock-shop-writer';
import { StockExecutor } from '../stock/stock.executor';
import { StockRunExecutor } from '../stock/stock-run-executor';
import { StockLedgerStore, StockShopWriter } from '../stock/stock.types';
import { PrismaSupplierTermSource } from '../translate/term-source';
import { SupplierTermSource } from '../translate/translate.types';
import {
  RUNNER_LISTING_INDEX_PROVIDER,
  RunnerListingIndex,
  RunnerRevalidation,
} from './listing-index.runner';
import { RunMemProbe } from './mem-probe';
import { RUNNER_MEDIA_STORAGE_PROVIDER } from './runner-storage';
import { SupplierRunner } from './supplier-runner';

/**
 * Module of the sync runner process (PHASE1-DESIGN 3.1, 3.2; PHASE2-DESIGN
 * 13; PHASE3-DESIGN 3.4, 7). Loaded ONLY by runner/supplier-runner.main.ts,
 * never by AppModule.
 *
 * It must not import AppModule: the platform's workers (importer, retention,
 * backup, designer queue) are on when their flag is unset, so a second
 * process that loaded AppModule would start all of them. It imports no
 * feature module either. This module holds config, the database client, the
 * crypto service and the runner's own providers:
 *
 *  - phase 1: the connector registry, the ledger writer, the claim service,
 *    the dry run executor, the runner;
 *  - the import writer: the apply executor, its run store, and the seven
 *    ports of apply/apply.types.ts bound to their classes. The price seam
 *    of the import is the ledger resolver: with no applied rule set it
 *    answers "no price", exactly as the stand-in of phase 2 did;
 *  - the two things an apply touches outside its own writers: the listing
 *    index (built without the platform's cache listeners, see
 *    listing-index.runner.ts) and the storefront revalidation;
 *  - the price run: the reprice executor, its run store and the ports of
 *    pricing/pricing.types.ts it works through. The only writer of sale
 *    prices lives here and nowhere else: the API module never provides it.
 *    Market prices in another currency are phase 11: bound to a writer
 *    that writes nothing;
 *  - phase 4 (PHASE4-DESIGN 13): the stock run (ledger store, shop writer,
 *    executor), the schedule planner and outcome recorder, the failure mail
 *    (the platform MailService built by hand, see mail/runner-mail.ts), the
 *    retention pass and the memory record of a run;
 *  - phase 5 (PHASE5-DESIGN 19.1): the media run (fetcher, image pipeline,
 *    media store on the storage built from the API's environment, ledger,
 *    shop writer, executor). StorageModule is NOT imported (its health
 *    service probes the buckets at start-up);
 *  - phase 8, branch (a): the connection-wide colour and size name source
 *    the apply executor reads (optional there).
 *
 * No provider does work at load: no timer, no listener, no query (the
 * database client connects, as before). The loop of the sync process is a
 * method the entry file calls, not a hook.
 */
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    PrismaModule,
    CryptoModule,
  ],
  providers: [
    ConnectorRegistry,
    LedgerWriter,
    RunClaimService,
    DryRunExecutor,
    // Import writer: ports -> classes.
    { provide: ApplyCollectionRules, useClass: CollectionRules },
    { provide: ApplyPlanner, useClass: ModelPlanner },
    { provide: ApplyTxRunner, useClass: ApplyTx },
    { provide: ApplyShopReader, useClass: ShopReader },
    { provide: ApplyProductWriter, useClass: ProductWriter },
    { provide: ApplyCollectionWriter, useClass: CollectionWriter },
    { provide: PriceResolver, useClass: LedgerPriceResolver },
    // Listing index and storefront cache.
    RevalidationService,
    RUNNER_LISTING_INDEX_PROVIDER,
    { provide: ApplyListingIndex, useClass: RunnerListingIndex },
    { provide: ApplyRevalidation, useClass: RunnerRevalidation },
    // smart_search app: only its dirty queue (one row per store, written at
    // the end of a run). SmartSearchModule is NOT imported: its worker
    // belongs to the API process, which empties the queue.
    { provide: SEARCH_DIRTY_PORT, useClass: SearchDirtyService },
    ApplyRunStore,
    ApplyExecutor,
    // Price run: ports -> classes.
    { provide: PriceLedgerReader, useClass: LedgerPriceReader },
    { provide: PriceLedgerWriter, useClass: LedgerPriceWriter },
    { provide: ShopPriceReader, useClass: PrismaShopPriceReader },
    { provide: PriceWriter, useClass: ModelPriceWriter },
    { provide: RuleSetStore, useClass: PrismaRuleSetStore },
    { provide: MarketPriceWriter, useClass: NoMarketPriceWriter },
    { provide: RepriceListingIndex, useClass: RunnerRepriceIndex },
    RepriceRunStore,
    RepriceExecutor,
    // Phase 4: memory record, stock run.
    RunMemProbe,
    StockRunStore,
    { provide: StockLedgerStore, useClass: PrismaStockLedgerStore },
    { provide: StockShopWriter, useClass: PrismaStockShopWriter },
    { provide: StockRunExecutor, useClass: StockExecutor },
    // Phase 4: schedules, failure mail, retention.
    SupplierScheduleStore,
    { provide: SupplierSchedulePlanner, useClass: SchedulePlanner },
    { provide: SupplierOutcomeRecorder, useClass: OutcomeRecorder },
    {
      provide: SyncMailPort,
      useFactory: buildRunnerMailPort,
      inject: [ConfigService, PrismaService, CryptoService],
    },
    { provide: SyncFailureMailer, useClass: SyncMailService },
    { provide: SupplierMaintenancePort, useClass: SupplierMaintenance },
    // Phase 5: media run.
    RUNNER_MEDIA_STORAGE_PROVIDER,
    { provide: MediaFetcher, useFactory: () => new MediaHttp() },
    { provide: ImagePipeline, useClass: SharpImagePipeline },
    { provide: MediaStore, useClass: PublicMediaStore },
    { provide: MediaLedger, useClass: PrismaMediaLedger },
    { provide: MediaShopWriter, useClass: MediaWriter },
    MediaShopReader,
    MediaRunStore,
    MediaPurge,
    { provide: MediaRunExecutor, useClass: MediaExecutor },
    // Phase 8 (a): connection-wide colour and size names.
    { provide: SupplierTermSource, useClass: PrismaSupplierTermSource },
    SupplierRunner,
  ],
})
export class SupplierRunnerModule {}
