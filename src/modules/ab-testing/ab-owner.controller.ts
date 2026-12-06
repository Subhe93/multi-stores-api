import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { UserRole } from '@prisma/client';
import { CurrentUser, Roles } from '../../common/decorators';
import type { RequestUser } from '../../common/decorators';
import { RolesGuard } from '../../common/guards/roles.guard';
import { ReqMeta, type RequestMeta } from '../security/request-meta';
import { AbExperimentsService } from './ab-experiments.service';
import { AbOwnerService } from './ab-owner.service';
import { AbResultsService } from './ab-results.service';
import type { AbActor } from './ab-testing.types';
import {
  AbProductPickerQueryDto,
  DuplicateAbExperimentDto,
  OwnerAbExperimentsQueryDto,
  OwnerCreateAbExperimentDto,
  OwnerStartAbExperimentDto,
  OwnerUpdateAbExperimentDto,
} from './dto/experiment.dto';

const actorOf = (user: RequestUser): AbActor => ({
  id: user.id,
  email: user.email,
  role: 'CREATOR',
});

/**
 * The store owner's side of the experiments of their store. The store
 * always comes from the creator's JWT; an experiment of another store
 * answers 404. Every route answers 403 STORE_APP_NOT_AVAILABLE while the
 * app is not available for the store.
 *
 * Two kinds of owner (M181b):
 *  - INDEPENDENT store: the owner manages A/B testing alone (create, edit,
 *    duplicate, delete a draft, preview link, start, pause, resume, end,
 *    results) through AbOwnerService, which reuses the admin code path.
 *  - MARKETPLACE store: read-only plus Stop (end), as in M181; every
 *    authoring route answers 403 AB_OWNER_INDEPENDENT_ONLY, drafts are not
 *    listed and no answer holds a preview token.
 *
 * The "require statistics consent" setting has no owner route: it stays the
 * platform admin's (AbAdminController).
 */
@Controller('stores/my/ab-testing')
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(UserRole.CREATOR)
export class AbOwnerController {
  constructor(
    private readonly experiments: AbExperimentsService,
    private readonly results: AbResultsService,
    private readonly owner: AbOwnerService,
  ) {}

  // -- Store helpers ---------------------------------------------------------

  /** App state, the consent setting (read-only) and whether the owner authors. */
  @Get('settings')
  settings(@CurrentUser('id') userId: string) {
    return this.experiments.ownerSettings(userId);
  }

  @Get('products')
  products(
    @CurrentUser() user: RequestUser,
    @Query() query: AbProductPickerQueryDto,
  ) {
    return this.owner.productPicker(actorOf(user), query);
  }

  @Get('sections')
  sections(@CurrentUser() user: RequestUser) {
    return this.owner.sections(actorOf(user));
  }

  // -- Experiments -----------------------------------------------------------

  @Get('experiments')
  list(
    @CurrentUser('id') userId: string,
    @Query() query: OwnerAbExperimentsQueryDto,
  ) {
    return this.experiments.ownerList(userId, query);
  }

  @Post('experiments')
  create(
    @CurrentUser() user: RequestUser,
    @Body() dto: OwnerCreateAbExperimentDto,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.owner.create(actorOf(user), dto, meta);
  }

  @Get('experiments/:id')
  get(@CurrentUser('id') userId: string, @Param('id') id: string) {
    return this.experiments.ownerGet(userId, id);
  }

  @Patch('experiments/:id')
  update(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body() dto: OwnerUpdateAbExperimentDto,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.owner.update(actorOf(user), id, dto, meta);
  }

  @Delete('experiments/:id')
  @HttpCode(204)
  async remove(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @ReqMeta() meta: RequestMeta,
  ): Promise<void> {
    await this.owner.remove(actorOf(user), id, meta);
  }

  @Get('experiments/:id/results')
  async getResults(@CurrentUser('id') userId: string, @Param('id') id: string) {
    return this.results.results(
      await this.experiments.ownerExperimentId(userId, id),
    );
  }

  @Post('experiments/:id/start')
  @HttpCode(200)
  start(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body() dto: OwnerStartAbExperimentDto,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.owner.start(
      actorOf(user),
      id,
      { current_password: dto.current_password, totp_code: dto.totp_code },
      meta,
    );
  }

  @Post('experiments/:id/pause')
  @HttpCode(200)
  pause(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.owner.pause(actorOf(user), id, meta);
  }

  @Post('experiments/:id/resume')
  @HttpCode(200)
  resume(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.owner.resume(actorOf(user), id, meta);
  }

  /** Stop: every owner, also on a MARKETPLACE store (M181). */
  @Post('experiments/:id/end')
  @HttpCode(200)
  end(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.experiments.ownerEnd(actorOf(user), id, meta);
  }

  @Post('experiments/:id/duplicate')
  duplicate(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body() dto: DuplicateAbExperimentDto,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.owner.duplicate(actorOf(user), id, dto.name, meta);
  }

  @Post('experiments/:id/preview-token')
  @HttpCode(200)
  previewToken(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.owner.regeneratePreviewToken(actorOf(user), id, meta);
  }
}
