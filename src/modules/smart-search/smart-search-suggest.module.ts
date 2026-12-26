import { Module } from '@nestjs/common';
import { StorefrontGateModule } from '../storefront/storefront-gate.service';
import { StorefrontModule } from '../storefront/storefront.module';
import { SearchSuggestService } from './search-suggest.service';
import {
  SmartSearchAvailableGuard,
  SmartSearchStorefrontController,
} from './smart-search.storefront.controller';

// Suggest route of the smart_search app (plans/smart-search/PLAN.md, stage
// 1c). A module of its own, so SmartSearchModule keeps importing nothing
// (the product writers and the supplier runner bind its ports without the
// storefront graph). This one imports the storefront: the products of a
// suggestion are a page of StorefrontService.getProducts. The storefront
// module imports nothing of the app, so there is no cycle. SearchMatchService
// comes from the global SmartSearchModule.
@Module({
  imports: [StorefrontModule, StorefrontGateModule],
  controllers: [SmartSearchStorefrontController],
  providers: [SearchSuggestService, SmartSearchAvailableGuard],
})
export class SmartSearchSuggestModule {}
