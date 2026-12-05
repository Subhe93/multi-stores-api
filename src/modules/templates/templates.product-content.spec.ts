import { PageType, Prisma } from '@prisma/client';
import { TemplatesService } from './templates.service';
import type { KitPage } from './kits/types';
import type { PrismaService } from '../../prisma/prisma.service';
import type { PublicStorage } from '../storage/public-storage';

// Kit import must never pick a product's content page (M180) as the page to
// replace. A content page has no slug, exactly like a slugless kit page, and
// the import wipes the sections of whatever page the lookup returns.

interface Row {
  id: string;
  store_id: string;
  type: PageType;
  static_kind: string | null;
  slug: string | null;
}

/** A transaction client whose page.findFirst applies the `where` filter. */
function fakeTx(rows: Row[]) {
  const matches = (row: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, cond]) => {
      const actual = (row as unknown as Record<string, unknown>)[key];
      if (cond !== null && typeof cond === 'object') {
        const f = cond as { not?: unknown; in?: unknown[] };
        if ('not' in f) return actual !== f.not;
        if (f.in) return f.in.includes(actual);
      }
      return actual === cond;
    });
  const findFirst = jest.fn(({ where }: { where: Record<string, unknown> }) => {
    const hit = rows.find((r) => matches(r, where));
    return Promise.resolve(hit ? { id: hit.id } : null);
  });
  return { tx: { page: { findFirst } } as unknown as Prisma.TransactionClient, findFirst };
}

function lookup(rows: Row[], kitPage: KitPage, storeId = 's1') {
  const { tx, findFirst } = fakeTx(rows);
  const service = new TemplatesService({} as PrismaService, {} as PublicStorage);
  const run = (
    service as unknown as {
      findExistingPageId(
        tx: Prisma.TransactionClient,
        storeId: string,
        kitPage: KitPage,
      ): Promise<string | null>;
    }
  ).findExistingPageId(tx, storeId, kitPage);
  return { run, findFirst };
}

const content: Row = {
  id: 'content',
  store_id: 's1',
  type: PageType.PRODUCT_CONTENT,
  static_kind: null,
  slug: null,
};

describe('kit import page lookup and product content pages', () => {
  it('a slugless kit LANDING page does not match a slugless content page', async () => {
    const { run, findFirst } = lookup([content], { type: PageType.LANDING, sections: [] });
    expect(await run).toBeNull();
    expect(findFirst.mock.calls[0][0].where).toEqual({
      store_id: 's1',
      slug: null,
      type: { not: PageType.PRODUCT_CONTENT },
    });
  });

  it('the content page is skipped even when it is the first slugless row', async () => {
    const landing: Row = { id: 'landing', store_id: 's1', type: PageType.LANDING, static_kind: null, slug: null };
    const { run } = lookup([content, landing], { type: PageType.LANDING, sections: [] });
    expect(await run).toBe('landing');
  });

  it('a kit page with a slug still finds the store page with that slug, whatever its type', async () => {
    const rows: Row[] = [
      content,
      { id: 'about', store_id: 's1', type: PageType.STATIC, static_kind: 'CUSTOM', slug: 'about' },
    ];
    const { run } = lookup(rows, { type: PageType.LANDING, slug: 'about', sections: [] });
    expect(await run).toBe('about');
  });

  it('singleton and STATIC lookups are by type and never reach a content page', async () => {
    const home = lookup([content], { type: PageType.HOME, sections: [] });
    expect(await home.run).toBeNull();
    expect(home.findFirst.mock.calls[0][0].where).toEqual({ store_id: 's1', type: PageType.HOME });
    const stat = lookup([content], { type: PageType.STATIC, sections: [] });
    expect(await stat.run).toBeNull();
    expect(stat.findFirst.mock.calls[0][0].where).toEqual({
      store_id: 's1',
      type: PageType.STATIC,
      static_kind: null,
    });
  });
});
