import { HttpException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  PagesV2Service,
  pruneProductContentVersionsTx,
} from './pages-v2.service';
import {
  MAX_PRODUCT_CONTENT_SECTIONS,
  PRODUCT_CONTENT_KEPT_VERSIONS,
  PRODUCT_CONTENT_SLOT_KEY,
} from './product-content.rules';
import type { PrismaService } from '../../prisma/prisma.service';
import type { RevalidationService } from '../../common/revalidation/revalidation.service';
import type { StoreAppsService } from '../store-apps/store-apps.service';

// Per-product page content (M180) on the pages-v2 service: ensure, status
// read, the content rules on every write path, publish with version
// retention, unpublish, and the slot section on the product template.

const PRODUCT = '11111111-1111-4111-8111-111111111111';
const OTHER_PRODUCT = '22222222-2222-4222-8222-222222222222';
const BASE_PRODUCT = '33333333-3333-4333-8333-333333333333';
const CUSTOM = '44444444-4444-4444-8444-444444444444';

type Json = Record<string, unknown>;
type Where = Record<string, unknown>;

interface PageRow {
  id: string;
  store_id: string;
  type: string;
  static_kind: string | null;
  slug: string | null;
  is_required: boolean;
  sort_order: number;
  status: string;
  seo: Json;
  published_version_id: string | null;
  product_id: string | null;
  custom_product_id: string | null;
}
interface Sec {
  id: string;
  page_id: string;
  parent_id: string | null;
  section_key: string;
  settings: Json;
  sort_order: number;
  is_hidden: boolean;
  created_at: Date;
}
interface Tr {
  section_id: string;
  locale: string;
  content: Json;
}
interface Ver {
  id: string;
  page_id: string;
  label: string | null;
  snapshot: unknown;
  published_at: Date | null;
  created_at: Date;
}

function uniqueViolation() {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: 'test',
  });
}

function fakeDb() {
  let seq = 0;
  let clock = 1_000;
  const nextId = (p: string) => `${p}${++seq}`;
  const pages: PageRow[] = [];
  const sections: Sec[] = [];
  const translations: Tr[] = [];
  const versions: Ver[] = [];
  const products = [
    { id: PRODUCT, creator_id: 'c1' as string | null },
    { id: OTHER_PRODUCT, creator_id: 'c2' as string | null },
    // Provider / admin base product: no creator.
    { id: BASE_PRODUCT, creator_id: null as string | null },
  ];
  const productTranslations = [
    { product_id: PRODUCT, locale: 'en', title: 'Blue mug', slug: 'blue-mug' },
    { product_id: PRODUCT, locale: 'sv', title: 'Blå mugg', slug: 'bla-mugg' },
  ];
  /** Runs once inside the next page.create, before the unique check. */
  const locks: { tail: Promise<void>; taken: number } = { tail: Promise.resolve(), taken: 0 };
  const hooks: { beforePageCreate: (() => void) | null } = {
    beforePageCreate: null,
  };

  const seedPage = (row: Partial<PageRow> & { id: string; type: string }) => {
    const page: PageRow = {
      store_id: 's1',
      static_kind: null,
      slug: null,
      is_required: false,
      sort_order: 0,
      status: 'DRAFT',
      seo: {},
      published_version_id: null,
      product_id: null,
      custom_product_id: null,
      ...row,
    };
    pages.push(page);
    return page;
  };
  const seedSection = (row: Partial<Sec> & { id: string; section_key: string; page_id: string }, trs: Omit<Tr, 'section_id'>[] = []) => {
    const s: Sec = {
      parent_id: null,
      settings: {},
      sort_order: sections.filter((x) => x.page_id === row.page_id && x.parent_id === (row.parent_id ?? null)).length,
      is_hidden: false,
      created_at: new Date(clock++),
      ...row,
    };
    sections.push(s);
    for (const t of trs) translations.push({ section_id: s.id, ...t });
    return s;
  };
  const seedVersion = (row: Partial<Ver> & { id: string; page_id: string }) => {
    const v: Ver = {
      label: null,
      snapshot: { sections: [] },
      published_at: null,
      created_at: new Date(clock++),
      ...row,
    };
    versions.push(v);
    return v;
  };

  const withTr = (s: Sec) => ({
    ...s,
    translations: translations.filter((t) => t.section_id === s.id),
  });
  const pageSections = (pageId: string) =>
    sections
      .filter((s) => s.page_id === pageId)
      .sort((a, b) => a.sort_order - b.sort_order || +a.created_at - +b.created_at)
      .map(withTr);
  const full = (p: PageRow) => ({
    ...p,
    translations: [] as unknown[],
    sections: pageSections(p.id),
    published_version: versions.find((v) => v.id === p.published_version_id) ?? null,
    _count: { sections: sections.filter((s) => s.page_id === p.id).length },
  });

  const pageMatches = (p: PageRow, where: Where = {}) => {
    for (const [k, v] of Object.entries(where)) {
      const actual = (p as unknown as Where)[k];
      if (v !== null && typeof v === 'object') {
        const f = v as { not?: unknown; in?: unknown[] };
        if ('not' in f && actual === f.not) return false;
        if (f.in && !f.in.includes(actual)) return false;
      } else if (actual !== v) return false;
    }
    return true;
  };
  const secMatches = (s: Sec, where: Where = {}) => {
    if (where.page_id !== undefined && s.page_id !== where.page_id) return false;
    if (where.section_key !== undefined && s.section_key !== where.section_key) return false;
    if ('parent_id' in where && s.parent_id !== (where.parent_id ?? null)) return false;
    const id = where.id as string | { in: string[] } | undefined;
    if (typeof id === 'string' && s.id !== id) return false;
    if (id && typeof id === 'object' && !id.in.includes(s.id)) return false;
    return true;
  };
  const removeSection = (id: string) => {
    for (const child of sections.filter((s) => s.parent_id === id)) removeSection(child.id);
    const idx = sections.findIndex((s) => s.id === id);
    if (idx >= 0) sections.splice(idx, 1);
    for (let i = translations.length - 1; i >= 0; i--)
      if (translations[i].section_id === id) translations.splice(i, 1);
  };
  const removeVersion = (id: string) => {
    const idx = versions.findIndex((v) => v.id === id);
    if (idx >= 0) versions.splice(idx, 1);
    // Page_published_version_id_fkey is ON DELETE SET NULL.
    for (const p of pages) if (p.published_version_id === id) p.published_version_id = null;
  };

  const db = {
    creator: { findUnique: jest.fn(() => Promise.resolve({ id: 'c1' })) },
    store: { findUnique: jest.fn(() => Promise.resolve({ id: 's1' })) },
    storeLanguageConfig: {
      findFirst: jest.fn(() => Promise.resolve({ primary_locale: 'sv' })),
    },
    product: {
      findFirst: jest.fn(({ where }: { where: { id: string; creator_id: string } }) =>
        Promise.resolve(
          products.find((p) => p.id === where.id && p.creator_id === where.creator_id) ?? null,
        ),
      ),
    },
    productTranslation: {
      findMany: jest.fn(({ where }: { where: { product_id: string } }) =>
        Promise.resolve(productTranslations.filter((t) => t.product_id === where.product_id)),
      ),
    },
    customProductTranslation: { findMany: jest.fn(() => Promise.resolve([])) },
    page: {
      findUnique: jest.fn(({ where }: { where: { id: string } }) => {
        const p = pages.find((x) => x.id === where.id);
        return Promise.resolve(p ? full(p) : null);
      }),
      findUniqueOrThrow: jest.fn(({ where }: { where: { id: string } }) => {
        const p = pages.find((x) => x.id === where.id);
        return p ? Promise.resolve(full(p)) : Promise.reject(new Error('no page'));
      }),
      findFirst: jest.fn(({ where }: { where: Where }) => {
        const p = pages.find((x) => pageMatches(x, where));
        return Promise.resolve(p ? full(p) : null);
      }),
      findMany: jest.fn(({ where }: { where: Where }) =>
        Promise.resolve(pages.filter((x) => pageMatches(x, where)).map(full)),
      ),
      count: jest.fn(({ where }: { where: Where }) =>
        Promise.resolve(pages.filter((x) => pageMatches(x, where)).length),
      ),
      create: jest.fn(({ data }: { data: Partial<PageRow> & { type: string } }) => {
        const hook = hooks.beforePageCreate;
        hooks.beforePageCreate = null;
        if (hook) hook();
        // Page.product_id is UNIQUE.
        if (data.product_id && pages.some((p) => p.product_id === data.product_id))
          return Promise.reject(uniqueViolation());
        const p = seedPage({ ...data, id: nextId('page') } as PageRow);
        return Promise.resolve(full(p));
      }),
      update: jest.fn(({ where, data }: { where: { id: string }; data: Partial<PageRow> }) => {
        const p = pages.find((x) => x.id === where.id);
        if (!p) return Promise.reject(new Error('no page'));
        Object.assign(p, data);
        return Promise.resolve(full(p));
      }),
      delete: jest.fn(({ where }: { where: { id: string } }) => {
        const idx = pages.findIndex((x) => x.id === where.id);
        const [p] = pages.splice(idx, 1);
        return Promise.resolve(p);
      }),
    },
    pageVersion: {
      create: jest.fn(({ data }: { data: Partial<Ver> & { page_id: string } }) =>
        Promise.resolve(seedVersion({ ...data, id: nextId('v') })),
      ),
      findUnique: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(versions.find((v) => v.id === where.id) ?? null),
      ),
      findMany: jest.fn(({ where, take }: { where: { page_id: string }; take?: number }) => {
        const rows = versions
          .filter((v) => v.page_id === where.page_id)
          .sort((a, b) => +b.created_at - +a.created_at || (a.id < b.id ? 1 : -1));
        return Promise.resolve(take ? rows.slice(0, take) : rows);
      }),
      deleteMany: jest.fn(
        ({ where }: { where: { page_id: string; id: { notIn: string[] } } }) => {
          const ids = versions
            .filter((v) => v.page_id === where.page_id && !where.id.notIn.includes(v.id))
            .map((v) => v.id);
          ids.forEach(removeVersion);
          return Promise.resolve({ count: ids.length });
        },
      ),
    },
    pageTranslation: {
      upsert: jest.fn(() => Promise.resolve({})),
      findMany: jest.fn(() => Promise.resolve([])),
    },
    pageSectionTranslation: {
      upsert: jest.fn(
        ({ where, create }: { where: { section_id_locale: { section_id: string; locale: string } }; create: Tr }) => {
          const k = where.section_id_locale;
          const hit = translations.find((t) => t.section_id === k.section_id && t.locale === k.locale);
          if (hit) hit.content = create.content;
          else translations.push({ section_id: k.section_id, locale: k.locale, content: create.content });
          return Promise.resolve({});
        },
      ),
    },
    pageSection: {
      findUnique: jest.fn(({ where }: { where: { id: string } }) => {
        const s = sections.find((x) => x.id === where.id);
        const p = s ? pages.find((x) => x.id === s.page_id) : null;
        return Promise.resolve(
          s && p ? { ...s, page: { store_id: p.store_id, type: p.type } } : null,
        );
      }),
      findMany: jest.fn(({ where }: { where?: Where } = {}) =>
        Promise.resolve(
          sections
            .filter((s) => secMatches(s, where))
            .sort((a, b) => a.sort_order - b.sort_order || +a.created_at - +b.created_at)
            .map(withTr),
        ),
      ),
      count: jest.fn(({ where }: { where: Where }) =>
        Promise.resolve(sections.filter((s) => secMatches(s, where)).length),
      ),
      aggregate: jest.fn(({ where }: { where: Where }) => {
        const orders = sections.filter((s) => secMatches(s, where)).map((s) => s.sort_order);
        return Promise.resolve({
          _max: { sort_order: orders.length ? Math.max(...orders) : null },
        });
      }),
      create: jest.fn(
        ({ data }: { data: Partial<Sec> & { page_id: string; section_key: string; translations?: { create?: Omit<Tr, 'section_id'>[] } } }) => {
          const { translations: trs, ...row } = data;
          const s = seedSection({ ...row, id: nextId('sec') }, trs?.create ?? []);
          return Promise.resolve(withTr(s));
        },
      ),
      update: jest.fn(({ where, data }: { where: { id: string }; data: Partial<Sec> }) => {
        const s = sections.find((x) => x.id === where.id);
        if (!s) return Promise.reject(new Error(`no section ${where.id}`));
        Object.assign(s, data);
        return Promise.resolve(withTr(s));
      }),
      delete: jest.fn(({ where }: { where: { id: string } }) => {
        const s = sections.find((x) => x.id === where.id);
        removeSection(where.id);
        return Promise.resolve(s);
      }),
      deleteMany: jest.fn(({ where }: { where: Where }) => {
        const ids = sections.filter((s) => secMatches(s, where)).map((s) => s.id);
        ids.forEach(removeSection);
        return Promise.resolve({ count: ids.length });
      }),
    },
    // Models pg_advisory_xact_lock: a transaction that takes the lock waits
    // for the holder's transaction to end and keeps it until its own ends.
    // One lock for every key is enough here (each test works on one page).
    $transaction: jest.fn((arg: unknown): Promise<unknown> => {
      if (typeof arg !== 'function') return Promise.all(arg as Promise<unknown>[]);
      let release: (() => void) | null = null;
      const tx = {
        ...db,
        $executeRaw: jest.fn(async () => {
          locks.taken += 1;
          const before = locks.tail;
          locks.tail = new Promise<void>((resolve) => {
            release = resolve;
          });
          await before;
          return 1;
        }),
      };
      return (arg as (tx: unknown) => Promise<unknown>)(tx).finally(() => release?.());
    }),
  };
  return { db, pages, sections, translations, versions, hooks, locks, seedPage, seedSection, seedVersion };
}

/**
 * `apps`: state of the two store apps as StoreAppsService reports it
 * (true = on, false = off, null = unreadable). product_content defaults to
 * on, product_layout to off.
 */
function make(apps: { content?: boolean | null; layout?: boolean | null } = {}) {
  const fake = fakeDb();
  const revalidate = jest.fn(() => Promise.resolve(undefined));
  const storeApps = {
    enabledOrUnknown: jest.fn((_storeId: string, key: string) =>
      Promise.resolve(
        key === 'product_content'
          ? apps.content === undefined
            ? true
            : apps.content
          : key === 'product_layout'
            ? (apps.layout ?? false)
            : false,
      ),
    ),
  };
  const service = new PagesV2Service(
    fake.db as unknown as PrismaService,
    { revalidateStoreById: revalidate } as unknown as RevalidationService,
    undefined,
    storeApps as unknown as StoreAppsService,
  );
  return { ...fake, service, revalidate, storeApps };
}

async function errorOf(p: Promise<unknown>): Promise<{ status: number; code?: string }> {
  try {
    await p;
  } catch (e) {
    if (e instanceof HttpException)
      return { status: e.getStatus(), code: (e.getResponse() as { code?: string }).code };
    throw e;
  }
  throw new Error('expected an error');
}

/** A service with the content page of PRODUCT already ensured. */
async function withContent(apps?: Parameters<typeof make>[0]) {
  const f = make(apps);
  const page = await f.service.ensureProductContent('u', { product_id: PRODUCT });
  return { ...f, pageId: page.id };
}

describe('product content: ensure', () => {
  it('creates the page once, owned by the product, and returns the same page again', async () => {
    const f = make();
    const first = await f.service.ensureProductContent('u', { product_id: PRODUCT });
    expect(first).toMatchObject({
      store_id: 's1',
      type: 'PRODUCT_CONTENT',
      slug: null,
      is_required: false,
      status: 'DRAFT',
      product_id: PRODUCT,
      custom_product_id: null,
      published_version_id: null,
    });
    const second = await f.service.ensureProductContent('u', { product_id: PRODUCT });
    expect(second.id).toBe(first.id);
    expect(f.pages).toHaveLength(1);
    expect(f.db.page.create).toHaveBeenCalledTimes(1);
  });

  it('on a unique violation (concurrent ensure) re-reads the winning row', async () => {
    const f = make();
    f.hooks.beforePageCreate = () =>
      f.seedPage({ id: 'winner', type: 'PRODUCT_CONTENT', product_id: PRODUCT });
    const page = await f.service.ensureProductContent('u', { product_id: PRODUCT });
    expect(page.id).toBe('winner');
    expect(f.pages).toHaveLength(1);
  });

  it("refuses another creator's product and a base product without a creator", async () => {
    const f = make();
    for (const product_id of [OTHER_PRODUCT, BASE_PRODUCT, '55555555-5555-4555-8555-555555555555'])
      expect(await errorOf(f.service.ensureProductContent('u', { product_id }))).toEqual({
        status: 404,
        code: 'PRODUCT_NOT_FOUND',
      });
    expect(f.pages).toHaveLength(0);
  });

  it('refuses a custom product', async () => {
    const f = make();
    expect(
      await errorOf(
        f.service.ensureProductContent('u', { product_id: PRODUCT, custom_product_id: CUSTOM }),
      ),
    ).toEqual({ status: 400, code: 'PRODUCT_CONTENT_CUSTOM_NOT_SUPPORTED' });
    expect(f.pages).toHaveLength(0);
  });

  it.each([false, null])('refuses while the app is %p (off / unreadable)', async (content) => {
    const f = make({ content });
    expect(await errorOf(f.service.ensureProductContent('u', { product_id: PRODUCT }))).toEqual({
      status: 403,
      code: 'PRODUCT_CONTENT_APP_DISABLED',
    });
    expect(f.pages).toHaveLength(0);
  });
});

describe('product content: status read', () => {
  it('none: no page, template not published', async () => {
    const f = make();
    expect(await f.service.getProductContentStatus('u', PRODUCT)).toEqual({
      app_enabled: true,
      template_published: false,
      page: null,
    });
    // The read creates nothing.
    expect(f.pages).toHaveLength(0);
  });

  it('draft, then published; template_published follows the template', async () => {
    const f = await withContent();
    f.seedPage({ id: 'tpl', type: 'PRODUCT_TEMPLATE' });
    await f.service.addSection('u', f.pageId, { section_key: 'rich-text' });
    await f.service.addSection('u', f.pageId, { section_key: 'spacer' });
    expect(await f.service.getProductContentStatus('u', PRODUCT)).toEqual({
      app_enabled: true,
      template_published: false,
      page: { id: f.pageId, status: 'DRAFT', published_at: null, section_count: 2 },
    });

    f.seedVersion({ id: 'tplv', page_id: 'tpl', published_at: new Date() });
    f.pages.find((p) => p.id === 'tpl')!.published_version_id = 'tplv';
    await f.service.publish('u', f.pageId, {});
    const status = await f.service.getProductContentStatus('u', PRODUCT);
    expect(status.template_published).toBe(true);
    expect(status.page).toMatchObject({ id: f.pageId, status: 'PUBLISHED', section_count: 2 });
    expect(status.page?.published_at).toBeInstanceOf(Date);
  });

  it('works with the app off, so existing content can still be removed', async () => {
    const f = make({ content: false });
    f.seedPage({ id: 'cp', type: 'PRODUCT_CONTENT', product_id: PRODUCT });
    expect(await f.service.getProductContentStatus('u', PRODUCT)).toEqual({
      app_enabled: false,
      template_published: false,
      page: { id: 'cp', status: 'DRAFT', published_at: null, section_count: 0 },
    });
  });

  it("refuses another creator's product", async () => {
    const f = make();
    expect(await errorOf(f.service.getProductContentStatus('u', OTHER_PRODUCT))).toEqual({
      status: 404,
      code: 'PRODUCT_NOT_FOUND',
    });
  });
});

describe('product content: page-level rules', () => {
  it('create() refuses the type', async () => {
    const f = make();
    expect(await errorOf(f.service.create('u', { type: 'PRODUCT_CONTENT' as never }))).toEqual({
      status: 400,
      code: 'PRODUCT_CONTENT_USE_ENSURE',
    });
    expect(f.pages).toHaveLength(0);
  });

  it.each([
    ['status', { status: 'PUBLISHED' }],
    ['slug', { slug: 'my-content' }],
    ['seo', { seo: { robots: 'noindex' } }],
    ['translations', { translations: [{ locale: 'en', title: 'T' }] }],
  ])('update() refuses %s', async (_name, dto) => {
    const f = await withContent();
    expect(await errorOf(f.service.update('u', f.pageId, dto as never))).toEqual({
      status: 400,
      code: 'PRODUCT_CONTENT_FIELD_NOT_EDITABLE',
    });
    expect(f.pages[0]).toMatchObject({ status: 'DRAFT', slug: null, seo: {} });
  });

  it('update() still edits other page types', async () => {
    const f = make();
    f.seedPage({ id: 'home', type: 'HOME' });
    await f.service.update('u', 'home', { seo: { robots: 'noindex' } });
    expect(f.pages[0].seo).toEqual({ robots: 'noindex' });
  });

  it('listByStore hides content pages', async () => {
    const f = await withContent();
    f.seedPage({ id: 'home', type: 'HOME' });
    const list = await f.service.listByStore('u');
    expect(list.map((p) => p.id)).toEqual(['home']);
    expect(f.db.page.findMany.mock.calls[0][0].where).toEqual({
      store_id: 's1',
      type: { not: 'PRODUCT_CONTENT' },
    });
  });

  it('getById names the product on a content page only', async () => {
    const f = await withContent();
    f.seedPage({ id: 'home', type: 'HOME' });
    const content = (await f.service.getById('u', f.pageId)) as Json;
    expect(content.product).toEqual({
      kind: 'product',
      id: PRODUCT,
      // Slug of the store's primary locale (sv).
      slug: 'bla-mugg',
      titles: [
        { locale: 'en', title: 'Blue mug' },
        { locale: 'sv', title: 'Blå mugg' },
      ],
    });
    expect(await f.service.getById('u', 'home')).not.toHaveProperty('product');
  });

  it('delete() removes a content page and revalidates when it was published', async () => {
    const f = await withContent();
    await f.service.addSection('u', f.pageId, { section_key: 'rich-text' });
    await f.service.publish('u', f.pageId, {});
    f.revalidate.mockClear();
    await f.service.delete('u', f.pageId);
    expect(f.pages).toHaveLength(0);
    expect(f.revalidate).toHaveBeenCalledWith('s1');
  });
});

describe('product content: section writes', () => {
  it('adds an allowed section at the root, headings sanitized', async () => {
    const f = await withContent();
    const s = await f.service.addSection('u', f.pageId, {
      section_key: 'image-with-text',
      settings: { heading_level: 'h1', layout: 'left' },
      translations: [{ locale: 'en', content: { heading: 'Hi', blocks: [{ level: 'h1' }] } }],
    });
    expect(s).toMatchObject({
      parent_id: null,
      section_key: 'image-with-text',
      settings: { heading_level: 'h2', layout: 'left' },
      sort_order: 0,
    });
    expect(s.translations[0].content).toEqual({ heading: 'Hi', blocks: [{ level: 'h2' }] });
  });

  it.each(['hero-banner', 'layout-columns', 'embed-code', 'featured-products', 'product-page', 'layout-row', PRODUCT_CONTENT_SLOT_KEY])(
    'refuses the excluded key %s',
    async (section_key) => {
      const f = await withContent({ layout: true });
      expect(await errorOf(f.service.addSection('u', f.pageId, { section_key }))).toEqual({
        status: 400,
        code: 'PRODUCT_CONTENT_SECTION_NOT_ALLOWED',
      });
      expect(f.sections).toHaveLength(0);
    },
  );

  it('refuses a parent', async () => {
    const f = await withContent({ layout: true });
    const a = await f.service.addSection('u', f.pageId, { section_key: 'rich-text' });
    expect(
      await errorOf(f.service.addSection('u', f.pageId, { section_key: 'rich-text', parent_id: a.id })),
    ).toEqual({ status: 400, code: 'PRODUCT_CONTENT_SECTION_NOT_ALLOWED' });
  });

  it('refuses the section past the cap, on add and on duplicate', async () => {
    const f = await withContent();
    for (let i = 0; i < MAX_PRODUCT_CONTENT_SECTIONS; i++)
      f.seedSection({ id: `s${i}`, page_id: f.pageId, section_key: 'spacer' });
    expect(await errorOf(f.service.addSection('u', f.pageId, { section_key: 'spacer' }))).toEqual({
      status: 400,
      code: 'PRODUCT_CONTENT_TOO_MANY_SECTIONS',
    });
    expect(await errorOf(f.service.duplicateSection('u', 's0'))).toEqual({
      status: 400,
      code: 'PRODUCT_CONTENT_TOO_MANY_SECTIONS',
    });
    expect(f.sections).toHaveLength(MAX_PRODUCT_CONTENT_SECTIONS);
  });

  it('duplicates an allowed section; refuses a copy of a row saved under older rules', async () => {
    const f = await withContent();
    const a = await f.service.addSection('u', f.pageId, { section_key: 'rich-text' });
    const list = await f.service.duplicateSection('u', a.id);
    expect(list.map((s) => [s.section_key, s.parent_id, s.sort_order])).toEqual([
      ['rich-text', null, 0],
      ['rich-text', null, 1],
    ]);
    f.seedSection({ id: 'old', page_id: f.pageId, section_key: 'hero-banner' });
    expect(await errorOf(f.service.duplicateSection('u', 'old'))).toEqual({
      status: 400,
      code: 'PRODUCT_CONTENT_SECTION_NOT_ALLOWED',
    });
    expect(f.sections).toHaveLength(3);
  });

  it('tree reorder keeps every row at the root', async () => {
    const f = await withContent({ layout: true });
    const a = await f.service.addSection('u', f.pageId, { section_key: 'rich-text' });
    const b = await f.service.addSection('u', f.pageId, { section_key: 'faq-list' });
    expect(
      await errorOf(
        f.service.reorderSectionTree('u', f.pageId, {
          items: [
            { id: a.id, parent_id: null, sort_order: 0 },
            { id: b.id, parent_id: a.id, sort_order: 0 },
          ],
        }),
      ),
    ).toEqual({ status: 400, code: 'PRODUCT_CONTENT_SECTION_NOT_ALLOWED' });
    const list = await f.service.reorderSectionTree('u', f.pageId, {
      items: [
        { id: b.id, parent_id: null, sort_order: 0 },
        { id: a.id, parent_id: null, sort_order: 1 },
      ],
    });
    expect(list.map((s) => s.id)).toEqual([b.id, a.id]);
    expect(list.every((s) => s.parent_id === null)).toBe(true);
  });

  it('updateSection never stores an h1 choice', async () => {
    const f = await withContent();
    const a = await f.service.addSection('u', f.pageId, { section_key: 'rich-text' });
    const out = await f.service.updateSection('u', a.id, {
      settings: { heading_level: 'h1', subheading_tag: 'h1' },
      translations: [{ locale: 'sv', content: { blocks: [{ level: 'h1' }, { level: 'h3' }] } }],
    });
    expect(out.settings).toEqual({ heading_level: 'h2', subheading_tag: 'h2' });
    expect(out.translations[0].content).toEqual({ blocks: [{ level: 'h2' }, { level: 'h3' }] });
  });

  it('other page types keep their h1 and their keys', async () => {
    const f = make();
    f.seedPage({ id: 'home', type: 'HOME' });
    const hero = await f.service.addSection('u', 'home', {
      section_key: 'hero-banner',
      settings: { heading_level: 'h1' },
    });
    expect(hero.settings).toEqual({ heading_level: 'h1' });
    const upd = await f.service.updateSection('u', hero.id, { settings: { heading_level: 'h1' } });
    expect(upd.settings).toEqual({ heading_level: 'h1' });
  });
});

describe('product content: counted writes under the per-page lock', () => {
  it('two parallel adds at cap - 1: one is stored, the other is refused', async () => {
    const f = await withContent();
    for (let i = 0; i < MAX_PRODUCT_CONTENT_SECTIONS - 1; i++)
      f.seedSection({ id: `s${i}`, page_id: f.pageId, section_key: 'spacer' });
    const results = await Promise.allSettled([
      f.service.addSection('u', f.pageId, { section_key: 'spacer' }),
      f.service.addSection('u', f.pageId, { section_key: 'spacer' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect((failed.reason as HttpException).getResponse()).toMatchObject({
      code: 'PRODUCT_CONTENT_TOO_MANY_SECTIONS',
    });
    expect(f.sections).toHaveLength(MAX_PRODUCT_CONTENT_SECTIONS);
  });

  it('two parallel copies at cap - 1: one is stored, the other is refused', async () => {
    const f = await withContent();
    for (let i = 0; i < MAX_PRODUCT_CONTENT_SECTIONS - 1; i++)
      f.seedSection({ id: `s${i}`, page_id: f.pageId, section_key: 'spacer', sort_order: i });
    const results = await Promise.allSettled([
      f.service.duplicateSection('u', 's0'),
      f.service.duplicateSection('u', 's1'),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(f.sections).toHaveLength(MAX_PRODUCT_CONTENT_SECTIONS);
  });

  it('two parallel slot adds on the template leave one slot', async () => {
    const f = make({ content: false });
    f.seedPage({ id: 'tpl', type: 'PRODUCT_TEMPLATE' });
    const slot = { section_key: PRODUCT_CONTENT_SLOT_KEY };
    const results = await Promise.allSettled([
      f.service.addSection('u', 'tpl', slot),
      f.service.addSection('u', 'tpl', slot),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect((failed.reason as HttpException).getResponse()).toMatchObject({
      code: 'PRODUCT_CONTENT_SLOT_NOT_ALLOWED',
    });
    expect(f.sections.filter((s) => s.section_key === PRODUCT_CONTENT_SLOT_KEY)).toHaveLength(1);
  });

  it('a copy of the slot takes the lock and is still refused', async () => {
    const f = make({ content: false });
    f.seedPage({ id: 'tpl', type: 'PRODUCT_TEMPLATE' });
    const s = await f.service.addSection('u', 'tpl', { section_key: PRODUCT_CONTENT_SLOT_KEY });
    const before = f.locks.taken;
    expect(await errorOf(f.service.duplicateSection('u', s.id))).toEqual({
      status: 400,
      code: 'PRODUCT_CONTENT_SLOT_NOT_ALLOWED',
    });
    expect(f.locks.taken).toBe(before + 1);
  });

  it('other sections on other page types take no lock', async () => {
    const f = make();
    f.seedPage({ id: 'home', type: 'HOME' });
    const a = await f.service.addSection('u', 'home', { section_key: 'rich-text' });
    await f.service.duplicateSection('u', a.id);
    f.seedPage({ id: 'tpl', type: 'PRODUCT_TEMPLATE' });
    await f.service.addSection('u', 'tpl', { section_key: 'rich-text' });
    expect(f.locks.taken).toBe(0);
  });

  it('a rich-text h1 and a script never reach the draft or the published snapshot', async () => {
    const f = await withContent();
    const html = '<h1>Second title</h1><p>text</p><script>alert(1)</script>';
    const s = await f.service.addSection('u', f.pageId, {
      section_key: 'rich-text',
      translations: [{ locale: 'en', content: { html } }],
    });
    expect(s.translations[0].content).toEqual({ html: '<h2>Second title</h2><p>text</p>' });
    // A row written before the rule (or straight into the table) is cleaned
    // by publish and by a copy.
    f.seedSection({ id: 'raw', page_id: f.pageId, section_key: 'rich-text', sort_order: 1 }, [
      { locale: 'en', content: { html } },
    ]);
    await f.service.duplicateSection('u', 'raw');
    await f.service.publish('u', f.pageId, {});
    const snapshot = JSON.stringify(f.versions[f.versions.length - 1].snapshot);
    expect(snapshot).not.toMatch(/<h1|<script/i);
    expect(snapshot).toContain('<h2>Second title</h2>');
    const drafts = f.translations
      .filter((t) => t.section_id !== 'raw')
      .map((t) => JSON.stringify(t.content));
    expect(drafts).toHaveLength(2);
    for (const d of drafts) expect(d).not.toMatch(/<h1|<script/i);
  });
});

describe('product content: restore', () => {
  it('skips rows that break the rules, sanitizes headings and leaves the page state alone', async () => {
    const f = await withContent();
    await f.service.addSection('u', f.pageId, { section_key: 'spacer' });
    await f.service.publish('u', f.pageId, {});
    const liveId = f.pages[0].published_version_id;
    const row = (id: string, section_key: string, extra: Json = {}) => ({
      id,
      parent_id: null,
      section_key,
      settings: {},
      sort_order: 0,
      translations: [],
      ...extra,
    });
    f.seedVersion({
      id: 'old',
      page_id: f.pageId,
      snapshot: {
        page: { seo: { robots: 'noindex' }, translations: [{ locale: 'en', title: 'T' }] },
        sections: [
          row('a', 'rich-text', { settings: { heading_level: 'h1' }, sort_order: 0 }),
          row('b', 'hero-banner', { sort_order: 1 }),
          row('c', 'faq-list', { parent_id: 'a', sort_order: 0 }),
          row('d', 'embed-code', { sort_order: 2 }),
          row('e', 'video', { sort_order: 3 }),
        ],
      },
    });
    await f.service.restoreVersion('u', f.pageId, 'old');
    expect(f.sections.map((s) => [s.section_key, s.parent_id, s.settings])).toEqual([
      ['rich-text', null, { heading_level: 'h2' }],
      ['video', null, {}],
    ]);
    // Still live on the same version; no page-level seo / titles written.
    expect(f.pages[0]).toMatchObject({
      status: 'PUBLISHED',
      published_version_id: liveId,
      seo: {},
    });
    expect(f.db.pageTranslation.upsert).not.toHaveBeenCalled();
  });

  it('restores at most the cap', async () => {
    const f = await withContent();
    f.seedVersion({
      id: 'big',
      page_id: f.pageId,
      snapshot: {
        sections: Array.from({ length: MAX_PRODUCT_CONTENT_SECTIONS + 4 }, (_, i) => ({
          id: `r${i}`,
          parent_id: null,
          section_key: 'spacer',
          settings: {},
          sort_order: i,
          translations: [],
        })),
      },
    });
    await f.service.restoreVersion('u', f.pageId, 'big');
    expect(f.sections).toHaveLength(MAX_PRODUCT_CONTENT_SECTIONS);
  });
});

describe('product content: publish and version retention', () => {
  it('refuses an empty page and a page with only hidden sections', async () => {
    const f = await withContent();
    expect(await errorOf(f.service.publish('u', f.pageId, {}))).toEqual({
      status: 400,
      code: 'PRODUCT_CONTENT_EMPTY',
    });
    f.seedSection({ id: 'h', page_id: f.pageId, section_key: 'rich-text', is_hidden: true });
    expect(await errorOf(f.service.publish('u', f.pageId, {}))).toEqual({
      status: 400,
      code: 'PRODUCT_CONTENT_EMPTY',
    });
    expect(f.versions).toHaveLength(0);
    expect(f.pages[0]).toMatchObject({ status: 'DRAFT', published_version_id: null });
    expect(f.revalidate).not.toHaveBeenCalled();
  });

  it('re-checks the draft: an excluded key, a nested row or too many rows are refused', async () => {
    const excluded = await withContent();
    excluded.seedSection({ id: 'ok', page_id: excluded.pageId, section_key: 'rich-text' });
    excluded.seedSection({ id: 'bad', page_id: excluded.pageId, section_key: 'embed-code' });
    expect(await errorOf(excluded.service.publish('u', excluded.pageId, {}))).toEqual({
      status: 400,
      code: 'PRODUCT_CONTENT_SECTION_NOT_ALLOWED',
    });

    const nested = await withContent();
    nested.seedSection({ id: 'ok', page_id: nested.pageId, section_key: 'rich-text' });
    nested.seedSection({ id: 'kid', page_id: nested.pageId, section_key: 'spacer', parent_id: 'ok' });
    expect(await errorOf(nested.service.publish('u', nested.pageId, {}))).toEqual({
      status: 400,
      code: 'PRODUCT_CONTENT_SECTION_NOT_ALLOWED',
    });

    const many = await withContent();
    for (let i = 0; i <= MAX_PRODUCT_CONTENT_SECTIONS; i++)
      many.seedSection({ id: `s${i}`, page_id: many.pageId, section_key: 'spacer' });
    expect(await errorOf(many.service.publish('u', many.pageId, {}))).toEqual({
      status: 400,
      code: 'PRODUCT_CONTENT_TOO_MANY_SECTIONS',
    });
    for (const f of [excluded, nested, many]) expect(f.versions).toHaveLength(0);
  });

  it('publishes visible sections with no h1 in the snapshot and revalidates the store', async () => {
    const f = await withContent();
    // Stored before the sanitizer existed.
    f.seedSection(
      { id: 'a', page_id: f.pageId, section_key: 'rich-text', settings: { heading_level: 'h1' } },
      [{ locale: 'en', content: { blocks: [{ level: 'h1' }] } }],
    );
    f.seedSection({ id: 'b', page_id: f.pageId, section_key: 'spacer', is_hidden: true });
    const out = await f.service.publish('u', f.pageId, { label: 'first' });
    expect(out).toMatchObject({ status: 'PUBLISHED' });
    expect(out.published_version_id).toBe(f.versions[0].id);
    const snap = f.versions[0].snapshot as { sections: { section_key: string; settings: Json; translations: { content: Json }[] }[] };
    expect(snap.sections).toHaveLength(1);
    expect(snap.sections[0].settings).toEqual({ heading_level: 'h2' });
    expect(snap.sections[0].translations[0].content).toEqual({ blocks: [{ level: 'h2' }] });
    expect(f.revalidate).toHaveBeenCalledWith('s1');
  });

  it(`keeps the live version and ${PRODUCT_CONTENT_KEPT_VERSIONS} rows in total, restore points included`, async () => {
    const f = await withContent();
    await f.service.addSection('u', f.pageId, { section_key: 'rich-text' });
    for (let i = 0; i < 8; i++) await f.service.publish('u', f.pageId, { label: `p${i}` });
    // Restore points count toward the limit.
    for (let i = 0; i < 6; i++) f.seedVersion({ id: `rp${i}`, page_id: f.pageId, label: `rp${i}` });
    // A version of another page is never touched.
    f.seedPage({ id: 'home', type: 'HOME' });
    f.seedVersion({ id: 'homev', page_id: 'home' });

    const out = await f.service.publish('u', f.pageId, { label: 'last' });
    const mine = f.versions.filter((v) => v.page_id === f.pageId);
    expect(mine).toHaveLength(PRODUCT_CONTENT_KEPT_VERSIONS);
    expect(mine.map((v) => v.label)).toEqual(['p5', 'p6', 'p7', 'rp0', 'rp1', 'rp2', 'rp3', 'rp4', 'rp5', 'last']);
    // The page still points at the version just published.
    expect(out.published_version_id).toBe(mine[mine.length - 1].id);
    expect(f.pages.find((p) => p.id === f.pageId)).toMatchObject({
      status: 'PUBLISHED',
      published_version_id: mine[mine.length - 1].id,
    });
    expect(f.versions.some((v) => v.id === 'homev')).toBe(true);
  });

  it('never deletes the live version, even when it is the oldest row by created_at', async () => {
    const f = await withContent();
    await f.service.addSection('u', f.pageId, { section_key: 'rich-text' });
    // Clock skew: the row created by this publish sorts as the oldest.
    f.db.pageVersion.create.mockImplementationOnce(({ data }) =>
      Promise.resolve(f.seedVersion({ ...data, id: 'live', created_at: new Date(1) })),
    );
    for (let i = 0; i < PRODUCT_CONTENT_KEPT_VERSIONS + 5; i++)
      f.seedVersion({ id: `rp${i}`, page_id: f.pageId });
    await f.service.publish('u', f.pageId, {});
    expect(f.versions.some((v) => v.id === 'live')).toBe(true);
    expect(f.pages[0]).toMatchObject({ status: 'PUBLISHED', published_version_id: 'live' });
    // The live row is kept on top of the newest rows.
    expect(f.versions).toHaveLength(PRODUCT_CONTENT_KEPT_VERSIONS + 1);
    const where = f.db.pageVersion.deleteMany.mock.calls[0][0].where;
    expect(where.page_id).toBe(f.pageId);
    expect(where.id.notIn).toContain('live');
  });

  it('pruneProductContentVersionsTx deletes nothing without a known live version', async () => {
    const f = make();
    f.seedPage({ id: 'cp', type: 'PRODUCT_CONTENT', product_id: PRODUCT });
    for (let i = 0; i < 20; i++) f.seedVersion({ id: `v${i}`, page_id: 'cp' });
    expect(await pruneProductContentVersionsTx(f.db as never, 'cp', [null, undefined, ''])).toBe(0);
    expect(f.versions).toHaveLength(20);
    expect(f.db.pageVersion.deleteMany).not.toHaveBeenCalled();
    // With the live id: it survives although it is the oldest.
    expect(await pruneProductContentVersionsTx(f.db as never, 'cp', ['v0'])).toBe(9);
    expect(f.versions.map((v) => v.id)).toEqual(['v0', 'v10', 'v11', 'v12', 'v13', 'v14', 'v15', 'v16', 'v17', 'v18', 'v19']);
  });

  it('other page types keep their full history and may publish empty', async () => {
    const f = make();
    f.seedPage({ id: 'home', type: 'HOME' });
    for (let i = 0; i < 15; i++) await f.service.publish('u', 'home', {});
    expect(f.versions).toHaveLength(15);
    expect(f.db.pageVersion.deleteMany).not.toHaveBeenCalled();
  });
});

describe('product content: unpublish', () => {
  it('clears the published pointer, sets DRAFT, keeps draft and versions, revalidates', async () => {
    const f = await withContent();
    await f.service.addSection('u', f.pageId, { section_key: 'rich-text' });
    await f.service.publish('u', f.pageId, {});
    f.revalidate.mockClear();
    expect(await f.service.unpublish('u', f.pageId)).toEqual({
      id: f.pageId,
      status: 'DRAFT',
      published_at: null,
      section_count: 1,
    });
    expect(f.pages[0]).toMatchObject({ status: 'DRAFT', published_version_id: null });
    expect(f.sections).toHaveLength(1);
    expect(f.versions).toHaveLength(1);
    expect(f.revalidate).toHaveBeenCalledWith('s1');
    expect((await f.service.getProductContentStatus('u', PRODUCT)).page?.status).toBe('DRAFT');
  });

  it('works with the app off', async () => {
    const f = make({ content: false });
    f.seedPage({ id: 'cp', type: 'PRODUCT_CONTENT', product_id: PRODUCT, status: 'PUBLISHED', published_version_id: 'v' });
    await f.service.unpublish('u', 'cp');
    expect(f.pages[0]).toMatchObject({ status: 'DRAFT', published_version_id: null });
  });

  it.each(['HOME', 'STATIC', 'LANDING', 'PRODUCT_TEMPLATE', 'HEADER'])('is refused on a %s page', async (type) => {
    const f = make();
    f.seedPage({ id: 'x', type, status: 'PUBLISHED', published_version_id: 'v' });
    expect(await errorOf(f.service.unpublish('u', 'x'))).toEqual({
      status: 400,
      code: 'PAGE_UNPUBLISH_NOT_SUPPORTED',
    });
    expect(f.pages[0]).toMatchObject({ status: 'PUBLISHED', published_version_id: 'v' });
    expect(f.revalidate).not.toHaveBeenCalled();
  });

  it("is refused on another store's page", async () => {
    const f = make();
    f.seedPage({ id: 'x', type: 'PRODUCT_CONTENT', store_id: 's2' });
    expect(await errorOf(f.service.unpublish('u', 'x'))).toEqual({ status: 403, code: 'PAGE_FORBIDDEN' });
  });
});

describe('product content slot on the product template (product_layout app off)', () => {
  const slot = { section_key: PRODUCT_CONTENT_SLOT_KEY };

  it('is added once at the root, without the layout app', async () => {
    const f = make({ layout: false, content: false });
    f.seedPage({ id: 'tpl', type: 'PRODUCT_TEMPLATE' });
    f.seedSection({ id: 'mono', page_id: 'tpl', section_key: 'product-page' });
    const s = await f.service.addSection('u', 'tpl', slot);
    expect(s).toMatchObject({ section_key: PRODUCT_CONTENT_SLOT_KEY, parent_id: null, sort_order: 1 });
    expect(await errorOf(f.service.addSection('u', 'tpl', slot))).toEqual({
      status: 400,
      code: 'PRODUCT_CONTENT_SLOT_NOT_ALLOWED',
    });
    expect(await errorOf(f.service.duplicateSection('u', s.id))).toEqual({
      status: 400,
      code: 'PRODUCT_CONTENT_SLOT_NOT_ALLOWED',
    });
    expect(f.sections.filter((x) => x.section_key === PRODUCT_CONTENT_SLOT_KEY)).toHaveLength(1);
  });

  it('is refused inside a container, on add and on tree reorder', async () => {
    const f = make({ layout: true });
    f.seedPage({ id: 'tpl', type: 'PRODUCT_TEMPLATE' });
    f.seedSection({ id: 'row', page_id: 'tpl', section_key: 'layout-row' });
    expect(
      await errorOf(f.service.addSection('u', 'tpl', { ...slot, parent_id: 'row' })),
    ).toEqual({ status: 400, code: 'PRODUCT_CONTENT_SLOT_NOT_ALLOWED' });
    const s = await f.service.addSection('u', 'tpl', slot);
    expect(
      await errorOf(
        f.service.reorderSectionTree('u', 'tpl', {
          items: [
            { id: 'row', parent_id: null, sort_order: 0 },
            { id: s.id, parent_id: 'row', sort_order: 0 },
          ],
        }),
      ),
    ).toEqual({ status: 400, code: 'PRODUCT_CONTENT_SLOT_NOT_ALLOWED' });
    // Moving it among the roots is fine.
    const list = await f.service.reorderSectionTree('u', 'tpl', {
      items: [
        { id: s.id, parent_id: null, sort_order: 0 },
        { id: 'row', parent_id: null, sort_order: 1 },
      ],
    });
    expect(list.map((x) => x.id)).toEqual([s.id, 'row']);
  });

  it.each(['HOME', 'STATIC', 'LANDING', 'CATALOG_TEMPLATE'])('is refused on a %s page', async (type) => {
    const f = make();
    f.seedPage({ id: 'x', type });
    expect(await errorOf(f.service.addSection('u', 'x', slot))).toEqual({
      status: 400,
      code: 'PRODUCT_CONTENT_SLOT_NOT_ALLOWED',
    });
  });
});
