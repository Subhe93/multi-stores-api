import { Body, Controller, Get, Put, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Throttle } from '@nestjs/throttler';
import { UserRole } from '@prisma/client';
import { CurrentUser, RequireApp, Roles } from '../../../common/decorators';
import type { RequestUser } from '../../../common/decorators';
import { RequireAppGuard } from '../../../common/guards/require-app.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { UserThrottlerGuard } from '../../../common/guards/user-throttler.guard';
import { UpdateTextSettingsDto } from '../dto/translation.dto';
import { AppStoreId } from '../supplier-sync.controller';
import { SUPPLIER_SYNC_APP_KEY } from '../supplier-sync.constants';
import { SupplierTextSettingsService } from './supplier-text-settings.service';

/** Owner settings changes: one per click, 60 per minute. */
const TEXT_SETTINGS_THROTTLE = { default: { limit: 60, ttl: 60000 } };

/**
 * Owner route of phase 8, branch (a): the supplier-text setting of the
 * connection (PHASE8-DESIGN 11, branch (a) subset). Same gates as the main
 * supplier-sync controller: JWT, creator role, the app in effect for the
 * store (403 STORE_APP_NOT_ENABLED otherwise); the store comes from the
 * token. No answer holds a credential, a cost or supplier text.
 */
@Controller('stores/my/supplier-sync')
@UseGuards(AuthGuard('jwt'), RolesGuard, RequireAppGuard)
@Roles(UserRole.CREATOR)
@RequireApp(SUPPLIER_SYNC_APP_KEY)
export class SupplierTextController {
  constructor(private readonly text: SupplierTextSettingsService) {}

  /** The setting, the connection's languages and the last apply's text counts. */
  @Get('translation')
  get(@AppStoreId() storeId: string) {
    return this.text.get(storeId);
  }

  /** Changes the setting; refused while a run is queued or running. */
  @Put('translation')
  @Throttle(TEXT_SETTINGS_THROTTLE)
  @UseGuards(UserThrottlerGuard)
  update(
    @CurrentUser() user: RequestUser,
    @AppStoreId() storeId: string,
    @Body() dto: UpdateTextSettingsDto,
  ) {
    return this.text.update(user.id, storeId, dto);
  }
}
