import {
  Controller,
  Get,
  HttpCode,
  Param,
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
import { AbResultsService } from './ab-results.service';
import { OwnerAbExperimentsQueryDto } from './dto/experiment.dto';

/**
 * The store owner's view of the experiments of their store (M181):
 * read-only, plus one action, Stop (end). The store always comes from the
 * creator's JWT; an experiment of another store and a DRAFT answer 404.
 * Every route answers 403 STORE_APP_NOT_AVAILABLE while the app is not
 * available for the store, and keeps working while it is available but off.
 *
 * Deliberately absent: create, edit, start, pause, resume, duplicate,
 * delete and anything that returns a preview token. Authoring is the
 * platform admin's (AbAdminController).
 */
@Controller('stores/my/ab-testing')
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(UserRole.CREATOR)
export class AbOwnerController {
  constructor(
    private readonly experiments: AbExperimentsService,
    private readonly results: AbResultsService,
  ) {}

  @Get('experiments')
  list(
    @CurrentUser('id') userId: string,
    @Query() query: OwnerAbExperimentsQueryDto,
  ) {
    return this.experiments.ownerList(userId, query);
  }

  @Get('experiments/:id')
  get(@CurrentUser('id') userId: string, @Param('id') id: string) {
    return this.experiments.ownerGet(userId, id);
  }

  @Get('experiments/:id/results')
  async getResults(@CurrentUser('id') userId: string, @Param('id') id: string) {
    return this.results.results(
      await this.experiments.ownerExperimentId(userId, id),
    );
  }

  @Post('experiments/:id/end')
  @HttpCode(200)
  end(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.experiments.ownerEnd(
      { id: user.id, email: user.email, role: 'CREATOR' },
      id,
      meta,
    );
  }
}
