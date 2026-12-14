import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { HttpException } from '@nestjs/common';
import { PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { PageType } from '@prisma/client';
import { PagesV2Service } from './pages-v2.service';
import { PagesV2Controller } from './pages-v2.controller';
import {
  BLOG_ARTICLE_DEFAULT_SETTINGS,
  BLOG_LISTING_DEFAULT_SETTINGS,
  BLOG_TEMPLATE_SECTION_KEY,
  BLOG_TEMPLATE_TYPES,
  BlogTemplateType,
  isBlogTemplateType,
} from './blog-templates';
import { StorefrontController } from '../storefront/storefront.controller';
import type { StorefrontService } from '../storefront/storefront.service';
import type { PrismaService } from '../../prisma/prisma.service';
import type { RevalidationService } from '../../common/revalidation/revalidation.service';
import type { StoreAppsService } from '../store-apps/store-apps.service';

// M185: blog builder templates on the pages-v2 service (ensure, guards,
// unpublish), the controller routes and the public template reads.

type Row = Record<string, unknown> & { id: string; type: string };

function setup(
  opts: {
    blog?: boolean | null;
    storeApps?: 'absent';
    primaryLocale?: string;
    pages?: Row[];
  } = {},
) {
  const pages: Row[] = [...(opts.pages ?? [])];
  let seq = 0;
  const lockKeys: string[] = [];
  const created: Record<string, unknown>[] = [];

  const page = {
    findFirst: jest.fn((args: { where: { store_id: string; type: string } }) =>
      Promise.resolve(
        pages.find(
          (p) =>
            p.store_id === args.where.store_id && p.type === args.where.type,
        ) ?? null,
      ),
    ),
    findUnique: jest.fn((args: { where: { id: string } }) =>
      Promise.resolve(pages.find((p) => p.id === args.where.id) ?? null),
    ),
    create: jest.fn((args: { data: Record<string, unknown> }) => {
      created.push(args.data);
      const row: Row = {
        id: `page-${++seq}`,
        type: args.data.type as string,
        store_id: args.data.store_id,
        slug: args.data.slug,
        is_required: args.data.is_required,
        published_version_id: null,
        translations: (
          args.data.translations as { create: Record<string, unknown>[] }
        ).create,
      };
      pages.push(row);
      return Promise.resolve(row);
    }),
    update: jest.fn(
      (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = pages.find((p) => p.id === args.where.id)!;
        Object.assign(row, args.data);
        return Promise.resolve({ id: row.id, _count: { sections: 2 } });
      },
    ),
    delete: jest.fn(),
  };
  const tx = {
    $executeRaw: jest.fn(
      (_strings: TemplateStringsArray, ...values: unknown[]) => {
        lockKeys.push(String(values[0]));
        return Promise.resolve(1);
      },
    ),
    page,
  };
  const prisma = {
    creator: { findUnique: jest.fn().mockResolvedValue({ id: 'c1' }) },
    store: { findUnique: jest.fn().mockResolvedValue({ id: 's1' }) },
    storeLanguageConfig: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ primary_locale: opts.primaryLocale ?? 'sv' }),
    },
    page,
    pageTranslation: { findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn((fn: (t: typeof tx) => unknown) =>
      Promise.resolve(fn(tx)),
    ),
  } as unknown as PrismaService;
  const revalidation = {
    revalidateStoreById: jest.fn().mockResolvedValue(undefined),
  } as unknown as RevalidationService;
  const enabledOrUnknown = jest
    .fn()
    .mockResolvedValue(opts.blog === undefined ? true : opts.blog);
  const storeApps =
    opts.storeApps === 'absent'
      ? undefined
      : ({ enabledOrUnknown } as unknown as StoreAppsService);
  const svc = new PagesV2Service(prisma, revalidation, undefined, storeApps);
  return {
    svc,
    pages,
    page,
    lockKeys,
    created,
    revalidation,
    enabledOrUnknown,
  };
}

const revalidateStoreById = (r: RevalidationService) =>
  (r as unknown as { revalidateStoreById: jest.Mock }).revalidateStoreById;

async function codeOf(p: Promise<unknown>): Promise<{
  status: number;
  code: unknown;
}> {
  try {
    await p;
  } catch (e) {
    const err = e as HttpException;
    const body = err.getResponse() as { code?: unknown };
    return { status: err.getStatus(), code: body?.code ?? body };
  }
  throw new Error('expected a rejection');
}

describe('blog-templates constants', () => {
  it('lists the five types and recognises them', () => {
    expect([...BLOG_TEMPLATE_TYPES]).toEqual([
      'BLOG_INDEX_TEMPLATE',
      'BLOG_POST_TEMPLATE',
      'BLOG_CATEGORY_TEMPLATE',
      'BLOG_TAG_TEMPLATE',
      'BLOG_AUTHOR_TEMPLATE',
    ]);
    for (const t of BLOG_TEMPLATE_TYPES)
      expect(isBlogTemplateType(t)).toBe(true);
    for (const t of [
      'CATALOG_TEMPLATE',
      'PRODUCT_CONTENT',
      'STATIC',
      '',
      null,
      1,
    ])
      expect(isBlogTemplateType(t)).toBe(false);
    expect(BLOG_TEMPLATE_SECTION_KEY).toEqual({
      BLOG_INDEX_TEMPLATE: 'blog-listing',
      BLOG_POST_TEMPLATE: 'blog-article',
      BLOG_CATEGORY_TEMPLATE: 'blog-listing',
      BLOG_TAG_TEMPLATE: 'blog-listing',
      BLOG_AUTHOR_TEMPLATE: 'blog-listing',
    });
  });

  it('keeps the frozen key order of the defaults (design 4.1 / 4.2)', () => {
    expect(Object.keys(BLOG_LISTING_DEFAULT_SETTINGS)).toEqual([
      'header_style',
      'header_align',
      'show_description',
      'show_chips',
      'show_breadcrumb',
      'featured_style',
      'card_style',
      'columns',
      'columns_tablet',
      'columns_mobile',
      'image_aspect',
      'show_image',
      'show_category',
      'show_excerpt',
      'show_date',
      'show_reading_time',
      'sidebar',
      'extra_sections',
    ]);
    expect(Object.keys(BLOG_ARTICLE_DEFAULT_SETTINGS)).toEqual([
      'header_layout',
      'cover_width',
      'content_width',
      'font_size',
      'show_progress',
      'toc',
      'show_breadcrumb',
      'show_excerpt',
      'show_author',
      'show_date',
      'show_reading_time',
      'show_tags',
      'show_share',
      'show_prev_next',
      'show_related_products',
      'show_related_posts',
      'sidebar',
      'show_author_box',
    ]);
  });

  // Parity with the web section defaults (the frozen source of the
  // magic-section settings). Skipped when the web repo is not checked out
  // next to this one.
  const webDefaults = join(
    __dirname,
    '../../../../multi-stores-web/src/components/blog/sections/templateDefaults.ts',
  );
  (existsSync(webDefaults) ? it : it.skip)(
    'deep-equals the web templateDefaults.ts',
    () => {
      const src = readFileSync(webDefaults, 'utf8').replace(/\bexport\s+/g, '');
      // Evaluates the plain object literals of the web file (no imports).
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const read = new Function(
        `${src}\nreturn { BLOG_LISTING_DEFAULT_SETTINGS, BLOG_ARTICLE_DEFAULT_SETTINGS };`,
      ) as () => Record<string, Record<string, unknown>>;
      const web = read();
      expect(web.BLOG_LISTING_DEFAULT_SETTINGS).toEqual(
        BLOG_LISTING_DEFAULT_SETTINGS,
      );
      expect(Object.keys(web.BLOG_LISTING_DEFAULT_SETTINGS)).toEqual(
        Object.keys(BLOG_LISTING_DEFAULT_SETTINGS),
      );
      expect(web.BLOG_ARTICLE_DEFAULT_SETTINGS).toEqual(
        BLOG_ARTICLE_DEFAULT_SETTINGS,
      );
      expect(Object.keys(web.BLOG_ARTICLE_DEFAULT_SETTINGS)).toEqual(
        Object.keys(BLOG_ARTICLE_DEFAULT_SETTINGS),
      );
    },
  );
});

describe('PagesV2Service.ensureBlogTemplate', () => {
  const TITLES_SV: Record<BlogTemplateType, string> = {
    BLOG_INDEX_TEMPLATE: 'Bloggsida',
    BLOG_POST_TEMPLATE: 'Inläggssida',
    BLOG_CATEGORY_TEMPLATE: 'Bloggkategorisida',
    BLOG_TAG_TEMPLATE: 'Bloggetikettsida',
    BLOG_AUTHOR_TEMPLATE: 'Bloggskribentsida',
  };

  it.each(BLOG_TEMPLATE_TYPES.map((t) => [t]))(
    '%s: first ensure seeds the singleton, second returns it',
    async (type) => {
      const t: BlogTemplateType = type;
      const { svc, created, lockKeys, enabledOrUnknown } = setup();
      const first = (await svc.ensureBlogTemplate('u1', t)) as Row;
      expect(enabledOrUnknown).toHaveBeenCalledWith('s1', 'blog');
      expect(lockKeys).toEqual([`s1:${t}`]);
      expect(created).toHaveLength(1);
      const data = created[0] as {
        store_id: string;
        type: string;
        slug: unknown;
        is_required: boolean;
        translations: { create: { locale: string; title: string }[] };
        sections: {
          create: {
            section_key: string;
            sort_order: number;
            settings: unknown;
          }[];
        };
      };
      expect(data.store_id).toBe('s1');
      expect(data.type).toBe(t);
      expect(data.slug).toBeNull();
      expect(data.is_required).toBe(true);
      expect(data.translations.create).toEqual([
        { locale: 'sv', title: TITLES_SV[t] },
      ]);
      expect(data.sections.create).toEqual([
        {
          section_key: BLOG_TEMPLATE_SECTION_KEY[t],
          sort_order: 0,
          settings:
            t === PageType.BLOG_POST_TEMPLATE
              ? BLOG_ARTICLE_DEFAULT_SETTINGS
              : BLOG_LISTING_DEFAULT_SETTINGS,
        },
      ]);
      // The seed is a copy: the constant is never handed to Prisma.
      expect(data.sections.create[0].settings).not.toBe(
        BLOG_ARTICLE_DEFAULT_SETTINGS,
      );
      expect(data.sections.create[0].settings).not.toBe(
        BLOG_LISTING_DEFAULT_SETTINGS,
      );

      const second = (await svc.ensureBlogTemplate('u1', t)) as Row;
      expect(second.id).toBe(first.id);
      expect(created).toHaveLength(1);
      expect(lockKeys).toEqual([`s1:${t}`, `s1:${t}`]);
    },
  );

  it('seeds the title in the primary locale (falls back to English)', async () => {
    const ar = setup({ primaryLocale: 'ar' });
    await ar.svc.ensureBlogTemplate('u1', PageType.BLOG_TAG_TEMPLATE);
    expect(
      (ar.created[0] as { translations: { create: unknown[] } }).translations
        .create,
    ).toEqual([{ locale: 'ar', title: 'صفحة وسم المدونة' }]);
    const arAuthor = setup({ primaryLocale: 'ar' });
    await arAuthor.svc.ensureBlogTemplate('u1', PageType.BLOG_AUTHOR_TEMPLATE);
    expect(
      (arAuthor.created[0] as { translations: { create: unknown[] } })
        .translations.create,
    ).toEqual([{ locale: 'ar', title: 'صفحة كاتب المدونة' }]);
    const ku = setup({ primaryLocale: 'ku' });
    await ku.svc.ensureBlogTemplate('u1', PageType.BLOG_INDEX_TEMPLATE);
    expect(
      (ku.created[0] as { translations: { create: unknown[] } }).translations
        .create,
    ).toEqual([{ locale: 'ku', title: 'Blog page' }]);
  });

  it('returns an existing row with extra sections unchanged', async () => {
    const existing = {
      id: 'tpl-1',
      store_id: 's1',
      type: 'BLOG_POST_TEMPLATE',
      translations: [],
    };
    const { svc, created } = setup({ pages: [existing] });
    await expect(
      svc.ensureBlogTemplate('u1', PageType.BLOG_POST_TEMPLATE),
    ).resolves.toBe(existing);
    expect(created).toHaveLength(0);
  });

  it.each([
    ['app off', { blog: false }],
    ['app state unknown', { blog: null }],
    ['StoreAppsService absent', { storeApps: 'absent' as const }],
  ])('%s → 403 BLOG_APP_DISABLED, no row', async (_l, opts) => {
    const { svc, created, lockKeys } = setup(opts);
    await expect(
      codeOf(svc.ensureBlogTemplate('u1', PageType.BLOG_INDEX_TEMPLATE)),
    ).resolves.toEqual({ status: 403, code: 'BLOG_APP_DISABLED' });
    expect(created).toHaveLength(0);
    expect(lockKeys).toHaveLength(0);
  });
});

describe('PagesV2Service guards for blog templates', () => {
  const tpl = (type: string): Row => ({
    id: 'tpl-1',
    store_id: 's1',
    type,
    slug: null,
    is_required: true,
    status: 'PUBLISHED',
    published_version_id: 'v1',
  });

  it.each(BLOG_TEMPLATE_TYPES.map((t) => [t]))(
    'create(%s) → 400 BLOG_TEMPLATE_USE_ENSURE',
    async (type) => {
      const { svc, created } = setup();
      await expect(
        codeOf(svc.create('u1', { type } as never)),
      ).resolves.toEqual({ status: 400, code: 'BLOG_TEMPLATE_USE_ENSURE' });
      expect(created).toHaveLength(0);
    },
  );

  it.each(BLOG_TEMPLATE_TYPES.map((t) => [t]))(
    'delete(%s) → 400 PAGE_CANNOT_BE_DELETED (even without is_required)',
    async (type) => {
      const { svc, page } = setup({
        pages: [{ ...tpl(type), is_required: false }],
      });
      await expect(codeOf(svc.delete('u1', 'tpl-1'))).resolves.toEqual({
        status: 400,
        code: 'PAGE_CANNOT_BE_DELETED',
      });
      expect(page.delete).not.toHaveBeenCalled();
    },
  );

  it.each(BLOG_TEMPLATE_TYPES.map((t) => [t]))(
    'update(%s) with a slug is refused',
    async (type) => {
      const { svc, page } = setup({ pages: [tpl(type)] });
      const res = await codeOf(svc.update('u1', 'tpl-1', { slug: 'x' }));
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.code)).toContain(
        `${type} page cannot have a slug`,
      );
      expect(page.update).not.toHaveBeenCalled();
    },
  );

  it.each(BLOG_TEMPLATE_TYPES.map((t) => [t]))(
    'unpublish(%s) → DRAFT, pointer cleared, store revalidated',
    async (type) => {
      const { svc, pages, revalidation } = setup({ pages: [tpl(type)] });
      await expect(svc.unpublish('u1', 'tpl-1')).resolves.toEqual({
        id: 'tpl-1',
        status: 'DRAFT',
        published_at: null,
        section_count: 2,
      });
      expect(pages[0]).toMatchObject({
        status: 'DRAFT',
        published_version_id: null,
      });
      expect(revalidateStoreById(revalidation)).toHaveBeenCalledWith('s1');
    },
  );

  it('unpublish works with the blog app off (cleanup)', async () => {
    const { svc, enabledOrUnknown } = setup({
      blog: false,
      pages: [tpl('BLOG_INDEX_TEMPLATE')],
    });
    await expect(svc.unpublish('u1', 'tpl-1')).resolves.toMatchObject({
      status: 'DRAFT',
    });
    expect(enabledOrUnknown).not.toHaveBeenCalled();
  });

  it.each([['STATIC'], ['CATALOG_TEMPLATE'], ['HOME']])(
    'unpublish(%s) still → 400 PAGE_UNPUBLISH_NOT_SUPPORTED',
    async (type) => {
      const { svc, page, revalidation } = setup({ pages: [tpl(type)] });
      await expect(codeOf(svc.unpublish('u1', 'tpl-1'))).resolves.toEqual({
        status: 400,
        code: 'PAGE_UNPUBLISH_NOT_SUPPORTED',
      });
      expect(page.update).not.toHaveBeenCalled();
      expect(revalidateStoreById(revalidation)).not.toHaveBeenCalled();
    },
  );
});

describe('blog template routes', () => {
  const routeOf = (proto: object, name: string) => {
    const handler = (proto as Record<string, unknown>)[name] as object;
    return {
      path: Reflect.getMetadata(PATH_METADATA, handler) as string,
      method: Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod,
    };
  };

  it.each([
    ['ensureBlogIndexTemplate', 'blog-index-template', 'BLOG_INDEX_TEMPLATE'],
    ['ensureBlogPostTemplate', 'blog-post-template', 'BLOG_POST_TEMPLATE'],
    [
      'ensureBlogCategoryTemplate',
      'blog-category-template',
      'BLOG_CATEGORY_TEMPLATE',
    ],
    ['ensureBlogTagTemplate', 'blog-tag-template', 'BLOG_TAG_TEMPLATE'],
    [
      'ensureBlogAuthorTemplate',
      'blog-author-template',
      'BLOG_AUTHOR_TEMPLATE',
    ],
  ])('POST v2/pages/mine/…/ensure: %s', async (name, slug, type) => {
    expect(routeOf(PagesV2Controller.prototype, name)).toEqual({
      path: `mine/${slug}/ensure`,
      method: RequestMethod.POST,
    });
    const ensureBlogTemplate = jest.fn().mockResolvedValue({ id: 'p' });
    const ctl = new PagesV2Controller(
      { ensureBlogTemplate } as unknown as PagesV2Service,
      {} as never,
    );
    await (ctl as unknown as Record<string, (u: string) => unknown>)[name](
      'u1',
    );
    expect(ensureBlogTemplate).toHaveBeenCalledWith('u1', type);
  });

  it('declares the ensure routes before the `:id` routes', () => {
    const names = Object.getOwnPropertyNames(PagesV2Controller.prototype);
    const firstId = names.findIndex(
      (n) =>
        n !== 'constructor' &&
        String(
          Reflect.getMetadata(
            PATH_METADATA,
            (PagesV2Controller.prototype as unknown as Record<string, object>)[
              n
            ],
          ),
        ).startsWith(':id'),
    );
    for (const n of [
      'ensureBlogIndexTemplate',
      'ensureBlogPostTemplate',
      'ensureBlogCategoryTemplate',
      'ensureBlogTagTemplate',
      'ensureBlogAuthorTemplate',
    ]) {
      expect(names.indexOf(n)).toBeGreaterThan(-1);
      expect(names.indexOf(n)).toBeLessThan(firstId);
    }
  });

  it.each([
    ['getBlogIndexTemplate', 'blog-index-template', 'BLOG_INDEX_TEMPLATE'],
    ['getBlogPostTemplate', 'blog-post-template', 'BLOG_POST_TEMPLATE'],
    [
      'getBlogCategoryTemplate',
      'blog-category-template',
      'BLOG_CATEGORY_TEMPLATE',
    ],
    ['getBlogTagTemplate', 'blog-tag-template', 'BLOG_TAG_TEMPLATE'],
    ['getBlogAuthorTemplate', 'blog-author-template', 'BLOG_AUTHOR_TEMPLATE'],
  ])('GET storefront/:slug/v2/…: %s', async (name, slug, type) => {
    expect(routeOf(StorefrontController.prototype, name)).toEqual({
      path: `:slug/v2/${slug}`,
      method: RequestMethod.GET,
    });
    const getPublishedPage = jest.fn().mockResolvedValue(null);
    const ctl = new StorefrontController({
      getPublishedPage,
    } as unknown as StorefrontService);
    const viewer = { userId: 'owner' };
    await expect(
      (
        ctl as unknown as Record<
          string,
          (v: unknown, s: string) => Promise<unknown>
        >
      )[name](viewer, 'layout-pilot'),
    ).resolves.toBeNull();
    expect(getPublishedPage).toHaveBeenCalledWith(
      'layout-pilot',
      { type },
      viewer,
    );
  });
});
