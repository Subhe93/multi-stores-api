import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { PageType, UserRole } from '@prisma/client';
import { CurrentUser, Roles } from '../../common/decorators';
import { RolesGuard } from '../../common/guards/roles.guard';
import { PagesV2Service } from './pages-v2.service';
import {
  ConvertProductBlocksDto,
  ProductBlocksConvertService,
} from './product-blocks-convert';
import {
  CreatePageDto,
  CreateSectionDto,
  EnsureProductContentDto,
  ProductContentStatusQueryDto,
  PublishPageDto,
  ReorderSectionsDto,
  ReorderSectionTreeDto,
  UpdatePageDto,
  UpdateSectionDto,
} from './dto/pages.dto';

@Controller('v2/pages')
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(UserRole.CREATOR)
export class PagesV2Controller {
  constructor(
    private service: PagesV2Service,
    private productBlocks: ProductBlocksConvertService,
  ) {}

  // ── Pages CRUD ───────────────────────────────────────

  @Get('mine')
  list(@CurrentUser('id') userId: string) {
    return this.service.listByStore(userId);
  }

  // Provision the creator's HOME page if missing. Idempotent.
  @Post('mine/home/ensure')
  ensureHome(@CurrentUser('id') userId: string) {
    return this.service.ensureHomePage(userId);
  }

  // Provision the creator's single PRODUCT_TEMPLATE if missing. Idempotent.
  @Post('mine/product-template/ensure')
  ensureProductTemplate(@CurrentUser('id') userId: string) {
    return this.service.ensureProductTemplate(userId);
  }

  // Provision the creator's HEADER singleton if missing. Idempotent.
  @Post('mine/header/ensure')
  ensureHeader(@CurrentUser('id') userId: string) {
    return this.service.ensureHeader(userId);
  }

  // Provision the creator's FOOTER singleton if missing. Idempotent.
  @Post('mine/footer/ensure')
  ensureFooter(@CurrentUser('id') userId: string) {
    return this.service.ensureFooter(userId);
  }

  // Provision the creator's CATALOG_TEMPLATE (/products) if missing. Idempotent.
  @Post('mine/catalog-template/ensure')
  ensureCatalogTemplate(@CurrentUser('id') userId: string) {
    return this.service.ensureCatalogTemplate(userId);
  }

  // Provision the creator's COLLECTION_TEMPLATE (/collections/[handle]) if
  // missing. Idempotent.
  @Post('mine/collection-template/ensure')
  ensureCollectionTemplate(@CurrentUser('id') userId: string) {
    return this.service.ensureCollectionTemplate(userId);
  }

  // M185: provision one blog template singleton if missing. Needs the blog
  // app (403 BLOG_APP_DISABLED). Idempotent.
  @Post('mine/blog-index-template/ensure')
  ensureBlogIndexTemplate(@CurrentUser('id') userId: string) {
    return this.service.ensureBlogTemplate(
      userId,
      PageType.BLOG_INDEX_TEMPLATE,
    );
  }

  @Post('mine/blog-post-template/ensure')
  ensureBlogPostTemplate(@CurrentUser('id') userId: string) {
    return this.service.ensureBlogTemplate(userId, PageType.BLOG_POST_TEMPLATE);
  }

  @Post('mine/blog-category-template/ensure')
  ensureBlogCategoryTemplate(@CurrentUser('id') userId: string) {
    return this.service.ensureBlogTemplate(
      userId,
      PageType.BLOG_CATEGORY_TEMPLATE,
    );
  }

  @Post('mine/blog-tag-template/ensure')
  ensureBlogTagTemplate(@CurrentUser('id') userId: string) {
    return this.service.ensureBlogTemplate(userId, PageType.BLOG_TAG_TEMPLATE);
  }

  // M186: author archive template.
  @Post('mine/blog-author-template/ensure')
  ensureBlogAuthorTemplate(@CurrentUser('id') userId: string) {
    return this.service.ensureBlogTemplate(
      userId,
      PageType.BLOG_AUTHOR_TEMPLATE,
    );
  }

  // Product content (M180). Both `mine/...` routes are declared above
  // `:id` so they are never read as a page id.

  // Find-or-create the content page of one of the creator's own products.
  // Needs the product_content app. Idempotent.
  @Post('mine/product-content/ensure')
  ensureProductContent(
    @CurrentUser('id') userId: string,
    @Body() dto: EnsureProductContentDto,
  ) {
    return this.service.ensureProductContent(userId, dto);
  }

  // State of one own product's page content (works with the app off).
  @Get('mine/product-content')
  getProductContentStatus(
    @CurrentUser('id') userId: string,
    @Query() query: ProductContentStatusQueryDto,
  ) {
    return this.service.getProductContentStatus(userId, query.product_id);
  }

  @Get(':id')
  getById(@CurrentUser('id') userId: string, @Param('id') id: string) {
    return this.service.getById(userId, id);
  }

  @Post()
  create(@CurrentUser('id') userId: string, @Body() dto: CreatePageDto) {
    return this.service.create(userId, dto);
  }

  @Put(':id')
  update(
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
    @Body() dto: UpdatePageDto,
  ) {
    return this.service.update(userId, id, dto);
  }

  @Delete(':id')
  delete(@CurrentUser('id') userId: string, @Param('id') id: string) {
    return this.service.delete(userId, id);
  }

  // ── Sections ─────────────────────────────────────────

  @Get(':id/sections')
  listSections(@CurrentUser('id') userId: string, @Param('id') pageId: string) {
    return this.service.listSections(userId, pageId);
  }

  @Post(':id/sections')
  addSection(
    @CurrentUser('id') userId: string,
    @Param('id') pageId: string,
    @Body() dto: CreateSectionDto,
  ) {
    return this.service.addSection(userId, pageId, dto);
  }

  @Put('sections/:sectionId')
  updateSection(
    @CurrentUser('id') userId: string,
    @Param('sectionId') sectionId: string,
    @Body() dto: UpdateSectionDto,
  ) {
    return this.service.updateSection(userId, sectionId, dto);
  }

  @Delete('sections/:sectionId')
  deleteSection(
    @CurrentUser('id') userId: string,
    @Param('sectionId') sectionId: string,
  ) {
    return this.service.deleteSection(userId, sectionId);
  }

  @Put(':id/sections/sort')
  reorderSections(
    @CurrentUser('id') userId: string,
    @Param('id') pageId: string,
    @Body() dto: ReorderSectionsDto,
  ) {
    return this.service.reorderSections(userId, pageId, dto);
  }

  // Full-tree reorder: every section of the page with its parent_id and
  // sibling sort_order, validated and written in one transaction.
  @Put(':id/sections/tree')
  reorderSectionTree(
    @CurrentUser('id') userId: string,
    @Param('id') pageId: string,
    @Body() dto: ReorderSectionTreeDto,
  ) {
    return this.service.reorderSectionTree(userId, pageId, dto);
  }

  // Copy a section with its subtree right after the original; returns the
  // page's full updated section list.
  @Post('sections/:sectionId/duplicate')
  duplicateSection(
    @CurrentUser('id') userId: string,
    @Param('sectionId') sectionId: string,
  ) {
    return this.service.duplicateSection(userId, sectionId);
  }

  // Product template: hide the monolith product-page section and build the
  // Classic product block tree after it, in one transaction. Draft only (no
  // publish); returns the page's full updated section list.
  @Post(':id/convert-product-blocks')
  convertProductBlocks(
    @CurrentUser('id') userId: string,
    @Param('id') pageId: string,
    @Body() dto: ConvertProductBlocksDto,
  ) {
    return this.productBlocks.convert(userId, pageId, dto);
  }

  // ── Publish / versions ───────────────────────────────

  @Post(':id/publish')
  publish(
    @CurrentUser('id') userId: string,
    @Param('id') pageId: string,
    @Body() dto: PublishPageDto,
  ) {
    return this.service.publish(userId, pageId, dto);
  }

  // Take a product's content off the storefront (PRODUCT_CONTENT only).
  @Post(':id/unpublish')
  unpublish(@CurrentUser('id') userId: string, @Param('id') pageId: string) {
    return this.service.unpublish(userId, pageId);
  }

  @Get(':id/versions')
  listVersions(@CurrentUser('id') userId: string, @Param('id') pageId: string) {
    return this.service.listVersions(userId, pageId);
  }

  // Restore an older version into the live draft. Doesn't auto-publish — the
  // creator reviews the restored draft and chooses when to publish.
  @Post(':id/versions/:versionId/restore')
  restoreVersion(
    @CurrentUser('id') userId: string,
    @Param('id') pageId: string,
    @Param('versionId') versionId: string,
  ) {
    return this.service.restoreVersion(userId, pageId, versionId);
  }
}
