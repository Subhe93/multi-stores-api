import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Throttle } from '@nestjs/throttler';
import { UserRole } from '@prisma/client';
import { CurrentUser, RequireApp, Roles } from '../../../common/decorators';
import { RequireAppGuard } from '../../../common/guards/require-app.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { UserThrottlerGuard } from '../../../common/guards/user-throttler.guard';
import {
  DecidePendingDto,
  ModelPriceQueryDto,
  PendingQueryDto,
  SaveRuleSetDto,
} from '../dto/prices.dto';
import { SUPPLIER_SYNC_APP_KEY } from '../supplier-sync.constants';
import { AppStoreId } from '../supplier-sync.controller';
import { SupplierPricesService } from './supplier-prices.service';

/** Owner actions on the price rules and the pending list: 30 per minute. */
const PRICE_WRITE_THROTTLE = { default: { limit: 30, ttl: 60000 } };
/** The per-model look-up computes a plan on demand: 60 per minute. */
const PRICE_LOOKUP_THROTTLE = { default: { limit: 60, ttl: 60000 } };

/**
 * Owner routes of the price screen (PHASE3-DESIGN section 12), behind the
 * same class guards as the app's other owner routes: JWT, role CREATOR and
 * `@RequireApp('supplier_sync')`. The store always comes from the creator's
 * JWT; every route answers 403 STORE_APP_NOT_ENABLED while the app is not in
 * effect for the store.
 *
 * The API saves rules and decisions and reads; it never writes a price. A
 * price run is queued by POST /runs with `kind: 'REPRICE'` and executed by
 * the runner process. No answer holds a supplier base, a cost or a price
 * detail: every amount is a sale price of the store. Request bodies are
 * never logged here.
 */
@Controller('stores/my/supplier-sync/prices')
@UseGuards(AuthGuard('jwt'), RolesGuard, RequireAppGuard)
@Roles(UserRole.CREATOR)
@RequireApp(SUPPLIER_SYNC_APP_KEY)
export class SupplierPricesController {
  constructor(private readonly prices: SupplierPricesService) {}

  // -- Rules -------------------------------------------------------------------

  /** The applied set, the draft, the defaults, rate ages, the history. */
  @Get('rules')
  rules(@AppStoreId() storeId: string) {
    return this.prices.rules(storeId);
  }

  /** Validates and saves the draft. Prices nothing. */
  @Put('rules/draft')
  @Throttle(PRICE_WRITE_THROTTLE)
  @UseGuards(UserThrottlerGuard)
  saveDraft(
    @CurrentUser('id') userId: string,
    @AppStoreId() storeId: string,
    @Body() dto: SaveRuleSetDto,
  ) {
    return this.prices.saveDraft(userId, storeId, dto);
  }

  @Delete('rules/draft')
  @Throttle(PRICE_WRITE_THROTTLE)
  @UseGuards(UserThrottlerGuard)
  discardDraft(@AppStoreId() storeId: string) {
    return this.prices.discardDraft(storeId);
  }

  /** "Use again": an earlier set becomes the draft. */
  @Post('rules/:version/copy')
  @HttpCode(200)
  @Throttle(PRICE_WRITE_THROTTLE)
  @UseGuards(UserThrottlerGuard)
  copy(
    @CurrentUser('id') userId: string,
    @AppStoreId() storeId: string,
    @Param('version') version: string,
  ) {
    return this.prices.copy(userId, storeId, version);
  }

  // -- Models ------------------------------------------------------------------

  /** Before / after of one model: sale prices and states. */
  @Get('models/:code')
  @Throttle(PRICE_LOOKUP_THROTTLE)
  @UseGuards(UserThrottlerGuard)
  modelPrice(
    @AppStoreId() storeId: string,
    @Param('code') code: string,
    @Query() query: ModelPriceQueryDto,
  ) {
    return this.prices.modelPrice(storeId, code, query);
  }

  /** Clears the MANUAL mark of a model. */
  @Post('models/:code/release')
  @HttpCode(200)
  @Throttle(PRICE_WRITE_THROTTLE)
  @UseGuards(UserThrottlerGuard)
  release(@AppStoreId() storeId: string, @Param('code') code: string) {
    return this.prices.release(storeId, code);
  }

  // -- Pending list ------------------------------------------------------------

  @Get('pending')
  pending(@AppStoreId() storeId: string, @Query() query: PendingQueryDto) {
    return this.prices.pending(storeId, query);
  }

  /** Approves or rejects waiting price changes. */
  @Post('pending/decide')
  @HttpCode(200)
  @Throttle(PRICE_WRITE_THROTTLE)
  @UseGuards(UserThrottlerGuard)
  decide(
    @CurrentUser('id') userId: string,
    @AppStoreId() storeId: string,
    @Body() dto: DecidePendingDto,
  ) {
    return this.prices.decide(userId, storeId, dto);
  }
}
