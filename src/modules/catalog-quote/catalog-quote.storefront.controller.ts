import {
  Body,
  Controller,
  createParamDecorator,
  ExecutionContext,
  HttpCode,
  NotFoundException,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { ReqMeta, type RequestMeta } from '../security/request-meta';
import {
  CatalogQuoteAvailableGuard,
  type QuoteStoreRequest,
} from './catalog-quote-available.guard';
import {
  PREVIEW_THROTTLE,
  QUOTE_REQUESTS_NOT_AVAILABLE,
  SUBMIT_THROTTLE,
} from './catalog-quote.constants';
import { PreviewQuoteDto, SubmitQuoteRequestDto } from './dto/submit-quote.dto';
import { QuoteSubmitService } from './quote-submit.service';

/** The store CatalogQuoteAvailableGuard resolved from the `:slug` of the route. */
export const QuoteStoreId = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): string => {
    const id = ctx.switchToHttp().getRequest<QuoteStoreRequest>().quoteStoreId;
    if (!id) throw new NotFoundException(QUOTE_REQUESTS_NOT_AVAILABLE);
    return id;
  },
);

/**
 * Public routes of the catalog_quote app (plans/namez-business/
 * PHASE6-DESIGN.md, section 3.1). No login. Not behind @RequireApp: its 403
 * names the app, and these routes answer one neutral 404
 * (QUOTE_REQUESTS_NOT_AVAILABLE) for an unknown store, a store that is not
 * active and a store without the app, decided by the guard before the body
 * is validated.
 *
 * No answer of these routes holds contact data.
 */
@Controller('storefront')
@UseGuards(CatalogQuoteAvailableGuard)
export class CatalogQuoteStorefrontController {
  constructor(private readonly quotes: QuoteSubmitService) {}

  /** Priced lines of a request basket. Writes nothing. */
  @Post(':slug/quote-requests/preview')
  @HttpCode(200)
  @Throttle(PREVIEW_THROTTLE)
  preview(@QuoteStoreId() storeId: string, @Body() dto: PreviewQuoteDto) {
    return this.quotes.preview(storeId, dto);
  }

  /** Sends a quote request: 201, or 200 for the replay of the same submit. */
  @Post(':slug/quote-requests')
  @Throttle(SUBMIT_THROTTLE)
  async submit(
    @QuoteStoreId() storeId: string,
    @Body() dto: SubmitQuoteRequestDto,
    @ReqMeta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { answer, created } = await this.quotes.submit(storeId, dto, {
      ip: meta.ip,
    });
    if (!created) res.status(200);
    return answer;
  }
}
