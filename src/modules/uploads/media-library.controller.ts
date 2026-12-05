import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { UserRole } from '@prisma/client';
import { CurrentUser, type RequestUser } from '../../common/decorators';
import { Roles } from '../../common/decorators/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { ListMediaQueryDto } from './media-library.dto';
import {
  MediaLibraryService,
  type MediaLibraryConfigResponse,
  type MediaListResponse,
} from './media-library.service';

/**
 * Media library (M179 phase A): the rollout switch and the list. Read-only;
 * uploads keep using `POST /uploads`. The scope of every answer comes from
 * the token.
 */
@Controller('media')
@UseGuards(AuthGuard('jwt'), RolesGuard)
export class MediaLibraryController {
  constructor(private readonly media: MediaLibraryService) {}

  /**
   * Whether the dashboard should open the library (404 on an older API),
   * and the hosts of our own upload URLs.
   */
  @Get('config')
  @Roles(UserRole.ADMIN, UserRole.CREATOR, UserRole.PROVIDER)
  config(
    @CurrentUser() user: RequestUser,
  ): Promise<MediaLibraryConfigResponse> {
    return this.media.config(user);
  }

  /** One page of the caller's files; 403 `MEDIA_LIBRARY_OFF` when off. */
  @Get()
  @Roles(UserRole.CREATOR, UserRole.PROVIDER)
  list(
    @CurrentUser() user: RequestUser,
    @Query() query: ListMediaQueryDto,
  ): Promise<MediaListResponse> {
    return this.media.list(user, query);
  }
}
