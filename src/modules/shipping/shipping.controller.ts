import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Param,
  Body,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ShippingService } from './shipping.service';
import { MarketsContextService } from '../markets/markets-context.service';
import { MarketPricingService } from '../markets/market-pricing.service';
import {
  CreateShippingProfileDto,
  UpdateShippingProfileDto,
  CreateShippingZoneDto,
  UpdateShippingZoneDto,
  CreateShippingMethodDto,
  UpdateShippingMethodDto,
  CalculateShippingDto,
  EstimateShippingDto,
  EarlyShippingCostDto,
  ShippableCountriesDto,
} from './dto/shipping.dto';
import { CurrentUser, Roles } from '../../common/decorators';
import { RolesGuard } from '../../common/guards/roles.guard';
import { UserRole } from '@prisma/client';

// Every owner-scoped route resolves the requester's User.id to the
// Provider.id / Creator.id that ShippingProfile.provider_id / creator_id
// reference (see ShippingService.resolveOwner). Admin routes resolve to no
// owner, which bypasses ownership checks in the service.
@Controller('shipping')
export class ShippingController {
  constructor(
    private shippingService: ShippingService,
    private marketsContext: MarketsContextService,
    private marketPricing: MarketPricingService,
  ) {}

  @Post('profiles')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles(UserRole.PROVIDER, UserRole.CREATOR)
  async createProfile(
    @CurrentUser('id') userId: string,
    @CurrentUser('role') role: UserRole,
    @Body() dto: CreateShippingProfileDto,
  ) {
    const { ownerId, ownerType } = await this.shippingService.requireOwner(
      userId,
      role,
    );
    return this.shippingService.createProfile(ownerId, ownerType, dto);
  }

  @Get('profiles')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles(UserRole.PROVIDER, UserRole.CREATOR)
  async getProfiles(
    @CurrentUser('id') userId: string,
    @CurrentUser('role') role: UserRole,
  ) {
    const { ownerId, ownerType } = await this.shippingService.requireOwner(
      userId,
      role,
    );
    return this.shippingService.getProfiles(ownerId, ownerType);
  }

  @Post('profiles/:profileId/zones')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles(UserRole.PROVIDER, UserRole.CREATOR, UserRole.ADMIN)
  async addZone(
    @Param('profileId') profileId: string,
    @Body() dto: CreateShippingZoneDto,
    @CurrentUser('id') userId: string,
    @CurrentUser('role') role: UserRole,
  ) {
    const owner = await this.shippingService.resolveOwner(userId, role);
    return this.shippingService.addZone(
      profileId,
      dto,
      owner?.ownerId,
      owner?.ownerType,
    );
  }

  @Put('zones/:id')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles(UserRole.PROVIDER, UserRole.CREATOR, UserRole.ADMIN)
  async updateZone(
    @Param('id') id: string,
    @Body() dto: UpdateShippingZoneDto,
    @CurrentUser('id') userId: string,
    @CurrentUser('role') role: UserRole,
  ) {
    const owner = await this.shippingService.resolveOwner(userId, role);
    return this.shippingService.updateZone(
      id,
      dto,
      owner?.ownerId,
      owner?.ownerType,
    );
  }

  @Put('profiles/:id/default')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles(UserRole.PROVIDER, UserRole.CREATOR)
  async setDefaultProfile(
    @Param('id') id: string,
    @CurrentUser('id') userId: string,
    @CurrentUser('role') role: UserRole,
  ) {
    const { ownerId, ownerType } = await this.shippingService.requireOwner(
      userId,
      role,
    );
    return this.shippingService.setDefaultProfile(id, ownerId, ownerType);
  }

  // Rename a profile (owner-scoped like the other profile routes).
  @Put('profiles/:id')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles(UserRole.PROVIDER, UserRole.CREATOR)
  async updateProfile(
    @Param('id') id: string,
    @Body() dto: UpdateShippingProfileDto,
    @CurrentUser('id') userId: string,
    @CurrentUser('role') role: UserRole,
  ) {
    const { ownerId, ownerType } = await this.shippingService.requireOwner(
      userId,
      role,
    );
    return this.shippingService.updateProfile(id, dto, ownerId, ownerType);
  }

  @Delete('profiles/:id')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles(UserRole.PROVIDER, UserRole.CREATOR)
  async deleteProfile(
    @Param('id') id: string,
    @CurrentUser('id') userId: string,
    @CurrentUser('role') role: UserRole,
  ) {
    const { ownerId, ownerType } = await this.shippingService.requireOwner(
      userId,
      role,
    );
    return this.shippingService.deleteProfile(id, ownerId, ownerType);
  }

  @Delete('zones/:id')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles(UserRole.PROVIDER, UserRole.CREATOR, UserRole.ADMIN)
  async deleteZone(
    @Param('id') id: string,
    @CurrentUser('id') userId: string,
    @CurrentUser('role') role: UserRole,
  ) {
    const owner = await this.shippingService.resolveOwner(userId, role);
    return this.shippingService.deleteZone(
      id,
      owner?.ownerId,
      owner?.ownerType,
    );
  }

  // ── Methods (owner-scoped like zones; admin bypasses ownership) ───────────

  @Post('zones/:zoneId/methods')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles(UserRole.PROVIDER, UserRole.CREATOR, UserRole.ADMIN)
  async addMethod(
    @Param('zoneId') zoneId: string,
    @Body() dto: CreateShippingMethodDto,
    @CurrentUser('id') userId: string,
    @CurrentUser('role') role: UserRole,
  ) {
    const owner = await this.shippingService.resolveOwner(userId, role);
    return this.shippingService.addMethod(
      zoneId,
      dto,
      owner?.ownerId,
      owner?.ownerType,
    );
  }

  @Put('methods/:id')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles(UserRole.PROVIDER, UserRole.CREATOR, UserRole.ADMIN)
  async updateMethod(
    @Param('id') id: string,
    @Body() dto: UpdateShippingMethodDto,
    @CurrentUser('id') userId: string,
    @CurrentUser('role') role: UserRole,
  ) {
    const owner = await this.shippingService.resolveOwner(userId, role);
    return this.shippingService.updateMethod(
      id,
      dto,
      owner?.ownerId,
      owner?.ownerType,
    );
  }

  @Delete('methods/:id')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles(UserRole.PROVIDER, UserRole.CREATOR, UserRole.ADMIN)
  async deleteMethod(
    @Param('id') id: string,
    @CurrentUser('id') userId: string,
    @CurrentUser('role') role: UserRole,
  ) {
    const owner = await this.shippingService.resolveOwner(userId, role);
    return this.shippingService.deleteMethod(
      id,
      owner?.ownerId,
      owner?.ownerType,
    );
  }

  // Public: price one profile for a destination (legacy single-cost shape + methods)
  @Post('calculate')
  calculate(@Body() dto: CalculateShippingDto) {
    return this.shippingService.calculate(dto);
  }

  // Public: destination countries the given products can all ship to, so
  // the checkout country list only offers countries it can deliver to.
  @Post('countries')
  countries(@Body() dto: ShippableCountriesDto) {
    return this.shippingService.shippableCountries(dto.product_ids);
  }

  // Public: every shipping method for a set of products and a destination,
  // plus the legacy cost/estimated_days of the cheapest one.
  @Post('estimate')
  async estimate(@Body() dto: EstimateShippingDto) {
    // Markets app: a storefront on a market domain sends its store and
    // market so costs and the free threshold match POST /orders/quote.
    const market =
      dto.store_id && dto.market_key
        ? await this.marketsContext.resolve(dto.store_id, dto.market_key, {
            preview: dto.preview === true,
          })
        : null;
    return this.shippingService.estimate(
      dto,
      market
        ? {
            toBase: (a) => this.marketPricing.toBaseMoney(market, a),
            fromBase: (a) => this.marketPricing.convertMoney(market, a),
          }
        : null,
    );
  }

  // Public: the early "+ shipping" line of a product page (M177 step 2).
  // One product, several (item count, line total) cases; `costs` is aligned
  // with `scenarios`, null = show nothing. All null while the store switch
  // (`checkout_settings.show_shipping_early`) is off.
  @Post('early-cost')
  async earlyCost(@Body() dto: EarlyShippingCostDto) {
    if (!(await this.shippingService.earlyShippingEnabled(dto.store_id))) {
      return { costs: dto.scenarios.map(() => null) };
    }
    // Same market resolution as POST /orders/quote (no key = the store's
    // default market) and the same conversion as POST /shipping/estimate.
    const market = await this.marketsContext.resolve(
      dto.store_id,
      dto.market_key,
      { preview: dto.preview === true },
    );
    return this.shippingService.earlyCosts(
      dto,
      market
        ? {
            toBase: (a) => this.marketPricing.toBaseMoney(market, a),
            fromBase: (a) => this.marketPricing.convertMoney(market, a),
          }
        : null,
    );
  }
}
