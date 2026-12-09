/*
 * What the supplier removed, on a real database (plans/namez-business/
 * PHASE2-DESIGN.md, test T-D6): a missing variant goes inactive, a model
 * missing twice is archived and leaves the listing index, a model that
 * comes back is restored, and a run that would switch off more than a
 * tenth of the import is stopped before it writes.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (see listing-index/testing/loadtest-db.mockspec.ts). No supplier
 * call is made. It writes only rows of its own ids (`nb-p2d-rem-*`) and
 * removes them again.
 *
 * The ledger is changed by hand between the runs, the way a later read
 * would leave it. `missing_count` is set directly on purpose: the sweep of
 * runs/ledger-writer.ts counts a row only while it is ACTIVE, so on its own
 * it never reaches the second miss (reported to the coordinator; that file
 * belongs to no part of this phase).
 *
 * The tests of each block share one store and build on each other: they
 * are meant to run in file order.
 */
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import {
  GUARD_MIN_IMPORTED,
  modelRef,
  variantRef,
} from '../apply/apply.constants';
import type { ApplyReportBlock, LedgerSeedFile } from '../apply/apply.types';
import { loadPilotLedger } from '../testing/pilot-seed.mockspec';
import { openApplyDb, type ApplyDb } from './apply-db.mockspec';
import type { ExecuteResult } from './dry-run.executor';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(900_000);

const blockOf = (result: ExecuteResult): ApplyReportBlock =>
  (result.report as { apply: ApplyReportBlock }).apply;

/** The ledger rows of a model as a read that did / did not list it leaves them. */
async function setModel(
  db: ApplyDb,
  code: string,
  to: { present: true } | { present: false; missing_count: number },
): Promise<void> {
  const seenBy = to.present ? db.readRunId : db.previousRunId;
  const state = to.present ? 'ACTIVE' : 'MISSING';
  await db.prisma.supplierModel.updateMany({
    where: { connection_id: db.connectionId, supplier_code: code },
    data: {
      state,
      missing_count: to.present ? 0 : to.missing_count,
      last_seen_run_id: seenBy,
    },
  });
  await db.prisma.supplierVariant.updateMany({
    where: { connection_id: db.connectionId, model_code: code },
    data: { state, last_seen_run_id: seenBy },
  });
}

describeDb('removed supplier rows on the database (T-D6)', () => {
  describe('variant, model, return', () => {
    const VARIANT_MODEL = 'CA6424';
    const MISSING_SKU = 'CA64240101';
    const MODEL = 'PO6614';
    let db: ApplyDb;

    const product = (code: string) =>
      db.prisma.product.findFirstOrThrow({
        where: {
          creator_id: db.creatorId,
          external_ref: modelRef('roly', code),
        },
        select: {
          id: true,
          status: true,
          variants: {
            select: { external_ref: true, is_active: true },
          },
        },
      });
    const indexed = (productId: string) =>
      db.prisma.supplierListingItem.count({
        where: { product_id: productId },
      });

    beforeAll(async () => {
      db = await openApplyDb('nb-p2d-rem-a');
    });

    afterAll(async () => {
      if (!db) return;
      await db.cleanup();
      await db.close();
    });

    it('the first run imports the models as drafts with active variants', async () => {
      const result = await db.apply();
      expect(result.error).toBeNull();
      expect(result.status).toBe('SUCCEEDED');
      const one = await product(VARIANT_MODEL);
      expect(one.status).toBe('DRAFT');
      expect(one.variants.length).toBe(10);
      expect(one.variants.every((v) => v.is_active)).toBe(true);
    });

    it('a variant the supplier no longer lists goes inactive, and only that one', async () => {
      await db.prisma.supplierVariant.updateMany({
        where: { connection_id: db.connectionId, supplier_sku: MISSING_SKU },
        data: { state: 'MISSING', last_seen_run_id: db.previousRunId },
      });
      const result = await db.apply();
      expect(result.status).toBe('SUCCEEDED');
      expect(blockOf(result).variants.deactivate).toBe(1);
      expect(blockOf(result).models.ARCHIVE).toBe(0);

      const one = await product(VARIANT_MODEL);
      expect(one.status).toBe('DRAFT');
      const off = one.variants.filter((v) => !v.is_active);
      expect(off.map((v) => v.external_ref)).toEqual([
        variantRef('roly', MISSING_SKU),
      ]);
      const ledger = await db.prisma.supplierVariant.findFirstOrThrow({
        where: { connection_id: db.connectionId, supplier_sku: MISSING_SKU },
        select: { sync_deactivated: true },
      });
      expect(ledger.sync_deactivated).toBe(true);
    });

    it('a model missing once keeps its product; missing twice it is archived and leaves the index', async () => {
      // The owner published the product; the next run builds the index.
      const before = await product(MODEL);
      await db.prisma.product.update({
        where: { id: before.id },
        data: { status: 'PUBLISHED' },
      });
      expect((await db.apply()).status).toBe('SUCCEEDED');
      expect(await indexed(before.id)).toBe(1);

      await setModel(db, MODEL, { present: false, missing_count: 1 });
      const once = await db.apply();
      expect(once.status).toBe('SUCCEEDED');
      expect(blockOf(once).models.ARCHIVE).toBe(0);
      const afterOnce = await product(MODEL);
      expect(afterOnce.status).toBe('PUBLISHED');
      expect(afterOnce.variants.every((v) => !v.is_active)).toBe(true);

      db.revalidation.calls = [];
      await setModel(db, MODEL, { present: false, missing_count: 2 });
      const twice = await db.apply();
      expect(twice.error).toBeNull();
      expect(twice.status).toBe('SUCCEEDED');
      expect(blockOf(twice).models.ARCHIVE).toBe(1);
      expect((await product(MODEL)).status).toBe('ARCHIVED');
      expect(await indexed(before.id)).toBe(0);
      // A listed product left the storefront: one flush.
      expect(db.revalidation.calls).toEqual([db.storeId]);
    });

    it('an archived model is not archived a second time', async () => {
      const again = await db.apply();
      expect(again.status).toBe('SUCCEEDED');
      expect(blockOf(again).models.ARCHIVE).toBe(0);
      expect((await product(MODEL)).status).toBe('ARCHIVED');
    });

    it('a model that comes back is restored to the status it had', async () => {
      await setModel(db, MODEL, { present: true });
      const result = await db.apply();
      expect(result.error).toBeNull();
      expect(result.status).toBe('SUCCEEDED');
      expect(blockOf(result).models.RESTORE).toBe(1);
      const back = await product(MODEL);
      expect(back.status).toBe('PUBLISHED');
      expect(back.variants.every((v) => v.is_active)).toBe(true);
      expect(await indexed(back.id)).toBe(1);
    });
  });

  describe('guard on the share of removals', () => {
    const COUNT = GUARD_MIN_IMPORTED + 20;
    const TEMPLATE = 'BO7501';
    const codeOf = (i: number) => `GX${String(i).padStart(4, '0')}`;
    let db: ApplyDb;

    /** COUNT models with two variants each, cloned from one pilot model. */
    const generated = (): LedgerSeedFile => {
      const pilot = loadPilotLedger();
      const model = pilot.models.find((m) => m.supplier_code === TEMPLATE)!;
      const variants = pilot.variants.filter((v) => v.model_code === TEMPLATE);
      const file: LedgerSeedFile = {
        langs: pilot.langs,
        categories: pilot.categories,
        models: [],
        variants: [],
      };
      for (let i = 0; i < COUNT; i++) {
        const code = codeOf(i);
        const copy = structuredClone(model);
        copy.supplier_code = code;
        copy.model_id = `9${String(i).padStart(4, '0')}`;
        copy.source_hash = `nb-p2d-rem-model-${i}`;
        // Without images: the addresses of the template name its own model.
        copy.raw.images = [];
        copy.raw.images_by_kind = {};
        for (const text of Object.values(copy.raw.text ?? {})) {
          if (text) text.title_src = `GUARD MODEL ${i}`;
        }
        file.models.push(copy);
        for (const v of variants) {
          const variant = structuredClone(v);
          variant.model_code = code;
          variant.supplier_sku = `${code}${v.color_code ?? ''}${v.size_code ?? ''}`;
          variant.source_hash = `nb-p2d-rem-variant-${variant.supplier_sku}`;
          file.variants.push(variant);
        }
      }
      return file;
    };

    const archivedCount = () =>
      db.prisma.product.count({
        where: { creator_id: db.creatorId, status: 'ARCHIVED' },
      });
    const activeVariants = () =>
      db.prisma.productVariant.count({
        where: { is_active: true, product: { creator_id: db.creatorId } },
      });

    beforeAll(async () => {
      db = await openApplyDb('nb-p2d-rem-g', { ledger: generated() });
    });

    afterAll(async () => {
      if (!db) return;
      await db.cleanup();
      await db.close();
    });

    it('imports enough models for the guard to judge', async () => {
      const result = await db.apply();
      expect(result.error).toBeNull();
      expect(result.status).toBe('SUCCEEDED');
      expect(blockOf(result).models.CREATE).toBe(COUNT);
    });

    it('more than a tenth to archive: the run fails before it writes', async () => {
      const over = COUNT / 10 + 1;
      for (let i = 0; i < over; i++) {
        await setModel(db, codeOf(i), { present: false, missing_count: 2 });
      }
      const variantsBefore = await activeVariants();
      const result = await db.apply();
      expect(result.status).toBe('FAILED');
      expect(result.error).toMatch(/^GUARD_DEACTIVATION_SHARE: /);
      expect(await archivedCount()).toBe(0);
      expect(await activeVariants()).toBe(variantsBefore);
      const issue = await db.prisma.supplierSyncIssue.count({
        where: { store_id: db.storeId, code: 'GUARD_DEACTIVATION_SHARE' },
      });
      expect(issue).toBe(1);
    });

    it('exactly a tenth passes and is archived', async () => {
      const tenth = COUNT / 10;
      await setModel(db, codeOf(tenth), { present: true });
      const result = await db.apply();
      expect(result.error).toBeNull();
      expect(result.status).toBe('SUCCEEDED');
      expect(blockOf(result).models.ARCHIVE).toBe(tenth);
      expect(await archivedCount()).toBe(tenth);
    });
  });
});
