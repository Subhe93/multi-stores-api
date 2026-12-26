import { Global, Module } from '@nestjs/common';
import {
  PRODUCT_SEARCH_PORT,
  SEARCH_DIRTY_PORT,
} from '../../common/ports/product-search.port';
import { SearchDirtyService } from './search-dirty.service';
import { SearchIndexService } from './search-index.service';
import { SearchIndexWorker } from './search-index.worker';
import { SearchMatchService } from './search-match.service';
import { EmbedderClientService } from './semantic/embedder/embedder-client.service';
import { HybridSearchService } from './semantic/hybrid-search.service';
import { SearchVectorService } from './semantic/search-vector.service';
import { SearchVectorWorker } from './semantic/search-vector.worker';
import { SmartSearchOwnerController } from './smart-search.owner.controller';

// Smart search store app (plans/smart-search/PLAN.md, stage 1a). Global so
// StorefrontService can inject PRODUCT_SEARCH_PORT, and the product writers
// (RevalidationService for the calls made with `search: true`, the supplier
// sync, the importer, the translations, the platform categories, the kit
// import) SEARCH_DIRTY_PORT, `@Optional()` and without importing anything
// of the app. Imports nothing
// but the global Prisma / StoreApps modules, so there is no cycle:
// SearchDirtyService depends on PrismaService alone (RevalidationService,
// which StoreAppsService depends on, may inject it).
// At load the providers run no query; SearchIndexWorker arms one unref'd
// timer unless SEARCH_INDEX_WORKER=off.
// Stage 2 (local embeddings): the port is HybridSearchService, which wraps
// the lexical SearchMatchService and returns its answer untouched unless a
// store switched `semantic` on. EmbedderClientService does nothing at load
// (no file access, no optional package, no process); SearchVectorWorker
// arms one more unref'd timer with the same flag, unless SEARCH_SEMANTIC=off.
@Global()
@Module({
  controllers: [SmartSearchOwnerController],
  providers: [
    SearchDirtyService,
    SearchIndexService,
    SearchIndexWorker,
    SearchMatchService,
    EmbedderClientService,
    SearchVectorService,
    SearchVectorWorker,
    HybridSearchService,
    { provide: PRODUCT_SEARCH_PORT, useExisting: HybridSearchService },
    { provide: SEARCH_DIRTY_PORT, useExisting: SearchDirtyService },
  ],
  // SearchMatchService: the suggest route (SmartSearchSuggestModule) reads
  // the store vocabulary it holds.
  exports: [
    PRODUCT_SEARCH_PORT,
    SEARCH_DIRTY_PORT,
    SearchIndexService,
    SearchMatchService,
  ],
})
export class SmartSearchModule {}
