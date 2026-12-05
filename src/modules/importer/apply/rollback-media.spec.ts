/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- in-memory Prisma fake rows are untyped in tests */
import {
  createFakePrisma,
  MemoryPrivateStorage,
} from '../__fixtures__/fake-prisma';
import { MEDIA_USAGE_SOURCES } from '../../uploads/media-usage.sources';
import type { DeleteObjectResult } from '../../storage/object-storage';
import { rollbackRun } from './rollback';

/**
 * Step 6 of the import rollback (media files), M179: a file some record of
 * the store still mentions is kept, in every store-owned source; an
 * unreferenced file is still deleted, together with its `UploadedFile` row.
 */

const STORE = 's1';
const CREATOR = 'c1';
const RUN = 'run-1';

const fileUrl = (name: string) => `/uploads/imports/${name}.webp`;

let seq = 0;
function media(name: string, over: Record<string, unknown> = {}) {
  return {
    id: `m-${name}-${++seq}`,
    store_id: STORE,
    source_url: `https://shop.example.test/files/${name}-${seq}.jpg`,
    sha256: 'x',
    mime: 'image/jpeg',
    bytes: 10,
    public_url: fileUrl(name),
    private_key: null,
    first_run_id: RUN,
    ...over,
  };
}

function indexRow(name: string, over: Record<string, unknown> = {}) {
  return {
    id: `uf-${name}`,
    key: fileUrl(name),
    user_id: null,
    store_id: STORE,
    folder: 'imports',
    size: 10,
    content_type: 'image/webp',
    ...over,
  };
}

/**
 * `texts`: table name → stored values of that table for this store. The raw
 * query of the usage scan is answered from them: a URL is "used" by a source
 * when one of the table's values contains it (what `strpos` does).
 */
function setup(
  texts: Record<string, string[]> = {},
  opts: {
    scanFails?: boolean;
    /** 1-based number of the group statement (probes not counted) that fails. */
    scanFailsAt?: number;
    deleteFails?: string[];
    /** URL → what the storage answers instead of `{ deleted: true }`. */
    storageAnswers?: Record<string, DeleteObjectResult>;
    /** Leave `deleteStoredObject` out (a writer that only has `deleteFile`). */
    legacyUploads?: boolean;
  } = {},
) {
  const db: any = createFakePrisma();
  const statements: string[] = [];
  const probes: string[] = [];
  db.$queryRaw = jest.fn((query: any) => {
    const sql: string = query?.text ?? '';
    if (!sql.includes('unnest(')) return Promise.resolve([]);
    if (opts.scanFails) return Promise.reject(new Error('scan failed'));
    const source = MEDIA_USAGE_SOURCES.find((s) =>
      sql.includes(`FROM "${s.table}" `),
    );
    const values = (source && texts[source.table]) ?? [];
    const arrays = (query.values as unknown[]).filter((v) =>
      Array.isArray(v),
    ) as string[][];
    // Probe: does the source mention one of the folders at all.
    if (sql.startsWith('SELECT 1 AS hit')) {
      probes.push(sql);
      const hit = values.some((v) => arrays[0].some((p) => v.includes(p)));
      return Promise.resolve(hit ? [{ hit: 1 }] : []);
    }
    statements.push(sql);
    if (opts.scanFailsAt === statements.length)
      return Promise.reject(new Error('scan failed'));
    // The URL group is the last bound array.
    const needles = arrays[arrays.length - 1];
    return Promise.resolve(
      needles
        .filter((n) => values.some((v) => v.includes(n)))
        .map((url) => ({ url })),
    );
  });
  const deleteFile = jest.fn((url: string) =>
    opts.deleteFails?.includes(url)
      ? Promise.reject(new Error('storage down'))
      : Promise.resolve(),
  );
  // What the real writer exposes: the delete that reports the storage result.
  const deleteStoredObject = jest.fn(
    (url: string): Promise<DeleteObjectResult> =>
      opts.deleteFails?.includes(url)
        ? Promise.reject(new Error('storage down'))
        : Promise.resolve(opts.storageAnswers?.[url] ?? { deleted: true }),
  );
  const deps = {
    prisma: db,
    storage: new MemoryPrivateStorage(),
    uploads: opts.legacyUploads
      ? { deleteFile }
      : { deleteFile, deleteStoredObject },
    redirects: { invalidate: jest.fn() },
    storeId: STORE,
    creatorId: CREATOR,
    runId: RUN,
    primaryLocale: 'en',
  };
  const deletedUrls = () =>
    (opts.legacyUploads ? deleteFile : deleteStoredObject).mock.calls.map(
      (c) => c[0],
    );
  const mediaUrls = () =>
    db.importMedia.rows.map((r: any) => r.public_url).sort();
  const indexKeys = () => db.uploadedFile.rows.map((r: any) => r.key).sort();
  return {
    db,
    deps,
    deleteFile: opts.legacyUploads ? deleteFile : deleteStoredObject,
    deletedUrls,
    probes,
    mediaUrls,
    indexKeys,
    statements,
  };
}

describe('import rollback: media files (M179)', () => {
  it('still deletes an unreferenced imported file, its ledger row and its index row', async () => {
    const t = setup();
    t.db.importMedia.rows.push(media('orphan'));
    t.db.uploadedFile.rows.push(
      indexRow('orphan'),
      // Another file of the store: untouched.
      indexRow('other', { key: '/uploads/products/other.webp' }),
    );
    const res = await rollbackRun(t.deps);
    expect(res.media_deleted).toBe(1);
    expect(t.deletedUrls()).toEqual([fileUrl('orphan')]);
    expect(t.db.importMedia.rows).toHaveLength(0);
    expect(t.indexKeys()).toEqual(['/uploads/products/other.webp']);
    // The scan ran over every declared source before the delete.
    expect(t.statements).toHaveLength(MEDIA_USAGE_SOURCES.length);
  });

  it('keeps a file referenced only by a custom product description', async () => {
    const t = setup({
      CustomProductTranslation: [
        `<p>Text</p><img src="${fileUrl('in-custom')}" alt="">`,
      ],
    });
    t.db.importMedia.rows.push(media('in-custom'), media('orphan'));
    t.db.uploadedFile.rows.push(indexRow('in-custom'), indexRow('orphan'));
    const res = await rollbackRun(t.deps);
    expect(res.media_deleted).toBe(1);
    expect(t.deletedUrls()).toEqual([fileUrl('orphan')]);
    expect(t.mediaUrls()).toEqual([fileUrl('in-custom')]);
    expect(t.indexKeys()).toEqual([fileUrl('in-custom')]);
  });

  it('keeps a file referenced only by a page section, a page version or the theme', async () => {
    const t = setup({
      PageSection: [JSON.stringify({ image: fileUrl('in-section') })],
      PageVersion: [
        JSON.stringify({
          sections: [{ settings: { image: fileUrl('in-version') } }],
        }),
      ],
      Store: [
        JSON.stringify({
          hero: `https://api.example.test${fileUrl('in-theme')}`,
        }),
      ],
    });
    t.db.importMedia.rows.push(
      media('in-section'),
      media('in-version'),
      media('in-theme'),
      media('orphan'),
    );
    const res = await rollbackRun(t.deps);
    expect(res.media_deleted).toBe(1);
    expect(t.deletedUrls()).toEqual([fileUrl('orphan')]);
    expect(t.mediaUrls()).toEqual(
      [
        fileUrl('in-section'),
        fileUrl('in-theme'),
        fileUrl('in-version'),
      ].sort(),
    );
  });

  it('keeps a file referenced by a custom product image or a legacy page', async () => {
    const t = setup({
      CustomProductImage: [fileUrl('mockup')],
      StaticPageTranslation: [`<img src="${fileUrl('legacy')}">`],
    });
    t.db.importMedia.rows.push(media('mockup'), media('legacy'));
    const res = await rollbackRun(t.deps);
    expect(res.media_deleted).toBe(0);
    expect(t.deleteFile).not.toHaveBeenCalled();
    expect(t.db.importMedia.rows).toHaveLength(2);
  });

  it('keeps a file shared with another run', async () => {
    const t = setup();
    t.db.importMedia.rows.push(
      media('shared'),
      media('shared', { first_run_id: 'run-0' }),
      media('orphan'),
    );
    t.db.uploadedFile.rows.push(indexRow('shared'), indexRow('orphan'));
    const res = await rollbackRun(t.deps);
    expect(res.media_deleted).toBe(1);
    expect(t.deletedUrls()).toEqual([fileUrl('orphan')]);
    expect(t.mediaUrls()).toEqual([fileUrl('shared'), fileUrl('shared')]);
    expect(t.indexKeys()).toEqual([fileUrl('shared')]);
  });

  it('keeps a file still used as a product image (existing rule)', async () => {
    const t = setup();
    t.db.importMedia.rows.push(media('gallery'));
    t.db.productImage.rows.push({
      id: 'img-1',
      product_id: 'p-own',
      url: fileUrl('gallery'),
    });
    const res = await rollbackRun(t.deps);
    expect(res.media_deleted).toBe(0);
    expect(t.deleteFile).not.toHaveBeenCalled();
  });

  it('deletes a file two ledger rows of the run share only once', async () => {
    const t = setup();
    t.db.importMedia.rows.push(media('twin'), media('twin'));
    t.db.uploadedFile.rows.push(indexRow('twin'));
    const res = await rollbackRun(t.deps);
    expect(res.media_deleted).toBe(2);
    expect(t.deletedUrls()).toEqual([fileUrl('twin')]);
    expect(t.indexKeys()).toEqual([]);
  });

  it('keeps every pending file when the usage scan fails', async () => {
    const t = setup({}, { scanFails: true });
    t.db.importMedia.rows.push(media('a'), media('b'));
    t.db.uploadedFile.rows.push(indexRow('a'), indexRow('b'));
    const res = await rollbackRun(t.deps);
    expect(res.media_deleted).toBe(0);
    expect(t.deleteFile).not.toHaveBeenCalled();
    expect(t.db.importMedia.rows).toHaveLength(2);
    expect(t.indexKeys()).toEqual([fileUrl('a'), fileUrl('b')]);
    const errors = t.db.importRunItem.rows.filter(
      (r: any) => r.entity_type === 'MEDIA' && r.action === 'ERROR',
    );
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain('2 file(s) kept');
  });

  it('keeps the index row of a file the storage could not delete', async () => {
    const t = setup({}, { deleteFails: [fileUrl('stuck')] });
    t.db.importMedia.rows.push(media('stuck'), media('gone'));
    t.db.uploadedFile.rows.push(indexRow('stuck'), indexRow('gone'));
    await rollbackRun(t.deps);
    expect(t.deletedUrls().sort()).toEqual(
      [fileUrl('gone'), fileUrl('stuck')].sort(),
    );
    expect(t.indexKeys()).toEqual([fileUrl('stuck')]);
  });

  it('keeps the index row of a file the storage skipped or refused to delete', async () => {
    const t = setup(
      {},
      {
        storageAnswers: {
          [fileUrl('skipped')]: { deleted: false, reason: 'skipped' },
          [fileUrl('denied')]: { deleted: false, reason: 'denied' },
          // Already gone (a retried rollback): the row goes.
          [fileUrl('missing')]: { deleted: false, reason: 'missing' },
        },
      },
    );
    t.db.importMedia.rows.push(
      media('skipped'),
      media('denied'),
      media('missing'),
      media('gone'),
    );
    t.db.uploadedFile.rows.push(
      indexRow('skipped'),
      indexRow('denied'),
      indexRow('missing'),
      indexRow('gone'),
    );
    await rollbackRun(t.deps);
    expect(t.indexKeys()).toEqual([fileUrl('denied'), fileUrl('skipped')]);
  });

  it('still removes the index row through a writer that only has deleteFile', async () => {
    const t = setup({}, { legacyUploads: true });
    t.db.importMedia.rows.push(media('orphan'));
    t.db.uploadedFile.rows.push(indexRow('orphan'));
    await rollbackRun(t.deps);
    expect(t.deletedUrls()).toEqual([fileUrl('orphan')]);
    expect(t.indexKeys()).toEqual([]);
  });

  it('leaves no index row without a file when the loop stops midway, and a retry finishes', async () => {
    const t = setup();
    t.db.importMedia.rows.push(media('a'), media('b'), media('c'));
    t.db.uploadedFile.rows.push(indexRow('a'), indexRow('b'), indexRow('c'));
    // The ledger delete of the second file fails once (DB error / restart).
    const realDelete = t.db.importMedia.delete.bind(t.db.importMedia);
    let calls = 0;
    t.db.importMedia.delete = jest.fn((args: any) =>
      ++calls === 2 ? Promise.reject(new Error('db down')) : realDelete(args),
    );
    await expect(rollbackRun(t.deps)).rejects.toThrow('db down');
    // Files a and b are gone from storage, and so are their index rows: no
    // tile points at a missing file. The ledger row of b is still there.
    expect(t.deletedUrls()).toEqual([fileUrl('a'), fileUrl('b')]);
    expect(t.indexKeys()).toEqual([fileUrl('c')]);
    expect(t.mediaUrls()).toEqual([fileUrl('b'), fileUrl('c')]);

    // Retry: b is found again through its ledger row and finished.
    await rollbackRun(t.deps);
    expect(t.db.importMedia.rows).toHaveLength(0);
    expect(t.indexKeys()).toEqual([]);
  });

  it('keeps the ledger row when the index row cannot be deleted', async () => {
    const t = setup();
    t.db.importMedia.rows.push(media('a'));
    t.db.uploadedFile.rows.push(indexRow('a'));
    const realDeleteMany = t.db.uploadedFile.deleteMany.bind(t.db.uploadedFile);
    let attempts = 0;
    t.db.uploadedFile.deleteMany = jest.fn((args: any) =>
      ++attempts === 1
        ? Promise.reject(new Error('db down'))
        : realDeleteMany(args),
    );
    await expect(rollbackRun(t.deps)).rejects.toThrow('db down');
    expect(t.db.importMedia.rows).toHaveLength(1);
    // Retry: the storage now answers "missing", the row and the ledger go.
    t.deps.uploads.deleteStoredObject?.mockResolvedValue({
      deleted: false,
      reason: 'missing',
    });
    await rollbackRun(t.deps);
    expect(t.db.importMedia.rows).toHaveLength(0);
    expect(t.indexKeys()).toEqual([]);
  });

  it('keeps only the files of the failed group and later groups when a scan statement fails', async () => {
    // 120 files = 3 groups of 50/50/20. Page versions mention the folder, so
    // exactly one statement runs per group; the second one fails.
    const names = Array.from({ length: 120 }, (_, i) =>
      String(i).padStart(4, '0'),
    );
    const t = setup(
      {
        PageVersion: [JSON.stringify({ image: '/uploads/imports/else.webp' })],
      },
      { scanFailsAt: 2 },
    );
    t.db.importMedia.rows.push(...names.map((n) => media(n)));
    const res = await rollbackRun(t.deps);
    expect(t.probes).toHaveLength(MEDIA_USAGE_SOURCES.length);
    // Group 1 was proven unreferenced and is deleted; the other 70 are kept.
    expect(res.media_deleted).toBe(50);
    expect(t.db.importMedia.rows).toHaveLength(70);
    const errors = t.db.importRunItem.rows.filter(
      (r: any) => r.entity_type === 'MEDIA' && r.action === 'ERROR',
    );
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain('70 file(s) kept');
  });
});
