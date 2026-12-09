/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- recorded statements are untyped */
/*
 * The owner side of the pending list (plans/namez-business/
 * PHASE3-DESIGN.md, section 8.3): own table, bounded by the connection,
 * never the private amount a proposal was computed from.
 */
import { Prisma } from '@prisma/client';
import { PrismaPendingPriceStore } from './pending.store';
import { fakePrisma, stringsOf } from './pricing-fakes.mockspec';
import {
  PENDING_DECIDE_MAX_SKUS,
  PENDING_PAGE_LIMIT_MAX,
} from './pricing.constants';

const D = (text: string) => new Prisma.Decimal(text);
const AT = new Date('2026-12-09T10:00:00.000Z');

const stored = (sku: string, over: Record<string, unknown> = {}) => ({
  id: `id-${sku}`,
  supplier_sku: sku,
  model_code: 'M1',
  currency: 'SEK',
  old_amount: D('76'),
  new_amount: D('113'),
  change_pct: D('48.68'),
  status: 'PENDING',
  run_id: 'run-1',
  decided_by: null,
  decided_at: null,
  created_at: AT,
  updated_at: AT,
  ...over,
});

describe('PrismaPendingPriceStore', () => {
  it('list: newest change first in a total order, paged, sale prices as text', async () => {
    const db = fakePrisma({
      'supplierPendingPrice.count': () => 120,
      'supplierPendingPrice.findMany': () => [
        stored('A'),
        stored('B', { status: 'MYSTERY', change_pct: D('-20') }),
      ],
    });
    const out = await new PrismaPendingPriceStore(db.prisma).list({
      connection_id: 'conn-1',
      status: 'PENDING',
      page: 3,
      limit: 50,
    });
    expect(out.total).toBe(120);
    expect(out.rows[0]).toEqual({
      id: 'id-A',
      supplier_sku: 'A',
      model_code: 'M1',
      currency: 'SEK',
      old_amount: '76.00',
      new_amount: '113.00',
      change_pct: '48.68',
      status: 'PENDING',
      run_id: 'run-1',
      decided_by: null,
      decided_at: null,
      created_at: AT,
      updated_at: AT,
    });
    // An unknown status word is shown as closed, never as open.
    expect(out.rows[1].status).toBe('SUPERSEDED');
    expect(out.rows[1].change_pct).toBe('-20.00');

    const read = db.of('supplierPendingPrice', 'findMany')[0].args;
    expect(read.where).toEqual({ connection_id: 'conn-1', status: 'PENDING' });
    expect(read.orderBy).toEqual([
      { updated_at: 'desc' },
      { supplier_sku: 'asc' },
      { id: 'asc' },
    ]);
    expect(read.skip).toBe(100);
    expect(read.take).toBe(50);
    expect(db.of('supplierPendingPrice', 'count')[0].args.where).toEqual(
      read.where,
    );
  });

  it('the select is an explicit list of the public columns, and no row carries anything else', async () => {
    const db = fakePrisma({
      'supplierPendingPrice.count': () => 1,
      'supplierPendingPrice.findMany': () => [stored('A')],
    });
    const out = await new PrismaPendingPriceStore(db.prisma).list({
      connection_id: 'conn-1',
      status: null,
      page: 1,
      limit: 10,
    });
    const columns = [
      'change_pct',
      'created_at',
      'currency',
      'decided_at',
      'decided_by',
      'id',
      'model_code',
      'new_amount',
      'old_amount',
      'run_id',
      'status',
      'supplier_sku',
      'updated_at',
    ];
    const select = db.of('supplierPendingPrice', 'findMany')[0].args.select;
    expect(Object.keys(select as object).sort()).toEqual(columns);
    expect(Object.keys(out.rows[0]).sort()).toEqual(columns);
    expect(stringsOf(out).some((s) => /base/.test(s))).toBe(false);
    // Every status: no filter on it.
    expect(db.of('supplierPendingPrice', 'findMany')[0].args.where).toEqual({
      connection_id: 'conn-1',
    });
  });

  it('list clamps the page and the limit, and answers nothing for an unknown status', async () => {
    const db = fakePrisma({
      'supplierPendingPrice.count': () => 0,
      'supplierPendingPrice.findMany': () => [],
    });
    const store = new PrismaPendingPriceStore(db.prisma);
    await store.list({
      connection_id: 'conn-1',
      status: null,
      page: -4,
      limit: 100_000,
    });
    const read = db.of('supplierPendingPrice', 'findMany')[0].args;
    expect(read.skip).toBe(0);
    expect(read.take).toBe(PENDING_PAGE_LIMIT_MAX);

    db.calls.length = 0;
    expect(
      await store.list({
        connection_id: 'conn-1',
        status: 'NOPE' as never,
        page: 1,
        limit: 10,
      }),
    ).toEqual({ rows: [], total: 0 });
    expect(db.calls).toHaveLength(0);
  });

  it('counts by status, known words only', async () => {
    const db = fakePrisma({
      'supplierPendingPrice.groupBy': () => [
        { status: 'PENDING', _count: { _all: 4 } },
        { status: 'APPLIED', _count: { _all: 9 } },
        { status: 'WEIRD', _count: { _all: 1 } },
      ],
    });
    expect(
      await new PrismaPendingPriceStore(db.prisma).counts('conn-1'),
    ).toEqual({ PENDING: 4, APPLIED: 9 });
    expect(db.calls[0].args.where).toEqual({ connection_id: 'conn-1' });
  });

  it('decide: only rows that still wait, of this connection, for the named item codes', async () => {
    const db = fakePrisma({
      'supplierPendingPrice.updateMany': () => ({ count: 2 }),
    });
    const store = new PrismaPendingPriceStore(db.prisma);
    const n = await store.decide({
      connection_id: 'conn-1',
      skus: ['A', 'B', 'A', ''],
      decision: 'approve',
      user_id: 'user-1',
    });
    expect(n).toBe(2);
    expect(db.calls[0].args).toEqual({
      where: {
        connection_id: 'conn-1',
        status: 'PENDING',
        supplier_sku: { in: ['A', 'B'] },
      },
      data: {
        status: 'APPROVED',
        decided_by: 'user-1',
        decided_at: expect.any(Date),
      },
    });

    db.calls.length = 0;
    await store.decide({
      connection_id: 'conn-1',
      skus: 'all',
      decision: 'reject',
      user_id: null,
    });
    expect(db.calls[0].args.where).toEqual({
      connection_id: 'conn-1',
      status: 'PENDING',
    });
    expect(db.calls[0].args.data.status).toBe('REJECTED');
  });

  it('decide refuses what it does not know: nothing is sent', async () => {
    const db = fakePrisma();
    const store = new PrismaPendingPriceStore(db.prisma);
    expect(
      await store.decide({
        connection_id: 'conn-1',
        skus: [],
        decision: 'approve',
        user_id: null,
      }),
    ).toBe(0);
    expect(
      await store.decide({
        connection_id: 'conn-1',
        skus: 'everything' as never,
        decision: 'approve',
        user_id: null,
      }),
    ).toBe(0);
    expect(
      await store.decide({
        connection_id: 'conn-1',
        skus: 'all',
        decision: 'apply' as never,
        user_id: null,
      }),
    ).toBe(0);
    expect(db.calls).toHaveLength(0);
  });

  it('decide names at most the allowed number of item codes', async () => {
    const db = fakePrisma({
      'supplierPendingPrice.updateMany': () => ({ count: 0 }),
    });
    await new PrismaPendingPriceStore(db.prisma).decide({
      connection_id: 'conn-1',
      skus: Array.from(
        { length: PENDING_DECIDE_MAX_SKUS + 50 },
        (_x, i) => `S${i}`,
      ),
      decision: 'approve',
      user_id: null,
    });
    expect(db.calls[0].args.where.supplier_sku.in).toHaveLength(
      PENDING_DECIDE_MAX_SKUS,
    );
  });
});
