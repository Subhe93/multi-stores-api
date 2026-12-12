import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import {
  StorefrontViewerGuard,
  Viewer,
  type StorefrontViewer,
} from '../storefront/storefront-gate.service';
import { BlogPublicService } from './blog-public.service';
import { PublicBlogQueryDto, PublicPostsQueryDto } from './dto/blog.dto';

/**
 * Public blog reads (M184 §4.3), fetched server-side by the Next storefront
 * (one IP, hence @SkipThrottle like the other storefront reads). Deliberately
 * NOT @RequireApp: that guard answers 403 on a DRAFT store even for its
 * owner. StorefrontViewerGuard resolves the optional owner / admin token
 * (preview of a DRAFT store or a draft post); BlogPublicService gates the
 * store and the app itself (404 BLOG_NOT_FOUND).
 */
@SkipThrottle()
@UseGuards(StorefrontViewerGuard)
@Controller('storefront')
export class BlogStorefrontController {
  constructor(private readonly blog: BlogPublicService) {}

  @Get(':slug/blog/posts')
  posts(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
    @Query() query: PublicPostsQueryDto,
  ) {
    return this.blog.posts(slug, query, viewer);
  }

  @Get(':slug/blog/posts/:postSlug')
  post(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
    @Param('postSlug') postSlug: string,
    @Query() query: PublicBlogQueryDto,
  ) {
    return this.blog.post(slug, postSlug, query, viewer);
  }

  @Get(':slug/blog/categories')
  categories(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
    @Query() query: PublicBlogQueryDto,
  ) {
    return this.blog.categories(slug, query, viewer);
  }

  @Get(':slug/blog/sidebar')
  sidebar(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
    @Query() query: PublicBlogQueryDto,
  ) {
    return this.blog.sidebar(slug, query, viewer);
  }

  @Get(':slug/blog/sitemap')
  sitemap(
    @Viewer() viewer: StorefrontViewer | null,
    @Param('slug') slug: string,
    @Query() query: PublicBlogQueryDto,
  ) {
    return this.blog.sitemap(slug, query, viewer);
  }
}
