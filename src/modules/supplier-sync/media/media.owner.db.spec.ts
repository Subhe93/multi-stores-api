/* eslint-disable @typescript-eslint/no-unsafe-member-access -- row JSON is untyped in tests */
/*
 * The media shop writer on a real database (plans/namez-business/
 * PHASE5-DESIGN.md, tests T-D5 and T-D12): owner rows and owner order
 * survive, an owner colour picture is never overwritten, the featured flag
 * is set only when none is left, the claim and the creator scope hold, a
 * held row lock ends as WRITE_LOCK_TIMEOUT, and a write names only the
 * tables it may write.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (listing-index/testing/loadtest-db.mockspec.ts). The product is
 * created by the phase 2 writer from a hand-written plan; the media plans are
 * written by hand too (the planner has its own unit specs). No file is
 * written and no address is fetched.
 */
import type { PrismaService } from '../../../prisma/prisma.service';
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import { ApplyRunLostError, type ModelWriteResult } from '../apply/apply.types';
import { ApplyTx } from '../apply/tx';
import {
  COLOR,
  openWriterDb,
  realStatements,
  writtenTable,
  type WriterDb,
} from '../apply/writer-db.mockspec';
import { emptyApplied, type MediaWritePlan } from './media-planner';
import { MediaWriter } from './media-writer';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(300_000);

const passed = (r: ModelWriteResult) => {
  if (!r.ok) throw new Error(`expected success, got ${r.error_name}`);
  return r;
};

const G = (n: number) => `https://media.example.invalid/roly/g${n}.jpg`;
const C = (n: number) => `https://media.example.invalid/roly/c${n}.jpg`;
const OWNER_URL = '/uploads/products/owner-own-picture.webp';
const OWNER_COLOUR = '/uploads/products/owner-colour.webp';

describeDb('media shop writer on the database (T-D5, T-D12)', () => {
  let db: WriterDb;
  let writer: MediaWriter;
  let productId: string;
  let otherProductId: string;
  let scope: {
    run_id: string;
    owner: string;
    store_id: string;
    creator_id: string;
    connection_id: string;
  };

  const plan = (over: Partial<MediaWritePlan> & { code?: string; pid?: string }): MediaWritePlan => ({
    model_code: over.code ?? 'M1',
    product_id: over.pid ?? productId,
    gallery: over.gallery ?? { add: [], replace: [], remove: [], feature_first: false },
    colors: over.colors ?? { set: {}, remove: [] },
    next_applied: over.next_applied ?? emptyApplied('link'),
    next_hash: over.next_hash ?? 'f'.repeat(64),
    color_option: over.color_option ?? COLOR,
    colors_before: over.colors_before ?? {},
  });

  const images = () =>
    db.prisma.productImage.findMany({
      where: { product_id: productId, variant_id: null },
      orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
      select: { url: true, sort_order: true, is_featured: true },
    });

  const imageMap = async (pid = productId) => {
    const row = await db.prisma.product.findUniqueOrThrow({
      where: { id: pid },
      select: { variant_option_config: true },
    });
    const config = row.variant_option_config as any[];
    return (config.find((o) => o.name === COLOR)?.imageMap ?? {}) as Record<string, string>;
  };

  beforeAll(async () => {
    db = await openWriterDb('nb-p5o');
    writer = new MediaWriter(new ApplyTx(db.prisma as unknown as PrismaService));
    scope = {
      run_id: db.scope.run_id,
      owner: db.scope.owner,
      store_id: db.scope.store_id,
      creator_id: db.scope.creator_id,
      connection_id: db.scope.connection_id,
    };
    // 16 items: colours "Colour 1" and "Colour 2", eight sizes each.
    for (const code of ['M1', 'M2']) {
      const created = passed(
        await db.writer.execute(db.scope, await db.seedModel(code, 16), null),
      );
      if (code === 'M1') productId = created.product_id!;
      else otherProductId = created.product_id!;
    }
  });

  afterAll(async () => {
    if (!db) return;
    await db.cleanup();
    await db.close();
  });

  beforeEach(() => {
    // Recorded statements of an earlier test never leak into this one.
    db.log.take();
  });

  it('first write: appends the gallery, features the first row, sets colours, writes the ledger', async () => {
    const res = await writer.writeModel(
      scope,
      plan({
        gallery: { add: [G(1), G(2), G(3)], replace: [], remove: [], feature_first: true },
        colors: { set: { 'Colour 1': C(1), 'Colour 2': C(2) }, remove: [] },
        colors_before: { 'Colour 1': null, 'Colour 2': null },
        next_hash: '1'.repeat(64),
      }),
    );
    expect(res).toEqual({ action: 'WRITE', published: false });
    expect(await images()).toEqual([
      { url: G(1), sort_order: 0, is_featured: true },
      { url: G(2), sort_order: 1, is_featured: false },
      { url: G(3), sort_order: 2, is_featured: false },
    ]);
    expect(await imageMap()).toEqual({ 'Colour 1': C(1), 'Colour 2': C(2) });
    const model = await db.prisma.supplierModel.findFirstOrThrow({
      where: { connection_id: scope.connection_id, supplier_code: 'M1' },
      select: { media_hash: true, last_media_run_id: true, last_media_action: true, media_applied: true },
    });
    expect(model.media_hash).toBe('1'.repeat(64));
    expect(model.last_media_run_id).toBe(scope.run_id);
    expect(model.last_media_action).toBe('WRITE');
    expect((model.media_applied as any).v).toBe(1);
  });

  it('keeps owner rows, owner order and the owner featured flag; touches only sync rows', async () => {
    // The owner adds a picture of their own, moves G3 to the front, makes it
    // featured and deletes G2 by hand.
    await db.prisma.productImage.updateMany({
      where: { product_id: productId },
      data: { is_featured: false },
    });
    await db.prisma.productImage.updateMany({
      where: { product_id: productId, url: G(3) },
      data: { sort_order: -1, is_featured: true },
    });
    await db.prisma.productImage.deleteMany({ where: { product_id: productId, url: G(2) } });
    await db.prisma.productImage.create({
      data: { product_id: productId, url: OWNER_URL, sort_order: 5, is_featured: false },
    });

    const res = await writer.writeModel(
      scope,
      plan({
        gallery: {
          // An add of an address that is present (after the replacement) is
          // not duplicated; a removal of an absent address is a no-op.
          add: [G(4), G(30)],
          replace: [{ from: G(3), to: G(30) }],
          remove: [G(1), G(99)],
          feature_first: true,
        },
      }),
    );
    expect(res).toEqual({ action: 'WRITE', published: false });
    expect(await images()).toEqual([
      // Replaced in place: owner order and featured flag stay.
      { url: G(30), sort_order: -1, is_featured: true },
      { url: OWNER_URL, sort_order: 5, is_featured: false },
      // Appended after the highest sort_order; not featured (one is left).
      { url: G(4), sort_order: 6, is_featured: false },
    ]);
  });

  it('features the first remaining row only when the removal left none', async () => {
    await db.prisma.productImage.deleteMany({ where: { product_id: productId } });
    await db.prisma.productImage.createMany({
      data: [
        { product_id: productId, url: G(1), sort_order: 0, is_featured: true },
        { product_id: productId, url: OWNER_URL, sort_order: 1, is_featured: false },
      ],
    });
    await writer.writeModel(
      scope,
      plan({ gallery: { add: [], replace: [], remove: [G(1)], feature_first: true } }),
    );
    expect(await images()).toEqual([{ url: OWNER_URL, sort_order: 1, is_featured: true }]);
  });

  it('never overwrites or removes a colour picture the owner changed', async () => {
    const row = await db.prisma.product.findUniqueOrThrow({
      where: { id: productId },
      select: { variant_option_config: true },
    });
    const config = (row.variant_option_config as any[]).map((o) =>
      o.name === COLOR
        ? { ...o, imageMap: { 'Colour 1': OWNER_COLOUR, 'Colour 2': C(2) } }
        : o,
    );
    await db.prisma.product.update({
      where: { id: productId },
      data: { variant_option_config: config },
    });

    const res = await writer.writeModel(
      scope,
      plan({
        colors: { set: { 'Colour 1': C(11) }, remove: ['Colour 2'] },
        // The plan was made while the run's own pictures were stored.
        colors_before: { 'Colour 1': C(1), 'Colour 2': C(2) },
      }),
    );
    expect(res).toEqual({ action: 'WRITE', published: false });
    expect(await imageMap()).toEqual({ 'Colour 1': OWNER_COLOUR });

    // Nothing left to change: UNCHANGED, and the config row is not written.
    db.log.take();
    const again = await writer.writeModel(
      scope,
      plan({
        colors: { set: { 'Colour 1': C(11) }, remove: [] },
        colors_before: { 'Colour 1': C(1) },
      }),
    );
    expect(again).toEqual({ action: 'UNCHANGED', published: false });
    const written = realStatements(db.log.take()).map(writtenTable);
    expect(written).not.toContain('Product');
    expect(written).not.toContain('ProductImage');
  });

  it('writes only ProductImage, Product, SupplierModel and the claim; never a variant', async () => {
    await db.prisma.productImage.deleteMany({ where: { product_id: productId } });
    db.log.take();
    await writer.writeModel(
      scope,
      plan({
        gallery: { add: [G(1), G(2)], replace: [], remove: [], feature_first: true },
        colors: { set: { 'Colour 2': C(2) }, remove: [] },
        colors_before: { 'Colour 2': null },
      }),
    );
    const log = realStatements(db.log.take());
    const written = [...new Set(log.map(writtenTable).filter((t): t is string => t !== null))].sort();
    expect(written).toEqual(['Product', 'ProductImage', 'SupplierModel', 'SupplierSyncRun']);
    // Bounded statement count of one model: claim, read product, read
    // images, one insert, one config update, one ledger update, plus the
    // timeout settings (7); a little headroom for client chatter.
    expect(log.length).toBeLessThanOrEqual(10);
    for (const q of log) expect(q).not.toMatch(/"ProductVariant"/);
  });

  it('a product of another creator is refused and nothing is written', async () => {
    const before = await db.bystanderDigest();
    const res = await writer.writeModel(
      scope,
      plan({
        pid: db.bystander.productId,
        gallery: { add: [G(1)], replace: [], remove: [], feature_first: true },
      }),
    );
    expect(res).toEqual({ action: 'ERROR', code: 'WRITE_FAILED', published: false });
    expect(await db.bystanderDigest()).toBe(before);
    expect(
      await db.prisma.productImage.count({ where: { product_id: db.bystander.productId } }),
    ).toBe(0);
  });

  it('a ledger row of another model rolls the whole write back', async () => {
    const before = await db.prisma.productImage.count({ where: { product_id: otherProductId } });
    // Model code M1 does not own the product of M2: the ledger update finds
    // no row and the image rows written before it are rolled back.
    const res = await writer.writeModel(
      scope,
      plan({
        pid: otherProductId,
        gallery: { add: [G(7)], replace: [], remove: [], feature_first: true },
      }),
    );
    expect(res).toEqual({ action: 'ERROR', code: 'WRITE_FAILED', published: false });
    expect(await db.prisma.productImage.count({ where: { product_id: otherProductId } })).toBe(
      before,
    );
  });

  it('a lost claim throws and writes nothing', async () => {
    const before = await images();
    await expect(
      writer.writeModel(
        { ...scope, owner: 'someone-else#9' },
        plan({ gallery: { add: [G(8)], replace: [], remove: [], feature_first: true } }),
      ),
    ).rejects.toBeInstanceOf(ApplyRunLostError);
    expect(await images()).toEqual(before);
  });

  it('a row lock held by someone else ends as WRITE_LOCK_TIMEOUT, not a wait', async () => {
    const before = await images();
    const res = await db.prisma.$transaction(
      async (t) => {
        await t.$queryRaw`SELECT id FROM "Product" WHERE id = ${productId} FOR UPDATE`;
        return writer.writeModel(
          scope,
          plan({
            gallery: { add: [G(9)], replace: [], remove: [], feature_first: true },
            colors: { set: { 'Colour 2': C(22) }, remove: [] },
            colors_before: { 'Colour 2': C(2) },
          }),
        );
      },
      { timeout: 120_000, maxWait: 10_000 },
    );
    expect(res).toEqual({ action: 'ERROR', code: 'WRITE_LOCK_TIMEOUT', published: false });
    expect(await images()).toEqual(before);
  });
});
