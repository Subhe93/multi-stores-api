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
import { SupplierConnectionService } from './connection/supplier-connection.service';
import { RemoveCredentialsDto, SaveConnectionDto } from './dto/connection.dto';
import { IssuesQueryDto, RunsQueryDto, StartRunDto } from './dto/run.dto';
import { SupplierRunsService } from './runs/supplier-runs.service';
import { SUPPLIER_SYNC_APP_KEY } from './supplier-sync.constants';

/** 10 supplier-touching or sensitive calls per minute per signed-in user. */
const SUPPLIER_THROTTLE = { default: { limit: 10, ttl: 60000 } };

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
 */
@Controller('stores/my/supplier-sync')
@UseGuards(AuthGuard('jwt'), RolesGuard, RequireAppGuard)
@Roles(UserRole.CREATOR)
@RequireApp(SUPPLIER_SYNC_APP_KEY)
export class SupplierSyncController {
  constructor(
    private readonly connection: SupplierConnectionService,
    private readonly runs: SupplierRunsService,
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

  /** Queues a dry run; the runner process executes it. */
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
}
