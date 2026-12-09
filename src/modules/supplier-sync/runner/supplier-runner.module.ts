import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { CryptoModule } from '../../../common/crypto/crypto.module';
import { RevalidationService } from '../../../common/revalidation/revalidation.service';
import { PrismaModule } from '../../../prisma/prisma.module';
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
import { ApplyListingIndex, ApplyRevalidation } from '../runs/apply-effects';
import { ApplyRunStore } from '../runs/apply-run.store';
import { ApplyExecutor } from '../runs/apply.executor';
import { DryRunExecutor } from '../runs/dry-run.executor';
import { LedgerWriter } from '../runs/ledger-writer';
import { RepriceRunStore } from '../runs/reprice-run.store';
import { RepriceExecutor } from '../runs/reprice.executor';
import { RunClaimService } from '../runs/run-claim.service';
import {
  RUNNER_LISTING_INDEX_PROVIDER,
  RunnerListingIndex,
  RunnerRevalidation,
} from './listing-index.runner';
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
 *    that writes nothing.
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
    SupplierRunner,
  ],
})
export class SupplierRunnerModule {}
