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
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Throttle } from '@nestjs/throttler';
import { UserRole } from '@prisma/client';
import {
  CurrentUser,
  RequireApp,
  Roles,
  VerifiedAccount,
} from '../../common/decorators';
import type { RequestUser } from '../../common/decorators';
import {
  RequireAppGuard,
  type RequestWithAppStore,
} from '../../common/guards/require-app.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { UserThrottlerGuard } from '../../common/guards/user-throttler.guard';
import { VerifiedAccountGuard } from '../../common/guards/verified-account.guard';
import { ReqMeta, type RequestMeta } from '../security/request-meta';
import { SupplierCategoriesService } from './categories/supplier-categories.service';
import { SupplierConnectionService } from './connection/supplier-connection.service';
import { UpdateCategoryMapDto } from './dto/categories.dto';
import { RemoveCredentialsDto, SaveConnectionDto } from './dto/connection.dto';
import { ModelsQueryDto, UnlockModelDto } from './dto/models.dto';
import { MediaSourcesQueryDto, UpdateMediaSettingsDto } from './dto/media.dto';
import { IssuesQueryDto, RunsQueryDto, StartRunDto } from './dto/run.dto';
import { UpdateScheduleDto } from './dto/schedule.dto';
import { SupplierMediaService } from './media/supplier-media.service';
import { SupplierModelsService } from './models/supplier-models.service';
import { SupplierRunsService } from './runs/supplier-runs.service';
import { SupplierScheduleService } from './schedule/supplier-schedule.service';
import { SupplierStockService } from './stock/supplier-stock.service';
import { SUPPLIER_SYNC_APP_KEY } from './supplier-sync.constants';

/** 10 supplier-touching or sensitive calls per minute per signed-in user. */
const SUPPLIER_THROTTLE = { default: { limit: 10, ttl: 60000 } };
/** Owner actions on models and categories: one per click, 60 per minute. */
const MAPPING_THROTTLE = { default: { limit: 60, ttl: 60000 } };

/** The store RequireAppGuard resolved from the creator's JWT. */
export const AppStoreId = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): string => {
    const id = ctx.switchToHttp().getRequest<RequestWithAppStore>().appStoreId;
    if (!id) {
      throw new ForbiddenException({
        code: 'STORE_APP_NOT_ENABLED',
        message: 'The "supplier_sync" app is not enabled for this store.',
      });
    }
    return id;
  },
);

/**
 * Owner routes of the supplier_sync app (design 3.3). The store always comes
 * from the creator's JWT; every route answers 403 STORE_APP_NOT_ENABLED
 * while the app is not in effect for the store, and 403
 * SUPPLIER_SYNC_INDEPENDENT_ONLY for a store that is not independent.
 *
 * No answer holds the supplier login, its encrypted form or a token: only
 * "saved", a masked user name and the last verified time. Request bodies
 * are never logged here.
 *
 * Import writer (PHASE2-DESIGN 17): the same gates cover the models and
 * categories routes. They read and write the app's own ledger rows; no
 * answer holds a cost or a price. Products are written by the runner
 * process only: POST /runs with mode APPLY just queues the run.
 *
 * Phases 4 and 5 (PHASE4-DESIGN 14.1, PHASE5-DESIGN 17): the schedules,
 * the stock summary and the media settings. Row reads and writes of the
 * app's own tables only: nothing is executed here and no supplier or media
 * host is called. POST /runs also queues STOCK and MEDIA runs.
 */
@Controller('stores/my/supplier-sync')
@UseGuards(AuthGuard('jwt'), RolesGuard, RequireAppGuard)
@Roles(UserRole.CREATOR)
@RequireApp(SUPPLIER_SYNC_APP_KEY)
export class SupplierSyncController {
  constructor(
    private readonly connection: SupplierConnectionService,
    private readonly runs: SupplierRunsService,
    private readonly models: SupplierModelsService,
    private readonly categories: SupplierCategoriesService,
    private readonly schedules: SupplierScheduleService,
    private readonly stock: SupplierStockService,
    private readonly media: SupplierMediaService,
  ) {}

  /** Connectors, the connection, runner liveness, active and last run. */
  @Get()
  overview(@AppStoreId() storeId: string) {
    return this.connection.overview(storeId);
  }

  /** Saves the login (step-up: password, plus 2FA when on) and / or settings. */
  @Put('connection')
  @VerifiedAccount()
  @Throttle(SUPPLIER_THROTTLE)
  @UseGuards(VerifiedAccountGuard, UserThrottlerGuard)
  save(
    @CurrentUser() user: RequestUser,
    @AppStoreId() storeId: string,
    @Body() dto: SaveConnectionDto,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.connection.save(user, storeId, dto, meta);
  }

  /** One login call to the supplier; the outcome is in the answer. */
  @Post('connection/verify')
  @HttpCode(200)
  @Throttle(SUPPLIER_THROTTLE)
  @UseGuards(UserThrottlerGuard)
  verify(@AppStoreId() storeId: string) {
    return this.connection.verify(storeId);
  }

  /** Removes the login (step-up). The ledger is kept. */
  @Delete('connection/credentials')
  @Throttle(SUPPLIER_THROTTLE)
  @UseGuards(UserThrottlerGuard)
  removeCredentials(
    @CurrentUser() user: RequestUser,
    @AppStoreId() storeId: string,
    @Body() dto: RemoveCredentialsDto,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.connection.removeCredentials(
      user,
      storeId,
      { current_password: dto.current_password, totp_code: dto.totp_code },
      meta,
    );
  }

  /** Queues a dry run or an import; the runner process executes it. */
  @Post('runs')
  @HttpCode(202)
  @Throttle(SUPPLIER_THROTTLE)
  @UseGuards(UserThrottlerGuard)
  startRun(
    @CurrentUser('id') userId: string,
    @AppStoreId() storeId: string,
    @Body() dto: StartRunDto,
  ) {
    return this.runs.start(userId, storeId, dto);
  }

  @Get('runs')
  listRuns(@AppStoreId() storeId: string, @Query() query: RunsQueryDto) {
    return this.runs.list(storeId, query);
  }

  @Get('runs/:id')
  getRun(@AppStoreId() storeId: string, @Param('id') id: string) {
    return this.runs.get(storeId, id);
  }

  @Get('runs/:id/report')
  report(@AppStoreId() storeId: string, @Param('id') id: string) {
    return this.runs.report(storeId, id);
  }

  @Get('runs/:id/issues')
  issues(
    @AppStoreId() storeId: string,
    @Param('id') id: string,
    @Query() query: IssuesQueryDto,
  ) {
    return this.runs.issues(storeId, id, query);
  }

  @Post('runs/:id/cancel')
  @HttpCode(200)
  cancel(@AppStoreId() storeId: string, @Param('id') id: string) {
    return this.runs.cancel(storeId, id);
  }

  // -- Models ------------------------------------------------------------------

  /** Ledger models with their state, product, locks and last action. */
  @Get('models')
  listModels(@AppStoreId() storeId: string, @Query() query: ModelsQueryDto) {
    return this.models.list(storeId, query);
  }

  /** Leaves a model out of the import. */
  @Post('models/:code/exclude')
  @HttpCode(200)
  @Throttle(MAPPING_THROTTLE)
  @UseGuards(UserThrottlerGuard)
  excludeModel(@AppStoreId() storeId: string, @Param('code') code: string) {
    return this.models.exclude(storeId, code);
  }

  /** Takes a model into the import again. */
  @Post('models/:code/include')
  @HttpCode(200)
  @Throttle(MAPPING_THROTTLE)
  @UseGuards(UserThrottlerGuard)
  includeModel(@AppStoreId() storeId: string, @Param('code') code: string) {
    return this.models.include(storeId, code);
  }

  /** Releases the lock of one field group. */
  @Post('models/:code/unlock')
  @HttpCode(200)
  @Throttle(MAPPING_THROTTLE)
  @UseGuards(UserThrottlerGuard)
  unlockModel(
    @AppStoreId() storeId: string,
    @Param('code') code: string,
    @Body() dto: UnlockModelDto,
  ) {
    return this.models.unlock(storeId, code, dto.field);
  }

  // -- Categories --------------------------------------------------------------

  /** Supplier categories with mode, collection and model count. */
  @Get('categories')
  listCategories(@AppStoreId() storeId: string) {
    return this.categories.list(storeId);
  }

  /** The owner's choice for one supplier category (`:id` is its supplier id). */
  @Put('categories/:id')
  @Throttle(MAPPING_THROTTLE)
  @UseGuards(UserThrottlerGuard)
  updateCategory(
    @AppStoreId() storeId: string,
    @Param('id') id: string,
    @Body() dto: UpdateCategoryMapDto,
  ) {
    return this.categories.update(storeId, id, {
      mode: dto.mode,
      creator_category_id: dto.creator_category_id,
    });
  }

  // -- Schedules and stock (phase 4) --------------------------------------------

  /** Both schedules, the calls of the last 24 h, the sync process beacon, a hold. */
  @Get('schedule')
  getSchedules(@AppStoreId() storeId: string) {
    return this.schedules.overview(storeId);
  }

  /** Switches one schedule (CATALOG or STOCK) on or off and saves its settings. */
  @Put('schedule/:kind')
  @Throttle(MAPPING_THROTTLE)
  @UseGuards(UserThrottlerGuard)
  updateSchedule(
    @AppStoreId() storeId: string,
    @Param('kind') kind: string,
    @Body() dto: UpdateScheduleDto,
  ) {
    return this.schedules.update(storeId, kind, dto);
  }

  /** Counts of known, unknown, zero and incoming stock; freshness. */
  @Get('stock/summary')
  stockSummary(@AppStoreId() storeId: string) {
    return this.stock.summary(storeId);
  }

  // -- Media (phase 5) -------------------------------------------------------------

  @Get('media/summary')
  mediaSummary(@AppStoreId() storeId: string) {
    return this.media.summary(storeId);
  }

  /** Failed, gone and quarantined picture sources, by file name only. */
  @Get('media/sources')
  mediaSources(
    @AppStoreId() storeId: string,
    @Query() query: MediaSourcesQueryDto,
  ) {
    return this.media.sources(storeId, query);
  }

  /** The media mode, the permission record and the limits. */
  @Put('media/settings')
  @Throttle(SUPPLIER_THROTTLE)
  @UseGuards(UserThrottlerGuard)
  updateMediaSettings(
    @CurrentUser('id') userId: string,
    @AppStoreId() storeId: string,
    @Body() dto: UpdateMediaSettingsDto,
  ) {
    return this.media.update(userId, storeId, dto);
  }
}
