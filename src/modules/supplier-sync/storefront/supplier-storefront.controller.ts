import {
  Controller,
  createParamDecorator,
  ExecutionContext,
  Get,
  Header,
  NotFoundException,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  SupplierSyncAvailableGuard,
  type SupplierStoreRequest,
} from './supplier-available.guard';
import { SupplierFactsService } from './supplier-facts.service';
import { SupplierGoService } from './supplier-go.service';
import {
  FACTS_MAX_AGE_S,
  SUPPLIER_NOT_AVAILABLE,
  SUPPLIER_STOREFRONT_THROTTLE,
  type SupplierFactsAnswer,
  type SupplierGoAnswer,
} from './supplier-storefront.views';

/** The store SupplierSyncAvailableGuard resolved from the `:slug` of the route. */
export const SupplierStoreId = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): string => {
    const id = ctx
      .switchToHttp()
      .getRequest<SupplierStoreRequest>().supplierStoreId;
    if (!id) throw new NotFoundException(SUPPLIER_NOT_AVAILABLE);
    return id;
  },
);

/**
 * Public reads of the supplier_sync app (plans/namez-business/
 * PHASE7-DESIGN.md, sections 5.5 and 7). No login, GET only, nothing is
 * written. Not behind @RequireApp: its 403 names the app, and these routes
 * answer one neutral 404 (NOT_AVAILABLE) for an unknown store, a store
 * without the app and everything that is not there.
 */
@Controller('storefront')
@UseGuards(SupplierSyncAvailableGuard)
export class SupplierStorefrontController {
  constructor(
    private readonly go: SupplierGoService,
    private readonly factsService: SupplierFactsService,
  ) {}

  /** Article-number lookup: the product (and variant) a code belongs to. */
  @Get(':slug/supplier/go/:code')
  @Throttle(SUPPLIER_STOREFRONT_THROTTLE)
  async find(
    @SupplierStoreId() storeId: string,
    @Param('code') code: string,
    @Query('locale') locale?: string,
  ): Promise<SupplierGoAnswer> {
    const answer = await this.go.find(storeId, code, locale);
    if (!answer) throw new NotFoundException(SUPPLIER_NOT_AVAILABLE);
    return answer;
  }

  /** Supplier facts of one product page. */
  @Get(':slug/supplier/products/:productId/facts')
  @Throttle(SUPPLIER_STOREFRONT_THROTTLE)
  @Header('Cache-Control', `public, max-age=${FACTS_MAX_AGE_S}`)
  async facts(
    @SupplierStoreId() storeId: string,
    @Param('productId') productId: string,
    @Query('locale') locale?: string,
  ): Promise<SupplierFactsAnswer> {
    const answer = await this.factsService.facts(storeId, productId, locale);
    if (!answer) throw new NotFoundException(SUPPLIER_NOT_AVAILABLE);
    return answer;
  }
}
