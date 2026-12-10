import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import {
  ApplyLockTimeoutError,
  type ApplyTxRunner,
} from '../apply/apply.types';
import { PrismaStockShopWriter } from './stock-shop-writer';
import type { StockShopTarget, StockWriteScope } from './stock.types';

/*
 * The shop write of a stock run against an in-memory double (PHASE4-DESIGN
 * 3.4): two reads per batch, one transaction per product with a difference,
 * one updateMany per distinct value bounded by the product, only
 * stock_quantity, the skip rules and the lock-timeout retry.
 */

interface Variant {
  id: string;
  product_id: string;
  stock_quantity: number | null;
}
interface Product {
  id: string;
  creator_id: string;
  track_inventory: boolean;
  status: string;
}

const SCOPE: StockWriteScope = {
  run_id: 'run-1',
  owner: 'runner-1',
  connection_id: 'conn-1',
  store_id: 'store-1',
  creator_id: 'creator-1',
};

function setup(lockFailures = 0) {
  const products: Product[] = [
    { id: 'p-1', creator_id: 'creator-1', track_inventory: true, status: 'PUBLISHED' },
    { id: 'p-2', creator_id: 'creator-1', track_inventory: true, status: 'DRAFT' },
    { id: 'p-3', creator_id: 'creator-1', track_inventory: false, status: 'PUBLISHED' },
    { id: 'p-4', creator_id: 'creator-1', track_inventory: true, status: 'ARCHIVED' },
    { id: 'p-x', creator_id: 'creator-2', track_inventory: true, status: 'PUBLISHED' },
  ];
  const variants: Variant[] = [
    { id: 'v-1a', product_id: 'p-1', stock_quantity: 5 },
    { id: 'v-1b', product_id: 'p-1', stock_quantity: null },
    { id: 'v-1c', product_id: 'p-1', stock_quantity: 7 },
    { id: 'v-2a', product_id: 'p-2', stock_quantity: null },
    { id: 'v-3a', product_id: 'p-3', stock_quantity: 1 },
    { id: 'v-4a', product_id: 'p-4', stock_quantity: 1 },
    { id: 'v-xa', product_id: 'p-x', stock_quantity: 1 },
  ];
  const calls: string[] = [];
  const updates: { where: unknown; data: Record<string, unknown> }[] = [];
  let failures = lockFailures;
  const inIds = (where: { id?: { in?: string[] } }) => where.id?.in ?? [];
  const prisma = {
    productVariant: {
      findMany: async (args: { where: { id: { in: string[] } } }) => {
        calls.push('productVariant.findMany');
        return variants
          .filter((v) => inIds(args.where).includes(v.id))
          .map((v) => ({ ...v }));
      },
    },
    product: {
      findMany: async (args: {
        where: { id: { in: string[] }; creator_id: string };
      }) => {
        calls.push('product.findMany');
        return products
          .filter(
            (p) =>
              inIds(args.where).includes(p.id) &&
              p.creator_id === args.where.creator_id,
          )
          .map(({ id, track_inventory, status }) => ({
            id,
            track_inventory,
            status,
          }));
      },
    },
  } as unknown as PrismaService;
  const txClient = {
    productVariant: {
      updateMany: async (args: {
        where: { product_id: string; id: { in: string[] } };
        data: Record<string, unknown>;
      }) => {
        calls.push('tx.productVariant.updateMany');
        updates.push(args);
        let count = 0;
        for (const v of variants) {
          if (
            v.product_id === args.where.product_id &&
            args.where.id.in.includes(v.id)
          ) {
            v.stock_quantity = args.data.stock_quantity as number | null;
            count += 1;
          }
        }
        return { count };
      },
    },
  } as unknown as Prisma.TransactionClient;
  const tx = {
    run: async <T>(
      _scope: unknown,
      fn: (t: Prisma.TransactionClient) => Promise<T>,
    ): Promise<T> => {
      calls.push('tx');
      if (failures > 0) {
        failures -= 1;
        throw new ApplyLockTimeoutError();
      }
      return fn(txClient);
    },
  } as unknown as ApplyTxRunner;
  const sleeps: number[] = [];
  const writer = new PrismaStockShopWriter(prisma, tx, async (ms) => {
    sleeps.push(ms);
  });
  return { writer, variants, calls, updates, sleeps };
}

const t = (
  variant_id: string,
  target: number | null,
  model_code = 'M1',
): StockShopTarget => ({
  supplier_sku: `sku-${variant_id}`,
  model_code,
  variant_id,
  target,
});

const opts = { pauseMs: 50, signal: new AbortController().signal };

describe('PrismaStockShopWriter', () => {
  it('writes only the differences, one updateMany per distinct value, only stock_quantity', async () => {
    const { writer, variants, calls, updates } = setup();
    const res = await writer.writeBatch(
      SCOPE,
      [t('v-1a', 5), t('v-1b', 9), t('v-1c', 9), t('v-2a', null, 'M2')],
      opts,
    );
    expect(variants.find((v) => v.id === 'v-1b')?.stock_quantity).toBe(9);
    expect(variants.find((v) => v.id === 'v-1c')?.stock_quantity).toBe(9);
    // v-1a already right, v-2a already null: not written.
    expect(updates).toEqual([
      {
        where: { product_id: 'p-1', id: { in: ['v-1b', 'v-1c'] } },
        data: { stock_quantity: 9 },
      },
    ]);
    for (const u of updates) expect(Object.keys(u.data)).toEqual(['stock_quantity']);
    expect(calls).toEqual([
      'productVariant.findMany',
      'product.findMany',
      'tx',
      'tx.productVariant.updateMany',
    ]);
    expect(res).toMatchObject({
      models_read: 2,
      models_written: 1,
      variants_written: 2,
      published_product_ids: ['p-1'],
      skipped_gone: 0,
    });
  });

  it('steady state: two reads, no transaction', async () => {
    const { writer, calls } = setup();
    const res = await writer.writeBatch(
      SCOPE,
      [t('v-1a', 5), t('v-1b', null), t('v-1c', 7)],
      opts,
    );
    expect(calls).toEqual(['productVariant.findMany', 'product.findMany']);
    expect(res.models_written).toBe(0);
  });

  it('a draft is written but not reported as published; one transaction per product with a pause between', async () => {
    const { writer, calls, sleeps } = setup();
    const res = await writer.writeBatch(
      SCOPE,
      [t('v-1a', 1), t('v-2a', 3, 'M2')],
      opts,
    );
    expect(calls.filter((c) => c === 'tx')).toHaveLength(2);
    expect(sleeps).toEqual([50]);
    expect(res.published_product_ids).toEqual(['p-1']);
    expect(res.models_written).toBe(2);
  });

  it('skips tracking off, archived, another store, and gone rows', async () => {
    const { writer, updates } = setup();
    const res = await writer.writeBatch(
      SCOPE,
      [
        t('v-3a', 9, 'M3'),
        t('v-4a', 9, 'M4'),
        t('v-xa', 9, 'MX'),
        t('v-gone', 9, 'M5'),
      ],
      opts,
    );
    expect(updates).toEqual([]);
    expect(res.skipped_tracking_off).toEqual(['M3']);
    // Archived + other store + missing variant.
    expect(res.skipped_gone).toBe(3);
  });

  it('a lock timeout is retried once after 2 s; a second one is reported', async () => {
    const once = setup(1);
    const ok = await once.writer.writeBatch(SCOPE, [t('v-1a', 1)], opts);
    expect(ok.models_written).toBe(1);
    expect(once.sleeps).toEqual([2000]);

    const twice = setup(2);
    const res = await twice.writer.writeBatch(SCOPE, [t('v-1a', 1)], opts);
    expect(res.models_written).toBe(0);
    expect(res.lock_timeouts).toEqual(['M1']);
    expect(twice.variants[0].stock_quantity).toBe(5);
  });

  it('stops between products on an abort', async () => {
    const { writer, calls } = setup();
    const ctrl = new AbortController();
    ctrl.abort('shutdown');
    const res = await writer.writeBatch(
      SCOPE,
      [t('v-1a', 1), t('v-2a', 3, 'M2')],
      { pauseMs: 0, signal: ctrl.signal },
    );
    expect(calls).not.toContain('tx');
    expect(res.models_written).toBe(0);
  });

  it('refuses a batch of more than 25 models', async () => {
    const { writer } = setup();
    const many = Array.from({ length: 26 }, (_, i) => t('v-1a', 1, `M${i}`));
    await expect(writer.writeBatch(SCOPE, many, opts)).rejects.toThrow(
      RangeError,
    );
  });
});
