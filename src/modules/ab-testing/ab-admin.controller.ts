import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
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
import { AbResultsService } from './ab-results.service';
import type { AbActor } from './ab-testing.types';
import {
  AbProductPickerQueryDto,
  AbTestingSettingsDto,
  AdminAbExperimentsQueryDto,
  CreateAbExperimentDto,
  DuplicateAbExperimentDto,
  UpdateAbExperimentDto,
} from './dto/experiment.dto';

const actorOf = (user: RequestUser): AbActor => ({
  id: user.id,
  email: user.email,
  role: 'ADMIN',
});

/**
 * Authoring of A/B experiments by a platform admin, on any store (M181).
 * Since M181b the owner of an INDEPENDENT store authors on their own store
 * too (AbOwnerController); the consent setting is written here only.
 */
@Controller('admin/ab-testing')
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(UserRole.ADMIN)
export class AbAdminController {
  constructor(
    private readonly experiments: AbExperimentsService,
    private readonly results: AbResultsService,
  ) {}

  @Get('experiments')
  list(@Query() query: AdminAbExperimentsQueryDto) {
    return this.experiments.adminList(query);
  }

  @Post('experiments')
  create(
    @CurrentUser() user: RequestUser,
    @Body() dto: CreateAbExperimentDto,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.experiments.create(actorOf(user), dto, meta);
  }

  // -- Store helpers (fixed `stores` segment) --------------------------------

  @Get('stores/:storeId/products')
  products(
    @Param('storeId') storeId: string,
    @Query() query: AbProductPickerQueryDto,
  ) {
    return this.experiments.productPicker(storeId, query);
  }

  @Get('stores/:storeId/sections')
  sections(@Param('storeId') storeId: string) {
    return this.experiments.sections(storeId);
  }

  @Get('stores/:storeId/settings')
  getSettings(@Param('storeId') storeId: string) {
    return this.experiments.getSettings(storeId);
  }

  @Put('stores/:storeId/settings')
  putSettings(
    @CurrentUser() user: RequestUser,
    @Param('storeId') storeId: string,
    @Body() dto: AbTestingSettingsDto,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.experiments.putSettings(
      actorOf(user),
      storeId,
      { require_consent: dto.require_consent },
      meta,
    );
  }

  // -- One experiment --------------------------------------------------------

  @Get('experiments/:id')
  get(@Param('id') id: string) {
    return this.experiments.adminGet(id);
  }

  @Patch('experiments/:id')
  update(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body() dto: UpdateAbExperimentDto,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.experiments.update(actorOf(user), id, dto, meta);
  }

  @Delete('experiments/:id')
  @HttpCode(204)
  async remove(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @ReqMeta() meta: RequestMeta,
  ): Promise<void> {
    await this.experiments.remove(actorOf(user), id, meta);
  }

  @Get('experiments/:id/results')
  async getResults(@Param('id') id: string) {
    return this.results.results(id);
  }

  @Post('experiments/:id/start')
  @HttpCode(200)
  start(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.experiments.start(actorOf(user), id, meta);
  }

  @Post('experiments/:id/pause')
  @HttpCode(200)
  pause(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.experiments.pause(actorOf(user), id, meta);
  }

  @Post('experiments/:id/resume')
  @HttpCode(200)
  resume(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.experiments.resume(actorOf(user), id, meta);
  }

  @Post('experiments/:id/end')
  @HttpCode(200)
  end(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.experiments.end(actorOf(user), id, meta);
  }

  @Post('experiments/:id/duplicate')
  duplicate(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body() dto: DuplicateAbExperimentDto,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.experiments.duplicate(actorOf(user), id, dto.name, meta);
  }

  @Post('experiments/:id/preview-token')
  @HttpCode(200)
  previewToken(
    @Param('id') id: string,
    @CurrentUser() user: RequestUser,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.experiments.regeneratePreviewToken(id, actorOf(user), meta);
  }
}
