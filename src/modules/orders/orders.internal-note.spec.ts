import 'reflect-metadata';
import { ConfigService } from '@nestjs/config';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateOrderInternalNoteDto } from './dto/order.dto';
import { UserRole } from '@prisma/client';
import { OrdersService } from './orders.service';
import { PRISMA_GLOBAL_OMIT, PrismaService } from '../../prisma/prisma.service';
import { personalizationCoreArgs } from '../personalization/__fixtures__/personalization-service.factory';
import { PromotionsService } from '../promotions/promotions.service';
import { ShippingService } from '../shipping/shipping.service';
import { MailService } from '../mail/mail.service';
import { TaxService } from '../taxes/tax.service';
import { MarketsContextService } from '../markets/markets-context.service';
import { MarketPricingService } from '../markets/market-pricing.service';
import { B2bService } from '../b2b/b2b.service';
import type { SecurityAuditService } from '../security/security-audit.service';
import { forBuyer } from './buyer-order-view';
import { forGuest } from './guest-order-view';
import { forProvider } from './provider-order-view';
import {
  INTERNAL_NOTE_MAX,
  ORDER_INTERNAL_NOTE_OPT_IN,
  internalNoteActorLabel,
  internalNoteChange,
  internalNoteStampMatches,
  normalizeInternalNote,
  withInternalNoteFlag,
  withoutInternalNote,
} from './order-internal-note';

// M187: the staff-only internal note of an order. The endpoint (access,
// trim, length, optimistic conflict, timeline + audit without the text,
// no-change = no write) and the guarantee that no buyer / guest / provider
// payload ever carries the note.

type Fn = jest.Mock;

const ADMIN = { id: 'admin-1', email: 'admin@test', role: UserRole.ADMIN };
const CREATOR = { id: 'user-c1', email: 'c1@test', role: UserRole.CREATOR };
const PROVIDER = { id: 'user-p1', email: 'p1@test', role: UserRole.PROVIDER };

const STAMP = new Date('2026-12-14T10:00:00.000Z');
const NOTE = 'Weight 5 kg, 150 g';

/** The row the endpoint reads (its explicit select). */
const noteRow = (over: Record<string, unknown> = {}) => ({
  id: 'o1',
  order_number: 'MS-1',
  store_id: 's1',
  deleted_at: null,
  internal_note: null,
  internal_note_updated_at: null,
  internal_note_updated_by: null,
  ...over,
});

/** A full order row as findById / the lists read it (note opted in). */
const fullRow = (over: Record<string, unknown> = {}) => ({
  id: 'o1',
  order_number: 'MS-1',
  status: 'PENDING',
  total: 299,
  currency: 'SEK',
  customer_id: 'cust1',
  customer: { user_id: 'u-buyer', user: { email: 'b@x', status: 'ACTIVE' } },
  store_id: 's1',
  deleted_at: null,
  deleted_by: null,
  vat_validation: null,
  commission: { platform_amount: 30, provider_amount: 90, creator_amount: 100 },
  payouts: [],
  timeline: [
    { id: 't1', status: 'PENDING', note: null },
    { id: 't2', status: 'INTERNAL_NOTE', note: 'Internal note updated' },
  ],
  address: { id: 'a1' },
  market: null,
  internal_note: NOTE,
  internal_note_updated_at: STAMP,
  internal_note_updated_by: 'c1@test',
  items: [
    {
      id: 'i1',
      product_id: 'p1',
      variant_id: null,
      custom_product_id: null,
      quantity: 1,
      unit_price: 299,
      total_price: 299,
      provider_base_amount: 90,
      fulfiller_id: 'prov1',
      fulfiller_type: 'PROVIDER',
      custom_field_values: [],
      product: null,
      variant: null,
      custom_product: null,
    },
  ],
  ...over,
});

function makePrisma() {
  const prisma = {
    order: {
      findUnique: jest.fn((): Promise<unknown> => Promise.resolve(noteRow())),
      findMany: jest.fn((): Promise<unknown> => Promise.resolve([fullRow()])),
      count: jest.fn(() => Promise.resolve(1)),
      updateMany: jest.fn(() => Promise.resolve({ count: 1 })),
    },
    orderTimeline: { create: jest.fn(() => Promise.resolve({})) },
    customer: {
      findUnique: jest.fn(() =>
        Promise.resolve({ id: 'cust1', user: { store_id: 's1' } }),
      ),
    },
    provider: { findUnique: jest.fn(() => Promise.resolve({ id: 'prov1' })) },
    creator: {
      findUnique: jest.fn(
        (): Promise<unknown> =>
          Promise.resolve({ id: 'cr1', store: { id: 's1' } }),
      ),
    },
    $transaction: jest.fn(),
  };
  prisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) =>
    fn(prisma),
  );
  return prisma;
}

function build() {
  const prisma = makePrisma();
  const audit = { record: jest.fn(() => Promise.resolve()) };
  const service = new OrdersService(
    prisma as unknown as PrismaService,
    {} as PromotionsService,
    {} as ShippingService,
    {} as MailService,
    {} as TaxService,
    {} as MarketsContextService,
    {} as MarketPricingService,
    {} as ConfigService,
    {} as B2bService,
    ...personalizationCoreArgs(prisma as never),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    audit as unknown as SecurityAuditService,
  );
  return { service, prisma, audit };
}

const errorOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (e) {
    const err = e as { getStatus: () => number; getResponse: () => unknown };
    return { status: err.getStatus(), body: err.getResponse() };
  }
};

const noWrites = (prisma: ReturnType<typeof makePrisma>) => {
  expect(prisma.order.updateMany).not.toHaveBeenCalled();
  expect(prisma.orderTimeline.create).not.toHaveBeenCalled();
};

describe('internal note helpers', () => {
  it('normalizeInternalNote trims; empty / blank / null / non-string -> null', () => {
    expect(normalizeInternalNote('  Weight 5 kg \n')).toBe('Weight 5 kg');
    expect(normalizeInternalNote('   ')).toBeNull();
    expect(normalizeInternalNote('')).toBeNull();
    expect(normalizeInternalNote(null)).toBeNull();
    expect(normalizeInternalNote(undefined)).toBeNull();
    expect(normalizeInternalNote(5)).toBeNull();
  });

  it('internalNoteChange: set / changed / cleared / null', () => {
    expect(internalNoteChange(null, 'a')).toBe('set');
    expect(internalNoteChange('a', 'b')).toBe('changed');
    expect(internalNoteChange('a', null)).toBe('cleared');
    expect(internalNoteChange('a', 'a')).toBeNull();
    expect(internalNoteChange(null, null)).toBeNull();
  });

  it('internalNoteStampMatches compares ISO stamps and null', () => {
    expect(internalNoteStampMatches(undefined, STAMP)).toBe(true);
    expect(internalNoteStampMatches(STAMP.toISOString(), STAMP)).toBe(true);
    expect(internalNoteStampMatches('2026-12-14T10:00:00Z', STAMP)).toBe(true);
    expect(internalNoteStampMatches(null, null)).toBe(true);
    expect(internalNoteStampMatches(null, STAMP)).toBe(false);
    expect(internalNoteStampMatches(STAMP.toISOString(), null)).toBe(false);
    expect(internalNoteStampMatches('2026-12-14T10:00:00.001Z', STAMP)).toBe(
      false,
    );
    expect(internalNoteStampMatches('not a date', STAMP)).toBe(false);
  });

  it('withoutInternalNote strips only the three columns', () => {
    expect(
      withoutInternalNote({
        id: 'o1',
        internal_note: 'x',
        internal_note_updated_at: STAMP,
        internal_note_updated_by: 'a',
      }),
    ).toEqual({ id: 'o1' });
    const plain = { id: 'o1' };
    expect(withoutInternalNote(plain)).toBe(plain);
    expect(withoutInternalNote(null)).toBeNull();
  });

  it('withInternalNoteFlag and the actor label', () => {
    expect(withInternalNoteFlag({ internal_note: 'x' }).has_internal_note).toBe(
      true,
    );
    expect(
      withInternalNoteFlag({ internal_note: null }).has_internal_note,
    ).toBe(false);
    expect(withInternalNoteFlag({}).has_internal_note).toBe(false);
    expect(internalNoteActorLabel(CREATOR)).toBe('c1@test');
    expect(internalNoteActorLabel({ ...CREATOR, email: '' })).toBe(
      'creator:user-c1',
    );
    // A platform admin is never shown by personal email to the store owner.
    expect(internalNoteActorLabel(ADMIN)).toBe('Platform admin');
  });

  it('the three columns are globally omitted; the opt-in brings them back', () => {
    expect(PRISMA_GLOBAL_OMIT.order).toMatchObject({
      internal_note: true,
      internal_note_updated_at: true,
      internal_note_updated_by: true,
    });
    expect(ORDER_INTERNAL_NOTE_OPT_IN).toEqual({
      internal_note: false,
      internal_note_updated_at: false,
      internal_note_updated_by: false,
    });
  });
});

describe('OrdersService.updateInternalNote', () => {
  it('sets a trimmed note: CAS update, timeline without the text, audit "set"', async () => {
    const b = build();
    const res = await b.service.updateInternalNote(
      'o1',
      `  ${NOTE}  `,
      null,
      CREATOR,
    );
    expect(res).toMatchObject({
      internal_note: NOTE,
      internal_note_updated_by: 'c1@test',
    });
    expect(res.internal_note_updated_at).toBeInstanceOf(Date);
    expect(Object.keys(res).sort()).toEqual([
      'internal_note',
      'internal_note_updated_at',
      'internal_note_updated_by',
    ]);

    const update = (b.prisma.order.updateMany as Fn).mock.calls[0][0];
    expect(update.where).toEqual({ id: 'o1', internal_note_updated_at: null });
    expect(update.data).toMatchObject({
      internal_note: NOTE,
      internal_note_updated_by: 'c1@test',
    });

    const tl = (b.prisma.orderTimeline.create as Fn).mock.calls[0][0].data;
    expect(tl).toEqual({
      order_id: 'o1',
      status: 'INTERNAL_NOTE',
      note: 'Internal note updated',
      actor: 'creator:user-c1',
    });
    expect(b.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'order.internal_note',
        targetId: 'o1',
        targetLabel: 'MS-1',
        fields: ['internal_note: set'],
      }),
    );
    expect(JSON.stringify((b.audit.record as Fn).mock.calls)).not.toContain(
      'Weight',
    );
  });

  it('changes an existing note when the stamp matches (audit "changed")', async () => {
    const b = build();
    b.prisma.order.findUnique.mockResolvedValueOnce(
      noteRow({
        internal_note: 'old',
        internal_note_updated_at: STAMP,
        internal_note_updated_by: 'x@test',
      }),
    );
    const res = await b.service.updateInternalNote(
      'o1',
      NOTE,
      STAMP.toISOString(),
      ADMIN,
    );
    expect(res.internal_note).toBe(NOTE);
    expect(res.internal_note_updated_by).toBe('Platform admin');
    expect((b.prisma.order.updateMany as Fn).mock.calls[0][0].where).toEqual({
      id: 'o1',
      internal_note_updated_at: STAMP,
    });
    expect(b.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ fields: ['internal_note: changed'] }),
    );
  });

  it('empty / blank text clears the note: timeline "Internal note cleared", audit "cleared"', async () => {
    const b = build();
    b.prisma.order.findUnique.mockResolvedValueOnce(
      noteRow({ internal_note: NOTE, internal_note_updated_at: STAMP }),
    );
    const res = await b.service.updateInternalNote(
      'o1',
      '   ',
      undefined,
      CREATOR,
    );
    expect(res.internal_note).toBeNull();
    expect(
      (b.prisma.order.updateMany as Fn).mock.calls[0][0].data.internal_note,
    ).toBeNull();
    expect(
      (b.prisma.orderTimeline.create as Fn).mock.calls[0][0].data.note,
    ).toBe('Internal note cleared');
    expect(b.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ fields: ['internal_note: cleared'] }),
    );
  });

  it('no change (same text after trim, or clearing an empty note) writes nothing', async () => {
    const b = build();
    b.prisma.order.findUnique.mockResolvedValueOnce(
      noteRow({
        internal_note: NOTE,
        internal_note_updated_at: STAMP,
        internal_note_updated_by: 'c1@test',
      }),
    );
    const res = await b.service.updateInternalNote(
      'o1',
      ` ${NOTE} `,
      undefined,
      CREATOR,
    );
    expect(res).toEqual({
      internal_note: NOTE,
      internal_note_updated_at: STAMP,
      internal_note_updated_by: 'c1@test',
    });
    await b.service.updateInternalNote('o1', null, null, CREATOR);
    noWrites(b.prisma);
    expect(b.audit.record).not.toHaveBeenCalled();
  });

  it('400 ORDER_NOTE_TOO_LONG past 2000 characters (after trim); exactly 2000 is fine', async () => {
    const b = build();
    const err = await errorOf(
      b.service.updateInternalNote(
        'o1',
        'x'.repeat(INTERNAL_NOTE_MAX + 1),
        undefined,
        CREATOR,
      ),
    );
    expect(err).toEqual({
      status: 400,
      body: expect.objectContaining({
        code: 'ORDER_NOTE_TOO_LONG',
        params: { max: 2000 },
      }),
    });
    noWrites(b.prisma);
    await b.service.updateInternalNote(
      'o1',
      `  ${'x'.repeat(INTERNAL_NOTE_MAX)}  `,
      undefined,
      CREATOR,
    );
    expect(b.prisma.order.updateMany).toHaveBeenCalledTimes(1);
  });

  it('409 ORDER_NOTE_CHANGED when the expected stamp is stale, and when the CAS loses a race', async () => {
    const b = build();
    b.prisma.order.findUnique.mockResolvedValueOnce(
      noteRow({ internal_note: 'other', internal_note_updated_at: STAMP }),
    );
    // The client loaded "no note" but someone added one meanwhile.
    let err = await errorOf(
      b.service.updateInternalNote('o1', NOTE, null, CREATOR),
    );
    expect(err).toEqual({
      status: 409,
      body: expect.objectContaining({ code: 'ORDER_NOTE_CHANGED' }),
    });
    noWrites(b.prisma);

    // The stamp matched at read time, a concurrent save won the write.
    b.prisma.order.updateMany.mockResolvedValueOnce({ count: 0 });
    err = await errorOf(
      b.service.updateInternalNote('o1', NOTE, null, CREATOR),
    );
    expect(err).toEqual({
      status: 409,
      body: expect.objectContaining({ code: 'ORDER_NOTE_CHANGED' }),
    });
    expect(b.prisma.orderTimeline.create).not.toHaveBeenCalled();
    expect(b.audit.record).not.toHaveBeenCalled();
  });

  it('a creator may only edit orders of their own store (foreign / no store -> 404); admin any', async () => {
    const b = build();
    b.prisma.order.findUnique.mockResolvedValue(noteRow({ store_id: 's2' }));
    let err = await errorOf(
      b.service.updateInternalNote('o1', NOTE, undefined, CREATOR),
    );
    expect(err).toEqual({
      status: 404,
      body: expect.objectContaining({ code: 'ORDER_NOT_FOUND' }),
    });
    b.prisma.creator.findUnique.mockResolvedValueOnce({
      id: 'cr1',
      store: null,
    });
    err = await errorOf(
      b.service.updateInternalNote('o1', NOTE, undefined, CREATOR),
    );
    expect(err?.status).toBe(404);
    noWrites(b.prisma);

    await b.service.updateInternalNote('o1', NOTE, undefined, ADMIN);
    expect(b.prisma.order.updateMany).toHaveBeenCalledTimes(1);
  });

  it('unknown order -> 404; other roles never reach the order', async () => {
    const b = build();
    b.prisma.order.findUnique.mockResolvedValueOnce(null);
    expect(
      (
        await errorOf(
          b.service.updateInternalNote('nope', NOTE, undefined, ADMIN),
        )
      )?.status,
    ).toBe(404);
    const err = await errorOf(
      b.service.updateInternalNote('o1', NOTE, undefined, PROVIDER),
    );
    expect(err?.status).toBe(404);
    expect(b.prisma.order.findUnique).toHaveBeenCalledTimes(1);
  });

  it('409 ORDER_DELETED on a trashed order; nothing is written', async () => {
    const b = build();
    b.prisma.order.findUnique.mockResolvedValueOnce(
      noteRow({ deleted_at: new Date() }),
    );
    const err = await errorOf(
      b.service.updateInternalNote('o1', NOTE, undefined, CREATOR),
    );
    expect(err).toEqual({
      status: 409,
      body: expect.objectContaining({ code: 'ORDER_DELETED' }),
    });
    noWrites(b.prisma);
  });

  it('reads the note with an explicit select (the columns are globally omitted)', async () => {
    const b = build();
    await b.service.updateInternalNote('o1', NOTE, undefined, ADMIN);
    expect(
      (b.prisma.order.findUnique as Fn).mock.calls[0][0].select,
    ).toMatchObject({
      internal_note: true,
      internal_note_updated_at: true,
      internal_note_updated_by: true,
    });
  });
});

describe('who reads the internal note', () => {
  const noNoteFields = (row: Record<string, unknown>) => {
    expect(row).not.toHaveProperty('internal_note');
    expect(row).not.toHaveProperty('internal_note_updated_at');
    expect(row).not.toHaveProperty('internal_note_updated_by');
    expect(JSON.stringify(row)).not.toContain(NOTE);
  };
  const hasNoNote = (payload: unknown) => {
    const json = JSON.stringify(payload);
    expect(json).not.toContain('internal_note');
    expect(json).not.toContain(NOTE);
    expect(json).not.toContain('INTERNAL_NOTE');
  };

  it('GET /orders/:id as ADMIN and as the store-owning CREATOR: the three fields', async () => {
    const b = build();
    b.prisma.order.findUnique.mockResolvedValue(fullRow());
    const asAdmin = (await b.service.findById(
      'o1',
      ADMIN.id,
      UserRole.ADMIN,
    )) as Record<string, unknown>;
    expect(asAdmin).toMatchObject({
      internal_note: NOTE,
      internal_note_updated_at: STAMP,
      internal_note_updated_by: 'c1@test',
    });
    const asCreator = (await b.service.findById(
      'o1',
      CREATOR.id,
      UserRole.CREATOR,
    )) as Record<string, unknown>;
    expect(asCreator).toMatchObject({
      internal_note: NOTE,
      internal_note_updated_at: STAMP,
      internal_note_updated_by: 'c1@test',
    });
    // The staff read opts the globally omitted columns back in (M190: the
    // terms acceptance too).
    expect((b.prisma.order.findUnique as Fn).mock.calls[0][0].omit).toEqual({
      ...ORDER_INTERNAL_NOTE_OPT_IN,
      terms_acceptance: false,
    });
  });

  it('GET /orders/:id as a CREATOR fulfilling a line of a foreign store: no note', async () => {
    const b = build();
    b.prisma.order.findUnique.mockResolvedValue(
      fullRow({
        store_id: 's2',
        items: [
          {
            ...fullRow().items[0],
            fulfiller_id: 'cr1',
            fulfiller_type: 'CREATOR',
          },
        ],
      }),
    );
    const res = await b.service.findById('o1', CREATOR.id, UserRole.CREATOR);
    expect(res).not.toHaveProperty('internal_note');
    expect(res).not.toHaveProperty('internal_note_updated_at');
    expect(res).not.toHaveProperty('internal_note_updated_by');
    // Not even the fact that a note exists: its timeline rows are dropped.
    const timeline = (res as { timeline: { status: string }[] }).timeline;
    expect(timeline.map((r) => r.status)).toEqual(['PENDING']);
  });

  it('GET /orders/:id as the buying CUSTOMER (and the guest view on top): no note, no note timeline row', async () => {
    const b = build();
    b.prisma.order.findUnique.mockResolvedValue(fullRow());
    const res = await b.service.findById('o1', 'u-buyer', UserRole.CUSTOMER);
    hasNoNote(res);
    hasNoNote(forGuest(res));
    expect((res as { timeline: unknown[] }).timeline).toHaveLength(1);
  });

  it('GET /orders/:id as PROVIDER: no note', async () => {
    const b = build();
    b.prisma.order.findUnique.mockResolvedValue(fullRow());
    const res = await b.service.findById('o1', PROVIDER.id, UserRole.PROVIDER);
    hasNoNote(res);
  });

  it('GET /orders/my never opts the note in, and strips it even if present', async () => {
    const b = build();
    const res = await b.service.findByCustomer('u-buyer');
    const args = (b.prisma.order.findMany as Fn).mock.calls[0][0];
    expect(args.omit).toBeUndefined();
    hasNoNote(res);
  });

  it('provider list: no note', async () => {
    const b = build();
    const res = await b.service.findByRole(PROVIDER.id, UserRole.PROVIDER);
    expect(
      (b.prisma.order.findMany as Fn).mock.calls[0][0].omit,
    ).toBeUndefined();
    hasNoNote(res);
  });

  it('creator and admin lists: opt in and flag has_internal_note', async () => {
    const b = build();
    b.prisma.order.findMany.mockResolvedValueOnce([
      fullRow(),
      fullRow({ id: 'o2', internal_note: null }),
    ]);
    const creatorList = (await b.service.findByRole(
      CREATOR.id,
      UserRole.CREATOR,
    )) as { data: Record<string, unknown>[] };
    expect((b.prisma.order.findMany as Fn).mock.calls[0][0].omit).toEqual(
      ORDER_INTERNAL_NOTE_OPT_IN,
    );
    expect(creatorList.data.map((o) => o.has_internal_note)).toEqual([
      true,
      false,
    ]);
    // Lists carry only the flag, never the note text or its stamps.
    for (const row of creatorList.data) noNoteFields(row);

    const adminList = (await b.service.findAll()) as {
      data: Record<string, unknown>[];
    };
    expect((b.prisma.order.findMany as Fn).mock.calls[1][0].omit).toEqual(
      ORDER_INTERNAL_NOTE_OPT_IN,
    );
    expect(adminList.data[0].has_internal_note).toBe(true);
    for (const row of adminList.data) noNoteFields(row);
  });

  it('pure views: forBuyer, forGuest and forProvider drop the note', () => {
    const row = fullRow();
    hasNoNote(forBuyer(row));
    hasNoNote(forGuest({ ...row, timeline: [] }));
    expect(forProvider(row, 'prov1', 90)).not.toHaveProperty('internal_note');
  });
});

describe('UpdateOrderInternalNoteDto', () => {
  const check = async (body: Record<string, unknown>) => {
    const errs = await validate(
      plainToInstance(UpdateOrderInternalNoteDto, body),
    );
    return errs.map((e) => e.property);
  };

  it('accepts a string or null note, with an optional ISO / null stamp', async () => {
    expect(await check({ internal_note: NOTE })).toEqual([]);
    expect(await check({ internal_note: null })).toEqual([]);
    expect(
      await check({ internal_note: '', expected_updated_at: null }),
    ).toEqual([]);
    expect(
      await check({
        internal_note: NOTE,
        expected_updated_at: STAMP.toISOString(),
      }),
    ).toEqual([]);
  });

  it('rejects a missing / non-string note and a non-ISO stamp', async () => {
    expect(await check({})).toEqual(['internal_note']);
    expect(await check({ internal_note: 5 })).toEqual(['internal_note']);
    expect(
      await check({ internal_note: NOTE, expected_updated_at: 'yesterday' }),
    ).toEqual(['expected_updated_at']);
  });
});
