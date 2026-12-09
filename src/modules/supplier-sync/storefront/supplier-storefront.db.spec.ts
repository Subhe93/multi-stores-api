/*
 * Database spec of the public supplier reads (plans/namez-business/
 * PHASE7-DESIGN.md, sections 5.5, 7 and 9): the article-number lookup and
 * the product facts on real tables.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (testing/loadtest-db.mockspec.ts refuses anything else), with the
 * migrations applied. Run with --runInBand. Without the flag the whole file
 * is skipped.
 *
 * It seeds one small store (fixed ids), gives one of its products the
 * references an import would write, and adds synthetic ledger rows (the real
 * supplier is never called). The services under test only read; the spec
 * asserts that from the statement log.
 *
 * The bounds are SQL statements, not client calls: the client sends one
 * statement per relation of a `select` (the store's language config, a
 * product's translations or variants). The constants in
 * supplier-storefront.views.ts name each statement of the longest paths.
 */
import { NotFoundException, type ExecutionContext } from '@nestjs/common';
import type { PrismaClient } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { RevalidationService } from '../../../common/revalidation/revalidation.service';
import { StoreAppsService } from '../../store-apps/store-apps.service';
import {
  edgeId,
  enableEdgeApp,
  seedEdgeStore,
  type EdgeStore,
} from '../listing-index/testing/edge-store.mockspec';
import {
  listingDbSpecsEnabled,
  openGuardedPrisma,
  type QueryLog,
} from '../listing-index/testing/loadtest-db.mockspec';
import {
  SupplierSyncAvailableGuard,
  type SupplierStoreRequest,
} from './supplier-available.guard';
import { SupplierFactsService } from './supplier-facts.service';
import { SupplierGoService } from './supplier-go.service';
import {
  FACTS_STATEMENTS_WITHOUT_VERSIONS,
  GO_MAX_STATEMENTS,
  SUPPLIER_NOT_AVAILABLE,
} from './supplier-storefront.views';

const enabled = listingDbSpecsEnabled();
const maybe = enabled ? describe : describe.skip;

const SLUG = 'nb-supgo-it';
const PLAIN_SLUG = 'nb-supgo-plain-it';
const CONNECTION_ID = edgeId(SLUG, 'supplier:connection');
const MODEL = 'ZZ9001';
const MODEL_ID = '9001';
const ARTICLE = 'ZZ9001-01-3';
const COUNTED = [
  'Product',
  'ProductVariant',
  'SupplierConnection',
  'SupplierModel',
  'SupplierVariant',
  'SupplierSyncRun',
  'StoreApp',
  'Order',
];

maybe('public supplier reads on the load-test database', () => {
  let prisma: PrismaClient;
  let log: QueryLog;
  let store: EdgeStore;
  let plain: EdgeStore;
  let product: { id: string; slug: string; variantId: string };
  let go: SupplierGoService;
  let facts: SupplierFactsService;

  const countAll = async () => {
    const out: Record<string, number> = {};
    for (const table of COUNTED) {
      const [{ n }] = await prisma.$queryRawUnsafe<{ n: bigint }[]>(
        `SELECT count(*) AS n FROM "${table}"`,
      );
      out[table] = Number(n);
    }
    return out;
  };

  const removeLedger = async () => {
    // Models and variants go with the connection (ON DELETE CASCADE).
    await prisma.supplierConnection.deleteMany({
      where: { id: CONNECTION_ID },
    });
  };

  /** Statements of a call, without the transaction framing of the client. */
  const statements = () =>
    log
      .take()
      .filter((q) => !/^(BEGIN|COMMIT|ROLLBACK|DEALLOCATE|SET)\b/i.test(q));

  beforeAll(async () => {
    ({ prisma, log } = await openGuardedPrisma());
    store = await seedEdgeStore(prisma, { slug: SLUG, markets: false });
    plain = await seedEdgeStore(prisma, { slug: PLAIN_SLUG, markets: false });
    await enableEdgeApp(prisma, store.storeId, 'supplier_sync', {});
    await removeLedger();

    const row = await prisma.product.findFirstOrThrow({
      where: {
        creator_id: store.creatorId,
        status: 'PUBLISHED',
        variants: { some: { is_active: true } },
      },
      select: {
        id: true,
        translations: { where: { locale: 'sv' }, select: { slug: true } },
        variants: {
          where: { is_active: true },
          select: { id: true },
          orderBy: { id: 'asc' },
          take: 1,
        },
      },
      orderBy: { id: 'asc' },
    });
    product = {
      id: row.id,
      slug: row.translations[0].slug,
      variantId: row.variants[0].id,
    };
    // The references an import writes on the shop rows.
    await prisma.product.update({
      where: { id: product.id },
      data: { external_ref: `sup:roly:model:${MODEL}` },
    });
    await prisma.productVariant.update({
      where: { id: product.variantId },
      data: { external_ref: `sup:roly:variant:${ARTICLE}` },
    });
    await prisma.supplierConnection.create({
      data: {
        id: CONNECTION_ID,
        store_id: store.storeId,
        connector_key: 'roly',
      },
    });
    await prisma.supplierModel.create({
      data: {
        connection_id: CONNECTION_ID,
        store_id: store.storeId,
        supplier_code: MODEL,
        model_id: MODEL_ID,
        origin: 'roly',
        gender: 'men',
        family: 'DB-SPEC',
        source_hash: 'db-spec',
        raw: {
          text: {
            sv: { composition: '100 % bomull', observations: 'DB-SPEC-NOTE' },
          },
        },
      },
    });
    await prisma.supplierVariant.create({
      data: {
        connection_id: CONNECTION_ID,
        store_id: store.storeId,
        model_code: MODEL,
        supplier_sku: ARTICLE,
        cost_amount: '12.3456',
        cost_currency: 'EUR',
        price_base_amount: '23.4567',
        price_detail: { conf: { box: '23.4567' } },
        source_hash: 'db-spec',
        raw: {
          weight: '0.16',
          weight_unit: 'kg',
          pack_units: 5,
          box_units: 50,
          moq: 1,
          step_qty: 1,
        },
      },
    });

    const db = prisma as unknown as PrismaService;
    go = new SupplierGoService(db);
    facts = new SupplierFactsService(db);
  }, 120_000);

  afterAll(async () => {
    if (!prisma) return;
    await removeLedger();
    if (product) {
      await prisma.productVariant.update({
        where: { id: product.variantId },
        data: { external_ref: null },
      });
      await prisma.product.update({
        where: { id: product.id },
        data: { external_ref: null },
      });
    }
    await prisma.$disconnect();
  });

  it('the unique indexes the lookups rely on exist', async () => {
    const rows = await prisma.$queryRawUnsafe<
      { tablename: string; indexdef: string }[]
    >(
      `SELECT tablename, indexdef FROM pg_indexes
       WHERE schemaname = current_schema()
         AND tablename IN ('Product', 'ProductVariant', 'SupplierModel', 'SupplierVariant')
         AND indexdef LIKE 'CREATE UNIQUE%'`,
    );
    const has = (table: string, columns: string) =>
      rows.some(
        (r) =>
          r.tablename === table &&
          r.indexdef.replace(/"/g, '').includes(`(${columns})`),
      );
    expect(has('Product', 'creator_id, external_ref')).toBe(true);
    expect(has('ProductVariant', 'product_id, external_ref')).toBe(true);
    expect(has('SupplierModel', 'connection_id, supplier_code')).toBe(true);
    expect(has('SupplierVariant', 'connection_id, supplier_sku')).toBe(true);
  });

  it('a model code: the product slug, in five statements and no write', async () => {
    const before = await countAll();
    log.take();
    await expect(go.find(store.storeId, MODEL.toLowerCase())).resolves.toEqual({
      slug: product.slug,
    });
    const sql = statements();
    expect(sql.length).toBeGreaterThan(0);
    // Store, language config, connections, product, its translations.
    expect(sql.length).toBeLessThanOrEqual(5);
    for (const q of sql) expect(q).toMatch(/^\s*SELECT\b/i);
    expect(await countAll()).toEqual(before);
  });

  it('an article number: the product and its variant, the longest lookup', async () => {
    log.take();
    await expect(go.find(store.storeId, ARTICLE)).resolves.toEqual({
      slug: product.slug,
      variant_id: product.variantId,
    });
    const sql = statements();
    // Store, language config, connections, product by model reference
    // (miss), ledger variant, product, its translations, shop variant.
    expect(sql.length).toBeLessThanOrEqual(GO_MAX_STATEMENTS);
    for (const q of sql) expect(q).toMatch(/^\s*SELECT\b/i);
  });

  it('a model id: one read more for the ledger model, still within the bound', async () => {
    log.take();
    await expect(go.find(store.storeId, MODEL_ID)).resolves.toEqual({
      slug: product.slug,
    });
    const sql = statements();
    // Store, language config, connections, product by model reference
    // (miss), ledger variant (miss), ledger model by id, product, its
    // translations.
    expect(sql.length).toBeLessThanOrEqual(GO_MAX_STATEMENTS);
    for (const q of sql) {
      expect(q).toMatch(/^\s*SELECT\b/i);
      expect(q).not.toMatch(
        /cost_amount|price_base_amount|price_detail|credentials_enc/,
      );
    }
    // The other store has no such model.
    await expect(go.find(plain.storeId, MODEL_ID)).resolves.toBeNull();
  });

  it('a code is found whatever case it is typed in', async () => {
    const hit = { slug: product.slug, variant_id: product.variantId };
    await expect(
      go.find(store.storeId, ARTICLE.toLowerCase()),
    ).resolves.toEqual(hit);
    await expect(go.find(store.storeId, MODEL.toLowerCase())).resolves.toEqual({
      slug: product.slug,
    });
  });

  it('unknown codes and the other store answer null, still read-only', async () => {
    log.take();
    await expect(go.find(store.storeId, 'ZZ0000')).resolves.toBeNull();
    await expect(go.find(plain.storeId, MODEL)).resolves.toBeNull();
    await expect(go.find(plain.storeId, ARTICLE)).resolves.toBeNull();
    for (const q of statements()) expect(q).toMatch(/^\s*SELECT\b/i);
  });

  it('a draft answers like an unknown code', async () => {
    await prisma.product.update({
      where: { id: product.id },
      data: { status: 'DRAFT' },
    });
    try {
      await expect(go.find(store.storeId, MODEL)).resolves.toBeNull();
      await expect(go.find(store.storeId, ARTICLE)).resolves.toBeNull();
      await expect(facts.facts(store.storeId, product.id)).resolves.toBeNull();
    } finally {
      await prisma.product.update({
        where: { id: product.id },
        data: { status: 'PUBLISHED' },
      });
    }
  });

  it('facts: the mapped fields, seven statements, no write, no price', async () => {
    const before = await countAll();
    log.take();
    const answer = await facts.facts(store.storeId, product.id, 'sv');
    const sql = statements();
    // Store, language config, product, its variants, connection, ledger
    // model, ledger variants. The model has no sibling key (no documented
    // field links the versions of a design), so the four further statements
    // of FACTS_MAX_STATEMENTS are not sent.
    expect(sql.length).toBeLessThanOrEqual(FACTS_STATEMENTS_WITHOUT_VERSIONS);
    for (const q of sql) {
      expect(q).toMatch(/^\s*SELECT\b/i);
      expect(q).not.toMatch(
        /cost_amount|price_base_amount|price_detail|credentials_enc|cost_price/,
      );
    }
    expect(answer).toEqual({
      model_code: MODEL,
      model_id: MODEL_ID,
      brand: 'roly',
      composition: '100 % bomull',
      weight: { min: 0.16, max: 0.16 },
      weight_unit: 'kg',
      pack_units: { min: 5, max: 5 },
      pack_size: { min: 5, max: 5 },
      box_units: { min: 50, max: 50 },
      min_qty: { min: 1, max: 1 },
      step_qty: { min: 1, max: 1 },
      variants: [{ variant_id: product.variantId, article: ARTICLE }],
      versions: [],
    });
    expect(JSON.stringify(answer)).not.toContain('12.3456');
    expect(JSON.stringify(answer)).not.toContain('23.4567');
    // The supplier's free note is not published as care text.
    expect(JSON.stringify(answer)).not.toContain('DB-SPEC-NOTE');
    expect(await countAll()).toEqual(before);
  });

  it('facts of a product of the other store, or asked through it: null', async () => {
    await expect(facts.facts(plain.storeId, product.id)).resolves.toBeNull();
    const other = await prisma.product.findFirstOrThrow({
      where: { creator_id: plain.creatorId, status: 'PUBLISHED' },
      select: { id: true },
    });
    await expect(facts.facts(store.storeId, other.id)).resolves.toBeNull();
    // A product without a supplier reference has no supplier facts.
    await expect(facts.facts(plain.storeId, other.id)).resolves.toBeNull();
  });

  it('the guard: the store with the app passes, a store without it and an unknown store get the same 404', async () => {
    const guard = new SupplierSyncAvailableGuard(
      new StoreAppsService(
        prisma as unknown as PrismaService,
        {} as unknown as RevalidationService,
      ),
    );
    const run = async (slug: string) => {
      const request: SupplierStoreRequest = { params: { slug } };
      const context = {
        switchToHttp: () => ({ getRequest: () => request }),
      } as unknown as ExecutionContext;
      try {
        await guard.canActivate(context);
        return request.supplierStoreId ?? null;
      } catch (err) {
        expect(err).toBeInstanceOf(NotFoundException);
        return (err as NotFoundException).getResponse();
      }
    };
    await expect(run(SLUG)).resolves.toBe(store.storeId);
    await expect(run(PLAIN_SLUG)).resolves.toEqual(SUPPLIER_NOT_AVAILABLE);
    await expect(run('nb-no-such-store')).resolves.toEqual(
      SUPPLIER_NOT_AVAILABLE,
    );
  });
});

if (!enabled) {
  it('database specs are skipped without LISTING_DB_IT=1 on nb_loadtest', () => {
    expect(listingDbSpecsEnabled()).toBe(false);
  });
}
