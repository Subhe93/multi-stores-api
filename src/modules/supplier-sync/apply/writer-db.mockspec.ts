/*
 * Fixture of the database-backed specs of the product writer
 * (apply.writer.db.spec.ts, apply.locks.db.spec.ts, apply.budget.db.spec.ts).
 *
 * Only ever used on a client opened by `openGuardedPrisma` (the throwaway
 * load-test database). Each spec file passes its own namespace, so the files
 * can run side by side. Per namespace it creates: a creator (the run's
 * store), a second creator with one product (the bystander), a platform
 * category, two collections, a supplier connection and a RUNNING run claimed
 * by the spec. Everything is removed again by `cleanup`.
 *
 * The plans are written by hand on purpose: these specs prove the writer
 * and the reader, not the planner. No row here carries a cost or a price.
 */
import { createHash } from 'crypto';
import type { PrismaClient } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import {
  openGuardedPrisma,
  type QueryLog,
} from '../listing-index/testing/loadtest-db.mockspec';
import { modelRef, variantRef } from './apply.constants';
import type { ModelPlan, VariantCreate, WriteScope } from './apply.types';
import { ProductWriter } from './product-writer';
import { ShopReader } from './shop-reader';
import { ApplyTx } from './tx';

export const COLOR = 'Färg';
export const SIZE = 'Storlek';

/** Shop tables the import writes; a statement on one of them is a shop write. */
export const SHOP_TABLES = [
  'Product',
  'ProductTranslation',
  'ProductVariant',
  'ProductImage',
  'ProductCreatorCategory',
  'CreatorCategory',
  'CreatorCategoryTranslation',
];

const WRITE_RE =
  /^\s*(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:"public"\.)?"([A-Za-z]+)"/i;

/** The table a statement writes, or null for a read / transaction control. */
export function writtenTable(sqlText: string): string | null {
  const m = WRITE_RE.exec(sqlText);
  return m ? m[2] : null;
}

/** Statements without BEGIN / COMMIT / ROLLBACK and connection chatter. */
export function realStatements(log: string[]): string[] {
  return log.filter(
    (q) =>
      !/^\s*(BEGIN|COMMIT|ROLLBACK|DEALLOCATE|SET\s+TRANSACTION)\b/i.test(q) &&
      !/^\s*SELECT\s+1\s*$/i.test(q),
  );
}

export function shopWrites(log: string[]): string[] {
  return log.filter((q) => {
    const table = writtenTable(q);
    return table !== null && SHOP_TABLES.includes(table);
  });
}

/** Stable uuid-shaped id of a label inside a namespace. */
export function fixtureId(ns: string, label: string): string {
  const h = createHash('md5').update(`${ns}:${label}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const SIZES = ['XS', 'S', 'M', 'L', 'XL', 'XXL', '3XL', '4XL'];

export interface WriterDb {
  prisma: PrismaClient;
  log: QueryLog;
  scope: WriteScope;
  reader: ShopReader;
  writer: ProductWriter;
  categoryId: string;
  /** Two collections of the run's creator. */
  collections: [string, string];
  /** A collection of the bystander: never to be linked. */
  foreignCollection: string;
  bystander: { creatorId: string; productId: string };
  /** Ledger rows of one model with `variants` items; returns its CREATE plan. */
  seedModel(code: string, variants: number): Promise<ModelPlan>;
  /** A plan that changes nothing but names the product (to be filled in). */
  updatePlan(code: string, productId: string): ModelPlan;
  /** Row count and highest row version of the bystander's shop rows. */
  bystanderDigest(): Promise<string>;
  cleanup(): Promise<void>;
  close(): Promise<void>;
}

export function variantCreates(
  scope: WriteScope,
  code: string,
  count: number,
): VariantCreate[] {
  return Array.from({ length: count }, (_x, i) => {
    const sku = `${code}-${String(i).padStart(4, '0')}`;
    const colour = `Colour ${Math.floor(i / SIZES.length) + 1}`;
    return {
      supplier_sku: sku,
      external_ref: variantRef(scope.connector_key, sku),
      options: { [COLOR]: colour, [SIZE]: SIZES[i % SIZES.length] },
      price_adjustment: '0',
      is_active: true,
      sync_deactivated: false,
      recreated: false,
    };
  });
}

export async function openWriterDb(ns: string): Promise<WriterDb> {
  const { prisma, log } = await openGuardedPrisma();
  const store = `${ns}-store`;
  const ids = {
    user: fixtureId(ns, 'user'),
    creator: fixtureId(ns, 'creator'),
    userB: fixtureId(ns, 'user-b'),
    creatorB: fixtureId(ns, 'creator-b'),
    productB: fixtureId(ns, 'product-b'),
    category: fixtureId(ns, 'category'),
    colA: fixtureId(ns, 'collection-a'),
    colB: fixtureId(ns, 'collection-b'),
    colForeign: fixtureId(ns, 'collection-foreign'),
    connection: fixtureId(ns, 'connection'),
    run: fixtureId(ns, 'run'),
  };
  const creators = [ids.creator, ids.creatorB];
  const users = [ids.user, ids.userB];

  const cleanup = async () => {
    // Children go with their product / collection (cascade).
    await prisma.product.deleteMany({
      where: { creator_id: { in: creators } },
    });
    await prisma.creatorCategory.deleteMany({
      where: { creator_id: { in: creators } },
    });
    for (const table of [
      'SupplierSyncIssue',
      'SupplierSyncRun',
      'SupplierVariant',
      'SupplierModel',
      'SupplierCategoryMap',
      'SupplierAutoCollection',
      'SupplierConnection',
    ]) {
      await prisma.$executeRawUnsafe(
        `DELETE FROM "${table}" WHERE "store_id" = $1`,
        store,
      );
    }
    await prisma.creator.deleteMany({ where: { id: { in: creators } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await prisma.category.deleteMany({ where: { id: ids.category } });
  };

  await cleanup();
  for (const [userId, creatorId, label] of [
    [ids.user, ids.creator, 'a'],
    [ids.userB, ids.creatorB, 'b'],
  ]) {
    await prisma.user.create({
      data: {
        id: userId,
        email: `${ns}-${label}@example.invalid`,
        // Not a usable hash: nobody signs in to this account.
        password_hash: 'writer-spec-no-login',
        role: 'CREATOR',
        status: 'ACTIVE',
      },
    });
    await prisma.creator.create({
      data: { id: creatorId, user_id: userId, display_name: `${ns} ${label}` },
    });
  }
  await prisma.category.create({
    data: { id: ids.category, slug: `${ns}-category` },
  });
  await prisma.creatorCategory.createMany({
    data: [
      { id: ids.colA, creator_id: ids.creator, slug: `${ns}-a` },
      { id: ids.colB, creator_id: ids.creator, slug: `${ns}-b` },
      { id: ids.colForeign, creator_id: ids.creatorB, slug: `${ns}-foreign` },
    ],
  });
  // The bystander: a product of another store, with the same slug a model of
  // the run will ask for (slugs are unique per creator, not globally).
  await prisma.product.create({
    data: {
      id: ids.productB,
      creator_id: ids.creatorB,
      category_id: ids.category,
      product_type: 'TRADITIONAL',
      base_price: '10',
      status: 'PUBLISHED',
      translations: {
        create: {
          locale: 'sv',
          title: 'Bystander',
          description: '',
          slug: 'model-m1',
        },
      },
      variants: { create: [{ options: { [SIZE]: 'M' } }] },
    },
  });
  await prisma.supplierConnection.create({
    data: {
      id: ids.connection,
      store_id: store,
      connector_key: 'roly',
      status: 'ACTIVE',
    },
  });
  const scope: WriteScope = {
    run_id: ids.run,
    owner: `${ns}-runner#1`,
    connection_id: ids.connection,
    connector_key: 'roly',
    store_id: store,
    creator_id: ids.creator,
    primary_locale: 'sv',
  };
  await prisma.supplierSyncRun.create({
    data: {
      id: ids.run,
      connection_id: ids.connection,
      store_id: store,
      kind: 'IMPORT',
      mode: 'APPLY',
      status: 'RUNNING',
      claimed_by: scope.owner,
      heartbeat_at: new Date(),
      attempt: 1,
    },
  });

  const service = prisma as unknown as PrismaService;
  const tx = new ApplyTx(service);
  const reader = new ShopReader(service);
  const writer = new ProductWriter(service, tx);

  const seedModel = async (code: string, variants: number) => {
    const creates = variantCreates(scope, code, variants);
    await prisma.supplierModel.create({
      data: {
        connection_id: ids.connection,
        store_id: store,
        supplier_code: code,
        origin: 'roly',
        source_hash: 'a'.repeat(64),
        raw: {},
        variant_count: variants,
        last_seen_run_id: 'fetch-run',
      },
    });
    for (let i = 0; i < creates.length; i += 1000) {
      await prisma.supplierVariant.createMany({
        data: creates.slice(i, i + 1000).map((v) => ({
          connection_id: ids.connection,
          store_id: store,
          model_code: code,
          supplier_sku: v.supplier_sku,
          cost_currency: 'EUR',
          source_hash: 'b'.repeat(64),
          raw: {},
          last_seen_run_id: 'fetch-run',
        })),
      });
    }
    const colours = [...new Set(creates.map((v) => v.options[COLOR]))];
    const sizes = [...new Set(creates.map((v) => v.options[SIZE]))];
    const plan: ModelPlan = {
      supplier_code: code,
      action: 'CREATE',
      write: true,
      product_id: null,
      product: {
        create: {
          external_ref: modelRef(scope.connector_key, code),
          category_id: ids.category,
          product_type: 'TRADITIONAL',
          base_price: '0',
          track_inventory: true,
          brand: 'Roly',
          mpn: code,
          variant_option_config: [
            { name: COLOR, style: 'color', values: colours },
            { name: SIZE, style: 'text', values: sizes },
          ],
          status: 'DRAFT',
          primary_creator_category_id: ids.colA,
        },
      },
      text: {
        create: {
          locale: 'sv',
          title: `Model ${code}`,
          description: `<p>Model ${code}</p>`,
          slug_base: `model-${code.toLowerCase()}`,
        },
      },
      variants: { create: creates, activate: [], deactivate: [], relink: [] },
      links: { add: [ids.colA, ids.colB], remove: [] },
      locks_new: [],
      ledger: {
        applied: { v: 1, product: null },
        applied_hash: 'c'.repeat(64),
      },
      issues: [],
      preview: { before: null, after: null },
    };
    return plan;
  };

  const updatePlan = (code: string, productId: string): ModelPlan => ({
    supplier_code: code,
    action: 'UPDATE',
    write: true,
    product_id: productId,
    variants: { create: [], activate: [], deactivate: [], relink: [] },
    links: { add: [], remove: [] },
    locks_new: [],
    ledger: {},
    issues: [],
    preview: { before: null, after: null },
  });

  const bystanderDigest = async () => {
    const parts: string[] = [];
    for (const [table, column] of [
      ['Product', 'creator_id'],
      ['CreatorCategory', 'creator_id'],
    ]) {
      const rows = await prisma.$queryRawUnsafe<
        { n: bigint; v: string | null }[]
      >(
        `SELECT count(*) AS n, max(xmin::text::bigint)::text AS v FROM "${table}" WHERE "${column}" = $1`,
        ids.creatorB,
      );
      parts.push(`${table}:${rows[0].n}:${rows[0].v ?? '0'}`);
    }
    for (const table of ['ProductVariant', 'ProductTranslation']) {
      const rows = await prisma.$queryRawUnsafe<
        { n: bigint; v: string | null }[]
      >(
        `SELECT count(*) AS n, max(xmin::text::bigint)::text AS v FROM "${table}" WHERE "product_id" = $1`,
        ids.productB,
      );
      parts.push(`${table}:${rows[0].n}:${rows[0].v ?? '0'}`);
    }
    return parts.join('|');
  };

  return {
    prisma,
    log,
    scope,
    reader,
    writer,
    categoryId: ids.category,
    collections: [ids.colA, ids.colB],
    foreignCollection: ids.colForeign,
    bystander: { creatorId: ids.creatorB, productId: ids.productB },
    seedModel,
    updatePlan,
    bystanderDigest,
    cleanup,
    close: () => prisma.$disconnect(),
  };
}
