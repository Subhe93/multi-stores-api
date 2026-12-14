import { UserRole } from '@prisma/client';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { PrismaService } from '../../prisma/prisma.service';
import { PublicStorage } from '../storage/public-storage';
import { UploadsService, VIDEO_KEY_MENTIONED_SQL } from './uploads.service';
import {
  VIDEO_ORPHAN_MIN_AGE_MS,
  VIDEO_SWEEP_BATCH,
  VideoOrphanSweepService,
} from './video-orphan-sweep.service';

// M176: media referenced only from description HTML. A description video,
// its poster and an embed poster must survive the orphan sweep for as long
// as ANY locale of a product or custom product mentions them, the video must
// keep counting against the store quota, and kept candidates must not
// starve real orphans. Fixtures are synthetic.

const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const VIDEO = `/uploads/content/${uuid(1)}.mp4`;
const VIDEO_POSTER = `/uploads/video-posters/${uuid(2)}.webp`;
const EMBED_POSTER = `/uploads/video-posters/${uuid(3)}.webp`;
const CUSTOM_VIDEO = `/uploads/content/${uuid(4)}.mp4`;
const ORPHAN_VIDEO = `/uploads/content/${uuid(5)}.mp4`;
const ORPHAN_POSTER = `/uploads/video-posters/${uuid(6)}.webp`;
const IMAGE = `/uploads/content/${uuid(7)}.webp`;

type Row = {
  key: string;
  content_type: string;
  folder: string;
  created_at: Date;
};

/** `%a\_b%` (LIKE pattern with escapes) back to the plain needle. */
const needleOf = (pattern: string) =>
  pattern.replace(/^%|%$/g, '').replace(/\\([%_\\])/g, '$1');

describe('description media: reference check, sweep and quota', () => {
  let root: string;
  let storage: PublicStorage;
  const now = new Date('2026-12-05T12:00:00Z');
  const old = (minutes = 0) =>
    new Date(now.getTime() - VIDEO_ORPHAN_MIN_AGE_MS - 60_000 * (minutes + 1));

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'desc-refs-'));
    storage = PublicStorage.local(root);
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  /**
   * In-memory database: `UploadedFile` rows plus description HTML per table.
   * The reference query is answered from the HTML of a table only when the
   * SQL really reads that table and column, so dropping a source from the
   * SQL fails these tests.
   */
  function setup(opts: {
    rows: Row[];
    productDescriptions?: string[];
    productShortDescriptions?: string[];
    customDescriptions?: string[];
  }) {
    const rows = [...opts.rows];
    const sqls: string[] = [];
    const query = jest.fn(
      (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join('?');
        sqls.push(sql);
        if (sql.includes('FROM "Backup" b')) return Promise.resolve([]);
        if (sql.includes('FOR UPDATE SKIP LOCKED')) {
          const key = values[0] as string;
          return Promise.resolve(
            rows.some((r) => r.key === key) ? [{ key }] : [],
          );
        }
        if (sql.includes('SELECT 1 AS found WHERE')) {
          const inside = values.find(
            (v) =>
              typeof v === 'string' && v.startsWith('%') && v.endsWith('%'),
          ) as string;
          const needle = needleOf(inside);
          const hit = (htmls: string[] | undefined, fragment: string) =>
            sql.includes(fragment) &&
            (htmls ?? []).some((h) => h.includes(needle));
          const found =
            hit(
              opts.productDescriptions,
              '"ProductTranslation" t WHERE t."description" LIKE',
            ) ||
            hit(opts.productShortDescriptions, 't."short_description" LIKE') ||
            hit(
              opts.customDescriptions,
              '"CustomProductTranslation" t WHERE t."description" LIKE',
            );
          return Promise.resolve(found ? [{ found: 1 }] : []);
        }
        if (sql.includes('FROM "UploadedFile" uf')) {
          const [type, folder, cutoff, cursor] = values as [
            string,
            string,
            Date,
            { values?: unknown[] },
          ];
          const after = (cursor?.values ?? []) as [Date?, string?];
          return Promise.resolve(
            rows
              .filter(
                (r) =>
                  (r.content_type === type || r.folder === folder) &&
                  r.created_at < cutoff,
              )
              .sort(
                (a, b) =>
                  a.created_at.getTime() - b.created_at.getTime() ||
                  (a.key < b.key ? -1 : 1),
              )
              .filter((r) =>
                after[0]
                  ? r.created_at.getTime() > after[0].getTime() ||
                    (r.created_at.getTime() === after[0].getTime() &&
                      r.key > (after[1] as string))
                  : true,
              )
              .slice(0, VIDEO_SWEEP_BATCH)
              .map((r) => ({ key: r.key, created_at: r.created_at })),
          );
        }
        return Promise.resolve([]);
      },
    );
    const tx = {
      $queryRaw: query,
      uploadedFile: {
        deleteMany: jest.fn((q: { where: { key: string } }) => {
          const i = rows.findIndex((r) => r.key === q.where.key);
          if (i >= 0) rows.splice(i, 1);
          return Promise.resolve({ count: i >= 0 ? 1 : 0 });
        }),
      },
    };
    const prisma = {
      $queryRaw: query,
      $transaction: jest.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
    } as unknown as PrismaService;
    const uploads = new UploadsService(storage, prisma);
    return { rows, prisma, uploads, sqls, query };
  }

  const mp4 = (key: string, created_at = old()): Row => ({
    key,
    content_type: 'video/mp4',
    folder: key.split('/')[2],
    created_at,
  });
  const poster = (key: string, created_at = old()): Row => ({
    key,
    content_type: 'image/webp',
    folder: 'video-posters',
    created_at,
  });

  async function store(keys: string[]) {
    for (const key of keys) {
      await storage.put(
        key.split('/')[2],
        path.basename(key),
        Buffer.from('x'),
      );
    }
  }

  it('isReferencedAnywhere finds a key inside description HTML of any locale', async () => {
    const { uploads, sqls } = setup({
      rows: [],
      // Two locales of one product: only the second one has the media.
      productDescriptions: [
        '<p>x</p>',
        `<p>x</p><video class="rte-video" src="${VIDEO}" controls preload="metadata" playsinline poster="${VIDEO_POSTER}" width="1280" height="720"></video>` +
          `<img class="rte-img" src="${IMAGE}" alt="x" width="10" height="10" loading="lazy" decoding="async" />`,
      ],
      customDescriptions: [
        `<iframe src="https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ" width="560" height="315" allowfullscreen data-poster="${EMBED_POSTER}"></iframe>`,
      ],
    });
    await expect(uploads.isReferencedAnywhere(VIDEO)).resolves.toBe(true);
    await expect(uploads.isReferencedAnywhere(VIDEO_POSTER)).resolves.toBe(
      true,
    );
    await expect(uploads.isReferencedAnywhere(IMAGE)).resolves.toBe(true);
    await expect(uploads.isReferencedAnywhere(EMBED_POSTER)).resolves.toBe(
      true,
    );
    await expect(uploads.isReferencedAnywhere(ORPHAN_VIDEO)).resolves.toBe(
      false,
    );
    const sql = sqls[0];
    expect(sql).toContain(
      '"ProductTranslation" t WHERE t."description" LIKE ? OR t."short_description" LIKE ?',
    );
    expect(sql).toContain(
      '"CustomProductTranslation" t WHERE t."description" LIKE ?',
    );
  });

  it('an absolute URL of the same file in the HTML still counts', async () => {
    const { uploads } = setup({
      rows: [],
      productDescriptions: [`<img src="https://api.host.test${IMAGE}" />`],
    });
    await expect(uploads.isReferencedAnywhere(IMAGE)).resolves.toBe(true);
  });

  it('the sweep keeps description media and removes the orphans next to them', async () => {
    const all = [
      VIDEO,
      VIDEO_POSTER,
      EMBED_POSTER,
      CUSTOM_VIDEO,
      ORPHAN_VIDEO,
      ORPHAN_POSTER,
    ];
    await store(all);
    const { rows, prisma, uploads } = setup({
      rows: [
        mp4(VIDEO, old(6)),
        poster(VIDEO_POSTER, old(5)),
        poster(EMBED_POSTER, old(4)),
        mp4(CUSTOM_VIDEO, old(3)),
        mp4(ORPHAN_VIDEO, old(2)),
        poster(ORPHAN_POSTER, old(1)),
      ],
      productDescriptions: [
        '<p>x</p>',
        `<video class="rte-video" src="${VIDEO}" controls poster="${VIDEO_POSTER}"></video>`,
        `<iframe src="https://player.vimeo.com/video/1?dnt=1" data-poster="${EMBED_POSTER}"></iframe>`,
      ],
      customDescriptions: [
        null as unknown as string,
        `<video class="rte-video" src="${CUSTOM_VIDEO}" controls></video>`,
      ].filter(Boolean),
    });
    const out = await new VideoOrphanSweepService(prisma, uploads).sweepOrphans(
      now,
    );
    expect(out).toMatchObject({ scanned: 6, kept: 4, deleted: 2, failed: 0 });
    for (const key of [VIDEO, VIDEO_POSTER, EMBED_POSTER, CUSTOM_VIDEO]) {
      expect(await storage.exists(key)).toBe(true);
    }
    expect(await storage.exists(ORPHAN_VIDEO)).toBe(false);
    expect(await storage.exists(ORPHAN_POSTER)).toBe(false);
    expect(rows.map((r) => r.key)).toEqual([
      VIDEO,
      VIDEO_POSTER,
      EMBED_POSTER,
      CUSTOM_VIDEO,
    ]);
  });

  it('once the description drops the video, the next pass removes file and poster', async () => {
    await store([VIDEO, VIDEO_POSTER]);
    const descriptions = [
      `<video src="${VIDEO}" poster="${VIDEO_POSTER}" controls></video>`,
    ];
    const { prisma, uploads } = setup({
      rows: [mp4(VIDEO, old(2)), poster(VIDEO_POSTER, old(1))],
      productDescriptions: descriptions,
    });
    const sweep = new VideoOrphanSweepService(prisma, uploads);
    expect(await sweep.sweepOrphans(now)).toMatchObject({
      kept: 2,
      deleted: 0,
    });
    descriptions[0] = '<p>x</p>';
    expect(await sweep.sweepOrphans(now)).toMatchObject({
      kept: 0,
      deleted: 2,
    });
    expect(await storage.exists(VIDEO)).toBe(false);
    expect(await storage.exists(VIDEO_POSTER)).toBe(false);
  });

  it('kept description media cannot starve an orphan behind a full batch', async () => {
    // One batch of embed posters that descriptions still use (oldest), then
    // a real orphan. The first pass sees only kept rows; the second one
    // continues after them and reaches the orphan; the third starts over.
    const kept = Array.from({ length: VIDEO_SWEEP_BATCH }, (_, i) =>
      poster(`/uploads/video-posters/${uuid(1000 + i)}.webp`, old(1000 - i)),
    );
    await store([ORPHAN_POSTER]);
    const { rows, prisma, uploads } = setup({
      rows: [...kept, poster(ORPHAN_POSTER, old(0))],
      productDescriptions: [
        kept.map((r) => `<iframe data-poster="${r.key}"></iframe>`).join(''),
      ],
    });
    const sweep = new VideoOrphanSweepService(prisma, uploads);
    expect(await sweep.sweepOrphans(now)).toMatchObject({
      scanned: VIDEO_SWEEP_BATCH,
      kept: VIDEO_SWEEP_BATCH,
      deleted: 0,
    });
    expect(await storage.exists(ORPHAN_POSTER)).toBe(true);
    expect(await sweep.sweepOrphans(now)).toMatchObject({
      scanned: 1,
      kept: 0,
      deleted: 1,
    });
    expect(await storage.exists(ORPHAN_POSTER)).toBe(false);
    expect(rows).toHaveLength(VIDEO_SWEEP_BATCH);
    // Short page: the cursor was reset, the next pass scans from the oldest.
    expect(await sweep.sweepOrphans(now)).toMatchObject({
      scanned: VIDEO_SWEEP_BATCH,
      kept: VIDEO_SWEEP_BATCH,
    });
  });

  /** `"Table".column` pairs a reference SQL reads through `matcher`. */
  const sourcesOf = (sql: string, matcher: RegExp) => {
    const out = new Set<string>();
    for (const m of sql.matchAll(
      /EXISTS \(SELECT 1 FROM "(\w+)" \w+ WHERE (.*)/g,
    )) {
      for (const c of m[2].matchAll(matcher)) out.add(`${m[1]}.${c[1]}`);
    }
    return [...out].sort();
  };

  it('the quota counts every video the sweep keeps: same tables and columns', async () => {
    const { uploads, sqls } = setup({ rows: [] });
    await uploads.isReferencedAnywhere(VIDEO);
    const sweepSql = sqls.find((q) => q.includes('SELECT 1 AS found WHERE'))!;
    const sweep = sourcesOf(sweepSql, /\w+\.("\w+"(?:::text)?) LIKE/g);
    const quota = sourcesOf(
      VIDEO_KEY_MENTIONED_SQL.sql,
      /strpos\(\w+\.("\w+"(?:::text)?), uf\."key"\) > 0/g,
    );
    expect(sweep.length).toBeGreaterThan(20);
    expect(quota).toEqual(sweep);
    // Free-text sources a creator can write into (not only descriptions).
    expect(quota).toEqual(
      expect.arrayContaining([
        'Store."description"',
        'ProductTranslation."description"',
        'ProductTranslation."short_description"',
        'CustomProductTranslation."description"',
        'PageSection."settings"::text',
        'PageSectionTranslation."content"::text',
        'PageVersion."snapshot"::text',
        // M184: blog cover and post body (uploaded video in a body).
        'BlogPost."cover_url"',
        'BlogPostTranslation."body"',
        // M186: author photo.
        'BlogAuthor."avatar_url"',
      ]),
    );
    expect(VIDEO_KEY_MENTIONED_SQL.values).toEqual([]);
  });

  it.each([
    [UserRole.CREATOR, 's1', 'uf."store_id" = ?'],
    [UserRole.PROVIDER, 'u1', 'uf."user_id" = ?'],
  ] as const)(
    'the %s quota query carries the shared reference predicate',
    async (role, scopeValue, scopeSql) => {
      const calls: Array<{ sql: string; values: unknown[] }> = [];
      const prisma = {
        creator: {
          findUnique: jest
            .fn()
            .mockResolvedValue({ id: 'c1', store: { id: 's1' } }),
        },
        $queryRaw: jest.fn(
          (strings: TemplateStringsArray, ...values: unknown[]) => {
            calls.push({ sql: strings.join('?'), values });
            return Promise.resolve([{ used: 1234n }]);
          },
        ),
      } as unknown as PrismaService;
      const uploads = new UploadsService(storage, prisma);
      const cfg = await uploads.videoConfig({ id: 'u1', role });
      expect(cfg.used_bytes).toBe(1234);
      const { sql, values } = calls[0];
      expect(sql).toContain(scopeSql);
      expect(sql).toMatch(/interval '24 hours'\s+OR \?\)/);
      expect(values).toEqual([
        'video/mp4',
        scopeValue,
        VIDEO_KEY_MENTIONED_SQL,
      ]);
    },
  );
});
