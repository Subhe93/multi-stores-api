import { UserRole } from '@prisma/client';
import {
  backfillKeyOf,
  buildPlan,
  creatorOwner,
  parseArgs,
  PLATFORM_OWNER,
  providerOwner,
  renderPlan,
  storeOwner,
  stringLeaves,
  type BackfillReference,
  type ExistingRow,
} from './media-index-backfill.planner';

// Media index backfill (M179 phase A): pure rules, no database, no storage.

const STORE = 'store-1';
const HOSTS = ['https://api.example.test'];

const ref = (
  value: string,
  over: Partial<BackfillReference> = {},
): BackfillReference => ({
  source: 'product-image',
  value,
  owner: storeOwner(STORE),
  created_at: '2026-03-01T10:00:00.000Z',
  ...over,
});

const row = (key: string, over: Partial<ExistingRow> = {}): ExistingRow => ({
  key,
  store_id: STORE,
  user_id: 'user-1',
  content_type: 'image/webp',
  width: 800,
  uploader_role: UserRole.CREATOR,
  ...over,
});

const plan = (
  references: BackfillReference[],
  existing: ExistingRow[] = [],
  storeId = STORE,
) => buildPlan({ storeId, references, existing, knownHosts: HOSTS });

describe('media-index-backfill planner: key rules', () => {
  it('accepts a relative URL and the absolute form of one of our hosts as the same key', () => {
    const rel = backfillKeyOf('/uploads/products/a.webp', HOSTS);
    const abs = backfillKeyOf(
      'https://api.example.test/uploads/products/a.webp',
      HOSTS,
    );
    expect(rel).toEqual({
      ok: true,
      key: '/uploads/products/a.webp',
      folder: 'products',
      content_type: 'image/webp',
    });
    expect(abs).toEqual(rel);
  });

  it('ignores an uploads path on a foreign host', () => {
    expect(
      backfillKeyOf('https://old.site/wp-content/uploads/2023/05/x.jpg', HOSTS),
    ).toEqual({ ok: false, reason: 'not-own-upload-url' });
    expect(
      backfillKeyOf('https://old.site/uploads/products/a.webp', HOSTS),
    ).toEqual({ ok: false, reason: 'not-own-upload-url' });
    expect(backfillKeyOf('Red', HOSTS)).toEqual({
      ok: false,
      reason: 'not-own-upload-url',
    });
    expect(backfillKeyOf(null, HOSTS)).toEqual({
      ok: false,
      reason: 'not-own-upload-url',
    });
  });

  it('ignores video posters, videos, vector files and kit assets', () => {
    expect(backfillKeyOf('/uploads/video-posters/p.webp', HOSTS)).toEqual({
      ok: false,
      reason: 'folder-not-listed',
    });
    expect(backfillKeyOf('/uploads/products/clip.mp4', HOSTS)).toEqual({
      ok: false,
      reason: 'not-raster',
    });
    expect(backfillKeyOf('/uploads/page-blocks/logo.svg', HOSTS)).toEqual({
      ok: false,
      reason: 'not-raster',
    });
    expect(
      backfillKeyOf('/uploads/template-imports/store-1/hero.webp', HOSTS),
    ).toEqual({ ok: false, reason: 'nested-folder' });
    expect(backfillKeyOf('/uploads/template-imports/hero.webp', HOSTS)).toEqual(
      { ok: false, reason: 'folder-not-listed' },
    );
    for (const folder of ['avatars', 'logos', 'general', 'customer-previews']) {
      expect(backfillKeyOf(`/uploads/${folder}/x.webp`, HOSTS)).toEqual({
        ok: false,
        reason: 'folder-not-listed',
      });
    }
  });

  it('reads every string leaf of a JSON value', () => {
    expect(
      stringLeaves([
        { name: 'Color', imageMap: { Red: '/uploads/products/r.webp' } },
        { values: ['S', 'M'], n: 3, off: null },
      ]),
    ).toEqual(['Color', '/uploads/products/r.webp', 'S', 'M']);
  });
});

describe('media-index-backfill planner: plan', () => {
  it('plans one insert for a legacy file the store references', () => {
    const p = plan([ref('/uploads/products/a.webp')]);
    expect(p.inserts).toEqual([
      {
        key: '/uploads/products/a.webp',
        store_id: STORE,
        user_id: null,
        folder: 'products',
        content_type: 'image/webp',
        original_name: null,
        created_at: '2026-03-01T10:00:00.000Z',
        sources: ['product-image'],
      },
    ]);
    expect(p.report).toMatchObject({ references: 1, keys: 1, inserts: 1 });
  });

  it('two owners: the key is not assigned and is reported', () => {
    const p = plan([
      ref('/uploads/products/shared.webp'),
      ref('/uploads/products/shared.webp', { owner: storeOwner('store-2') }),
    ]);
    expect(p.inserts).toEqual([]);
    expect(p.report.ambiguous).toEqual([
      {
        key: '/uploads/products/shared.webp',
        owners: ['store:store-1', 'store:store-2'],
      },
    ]);
  });

  it('a provider product and a custom product of the store sharing a file: not assigned', () => {
    const p = plan([
      ref('/uploads/products/base.webp', { owner: providerOwner('user-p') }),
      ref('https://api.example.test/uploads/products/base.webp', {
        source: 'custom-product-image',
      }),
    ]);
    expect(p.inserts).toEqual([]);
    expect(p.report.ambiguous).toEqual([
      {
        key: '/uploads/products/base.webp',
        owners: ['provider:user-p', 'store:store-1'],
      },
    ]);
  });

  it('a creator without a store and a platform record are owners of their own', () => {
    const p = plan([
      ref('/uploads/products/a.webp'),
      ref('/uploads/products/a.webp', { owner: creatorOwner('creator-9') }),
      ref('/uploads/products/b.webp'),
      ref('/uploads/products/b.webp', { owner: PLATFORM_OWNER }),
    ]);
    expect(p.inserts).toEqual([]);
    expect(p.report.ambiguous.map((a) => a.key)).toEqual([
      '/uploads/products/a.webp',
      '/uploads/products/b.webp',
    ]);
  });

  it("never plans another owner's file", () => {
    const p = plan([
      ref('/uploads/products/theirs.webp', { owner: storeOwner('store-2') }),
      ref('/uploads/products/prov.webp', { owner: providerOwner('user-p') }),
    ]);
    expect(p.inserts).toEqual([]);
    expect(p.report.ambiguous).toEqual([]);
    expect(p.report.already_indexed).toBe(0);
  });

  it('ignores a foreign-host uploads path, posters, videos and kit assets, and counts them', () => {
    const p = plan([
      ref('https://old.site/wp-content/uploads/2023/05/x.jpg'),
      ref('/uploads/video-posters/p.webp'),
      ref('/uploads/products/clip.mp4'),
      ref('/uploads/template-imports/store-1/hero.webp'),
    ]);
    expect(p.inserts).toEqual([]);
    expect(p.report.keys).toBe(0);
    expect(p.report.skipped).toEqual({
      'not-own-upload-url': 1,
      'nested-folder': 1,
      'folder-not-listed': 1,
      'not-raster': 1,
    });
    expect(p.report.skipped_samples['not-own-upload-url']).toEqual([
      'https://old.site/wp-content/uploads/2023/05/x.jpg',
    ]);
  });

  it('does not report plain option labels as skipped values', () => {
    const p = plan([
      ref('Red', { source: 'variant-option-config' }),
      ref('/uploads/products/red.webp', { source: 'variant-option-config' }),
      ref('/uploads/video-posters/p.webp', {
        source: 'variant-option-config',
      }),
    ]);
    expect(p.inserts.map((i) => i.key)).toEqual(['/uploads/products/red.webp']);
    expect(p.report.skipped['not-own-upload-url']).toBe(0);
    expect(p.report.skipped['folder-not-listed']).toBe(1);
  });

  it('an absolute own-host URL and the relative form are one key, one insert', () => {
    const p = plan([
      ref('https://api.example.test/uploads/products/a.webp', {
        created_at: '2026-05-01T00:00:00.000Z',
      }),
      ref('/uploads/products/a.webp', {
        source: 'variant-option-config',
        created_at: '2026-02-01T00:00:00.000Z',
      }),
    ]);
    expect(p.inserts).toHaveLength(1);
    expect(p.inserts[0]).toMatchObject({
      key: '/uploads/products/a.webp',
      created_at: '2026-02-01T00:00:00.000Z',
      sources: ['product-image', 'variant-option-config'],
    });
  });

  it('several import rows with one public URL give one insert, named after the earliest source', () => {
    const p = plan([
      ref('/uploads/imports/m.webp', {
        source: 'import-media',
        created_at: '2026-04-02T00:00:00.000Z',
        original_name: 'mug-scaled.jpg',
      }),
      ref('/uploads/imports/m.webp', {
        source: 'import-media',
        created_at: '2026-04-01T00:00:00.000Z',
        original_name: 'mug.jpg',
      }),
      ref('/uploads/imports/m.webp', {
        source: 'product-image',
        created_at: '2026-04-03T00:00:00.000Z',
      }),
    ]);
    expect(p.inserts).toEqual([
      {
        key: '/uploads/imports/m.webp',
        store_id: STORE,
        user_id: null,
        folder: 'imports',
        content_type: 'image/webp',
        original_name: 'mug.jpg',
        created_at: '2026-04-01T00:00:00.000Z',
        sources: ['import-media', 'product-image'],
      },
    ]);
  });

  it('a second run plans nothing for the rows the first one wrote', () => {
    const references = [
      ref('/uploads/products/a.webp'),
      ref('/uploads/imports/m.webp', { source: 'import-media' }),
    ];
    const first = plan(references);
    expect(first.inserts).toHaveLength(2);
    const written: ExistingRow[] = first.inserts.map((i) =>
      row(i.key, { user_id: null, uploader_role: null }),
    );
    const second = plan(references, written);
    expect(second.inserts).toEqual([]);
    expect(second.sizeUpdates).toEqual([]);
    expect(second.report.already_indexed).toBe(2);
  });

  it('an existing row is never re-owned, whoever holds it', () => {
    const p = plan(
      [ref('/uploads/products/a.webp')],
      [row('/uploads/products/a.webp', { store_id: 'store-2' })],
    );
    expect(p.inserts).toEqual([]);
    expect(p.sizeUpdates).toEqual([]);
    expect(p.report.already_indexed).toBe(1);
  });

  it('an existing raster row of the store without a pixel size gets one update', () => {
    const p = plan(
      [],
      [
        row('/uploads/products/nosize.webp', { width: null }),
        row('/uploads/products/sized.webp'),
        row('/uploads/products/doc.pdf', {
          width: null,
          content_type: 'application/pdf',
        }),
        row('/uploads/products/clip.mp4', {
          width: null,
          content_type: 'video/mp4',
        }),
        row('/uploads/products/other-store.webp', {
          width: null,
          store_id: 'store-2',
        }),
      ],
    );
    expect(p.sizeUpdates).toEqual([{ key: '/uploads/products/nosize.webp' }]);
    expect(p.report.size_updates).toBe(1);
  });

  it('reports an admin upload without a store whose references are all this store, and changes nothing', () => {
    const p = plan(
      [
        ref('/uploads/products/admin.webp'),
        ref('/uploads/products/admin-shared.webp'),
        ref('/uploads/products/admin-shared.webp', {
          owner: storeOwner('store-2'),
        }),
        ref('/uploads/products/creator.webp'),
      ],
      [
        row('/uploads/products/admin.webp', {
          store_id: null,
          uploader_role: UserRole.ADMIN,
        }),
        row('/uploads/products/admin-shared.webp', {
          store_id: null,
          uploader_role: UserRole.ADMIN,
        }),
        row('/uploads/products/creator.webp', { store_id: null }),
      ],
    );
    expect(p.report.admin_rows_with_one_store).toEqual([
      '/uploads/products/admin.webp',
    ]);
    expect(p.inserts).toEqual([]);
    expect(p.sizeUpdates).toEqual([]);
  });

  it('a reference without a date leaves created_at to the database', () => {
    const p = plan([ref('/uploads/products/a.webp', { created_at: null })]);
    expect(p.inserts[0].created_at).toBeNull();
  });

  it('is deterministic: inserts are sorted by key', () => {
    const p = plan([
      ref('/uploads/products/b.webp'),
      ref('/uploads/imports/z.webp'),
      ref('/uploads/products/a.webp'),
    ]);
    expect(p.inserts.map((i) => i.key)).toEqual([
      '/uploads/imports/z.webp',
      '/uploads/products/a.webp',
      '/uploads/products/b.webp',
    ]);
  });

  it('needs a store id', () => {
    expect(() => plan([], [], '')).toThrow('storeId is required');
  });

  it('renders the counts', () => {
    const text = renderPlan(
      plan([
        ref('/uploads/products/a.webp'),
        ref('/uploads/video-posters/p.webp'),
      ]),
      STORE,
    );
    expect(text).toContain('rows to insert:             1');
    expect(text).toContain('folder-not-listed: 1');
  });
});

describe('media-index-backfill planner: arguments', () => {
  it('is a dry run by default and needs a store', () => {
    expect(parseArgs(['--store', 'store-1'])).toEqual({
      mode: 'dry-run',
      store: 'store-1',
      limit: null,
    });
    expect(() => parseArgs([])).toThrow('--store <id> is required');
    expect(() => parseArgs(['--apply'])).toThrow('--store <id> is required');
  });

  it('reads --apply, --limit and the = forms', () => {
    expect(parseArgs(['--store=store-1', '--apply', '--limit=50'])).toEqual({
      mode: 'apply',
      store: 'store-1',
      limit: 50,
    });
    expect(parseArgs(['--apply', '--limit', '5', '--store', 's'])).toEqual({
      mode: 'apply',
      store: 's',
      limit: 5,
    });
  });

  it('refuses a bad limit and an unknown argument', () => {
    expect(() => parseArgs(['--store', 's', '--limit', '0'])).toThrow(
      'positive integer',
    );
    expect(() => parseArgs(['--store', 's', '--limit', 'x'])).toThrow(
      'positive integer',
    );
    expect(() => parseArgs(['--store', 's', '--all'])).toThrow(
      'Unknown argument',
    );
  });
});
