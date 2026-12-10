/*
 * The retention pass on a real database (plans/namez-business/
 * PHASE4-DESIGN.md, test T-D8, section 8).
 *
 * Each rule on generated old rows (reports, issues, run rows, MISSING ledger
 * variants); the "always kept" sets survive; the pass stops at once when a
 * run is queued or the stop signal is set; the rows of a connection whose
 * store row is gone go after 30 days, those of a live store stay.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database. NOTE: the pass looks at every connection of the database (as it
 * does in production), so on the load-test database it may also prune old
 * rows of other leftover fixtures, and it stops early while another spec
 * holds a QUEUED run: run this file alone. Assertions only look at this
 * file's rows (namespace `nb-p4m`), which it removes again.
 */
import type { Prisma, PrismaClient } from '@prisma/client';
import {
  listingDbSpecsEnabled,
  openGuardedPrisma,
} from '../listing-index/testing/loadtest-db.mockspec';
import { fixtureId } from '../apply/writer-db.mockspec';
import { MAINTENANCE_DELETE_BATCH } from './maintenance.types';
import { SupplierMaintenance } from './supplier-maintenance';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(600_000);

const NS = 'nb-p4m';
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

describeDb('supplier maintenance retention pass (T-D8)', () => {
  let prisma: PrismaClient;
  const now = new Date();
  const ago = (ms: number) => new Date(now.getTime() - ms);

  const ids = {
    user: fixtureId(NS, 'user'),
    creator: fixtureId(NS, 'creator'),
    store: fixtureId(NS, 'store'),
    category: fixtureId(NS, 'category'),
    product: fixtureId(NS, 'product'),
    shopActive: fixtureId(NS, 'shop-variant-active'),
    shopInactive: fixtureId(NS, 'shop-variant-inactive'),
    live: fixtureId(NS, 'connection-live'),
    orphanOld: fixtureId(NS, 'connection-orphan-old'),
    orphanNew: fixtureId(NS, 'connection-orphan-new'),
  };
  const goneOld = `${NS}-gone-old`;
  const goneNew = `${NS}-gone-new`;
  const storeIds = [ids.store, goneOld, goneNew];
  const run = (label: string) => fixtureId(NS, `run-${label}`);

  const cleanup = async () => {
    for (const table of [
      'SupplierSyncIssue',
      'SupplierSyncRun',
      'SupplierVariant',
      'SupplierModel',
      'SupplierCategoryMap',
      'SupplierAutoCollection',
      'SupplierSyncSchedule',
      'SupplierConnection',
    ]) {
      await prisma.$executeRawUnsafe(
        `DELETE FROM "${table}" WHERE "store_id" = ANY($1::text[])`,
        storeIds,
      );
    }
    await prisma.product.deleteMany({ where: { id: ids.product } });
    await prisma.store.deleteMany({ where: { id: ids.store } });
    await prisma.creator.deleteMany({ where: { id: ids.creator } });
    await prisma.user.deleteMany({ where: { id: ids.user } });
    await prisma.category.deleteMany({ where: { id: ids.category } });
  };

  const maintenance = () => {
    const m = new SupplierMaintenance(prisma as never);
    // No real pauses, and a clock that never reaches the 60 s bound.
    m.sleep = () => Promise.resolve();
    m.clock = () => 0;
    return m;
  };

  const runRow = (
    connectionId: string,
    storeId: string,
    label: string,
    data: {
      kind: string;
      mode: string;
      status: string;
      created_at: Date;
      options?: Record<string, unknown>;
      report?: boolean;
    },
  ): Prisma.SupplierSyncRunCreateManyInput => ({
    id: run(label),
    connection_id: connectionId,
    store_id: storeId,
    kind: data.kind,
    mode: data.mode,
    status: data.status,
    options: (data.options ?? {}) as Prisma.InputJsonValue,
    created_at: data.created_at,
    created_by: data.options?.trigger === 'schedule' ? null : `${NS}-owner`,
    ...(data.report ? { report: { probe: 1 }, report_bytes: 12 } : {}),
  });

  const variantRow = (
    connectionId: string,
    storeId: string,
    sku: string,
    data: { state: string; last_seen_at: Date; variant_id?: string | null },
  ) => ({
    id: fixtureId(NS, `variant-${connectionId}-${sku}`),
    connection_id: connectionId,
    store_id: storeId,
    model_code: `${NS}-M1`,
    supplier_sku: sku,
    cost_currency: 'EUR',
    source_hash: 'h',
    raw: {},
    state: data.state,
    last_seen_at: data.last_seen_at,
    variant_id: data.variant_id ?? null,
  });

  beforeAll(async () => {
    ({ prisma } = await openGuardedPrisma());
    await cleanup();

    // A live store, with a product whose variants the ledger points at.
    await prisma.user.create({
      data: {
        id: ids.user,
        email: `${NS}@example.invalid`,
        // Not a usable hash: nobody signs in to this account.
        password_hash: 'maintenance-spec-no-login',
        role: 'CREATOR',
        status: 'ACTIVE',
      },
    });
    await prisma.creator.create({
      data: { id: ids.creator, user_id: ids.user, display_name: NS },
    });
    await prisma.store.create({
      data: {
        id: ids.store,
        creator_id: ids.creator,
        slug: `${NS}-store`,
        name: `${NS} store`,
        currency: 'SEK',
      },
    });
    await prisma.category.create({ data: { id: ids.category, slug: `${NS}-category` } });
    await prisma.product.create({
      data: {
        id: ids.product,
        creator_id: ids.creator,
        category_id: ids.category,
        product_type: 'TRADITIONAL',
        base_price: '10',
        status: 'PUBLISHED',
        translations: {
          create: { locale: 'sv', title: 'Retention', description: '', slug: `${NS}-p` },
        },
        variants: {
          create: [
            { id: ids.shopActive, options: { size: 'M' }, is_active: true },
            { id: ids.shopInactive, options: { size: 'L' }, is_active: false },
          ],
        },
      },
    });

    for (const [id, storeId] of [
      [ids.live, ids.store],
      [ids.orphanOld, goneOld],
      [ids.orphanNew, goneNew],
    ]) {
      await prisma.supplierConnection.create({
        data: { id, store_id: storeId, connector_key: 'roly', status: 'ACTIVE' },
      });
    }

    // -- The live connection ---------------------------------------------------
    const L = (label: string, d: Parameters<typeof runRow>[3]) =>
      runRow(ids.live, ids.store, label, d);
    const rows = [
      // 50 recent scheduled stock runs fill the "newest" kept sets; the
      // newest 10 of them carry reports.
      ...Array.from({ length: 50 }, (_x, i) =>
        L(`recent-${i}`, {
          kind: 'STOCK',
          mode: 'APPLY',
          status: 'SUCCEEDED',
          created_at: ago((i + 1) * HOUR),
          options: { trigger: 'schedule' },
          report: i < 10,
        }),
      ),
      // Reports.
      L('report-old', { kind: 'STOCK', mode: 'APPLY', status: 'FAILED', created_at: ago(40 * DAY), report: true }),
      L('report-clean-20d', { kind: 'STOCK', mode: 'APPLY', status: 'SUCCEEDED', created_at: ago(20 * DAY), options: { trigger: 'schedule' }, report: true }),
      L('report-clean-10d', { kind: 'STOCK', mode: 'APPLY', status: 'SUCCEEDED', created_at: ago(10 * DAY), options: { trigger: 'schedule' }, report: true }),
      L('report-manual-20d', { kind: 'STOCK', mode: 'APPLY', status: 'SUCCEEDED', created_at: ago(20 * DAY), report: true }),
      // Issues.
      L('issues-100d', { kind: 'IMPORT', mode: 'DRY_RUN', status: 'FAILED', created_at: ago(100 * DAY) }),
      // Run rows.
      L('row-old', { kind: 'IMPORT', mode: 'DRY_RUN', status: 'FAILED', created_at: ago(450 * DAY) }),
      L('row-named', { kind: 'IMPORT', mode: 'DRY_RUN', status: 'FAILED', created_at: ago(450 * DAY) }),
      L('row-whole', { kind: 'IMPORT', mode: 'APPLY', status: 'SUCCEEDED', created_at: ago(460 * DAY), report: true }),
      L('row-dry-ok', { kind: 'IMPORT', mode: 'DRY_RUN', status: 'SUCCEEDED', created_at: ago(470 * DAY), options: { model_limit: 5 } }),
    ];
    await prisma.supplierSyncRun.createMany({ data: rows });
    await prisma.supplierSyncSchedule.create({
      data: {
        connection_id: ids.live,
        store_id: ids.store,
        kind: 'CATALOG',
        enabled: false,
        last_run_id: run('row-named'),
      },
    });
    const issue = (label: string, runLabel: string, level: string, at: Date) => ({
      id: fixtureId(NS, `issue-${label}`),
      run_id: run(runLabel),
      store_id: ids.store,
      level,
      code: 'SPEC_PROBE',
      message: 'probe',
      created_at: at,
    });
    await prisma.supplierSyncIssue.createMany({
      data: [
        issue('info-20d', 'issues-100d', 'INFO', ago(20 * DAY)),
        issue('warn-95d', 'issues-100d', 'WARN', ago(95 * DAY)),
        issue('warn-30d', 'issues-100d', 'WARN', ago(30 * DAY)),
        issue('newest-info', 'recent-0', 'INFO', ago(20 * DAY)),
        issue('row-old', 'row-old', 'WARN', ago(30 * DAY)),
        // More than one batch on one deleted run.
        ...Array.from({ length: MAINTENANCE_DELETE_BATCH + 20 }, (_x, i) =>
          issue(`bulk-${i}`, 'row-old', 'INFO', ago(30 * DAY)),
        ),
      ],
    });
    await prisma.supplierVariant.createMany({
      data: [
        variantRow(ids.live, ids.store, 'MISS-NONE', { state: 'MISSING', last_seen_at: ago(200 * DAY) }),
        variantRow(ids.live, ids.store, 'MISS-GONE', { state: 'MISSING', last_seen_at: ago(200 * DAY), variant_id: fixtureId(NS, 'no-such-variant') }),
        variantRow(ids.live, ids.store, 'MISS-INACTIVE', { state: 'MISSING', last_seen_at: ago(200 * DAY), variant_id: ids.shopInactive }),
        variantRow(ids.live, ids.store, 'MISS-ACTIVE', { state: 'MISSING', last_seen_at: ago(200 * DAY), variant_id: ids.shopActive }),
        variantRow(ids.live, ids.store, 'MISS-RECENT', { state: 'MISSING', last_seen_at: ago(100 * DAY) }),
        variantRow(ids.live, ids.store, 'ACTIVE-OLD', { state: 'ACTIVE', last_seen_at: ago(300 * DAY) }),
      ],
    });

    // -- Two connections whose store row does not exist -----------------------
    for (const [connectionId, storeId] of [
      [ids.orphanOld, goneOld],
      [ids.orphanNew, goneNew],
    ]) {
      await prisma.supplierSyncRun.create({
        data: runRow(connectionId, storeId, `orphan-${connectionId}`, {
          kind: 'IMPORT',
          mode: 'APPLY',
          status: 'SUCCEEDED',
          created_at: ago(50 * DAY),
        }),
      });
      await prisma.supplierSyncIssue.create({
        data: {
          run_id: run(`orphan-${connectionId}`),
          store_id: storeId,
          level: 'WARN',
          code: 'SPEC_PROBE',
          message: 'probe',
        },
      });
      await prisma.supplierModel.create({
        data: {
          connection_id: connectionId,
          store_id: storeId,
          supplier_code: `${NS}-M1`,
          source_hash: 'h',
          raw: {},
        },
      });
      await prisma.supplierVariant.create({
        data: variantRow(connectionId, storeId, 'ORPHAN-1', { state: 'ACTIVE', last_seen_at: now }),
      });
      await prisma.supplierSyncSchedule.create({
        data: { connection_id: connectionId, store_id: storeId, kind: 'STOCK', enabled: false },
      });
    }
    // `updated_at` is the "first seen gone" stamp (Prisma sets it on writes).
    await prisma.$executeRawUnsafe(
      `UPDATE "SupplierConnection" SET "updated_at" = $1 WHERE "id" = $2`,
      ago(40 * DAY),
      ids.orphanOld,
    );
  });

  afterAll(async () => {
    if (!prisma) return;
    await cleanup();
    await prisma.$disconnect();
  });

  const runIds = async (connectionId: string) =>
    (
      await prisma.supplierSyncRun.findMany({
        where: { connection_id: connectionId },
        orderBy: { id: 'asc' },
        select: { id: true },
      })
    ).map((r) => r.id);

  it('stops at once while a run is queued, and deletes nothing', async () => {
    const queued = fixtureId(NS, 'run-queued');
    await prisma.supplierSyncRun.create({
      data: {
        id: queued,
        connection_id: ids.live,
        store_id: ids.store,
        kind: 'STOCK',
        mode: 'APPLY',
        status: 'QUEUED',
        created_by: `${NS}-owner`,
      },
    });
    try {
      const before = await runIds(ids.live);
      const counts = await maintenance().run(now, new AbortController().signal);
      expect(counts.stopped).toBe('run_queued');
      expect(counts.runs_deleted + counts.issues_deleted + counts.reports_pruned).toBe(0);
      expect(await runIds(ids.live)).toEqual(before);
    } finally {
      await prisma.supplierSyncRun.deleteMany({ where: { id: queued } });
    }
  });

  it('stops at once on the stop signal', async () => {
    const ctl = new AbortController();
    ctl.abort();
    const counts = await maintenance().run(now, ctl.signal);
    expect(counts.stopped).toBe('signal');
    expect(await prisma.supplierConnection.count({ where: { id: ids.orphanOld } })).toBe(1);
  });

  describe('one full pass', () => {
    beforeAll(async () => {
      const counts = await maintenance().run(now, new AbortController().signal);
      if (counts.stopped) {
        throw new Error(`The pass stopped early (${counts.stopped}): run this file alone`);
      }
    });

    it('prunes reports past 30 days, and clean scheduled ones past 14', async () => {
      const rows = await prisma.supplierSyncRun.findMany({
        where: { connection_id: ids.live, report_bytes: { not: null } },
        orderBy: [{ created_at: 'desc' }, { id: 'asc' }],
        select: { id: true },
      });
      const kept = new Set(rows.map((r) => r.id));
      for (let i = 0; i < 10; i++) expect(kept.has(run(`recent-${i}`))).toBe(true);
      expect(kept.has(run('report-clean-10d'))).toBe(true);
      expect(kept.has(run('report-manual-20d'))).toBe(true);
      // The last whole read keeps its report whatever its age.
      expect(kept.has(run('row-whole'))).toBe(true);
      expect(kept.has(run('report-old'))).toBe(false);
      expect(kept.has(run('report-clean-20d'))).toBe(false);

      const pruned = await prisma.supplierSyncRun.findUniqueOrThrow({
        where: { id: run('report-old') },
        select: { report_pruned_at: true, report_bytes: true },
      });
      expect(pruned.report_bytes).toBeNull();
      expect(pruned.report_pruned_at?.getTime()).toBe(now.getTime());
    });

    it('deletes INFO issues past 14 days and others past 90, never those of the newest runs', async () => {
      const left = (
        await prisma.supplierSyncIssue.findMany({
          where: { store_id: ids.store },
          orderBy: { id: 'asc' },
          select: { id: true },
        })
      ).map((r) => r.id);
      expect(left.sort()).toEqual(
        [fixtureId(NS, 'issue-warn-30d'), fixtureId(NS, 'issue-newest-info')].sort(),
      );
    });

    it('deletes run rows past 400 days outside the kept sets', async () => {
      const left = new Set(await runIds(ids.live));
      expect(left.has(run('row-old'))).toBe(false);
      // Named by a schedule row, the last whole read, the last good dry run.
      expect(left.has(run('row-named'))).toBe(true);
      expect(left.has(run('row-whole'))).toBe(true);
      expect(left.has(run('row-dry-ok'))).toBe(true);
      expect(left.has(run('issues-100d'))).toBe(true);
      expect(left.size).toBe(50 + 4 + 1 + 3);
    });

    it('deletes MISSING ledger variants after 180 days only when the shop variant is gone or inactive', async () => {
      const skus = (
        await prisma.supplierVariant.findMany({
          where: { connection_id: ids.live },
          orderBy: { supplier_sku: 'asc' },
          select: { supplier_sku: true },
        })
      ).map((r) => r.supplier_sku);
      expect(skus).toEqual(['ACTIVE-OLD', 'MISS-ACTIVE', 'MISS-RECENT']);
    });

    it('never touches the shop: the product and its variants stay', async () => {
      expect(
        await prisma.productVariant.count({
          where: { id: { in: [ids.shopActive, ids.shopInactive] } },
        }),
      ).toBe(2);
      expect(await prisma.store.count({ where: { id: ids.store } })).toBe(1);
    });

    it('removes the rows of a store gone for 30 days, keeps those gone for less', async () => {
      const left = async (storeId: string) => ({
        connections: await prisma.supplierConnection.count({ where: { store_id: storeId } }),
        runs: await prisma.supplierSyncRun.count({ where: { store_id: storeId } }),
        issues: await prisma.supplierSyncIssue.count({ where: { store_id: storeId } }),
        models: await prisma.supplierModel.count({ where: { store_id: storeId } }),
        variants: await prisma.supplierVariant.count({ where: { store_id: storeId } }),
        schedules: await prisma.supplierSyncSchedule.count({ where: { store_id: storeId } }),
      });
      expect(await left(goneOld)).toEqual({
        connections: 0,
        runs: 0,
        issues: 0,
        models: 0,
        variants: 0,
        schedules: 0,
      });
      expect(await left(goneNew)).toEqual({
        connections: 1,
        runs: 1,
        issues: 1,
        models: 1,
        variants: 1,
        schedules: 1,
      });
      expect(await prisma.supplierConnection.count({ where: { id: ids.live } })).toBe(1);
    });

    it('a second pass finds nothing more of this file to remove', async () => {
      const before = await runIds(ids.live);
      await maintenance().run(now, new AbortController().signal);
      expect(await runIds(ids.live)).toEqual(before);
    });
  });
});
