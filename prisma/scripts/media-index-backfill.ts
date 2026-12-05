/**
 * One-off backfill of the media library index (M179 phase A, plan §3.1):
 * adds the `UploadedFile` rows that are missing for ONE store, so its media
 * library ("All media") lists the files it already uses.
 *
 * What gets a row (rules: media-index-backfill.planner.ts):
 *   1. imported media of the store: one row per distinct
 *      `ImportMedia.public_url`, named after the source file;
 *   2. legacy files without a row that a column of the store's own records
 *      references: `ProductImage.url`, `CustomProductImage.url`,
 *      `CreatorCategory.thumbnail_url`, string values of
 *      `Product.variant_option_config`;
 *   3. existing rows of the store without a pixel size get `width` /
 *      `height`.
 * The same sources are read for EVERY store and provider, only to find the
 * owners of each file: a file two owners reference is not assigned and is
 * listed in the report. Existing rows are never re-owned or overwritten.
 *
 * `size`, `width` and `height` come from the stored object (one read per
 * file, sequential, 20 ms apart). A missing or unreadable object is reported
 * and skipped.
 *
 * Modes:
 *   --store <id>   target store id (required)
 *   --dry-run      (default) plan and report; no storage access, no writes
 *   --apply        read the objects and write the rows
 *   --limit <n>    at most n rows written in this run (a first small
 *                  batch). Objects that are missing or unreadable do not
 *                  count, so a later limited run gets past them.
 *
 * Safe to re-run: inserts are `ON CONFLICT (key) DO NOTHING`, and a second
 * run plans nothing for the keys the first one wrote. A JSON report (planned
 * / created keys, ambiguous keys, missing objects, per-file errors) is
 * written to `$BACKUP_DIR` (default `./backups`), next to the other script
 * reports. With `--apply` the report is written even when the run stops
 * early or fails: it always lists every key created so far. If the report
 * file itself cannot be written, the created keys are printed instead.
 *
 * Exit codes: 0 done, 1 error (also when files failed or the run stopped).
 *
 * Run with:  npx ts-node prisma/scripts/media-index-backfill.ts --store <id>
 *            npx ts-node prisma/scripts/media-index-backfill.ts --store <id> --apply --limit 50
 *            npx ts-node prisma/scripts/media-index-backfill.ts --store <id> --apply
 */
import 'dotenv/config';
import { promises as fs } from 'fs';
import * as path from 'path';
import { PrismaClient } from '@prisma/client';
import sharp from 'sharp';
import { apiUploadHosts } from '../../src/common/uploads/upload-url.transform';
import { PublicStorage } from '../../src/modules/storage/public-storage';
import { parseStorageConfig } from '../../src/modules/storage/storage.config';
import { buildObjectStorages } from '../../src/modules/storage/storage.module';
import { originalNameFromUrl } from '../../src/modules/uploads/uploads.service';
import {
  applyPlan,
  emptyApplyResult,
  type ObjectResult,
} from './media-index-backfill.apply';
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
  type OwnerKey,
} from './media-index-backfill.planner';

const PAGE = 2000;
const KEY_CHUNK = 1000;
const PAUSE_MS = 20;
/** Largest object read for its metadata (stored images are far smaller). */
const MAX_OBJECT_BYTES = 60 * 1024 * 1024;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ── Loader ──────────────────────────────────────────────────────────────────

interface Owners {
  ofProduct(p: {
    creator_id: string | null;
    provider_id: string | null;
  }): OwnerKey;
  ofCreator(creatorId: string): OwnerKey;
}

async function loadOwners(db: PrismaClient): Promise<Owners> {
  const [stores, providers] = await Promise.all([
    db.store.findMany({ select: { id: true, creator_id: true } }),
    db.provider.findMany({ select: { id: true, user_id: true } }),
  ]);
  const storeByCreator = new Map(stores.map((s) => [s.creator_id, s.id]));
  const userByProvider = new Map(providers.map((p) => [p.id, p.user_id]));
  const ofCreator = (creatorId: string): OwnerKey => {
    const storeId = storeByCreator.get(creatorId);
    return storeId ? storeOwner(storeId) : creatorOwner(creatorId);
  };
  return {
    ofCreator,
    ofProduct: (p) => {
      if (p.creator_id) return ofCreator(p.creator_id);
      if (p.provider_id) {
        const userId = userByProvider.get(p.provider_id);
        // A provider without a user row still is its own owner.
        return providerOwner(userId ?? `provider-row:${p.provider_id}`);
      }
      return PLATFORM_OWNER;
    },
  };
}

/** Values that cannot be an upload URL are dropped while loading. */
const mayBeUpload = (value: unknown): value is string =>
  typeof value === 'string' && value.includes('/uploads/');

/**
 * Every reference of the scanned sources, for all stores and providers
 * (the planner needs the other owners to detect a shared file).
 */
async function loadReferences(
  db: PrismaClient,
  owners: Owners,
): Promise<BackfillReference[]> {
  const refs: BackfillReference[] = [];

  // 1. Imported media (all stores).
  for (let cursor: string | undefined; ; ) {
    const rows = await db.importMedia.findMany({
      where: { public_url: { not: null } },
      orderBy: { id: 'asc' },
      take: PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: {
        id: true,
        store_id: true,
        public_url: true,
        source_url: true,
        created_at: true,
      },
    });
    for (const r of rows) {
      if (!mayBeUpload(r.public_url)) continue;
      refs.push({
        source: 'import-media',
        value: r.public_url,
        owner: storeOwner(r.store_id),
        created_at: r.created_at,
        original_name: originalNameFromUrl(r.source_url),
      });
    }
    if (rows.length < PAGE) break;
    cursor = rows[rows.length - 1].id;
  }

  // 2a. Product images (gallery and variant rows).
  for (let cursor: string | undefined; ; ) {
    const rows = await db.productImage.findMany({
      orderBy: { id: 'asc' },
      take: PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: {
        id: true,
        url: true,
        product: {
          select: { creator_id: true, provider_id: true, created_at: true },
        },
      },
    });
    for (const r of rows) {
      if (!mayBeUpload(r.url)) continue;
      refs.push({
        source: 'product-image',
        value: r.url,
        owner: owners.ofProduct(r.product),
        created_at: r.product.created_at,
      });
    }
    if (rows.length < PAGE) break;
    cursor = rows[rows.length - 1].id;
  }

  // 2b. Custom product mockups.
  for (let cursor: string | undefined; ; ) {
    const rows = await db.customProductImage.findMany({
      orderBy: { id: 'asc' },
      take: PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: {
        id: true,
        url: true,
        custom_product: { select: { creator_id: true, created_at: true } },
      },
    });
    for (const r of rows) {
      if (!mayBeUpload(r.url)) continue;
      refs.push({
        source: 'custom-product-image',
        value: r.url,
        owner: owners.ofCreator(r.custom_product.creator_id),
        created_at: r.custom_product.created_at,
      });
    }
    if (rows.length < PAGE) break;
    cursor = rows[rows.length - 1].id;
  }

  // 2c. Collection thumbnails.
  for (let cursor: string | undefined; ; ) {
    const rows = await db.creatorCategory.findMany({
      where: { thumbnail_url: { not: null } },
      orderBy: { id: 'asc' },
      take: PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: {
        id: true,
        creator_id: true,
        thumbnail_url: true,
        created_at: true,
      },
    });
    for (const r of rows) {
      if (!mayBeUpload(r.thumbnail_url)) continue;
      refs.push({
        source: 'category-thumbnail',
        value: r.thumbnail_url,
        owner: owners.ofCreator(r.creator_id),
        created_at: r.created_at,
      });
    }
    if (rows.length < PAGE) break;
    cursor = rows[rows.length - 1].id;
  }

  // 2d. Option value images: every string value of the option config.
  for (let cursor: string | undefined; ; ) {
    const rows = await db.product.findMany({
      orderBy: { id: 'asc' },
      take: 500,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: {
        id: true,
        creator_id: true,
        provider_id: true,
        created_at: true,
        variant_option_config: true,
      },
    });
    for (const r of rows) {
      if (r.variant_option_config === null) continue;
      const owner = owners.ofProduct(r);
      for (const leaf of stringLeaves(r.variant_option_config)) {
        if (!mayBeUpload(leaf)) continue;
        refs.push({
          source: 'variant-option-config',
          value: leaf,
          owner,
          created_at: r.created_at,
        });
      }
    }
    if (rows.length < 500) break;
    cursor = rows[rows.length - 1].id;
  }

  return refs;
}

/** Rows of the referenced keys, and the store's rows without a pixel size. */
async function loadExisting(
  db: PrismaClient,
  storeId: string,
  keys: string[],
): Promise<ExistingRow[]> {
  const select = {
    id: true,
    key: true,
    store_id: true,
    user_id: true,
    content_type: true,
    width: true,
    user: { select: { role: true } },
  } as const;
  const byKey = new Map<string, ExistingRow>();
  const add = (
    rows: {
      id: string;
      key: string;
      store_id: string | null;
      user_id: string | null;
      content_type: string;
      width: number | null;
      user: { role: ExistingRow['uploader_role'] } | null;
    }[],
  ) => {
    for (const r of rows) {
      byKey.set(r.key, {
        id: r.id,
        key: r.key,
        store_id: r.store_id,
        user_id: r.user_id,
        content_type: r.content_type,
        width: r.width,
        uploader_role: r.user?.role ?? null,
      });
    }
  };
  for (let i = 0; i < keys.length; i += KEY_CHUNK) {
    add(
      await db.uploadedFile.findMany({
        where: { key: { in: keys.slice(i, i + KEY_CHUNK) } },
        select,
      }),
    );
  }
  for (let cursor: string | undefined; ; ) {
    const rows = await db.uploadedFile.findMany({
      where: { store_id: storeId, width: null },
      orderBy: { id: 'asc' },
      take: PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select,
    });
    add(rows);
    if (rows.length < PAGE) break;
    cursor = rows[rows.length - 1].id;
  }
  return [...byKey.values()];
}

// ── Apply ───────────────────────────────────────────────────────────────────

/** Size and pixel size of a stored image, read from the object itself. */
async function inspectObject(
  storage: PublicStorage,
  key: string,
): Promise<ObjectResult> {
  const head = await storage.head(key);
  if (!head) return { ok: false, reason: 'missing' };
  const body = await storage.read(key, MAX_OBJECT_BYTES);
  if (!body) return { ok: false, reason: 'unreadable' };
  try {
    const meta = await sharp(body, { animated: true }).metadata();
    // An animated image reports the height of all frames stacked.
    const height = meta.pageHeight ?? meta.height;
    if (!meta.width || !height) return { ok: false, reason: 'unreadable' };
    return {
      ok: true,
      info: { size: body.length, width: meta.width, height },
    };
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
}

// ── Report ──────────────────────────────────────────────────────────────────

async function writeReport(
  storeId: string,
  report: Record<string, unknown>,
): Promise<string> {
  const dir =
    (process.env.BACKUP_DIR ?? '').trim() ||
    path.join(process.cwd(), 'backups');
  await fs.mkdir(dir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const safeStore = storeId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  const file = path.join(dir, `media-index-backfill-${safeStore}-${ts}.json`);
  await fs.writeFile(file, JSON.stringify(report, null, 2), { mode: 0o600 });
  return file;
}

// ── Main ────────────────────────────────────────────────────────────────────

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const opts = parseArgs(argv);
  const prisma = new PrismaClient();
  try {
    const store = await prisma.store.findUnique({
      where: { id: opts.store },
      select: { id: true },
    });
    if (!store) {
      console.error(`No store with id ${opts.store}`);
      return 1;
    }
    const hosts = apiUploadHosts();
    const owners = await loadOwners(prisma);
    const references = await loadReferences(prisma, owners);
    const candidateKeys = new Set<string>();
    for (const ref of references) {
      const decision = backfillKeyOf(ref.value, hosts);
      if (decision.ok) candidateKeys.add(decision.key);
    }
    const existing = await loadExisting(prisma, store.id, [...candidateKeys]);
    const plan = buildPlan({
      storeId: store.id,
      references,
      existing,
      knownHosts: hosts,
    });
    console.log(renderPlan(plan, store.id));

    const report: Record<string, unknown> = {
      script: 'media-index-backfill',
      store_id: store.id,
      mode: opts.mode,
      limit: opts.limit,
      started_at: new Date().toISOString(),
      known_hosts: hosts.length,
      plan: plan.report,
    };

    if (opts.mode === 'dry-run') {
      report.planned_keys = plan.inserts.map((i) => i.key);
      report.planned_size_updates = plan.sizeUpdates.map((u) => u.key);
      report.finished_at = new Date().toISOString();
      console.log(`\nDry run: nothing was read from storage or written.`);
      console.log(`report: ${await writeReport(store.id, report)}`);
      return 0;
    }

    // The result is filled while the plan is applied, and the report is
    // written in `finally`: whatever stops the run, the keys created so far
    // are on record (binding: the report lists every key the backfill made).
    const result = emptyApplyResult();
    let failure: Error | undefined;
    try {
      const cfg = parseStorageConfig();
      const storage = new PublicStorage(buildObjectStorages(cfg).media, cfg);
      await applyPlan(
        {
          inspect: (key) => inspectObject(storage, key),
          // `skipDuplicates` = INSERT ... ON CONFLICT DO NOTHING.
          insertRow: async (insert, info) => {
            const res = await prisma.uploadedFile.createMany({
              data: [
                {
                  key: insert.key,
                  user_id: null,
                  store_id: insert.store_id,
                  folder: insert.folder,
                  size: info.size,
                  content_type: insert.content_type,
                  width: info.width,
                  height: info.height,
                  original_name: insert.original_name,
                  ...(insert.created_at
                    ? { created_at: new Date(insert.created_at) }
                    : {}),
                },
              ],
              skipDuplicates: true,
            });
            return res.count > 0;
          },
          // Only a row that still has no size; nothing else is touched.
          setSize: async (key, info) => {
            const res = await prisma.uploadedFile.updateMany({
              where: { key, width: null },
              data: { width: info.width, height: info.height },
            });
            return res.count > 0;
          },
          afterEach: async (done, total) => {
            if (done % 100 === 0) process.stdout.write(`  ${done}/${total}\n`);
            await sleep(PAUSE_MS);
          },
        },
        plan,
        opts.limit,
        result,
      );
    } catch (err) {
      failure = err instanceof Error ? err : new Error(String(err));
    } finally {
      plan.report.missing_object = result.missing;
      report.created_keys = result.created;
      report.conflict_keys = result.conflicts;
      report.sized_keys = result.sized;
      report.missing_object = result.missing;
      report.unreadable_object = result.unreadable;
      report.errors = result.errors;
      report.not_processed = result.not_processed;
      report.aborted = result.aborted;
      if (failure) report.failed = failure.message;
      report.finished_at = new Date().toISOString();
      console.log(
        `\nApplied: ${result.created.length} rows created, ` +
          `${result.sized.length} rows sized, ` +
          `${result.conflicts.length} already present, ` +
          `${result.missing.length} missing objects, ` +
          `${result.unreadable.length} unreadable objects, ` +
          `${result.errors.length} failed` +
          (result.not_processed
            ? `, ${result.not_processed} not attempted (--limit or stopped)`
            : ''),
      );
      if (result.aborted) console.error(`Stopped: ${result.aborted}`);
      try {
        console.log(`report: ${await writeReport(store.id, report)}`);
      } catch (err) {
        // Last resort: the created keys must not be lost with the file.
        console.error(
          `Report file not written (${err instanceof Error ? err.message : String(err)}). Created keys:`,
        );
        console.error(JSON.stringify(result.created));
      }
    }
    if (failure) throw failure;
    return result.errors.length || result.aborted ? 1 : 0;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
