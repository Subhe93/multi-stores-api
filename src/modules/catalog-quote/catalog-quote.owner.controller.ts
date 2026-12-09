import {
  Body,
  Controller,
  createParamDecorator,
  Delete,
  ExecutionContext,
  ForbiddenException,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Throttle } from '@nestjs/throttler';
import { UserRole } from '@prisma/client';
import { CurrentUser, RequireApp, Roles } from '../../common/decorators';
import {
  RequireAppGuard,
  type RequestWithAppStore,
} from '../../common/guards/require-app.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { UserThrottlerGuard } from '../../common/guards/user-throttler.guard';
import {
  CATALOG_QUOTE_APP_KEY,
  EXPORT_THROTTLE,
  RESEND_THROTTLE,
} from './catalog-quote.constants';
import {
  ExportQuoteRequestsQueryDto,
  ListQuoteRequestsQueryDto,
  ResendQuoteMailDto,
  UpdateQuoteNoteDto,
  UpdateQuoteStatusDto,
} from './dto/owner-quote.dto';
import { QuoteRequestsService } from './quote-requests.service';

/** The store RequireAppGuard resolved from the creator's JWT. */
export const QuoteAppStoreId = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): string => {
    const id = ctx.switchToHttp().getRequest<RequestWithAppStore>().appStoreId;
    if (!id) {
      throw new ForbiddenException({
        code: 'STORE_APP_NOT_ENABLED',
        message: 'The "catalog_quote" app is not enabled for this store.',
      });
    }
    return id;
  },
);

/**
 * Owner routes of the catalog_quote app (plans/namez-business/
 * PHASE6-DESIGN.md, section 7.1). The store always comes from the creator's
 * JWT; every route answers 403 STORE_APP_NOT_ENABLED while the app is not in
 * effect for the store (the data is kept). A request of another store
 * answers 404.
 *
 * The app's settings are read and saved through the existing generic routes
 * (GET /stores/my/apps, PUT /stores/my/apps/catalog_quote).
 */
@Controller('stores/my/quote-requests')
@UseGuards(AuthGuard('jwt'), RolesGuard, RequireAppGuard)
@Roles(UserRole.CREATOR)
@RequireApp(CATALOG_QUOTE_APP_KEY)
export class CatalogQuoteOwnerController {
  constructor(private readonly requests: QuoteRequestsService) {}

  @Get()
  list(
    @QuoteAppStoreId() storeId: string,
    @Query() query: ListQuoteRequestsQueryDto,
  ) {
    return this.requests.list(storeId, query);
  }

  /** Count of NEW requests (menu badge). */
  @Get('new-count')
  newCount(@QuoteAppStoreId() storeId: string) {
    return this.requests.newCount(storeId);
  }

  /** CSV of the requests (at most 5000 rows). Before `:id` on purpose. */
  @Get('export.csv')
  @UseGuards(UserThrottlerGuard)
  @Throttle(EXPORT_THROTTLE)
  async exportCsv(
    @QuoteAppStoreId() storeId: string,
    @Query() query: ExportQuoteRequestsQueryDto,
  ): Promise<StreamableFile> {
    const csv = await this.requests.exportCsv(storeId, query);
    // BOM so Excel opens the UTF-8 file correctly.
    return new StreamableFile(Buffer.from(`\uFEFF${csv}`, 'utf8'), {
      type: 'text/csv; charset=utf-8',
      disposition: 'attachment; filename="quote-requests.csv"',
    });
  }

  @Get(':id')
  detail(
    @QuoteAppStoreId() storeId: string,
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.requests.detail(storeId, id, userId);
  }

  @Patch(':id/status')
  setStatus(
    @QuoteAppStoreId() storeId: string,
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateQuoteStatusDto,
  ) {
    return this.requests.setStatus(storeId, id, dto.status, userId);
  }

  @Put(':id/note')
  setNote(
    @QuoteAppStoreId() storeId: string,
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateQuoteNoteDto,
  ) {
    return this.requests.setNote(storeId, id, dto.internal_note, userId);
  }

  @Post(':id/resend-mail')
  @HttpCode(200)
  @UseGuards(UserThrottlerGuard)
  @Throttle(RESEND_THROTTLE)
  resend(
    @QuoteAppStoreId() storeId: string,
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ResendQuoteMailDto,
  ) {
    return this.requests.resend(storeId, id, dto.target, userId);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(
    @QuoteAppStoreId() storeId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    await this.requests.remove(storeId, id);
  }
}
