import { MediaPurge, PURGE_CHECK_STATEMENT_TIMEOUT } from './media-purge';
import type { MediaStore } from '../media/media.types';
import type { PrismaService } from '../../../prisma/prisma.service';

// The reference check of an explicit media purge (PHASE5-DESIGN 14), with a
// fake database. Fix of the review finding "the purge misses colour
// pictures": a blob named in one of the store's products' option config
// (imageMap) or description is kept, and the check's reads carry a
// statement timeout.

const STORE = 'store-1';
const base = (h: string) => `uploads/presized/${STORE}/${h.repeat(64)}-p1`;

function world(opts: { productHits?: string[]; imageHits?: string[] } = {}) {
  const blobs = [
    { id: 'b1', key_base: base('a'), widths: [800], state: 'STORED' },
    { id: 'b2', key_base: base('b'), widths: [800], state: 'STORED' },
    { id: 'b3', key_base: base('c'), widths: [800], state: 'STORED' },
  ];
  const deleted: string[] = [];
  const sql: string[] = [];
  const order: string[] = [];
  const tx = {
    $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join('?');
      sql.push(text);
      if (text.includes('statement_timeout')) {
        order.push(`timeout:${String(values[0])}`);
        return Promise.resolve([]);
      }
      if (text.includes('"Product" p')) {
        order.push('products');
        return Promise.resolve(
          (opts.productHits ?? []).map((key_base) => ({ key_base })),
        );
      }
      order.push('models');
      return Promise.resolve([]);
    },
    productImage: {
      findMany: () => {
        order.push('images');
        return Promise.resolve(
          (opts.imageHits ?? []).map((b) => ({ url: `/${b}_w800.webp` })),
        );
      },
    },
    quoteRequestLine: { findMany: () => Promise.resolve([]) },
  };
  let served = false;
  const prisma = {
    supplierMediaBlob: {
      findMany: () => {
        if (served) return Promise.resolve([]);
        served = true;
        return Promise.resolve(blobs);
      },
      updateMany: () => Promise.resolve({ count: 1 }),
    },
    supplierMediaSource: { updateMany: () => Promise.resolve({ count: 0 }) },
    $transaction: (arg: unknown) =>
      typeof arg === 'function'
        ? (arg as (t: typeof tx) => Promise<unknown>)(tx)
        : Promise.all(arg as Promise<unknown>[]),
  };
  const media = {
    delete: (_store: string, key: string) => {
      deleted.push(key);
      return Promise.resolve('deleted' as const);
    },
  };
  const purge = new MediaPurge(
    prisma as unknown as PrismaService,
    media as unknown as MediaStore,
  );
  return { purge, deleted, sql, order };
}

const run = (w: ReturnType<typeof world>) =>
  w.purge.run({
    store_id: STORE,
    mode: 'all',
    now: new Date('2027-02-01T00:00:00Z'),
    signal: new AbortController().signal,
  });

describe('MediaPurge reference check', () => {
  it('keeps a blob named in a product option config or description of the store', async () => {
    const w = world({ productHits: [base('b')], imageHits: [base('a')] });
    const counts = await run(w);
    expect(counts.kept_referenced).toBe(2);
    expect(counts.deleted).toBe(1);
    expect(w.deleted).toEqual([`${base('c')}_w800.webp`]);
  });

  it("the product check is scoped to the store's creator and reads option config and descriptions", async () => {
    const w = world();
    await run(w);
    const productSql = w.sql.find((t) => t.includes('"Product" p'))!;
    expect(productSql).toContain('p."creator_id" = s."creator_id"');
    expect(productSql).toContain('"variant_option_config"::text');
    expect(productSql).toContain('"ProductTranslation"');
  });

  it('the statement timeout is set before any reference read', async () => {
    const w = world();
    await run(w);
    expect(w.order[0]).toBe(`timeout:${PURGE_CHECK_STATEMENT_TIMEOUT}`);
    expect(w.order).toEqual(
      expect.arrayContaining(['images', 'models', 'products']),
    );
  });

  it('a failed check deletes nothing', async () => {
    const w = world();
    (
      w.purge as unknown as { prisma: { $transaction: () => Promise<never> } }
    ).prisma.$transaction = () =>
      Promise.reject(new Error('canceling statement due to statement timeout'));
    await expect(run(w)).rejects.toThrow();
    expect(w.deleted).toEqual([]);
  });
});
