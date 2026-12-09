/*
 * The 30-model pilot applied from the ledger on a real database (plans/
 * namez-business/PHASE2-DESIGN.md, tests T-D1 to T-D3):
 *
 *   T-D1  the first import: counts of products, variants, collections and
 *         links, every product a draft, every row under its reference, no
 *         `sku`, no cost, no price, no stock, no image;
 *   T-D2  the same run again: every model unchanged, no write statement on
 *         a shop table, no shop row touched (row versions and `updated_at`);
 *   T-D3  repair and owner edits: variants removed by a dashboard save come
 *         back under the same reference, a title the owner edited survives
 *         a run with `refresh_text` and the lock is recorded, a variant the
 *         owner switched off stays off.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (see listing-index/testing/loadtest-db.mockspec.ts), with the
 * migrations applied. No supplier call is made: the ledger rows are the
 * invented pilot rows (testing/pilot-30). It writes only rows of its own
 * ids (`nb-p2g-pilot`) and removes them again.
 *
 * The expected numbers are fixed without a database by
 * apply.pilot.plan.spec.ts. The tests share one store and build on each
 * other: they are meant to run in file order.
 */
import { modelRef, refPrefix, variantRef } from '../apply/apply.constants';
import type { ApplyReportBlock } from '../apply/apply.types';
import { shopWrites } from '../apply/writer-db.mockspec';
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import { PILOT_EXPECTED } from '../testing/pilot-roly.mockspec';
import { loadPilotLedger } from '../testing/pilot-seed.mockspec';
import { openApplyDb, type ApplyDb } from './apply-db.mockspec';
import {
  creatorShopRows,
  forbiddenColumnCounts,
  jsonKeys,
  MONEY_KEYS,
  versionsOf,
} from './apply-proof.mockspec';
import type { ExecuteResult } from './dry-run.executor';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(900_000);

const blockOf = (result: ExecuteResult): ApplyReportBlock =>
  (result.report as { apply: ApplyReportBlock }).apply;

/** Models the repair test works on. */
const REPAIRED = 'CA6424';
const TITLE_EDITED = 'PO6614';
const SWITCHED_OFF = 'BO7501';
const OWNER_TITLE = 'A title the owner wrote';

describeDb('the pilot applied from the ledger (T-D1 to T-D3)', () => {
  const file = loadPilotLedger();
  const skipped: readonly string[] = PILOT_EXPECTED.skipped;
  const wantProducts = file.models
    .map((m) => m.supplier_code)
    .filter((code) => !skipped.includes(code))
    .map((code) => modelRef('roly', code))
    .sort();
  const wantVariants = file.variants
    .filter((v) => !skipped.includes(v.model_code))
    .map((v) => variantRef('roly', v.supplier_sku))
    .sort();
  let db: ApplyDb;

  const productOf = (code: string) =>
    db.prisma.product.findFirstOrThrow({
      where: { creator_id: db.creatorId, external_ref: modelRef('roly', code) },
      select: {
        id: true,
        status: true,
        variants: {
          orderBy: { external_ref: 'asc' },
          select: { id: true, external_ref: true, is_active: true },
        },
        translations: { select: { locale: true, title: true, slug: true } },
      },
    });

  const ledgerModel = (code: string) =>
    db.prisma.supplierModel.findFirstOrThrow({
      where: { connection_id: db.connectionId, supplier_code: code },
      select: {
        product_id: true,
        locks: true,
        last_apply_action: true,
        last_apply_run_id: true,
      },
    });

  beforeAll(async () => {
    db = await openApplyDb('nb-p2g-pilot');
  });

  afterAll(async () => {
    if (!db) return;
    await db.cleanup();
    await db.close();
  });

  describe('T-D1: the first import', () => {
    let result: ExecuteResult;

    it('succeeds and reports what the plan spec fixed', async () => {
      result = await db.apply();
      expect(result.error).toBeNull();
      expect(result.status).toBe('SUCCEEDED');
      const block = blockOf(result);
      expect(block.models.CREATE).toBe(PILOT_EXPECTED.products);
      expect(block.models.SKIP).toBe(skipped.length);
      expect(block.models.ERROR).toBe(0);
      expect(block.variants.create).toBe(PILOT_EXPECTED.variants);
      expect(block.collections.created).toBe(PILOT_EXPECTED.collections);
      expect(block.links.added).toBe(PILOT_EXPECTED.links);
      expect(block.published).toBe(0);
      expect(block.lock_timeouts).toBe(0);
      // Every product is a draft, but the collections of a first import are
      // public (design section 10): exactly one cache flush, for them.
      expect(block.index).toEqual({
        rebuild_calls: 0,
        rank_refreshes: 0,
        store_rebuilds: 0,
      });
      expect(block.revalidations).toBe(1);
      expect(db.revalidation.calls).toEqual([db.storeId]);
    });

    it('wrote one draft product per model, under its reference', async () => {
      const products = await db.products();
      expect(products.map((p) => p.external_ref)).toEqual(wantProducts);
      expect(new Set(products.map((p) => p.status))).toEqual(
        new Set(['DRAFT']),
      );
      // Nothing of the creator without a reference: the import made no other row.
      expect(
        await db.prisma.product.count({ where: { creator_id: db.creatorId } }),
      ).toBe(PILOT_EXPECTED.products);
    });

    it('wrote every variant once, under its reference', async () => {
      const refs = (await db.products())
        .flatMap((p) => p.variants.map((v) => v.external_ref))
        .sort();
      expect(refs).toHaveLength(PILOT_EXPECTED.variants);
      expect(refs).toEqual(wantVariants);
    });

    it('wrote one text row per product, in the primary locale only', async () => {
      const texts = await db.prisma.productTranslation.findMany({
        where: { product: { creator_id: db.creatorId } },
        select: { locale: true, title: true, slug: true, product_id: true },
      });
      expect(texts).toHaveLength(PILOT_EXPECTED.products);
      expect(new Set(texts.map((t) => t.locale))).toEqual(new Set(['sv']));
      expect(new Set(texts.map((t) => t.slug)).size).toBe(texts.length);
      for (const t of texts) {
        expect(t.title.length).toBeGreaterThan(0);
        expect(t.slug).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      }
    });

    it('wrote the collections and links, all under the connector prefix', async () => {
      const collections = await db.prisma.creatorCategory.findMany({
        where: { creator_id: db.creatorId },
        select: { id: true, external_ref: true, parent_id: true },
      });
      expect(collections).toHaveLength(PILOT_EXPECTED.collections);
      const prefix = refPrefix('roly');
      for (const c of collections) {
        expect(c.external_ref?.startsWith(prefix)).toBe(true);
      }
      // At most three levels (root, child, grandchild).
      const parentOf = new Map(collections.map((c) => [c.id, c.parent_id]));
      for (const c of collections) {
        let depth = 0;
        for (let p = c.parent_id; p; p = parentOf.get(p) ?? null) depth += 1;
        expect(depth).toBeLessThanOrEqual(2);
      }
      const links = await db.prisma.productCreatorCategory.findMany({
        where: { product: { creator_id: db.creatorId } },
        select: { creator_category_id: true },
      });
      expect(links).toHaveLength(PILOT_EXPECTED.links);
      const own = new Set(collections.map((c) => c.id));
      expect(links.every((l) => own.has(l.creator_category_id))).toBe(true);
    });

    it('left sku, cost, price, stock, gtin and weight empty, and wrote no image', async () => {
      const counts = await forbiddenColumnCounts(db.prisma, db.creatorId);
      expect(counts).toEqual(
        Object.fromEntries(Object.keys(counts).map((k) => [k, 0])),
      );
      expect(
        await db.prisma.productImage.count({
          where: { product: { creator_id: db.creatorId } },
        }),
      ).toBe(0);
    });

    it('linked the ledger to what it wrote, in the same run', async () => {
      const models = await db.prisma.supplierModel.findMany({
        where: { connection_id: db.connectionId },
        select: {
          supplier_code: true,
          product_id: true,
          last_apply_action: true,
          applied_hash: true,
        },
      });
      const products = await db.products();
      const idOf = new Map(products.map((p) => [p.external_ref, p.id]));
      for (const m of models) {
        const isSkipped = skipped.includes(m.supplier_code);
        expect([m.supplier_code, m.last_apply_action]).toEqual([
          m.supplier_code,
          isSkipped ? 'SKIP' : 'CREATE',
        ]);
        expect([m.supplier_code, m.product_id]).toEqual([
          m.supplier_code,
          isSkipped ? null : idOf.get(modelRef('roly', m.supplier_code)),
        ]);
      }
      const variantIds = new Set(
        products.flatMap((p) => p.variants.map((v) => v.id)),
      );
      const linked = await db.prisma.supplierVariant.findMany({
        where: { connection_id: db.connectionId, variant_id: { not: null } },
        select: { variant_id: true },
      });
      expect(linked).toHaveLength(PILOT_EXPECTED.variants);
      expect(linked.every((v) => variantIds.has(v.variant_id!))).toBe(true);
    });

    it('keeps money out of the report, the run row and the issues (R14)', async () => {
      const run = await db.prisma.supplierSyncRun.findFirstOrThrow({
        where: { connection_id: db.connectionId, mode: 'APPLY' },
        orderBy: { created_at: 'desc' },
        select: { id: true, report: true, stats: true, progress: true },
      });
      const issues = await db.prisma.supplierSyncIssue.findMany({
        where: { run_id: run.id },
      });
      const keys = jsonKeys([
        result.report,
        run.report,
        (run.stats as { apply?: unknown } | null)?.apply ?? null,
        run.progress,
        issues,
      ]);
      for (const key of MONEY_KEYS) {
        expect([key, keys.has(key)]).toEqual([key, false]);
      }
      // An apply report never carries the dry run's supplier amounts.
      expect(Object.keys(result.report ?? {})).not.toContain('prices');
    });
  });

  describe('T-D2: the same run again', () => {
    it('plans every model as unchanged and writes no shop row', async () => {
      const before = versionsOf(await creatorShopRows(db.prisma, db.creatorId));
      const stamps = await db.prisma.product.findMany({
        where: { creator_id: db.creatorId },
        orderBy: { id: 'asc' },
        select: { id: true, updated_at: true },
      });
      db.log.take();
      // The flush of the first import (its collections) is not this run's.
      db.revalidation.calls = [];
      const result = await db.apply();
      const log = db.log.take();
      expect(result.error).toBeNull();
      expect(result.status).toBe('SUCCEEDED');

      const block = blockOf(result);
      expect(block.revalidations).toBe(0);
      expect(block.models.UNCHANGED).toBe(PILOT_EXPECTED.products);
      expect(block.models.SKIP).toBe(skipped.length);
      expect(block.models.CREATE).toBe(0);
      expect(block.models.UPDATE).toBe(0);
      expect(block.variants).toEqual({
        create: 0,
        activate: 0,
        deactivate: 0,
        relink: 0,
      });
      expect(block.collections).toEqual({ created: 0, updated: 0, adopted: 0 });
      expect(block.links).toEqual({ added: 0, removed: 0 });

      // The statement log of the whole run: no insert, update or delete on
      // any shop table.
      expect(shopWrites(log)).toEqual([]);
      expect(log.length).toBeGreaterThan(0);

      // And no shop row moved: same rows, same row versions, same stamps.
      expect(
        versionsOf(await creatorShopRows(db.prisma, db.creatorId)),
      ).toEqual(before);
      expect(
        await db.prisma.product.findMany({
          where: { creator_id: db.creatorId },
          orderBy: { id: 'asc' },
          select: { id: true, updated_at: true },
        }),
      ).toEqual(stamps);
      expect(db.revalidation.calls).toEqual([]);
    });
  });

  describe('T-D3: repair and owner edits', () => {
    let removedRefs: (string | null)[];
    let removedIds: string[];
    let offVariant: string;
    let untouched: Record<string, string>;

    it('the owner saves in the dashboard: variants go, a title changes, a variant is switched off', async () => {
      // 1. A dashboard save that keeps seven of the ten variants: the
      //    others are deleted the way ProductsService.syncVariantsAndImages
      //    deletes them (deleteMany by product, `id notIn` the kept ones).
      const repaired = await productOf(REPAIRED);
      expect(repaired.variants).toHaveLength(10);
      const gone = repaired.variants.slice(0, 3);
      removedRefs = gone.map((v) => v.external_ref);
      removedIds = gone.map((v) => v.id);
      await db.prisma.productVariant.deleteMany({
        where: {
          product_id: repaired.id,
          id: { notIn: repaired.variants.slice(3).map((v) => v.id) },
        },
      });

      // 2. The owner rewrites a title.
      const edited = await productOf(TITLE_EDITED);
      await db.prisma.productTranslation.updateMany({
        where: { product_id: edited.id, locale: 'sv' },
        data: { title: OWNER_TITLE },
      });

      // 3. The owner switches one variant off.
      const off = await productOf(SWITCHED_OFF);
      offVariant = off.variants[0].id;
      await db.prisma.productVariant.update({
        where: { id: offVariant },
        data: { is_active: false },
      });

      // Every other product must come through the next run untouched.
      const touched = new Set([repaired.id, edited.id, off.id]);
      const rows = await creatorShopRows(db.prisma, db.creatorId);
      untouched = Object.fromEntries(
        rows.Product.filter((p) => !touched.has(p.id)).map((p) => [
          p.id,
          p.xmin,
        ]),
      );
      expect(Object.keys(untouched)).toHaveLength(
        PILOT_EXPECTED.products - touched.size,
      );
    });

    it('a run with refresh_text repairs the variants and keeps both owner edits', async () => {
      const result = await db.apply({ refresh_text: true });
      expect(result.error).toBeNull();
      expect(result.status).toBe('SUCCEEDED');
      const block = blockOf(result);
      expect(block.models.ERROR).toBe(0);
      expect(block.models.CREATE).toBe(0);
      expect(block.variants.create).toBe(removedRefs.length);
      expect(block.locks.title).toBe(1);

      // The removed variants are back under the same references, as new rows.
      const repaired = await productOf(REPAIRED);
      expect(repaired.variants).toHaveLength(10);
      const back = repaired.variants.filter((v) =>
        removedRefs.includes(v.external_ref),
      );
      expect(back).toHaveLength(removedRefs.length);
      expect(back.some((v) => removedIds.includes(v.id))).toBe(false);
      // The ledger points at the new rows.
      const relinked = await db.prisma.supplierVariant.findMany({
        where: {
          connection_id: db.connectionId,
          model_code: REPAIRED,
        },
        select: { variant_id: true },
      });
      expect(relinked.map((v) => v.variant_id).sort()).toEqual(
        repaired.variants.map((v) => v.id).sort(),
      );

      // The owner's title is still there, and the lock is on record.
      const edited = await productOf(TITLE_EDITED);
      expect(edited.translations).toHaveLength(1);
      expect(edited.translations[0].title).toBe(OWNER_TITLE);
      const lock = (await ledgerModel(TITLE_EDITED)).locks as Record<
        string,
        { at?: string; run_id?: string }
      > | null;
      expect(Object.keys(lock ?? {})).toEqual(['title']);
      expect(typeof lock?.title.at).toBe('string');

      // The variant the owner switched off is still off; the import did
      // not mark it as its own.
      const off = await db.prisma.productVariant.findUniqueOrThrow({
        where: { id: offVariant },
        select: { is_active: true },
      });
      expect(off.is_active).toBe(false);
      const offLedger = await db.prisma.supplierVariant.findFirstOrThrow({
        where: { connection_id: db.connectionId, variant_id: offVariant },
        select: { sync_deactivated: true },
      });
      expect(offLedger.sync_deactivated ?? false).toBe(false);

      // Slugs never move, and no product the owner did not touch was written.
      const rows = await creatorShopRows(db.prisma, db.creatorId);
      for (const p of rows.Product) {
        if (p.id in untouched) {
          expect([p.id, p.xmin]).toEqual([p.id, untouched[p.id]]);
        }
      }
    });

    it('the next plain run finds nothing left to do', async () => {
      const before = versionsOf(await creatorShopRows(db.prisma, db.creatorId));
      db.log.take();
      const result = await db.apply();
      const log = db.log.take();
      expect(result.status).toBe('SUCCEEDED');
      expect(shopWrites(log)).toEqual([]);
      expect(blockOf(result).variants.create).toBe(0);
      expect(
        versionsOf(await creatorShopRows(db.prisma, db.creatorId)),
      ).toEqual(before);
      // The owner's edits are still in place.
      expect((await productOf(TITLE_EDITED)).translations[0].title).toBe(
        OWNER_TITLE,
      );
      expect(
        (
          await db.prisma.productVariant.findUniqueOrThrow({
            where: { id: offVariant },
            select: { is_active: true },
          })
        ).is_active,
      ).toBe(false);
    });
  });
});
