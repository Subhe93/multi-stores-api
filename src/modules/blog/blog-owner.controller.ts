import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { UserRole } from '@prisma/client';
import { CurrentUser, RequireApp, Roles } from '../../common/decorators';
import { RolesGuard } from '../../common/guards/roles.guard';
import { RequireAppGuard } from '../../common/guards/require-app.guard';
import { BlogService } from './blog.service';
import { BlogCategoriesService } from './blog-categories.service';
import { BlogTagsService } from './blog-tags.service';
import { BlogAuthorsService } from './blog-authors.service';
import {
  BlogAuthorWriteDto,
  BlogCategoryOrderDto,
  BlogCategoryWriteDto,
  BlogDeleteQueryDto,
  BlogPostWriteDto,
  BlogPublishDto,
  BlogTagWriteDto,
  BlogUnpublishDto,
  OwnerAuthorsQueryDto,
  OwnerPostsQueryDto,
  OwnerTagsQueryDto,
} from './dto/blog.dto';
import type {
  BlogAuthorWriteInput,
  BlogCategoryWriteInput,
  BlogPostWriteInput,
  BlogTagWriteInput,
  RemovalRedirect,
} from './blog.types';

/**
 * Owner routes of the blog app (M184 §4.2). The store always comes from the
 * creator's JWT; no route takes a store id or slug. Writes need the app in
 * effect (RequireAppGuard via the creator JWT, which works on a DRAFT store:
 * 403 STORE_APP_NOT_ENABLED when off). Reads and deletes keep working with
 * the app off, so an owner can still list, open and remove posts.
 */
@Controller('stores/my/blog')
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(UserRole.CREATOR)
export class BlogOwnerController {
  constructor(
    private readonly posts: BlogService,
    private readonly categories: BlogCategoriesService,
    private readonly tags: BlogTagsService,
    private readonly authors: BlogAuthorsService,
  ) {}

  // ── Posts ────────────────────────────────────────────────────────────────

  @Get('posts')
  listPosts(
    @CurrentUser('id') userId: string,
    @Query() query: OwnerPostsQueryDto,
  ) {
    return this.posts.list(userId, query);
  }

  @Get('posts/:id')
  getPost(@CurrentUser('id') userId: string, @Param('id') id: string) {
    return this.posts.get(userId, id);
  }

  @Post('posts')
  @UseGuards(RequireAppGuard)
  @RequireApp('blog')
  createPost(@CurrentUser('id') userId: string, @Body() dto: BlogPostWriteDto) {
    return this.posts.create(userId, dto as unknown as BlogPostWriteInput);
  }

  @Put('posts/:id')
  @UseGuards(RequireAppGuard)
  @RequireApp('blog')
  updatePost(
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
    @Body() dto: BlogPostWriteDto,
  ) {
    return this.posts.update(userId, id, dto as unknown as BlogPostWriteInput);
  }

  @Post('posts/:id/publish')
  @HttpCode(200)
  @UseGuards(RequireAppGuard)
  @RequireApp('blog')
  publish(
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
    @Body() dto: BlogPublishDto,
  ) {
    return this.posts.publish(userId, id, dto.published_at);
  }

  @Post('posts/:id/unpublish')
  @HttpCode(200)
  @UseGuards(RequireAppGuard)
  @RequireApp('blog')
  unpublish(
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
    @Body() dto: BlogUnpublishDto,
  ) {
    return this.posts.unpublish(
      userId,
      id,
      (dto.redirect_to as RemovalRedirect | undefined) ?? null,
    );
  }

  @Delete('posts/:id')
  removePost(
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
    @Query() query: BlogDeleteQueryDto,
  ) {
    return this.posts.remove(userId, id, query.redirect);
  }

  // ── Categories (literal `order` before `:id`) ──────────────────────────────

  @Get('categories')
  listCategories(@CurrentUser('id') userId: string) {
    return this.categories.list(userId);
  }

  @Post('categories')
  @UseGuards(RequireAppGuard)
  @RequireApp('blog')
  createCategory(
    @CurrentUser('id') userId: string,
    @Body() dto: BlogCategoryWriteDto,
  ) {
    return this.categories.create(
      userId,
      dto as unknown as BlogCategoryWriteInput,
    );
  }

  @Put('categories/order')
  @UseGuards(RequireAppGuard)
  @RequireApp('blog')
  orderCategories(
    @CurrentUser('id') userId: string,
    @Body() dto: BlogCategoryOrderDto,
  ) {
    return this.categories.reorder(userId, {
      parent_id: dto.parent_id ?? null,
      ids: dto.ids,
    });
  }

  @Put('categories/:id')
  @UseGuards(RequireAppGuard)
  @RequireApp('blog')
  updateCategory(
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
    @Body() dto: BlogCategoryWriteDto,
  ) {
    return this.categories.update(
      userId,
      id,
      dto as unknown as BlogCategoryWriteInput,
    );
  }

  @Delete('categories/:id')
  removeCategory(@CurrentUser('id') userId: string, @Param('id') id: string) {
    return this.categories.remove(userId, id);
  }

  // ── Tags ─────────────────────────────────────────────────────────────────

  @Get('tags')
  listTags(
    @CurrentUser('id') userId: string,
    @Query() query: OwnerTagsQueryDto,
  ) {
    return this.tags.list(userId, query);
  }

  @Post('tags')
  @UseGuards(RequireAppGuard)
  @RequireApp('blog')
  createTag(@CurrentUser('id') userId: string, @Body() dto: BlogTagWriteDto) {
    return this.tags.create(userId, dto as unknown as BlogTagWriteInput);
  }

  @Put('tags/:id')
  @UseGuards(RequireAppGuard)
  @RequireApp('blog')
  updateTag(
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
    @Body() dto: BlogTagWriteDto,
  ) {
    return this.tags.update(userId, id, dto as unknown as BlogTagWriteInput);
  }

  @Delete('tags/:id')
  removeTag(@CurrentUser('id') userId: string, @Param('id') id: string) {
    return this.tags.remove(userId, id);
  }

  // ── Authors (M186) ───────────────────────────────────────────────────────

  @Get('authors')
  listAuthors(
    @CurrentUser('id') userId: string,
    @Query() query: OwnerAuthorsQueryDto,
  ) {
    return this.authors.list(userId, query);
  }

  @Get('authors/:id')
  getAuthor(@CurrentUser('id') userId: string, @Param('id') id: string) {
    return this.authors.get(userId, id);
  }

  @Post('authors')
  @UseGuards(RequireAppGuard)
  @RequireApp('blog')
  createAuthor(
    @CurrentUser('id') userId: string,
    @Body() dto: BlogAuthorWriteDto,
  ) {
    return this.authors.create(userId, dto as unknown as BlogAuthorWriteInput);
  }

  @Put('authors/:id')
  @UseGuards(RequireAppGuard)
  @RequireApp('blog')
  updateAuthor(
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
    @Body() dto: BlogAuthorWriteDto,
  ) {
    return this.authors.update(
      userId,
      id,
      dto as unknown as BlogAuthorWriteInput,
    );
  }

  @Delete('authors/:id')
  removeAuthor(@CurrentUser('id') userId: string, @Param('id') id: string) {
    return this.authors.remove(userId, id);
  }
}
