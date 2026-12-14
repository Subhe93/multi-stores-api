import { Prisma } from '@prisma/client';
import {
  findUsedUrlsInStore,
  MEDIA_USAGE_GROUP,
  MEDIA_USAGE_SOURCES,
  mediaUsageProbeStatement,
  mediaUsageStatement,
  scanUsedUrlsInStore,
  usageNeedleOf,
  usagePrefixesOf,
  type UsageQueryClient,
} from './media-usage.sources';

// M179 §3.5: the declared list of store-owned upload URL sources and the
// batched lookup the import rollback runs before it deletes a file.

const OWNER = { storeId: 'store-1', creatorId: 'creator-1' };

const isProbe = (sql: string) => sql.startsWith('SELECT 1 AS hit');

/**
 * Raw-query fake: records every statement. A group statement is answered
 * through `answer`; a probe ("does this source mention the folder at all")
 * through `mentions` (default: yes).
 */
function fakeDb(
  answer: (sql: string, needles: string[]) => string[] = () => [],
  mentions: (sql: string) => boolean = () => true,
) {
  const calls: { sql: string; values: unknown[]; needles: string[] }[] = [];
  const probes: string[] = [];
  const db: UsageQueryClient = {
    $queryRaw: <T>(query: Prisma.Sql) => {
      if (isProbe(query.text)) {
        probes.push(query.text);
        return Promise.resolve(
          (mentions(query.text) ? [{ hit: 1 }] : []) as unknown as T,
        );
      }
      // The URL group is the last bound array (the folder prefixes of the
      // pre-filter come before it).
      const needles = [...query.values]
        .reverse()
        .find((v) => Array.isArray(v)) as string[];
      calls.push({ sql: query.text, values: query.values, needles });
      return Promise.resolve(
        answer(query.text, needles).map((url) => ({ url })) as unknown as T,
      );
    },
  };
  return { db, calls, probes };
}

const url = (n: number) =>
  `/uploads/imports/${String(n).padStart(4, '0')}.webp`;

describe('MEDIA_USAGE_SOURCES', () => {
  /** Phase A column of the plan's table: `Model` → columns that must be read. */
  const PHASE_A: [string, string[]][] = [
    ['ProductImage', ['"url"']],
    ['CreatorCategory', ['"thumbnail_url"']],
    ['CustomFieldTranslation', ['"help_image_url"']],
    ['Product', ['"variant_option_config"']],
    ['ProductTranslation', ['"description"', '"short_description"']],
    ['ProductFaqTranslation', ['"answer"']],
    ['CustomProductImage', ['"url"']],
    ['CustomProductTranslation', ['"description"']],
    ['PageSection', ['"settings"']],
    ['PageSectionTranslation', ['"content"']],
    ['PageVersion', ['"snapshot"']],
    ['Page', ['"seo"']],
    ['Store', ['"theme_config"', '"theme_customizations"']],
    ['ProductCustomField', ['"options"', '"ui"']],
    ['PageBlock', ['"settings"']],
    ['PageBlockTranslation', ['"content"']],
    ['StaticPageTranslation', ['"content"']],
    ['CreatorCategoryTranslation', ['"long_description"']],
    ['PromotionTranslation', ['"description"']],
    // M184 blog app.
    ['BlogPost', ['"cover_url"']],
    ['BlogPostTranslation', ['"body"']],
    // M186 blog authors.
    ['BlogAuthor', ['"avatar_url"']],
  ];

  const statementOf = (table: string) => {
    const source = MEDIA_USAGE_SOURCES.find((s) => s.table === table);
    if (!source) throw new Error(`no source for ${table}`);
    return {
      source,
      sql: mediaUsageStatement(source, OWNER, [url(1)]),
    };
  };

  it.each(PHASE_A)('reads %s', (table, columns) => {
    const { sql } = statementOf(table);
    expect(sql.text).toContain(`FROM "${table}" `);
    for (const column of columns) expect(sql.text).toContain(column);
    expect(sql.text).toContain('strpos(hay.t, u.url) > 0');
  });

  it('has one source per table and a unique name', () => {
    const tables = MEDIA_USAGE_SOURCES.map((s) => s.table);
    expect(new Set(tables).size).toBe(tables.length);
    const names = MEDIA_USAGE_SOURCES.map((s) => s.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('restricts every statement to the store or its creator', () => {
    for (const source of MEDIA_USAGE_SOURCES) {
      const sql = mediaUsageStatement(source, OWNER, [url(1)]);
      const ownerId =
        source.owner === 'store' ? OWNER.storeId : OWNER.creatorId;
      const otherId =
        source.owner === 'store' ? OWNER.creatorId : OWNER.storeId;
      // Exactly three bound values: the owner id, the folder prefixes of
      // the pre-filter and the URL group.
      expect(sql.values).toEqual([ownerId, ['/uploads/imports/'], [url(1)]]);
      expect(sql.values).not.toContain(otherId);
      const ownerPredicate =
        source.owner === 'creator'
          ? /"creator_id" = \$1/
          : /("store_id"|s\."id") = \$1/;
      expect(sql.text).toMatch(ownerPredicate);
      expect(sql.text).toContain('unnest($3::text[]) AS u(url)');
    }
  });

  it('reads the rows of a source once per group, pre-filtered by folder', () => {
    for (const source of MEDIA_USAGE_SOURCES) {
      const sql = mediaUsageStatement(source, OWNER, [url(1), url(2)]).text;
      // The source table appears once, inside the materialised set; the
      // per-URL check reads that set, not the table.
      expect(sql.split(`FROM "${source.table}" `)).toHaveLength(2);
      expect(sql).toMatch(/^WITH hay AS MATERIALIZED \(/);
      expect(sql.indexOf(`FROM "${source.table}" `)).toBeLessThan(
        sql.indexOf('AS u(url)'),
      );
      expect(sql).toContain(
        'unnest($2::text[]) AS p(x) WHERE strpos(h.t, p.x) > 0',
      );
      expect(sql).toContain('EXISTS (SELECT 1 FROM hay WHERE strpos(');
    }
  });

  it('pre-filters by every folder of the group, or not at all for a non-upload value', () => {
    expect(usagePrefixesOf([url(1), '/uploads/products/a.webp'])).toEqual([
      '/uploads/imports/',
      '/uploads/products/',
    ]);
    expect(usagePrefixesOf([url(1), 'importer/s/media/x.png'])).toBeNull();
    expect(usagePrefixesOf([])).toBeNull();
    const source = MEDIA_USAGE_SOURCES[0];
    const plain = mediaUsageStatement(source, OWNER, ['importer/s/x.png']);
    expect(plain.values).toEqual([OWNER.creatorId, ['importer/s/x.png']]);
    expect(plain.text).not.toContain('AS p(x)');
  });

  it('probes a source with one LIMIT 1 statement', () => {
    for (const source of MEDIA_USAGE_SOURCES) {
      const sql = mediaUsageProbeStatement(source, OWNER, [
        '/uploads/imports/',
      ]);
      const ownerId =
        source.owner === 'store' ? OWNER.storeId : OWNER.creatorId;
      expect(sql.values).toEqual([ownerId, ['/uploads/imports/']]);
      expect(sql.text).toContain(`FROM "${source.table}" `);
      expect(sql.text).toMatch(/LIMIT 1$/);
    }
  });

  it('joins a child table to the row that carries the owner column', () => {
    expect(statementOf('ProductImage').sql.text).toMatch(
      /JOIN "Product" p ON p\."id" = i\."product_id"/,
    );
    expect(statementOf('CustomProductImage').sql.text).toMatch(
      /JOIN "CustomProduct" cp ON cp\."id" = ci\."custom_product_id"/,
    );
    expect(statementOf('PageVersion').sql.text).toMatch(
      /JOIN "Page" pg ON pg\."id" = pv\."page_id"/,
    );
    expect(statementOf('PageBlockTranslation').sql.text).toMatch(
      /JOIN "StaticPage" sp ON sp\."id" = pb\."page_id"/,
    );
    expect(statementOf('PromotionTranslation').sql.text).toMatch(
      /JOIN "Promotion" pr ON pr\."id" = prt\."promotion_id"/,
    );
  });
});

describe('findUsedUrlsInStore', () => {
  it('asks in groups of 50 URLs, one statement per source', async () => {
    const urls = Array.from({ length: 120 }, (_, i) => url(i));
    const { db, calls, probes } = fakeDb();
    const used = await findUsedUrlsInStore(db, OWNER, urls);
    expect(used.size).toBe(0);
    expect(MEDIA_USAGE_GROUP).toBe(50);
    // Several groups: every source is probed once first.
    expect(probes).toHaveLength(MEDIA_USAGE_SOURCES.length);
    expect(calls).toHaveLength(3 * MEDIA_USAGE_SOURCES.length);
    const sizes = calls.map((c) => c.needles.length);
    expect(Math.max(...sizes)).toBe(50);
    expect(new Set(sizes)).toEqual(new Set([50, 20]));
    // Every URL was asked about in every source.
    for (const source of MEDIA_USAGE_SOURCES) {
      const asked = calls
        .filter((c) => c.sql.includes(`FROM "${source.table}" `))
        .flatMap((c) => c.needles);
      expect(asked.sort()).toEqual([...urls].sort());
    }
  });

  it('returns the URLs a source reports and stops asking about them', async () => {
    const { db, calls } = fakeDb((sql, needles) =>
      sql.includes('FROM "CustomProductTranslation" ')
        ? needles.filter((n) => n === url(2))
        : [],
    );
    const used = await findUsedUrlsInStore(db, OWNER, [url(1), url(2)]);
    expect([...used]).toEqual([url(2)]);
    const index = calls.findIndex((c) =>
      c.sql.includes('FROM "CustomProductTranslation" '),
    );
    expect(calls[index].needles).toEqual([url(1), url(2)]);
    for (const later of calls.slice(index + 1)) {
      expect(later.needles).toEqual([url(1)]);
    }
  });

  it('stops early once every URL of a group is found', async () => {
    const { db, calls } = fakeDb((_sql, needles) => needles);
    const used = await findUsedUrlsInStore(db, OWNER, [url(1), url(2)]);
    expect(used).toEqual(new Set([url(1), url(2)]));
    expect(calls).toHaveLength(1);
  });

  it('searches for the key, so absolute and relative forms match each other', async () => {
    const absolute = `https://api.example.test${url(1)}`;
    expect(usageNeedleOf(absolute)).toBe(url(1));
    expect(usageNeedleOf(url(1))).toBe(url(1));
    expect(usageNeedleOf('importer/store-1/media/x.png')).toBe(
      'importer/store-1/media/x.png',
    );
    const { db, calls } = fakeDb((sql, needles) =>
      sql.includes('FROM "PageVersion" ') ? needles : [],
    );
    const used = await findUsedUrlsInStore(db, OWNER, [absolute, url(1)]);
    // Both spellings of the caller come back; one needle was asked.
    expect(used).toEqual(new Set([absolute, url(1)]));
    expect(calls[0].needles).toEqual([url(1)]);
  });

  it('makes no query for an empty list', async () => {
    const { db, calls } = fakeDb();
    expect((await findUsedUrlsInStore(db, OWNER, [])).size).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it('refuses to run without both owner ids', async () => {
    const { db, calls } = fakeDb();
    await expect(
      findUsedUrlsInStore(db, { storeId: '', creatorId: 'c' }, [url(1)]),
    ).rejects.toThrow('storeId and creatorId are required');
    await expect(
      findUsedUrlsInStore(
        db,
        { storeId: 's', creatorId: undefined as unknown as string },
        [url(1)],
      ),
    ).rejects.toThrow('storeId and creatorId are required');
    expect(calls).toHaveLength(0);
  });

  it('lets a failed statement reach the caller', async () => {
    const db: UsageQueryClient = {
      $queryRaw: () => Promise.reject(new Error('boom')),
    };
    await expect(findUsedUrlsInStore(db, OWNER, [url(1)])).rejects.toThrow(
      'boom',
    );
  });

  it('skips, for every group, a source that does not mention the folder', async () => {
    const urls = Array.from({ length: 120 }, (_, i) => url(i));
    // Only page versions mention `/uploads/imports/` at all.
    const { db, calls, probes } = fakeDb(
      (_sql, needles) => needles.filter((n) => n === url(7)),
      (sql) => sql.includes('FROM "PageVersion" '),
    );
    const used = await findUsedUrlsInStore(db, OWNER, urls);
    expect([...used]).toEqual([url(7)]);
    expect(probes).toHaveLength(MEDIA_USAGE_SOURCES.length);
    // 3 groups x the one source left, instead of 3 x every source.
    expect(calls).toHaveLength(3);
    for (const c of calls) expect(c.sql).toContain('FROM "PageVersion" ');
  });

  it('makes no group statement when no source mentions the folder', async () => {
    const urls = Array.from({ length: 5000 }, (_, i) => url(i));
    const { db, calls, probes } = fakeDb(
      () => [],
      () => false,
    );
    const used = await findUsedUrlsInStore(db, OWNER, urls);
    expect(used.size).toBe(0);
    expect(probes).toHaveLength(MEDIA_USAGE_SOURCES.length);
    expect(calls).toHaveLength(0);
  });

  it('does not probe for a single group', async () => {
    const { db, probes } = fakeDb();
    await findUsedUrlsInStore(db, OWNER, [url(1), url(2)]);
    expect(probes).toHaveLength(0);
  });
});

describe('scanUsedUrlsInStore', () => {
  it('reports only the failed group and the groups after it as unchecked', async () => {
    const urls = Array.from({ length: 120 }, (_, i) => url(i));
    let groupStatements = 0;
    const db: UsageQueryClient = {
      $queryRaw: <T>(query: Prisma.Sql) => {
        if (isProbe(query.text))
          return Promise.resolve([{ hit: 1 }] as unknown as T);
        groupStatements++;
        const needles = [...query.values]
          .reverse()
          .find((v) => Array.isArray(v)) as string[];
        // Group 1 is answered in full; the third statement of group 2 fails.
        if (groupStatements === MEDIA_USAGE_SOURCES.length + 3)
          return Promise.reject(new Error('statement timeout'));
        return Promise.resolve(
          needles
            .filter((n) => n === url(3) || n === url(60))
            .map((u) => ({ url: u })) as unknown as T,
        );
      },
    };
    const scan = await scanUsedUrlsInStore(db, OWNER, urls);
    expect((scan.error as Error).message).toBe('statement timeout');
    // url(3) (group 1) and url(60) (group 2, found before the failure).
    expect([...scan.used].sort()).toEqual([url(3), url(60)]);
    const expected = urls.slice(50).filter((u) => u !== url(60));
    expect([...scan.unchecked].sort()).toEqual(expected.sort());
    // Group 1 (URLs 0-49) is proven: neither used nor unchecked, bar url(3).
    for (const u of urls.slice(0, 50))
      expect(scan.unchecked.has(u)).toBe(false);
  });

  it('reports every URL as unchecked when a probe fails', async () => {
    const urls = Array.from({ length: 60 }, (_, i) => url(i));
    const db: UsageQueryClient = {
      $queryRaw: () => Promise.reject(new Error('down')),
    };
    const scan = await scanUsedUrlsInStore(db, OWNER, urls);
    expect(scan.used.size).toBe(0);
    expect(scan.unchecked).toEqual(new Set(urls));
  });

  it('returns no unchecked URL after a complete scan', async () => {
    const { db } = fakeDb();
    const scan = await scanUsedUrlsInStore(db, OWNER, [url(1)]);
    expect(scan).toEqual({ used: new Set(), unchecked: new Set() });
  });
});
