import { Module } from '@nestjs/common';
import { MarketsModule } from '../markets/markets.module';
import { RedirectsModule } from '../redirects/redirects.module';
import { StorefrontGateModule } from '../storefront/storefront-gate.service';
import { BlogOwnerController } from './blog-owner.controller';
import { BlogStorefrontController } from './blog-storefront.controller';
import { BlogService } from './blog.service';
import { BlogCategoriesService } from './blog-categories.service';
import { BlogTagsService } from './blog-tags.service';
import { BlogAuthorsService } from './blog-authors.service';
import { BlogStoreService } from './blog-store.service';
import { BlogPublicService } from './blog-public.service';
import { BlogScheduleService } from './blog-schedule.service';

// M184 store blog (store app `blog`, plans/blog/BLOG-DESIGN.md). Uses the
// global Prisma, StoreApps, Revalidation and (optional) Retention modules;
// imports the storefront gate (owner preview on DRAFT stores), markets
// (served locales of a market) and redirects (old-URL 301s).
@Module({
  imports: [StorefrontGateModule, MarketsModule, RedirectsModule],
  controllers: [BlogOwnerController, BlogStorefrontController],
  providers: [
    BlogStoreService,
    BlogService,
    BlogCategoriesService,
    BlogTagsService,
    BlogAuthorsService,
    BlogPublicService,
    BlogScheduleService,
  ],
})
export class BlogModule {}
