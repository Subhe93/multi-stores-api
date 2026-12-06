import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import { ReqMeta, type RequestMeta } from '../security/request-meta';
import { AbBeaconService } from './ab-beacon.service';
import { AbExperimentsService } from './ab-experiments.service';
import { AB_BEACON_LIMIT_PER_MINUTE } from './ab-testing.constants';
import { AbBeaconDto } from './dto/beacon.dto';

/**
 * Public storefront side of the A/B experiments app (M181): no
 * authentication, no cookies.
 *
 * No @RequireApp on purpose: with the app off both routes must answer
 * "nothing" (null / 204) instead of an error the storefront would have to
 * handle, and the preview read works while the app is available but off.
 */
@Controller('storefront')
export class AbStorefrontController {
  constructor(
    private readonly experiments: AbExperimentsService,
    private readonly beacon: AbBeaconService,
  ) {}

  // Called by the Next server (cached under the store tag): not throttled,
  // like the sibling product reads.
  @Get(':slug/products/:productSlug/experiment')
  @SkipThrottle()
  experiment(
    @Param('slug') slug: string,
    @Param('productSlug') productSlug: string,
    @Query('preview_token') previewToken?: string,
  ) {
    return this.experiments.storefrontPayload(
      slug,
      productSlug,
      typeof previewToken === 'string' ? previewToken : undefined,
    );
  }

  // Sent by the browser. Always 204: an unknown or stopped experiment, a
  // bot, a duplicate and a capped request all look the same from outside.
  @Post(':slug/ab/events')
  @HttpCode(204)
  @Throttle({ default: { limit: AB_BEACON_LIMIT_PER_MINUTE, ttl: 60000 } })
  async event(
    @Param('slug') slug: string,
    @Body() dto: AbBeaconDto,
    @ReqMeta() meta: RequestMeta,
  ): Promise<void> {
    await this.beacon.record(slug, dto, meta);
  }
}
