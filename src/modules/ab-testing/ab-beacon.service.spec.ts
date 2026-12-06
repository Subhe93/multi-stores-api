import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { abVariant } from '@multi-stores/core/ab-testing';
import { abVisitorHash } from './ab-beacon.service';
import {
  AB_DAILY_VISITOR_CAP,
  AB_NEW_VISITORS_PER_IP_HOUR,
} from './ab-testing.constants';
import { AbBeaconDto } from './dto/beacon.dto';
import { IDS, p2002, setApp } from './ab-fake-db.mockspec';
import {
  ADMIN,
  META,
  buildAb,
  codeOf,
  visitorIds,
  type AbHarness,
} from './ab-harness.mockspec';

jest.mock('../storefront/storefront.service', () => ({
  resolveProductTargetBySlug: jest.fn(),
}));

const HOUR_MS = 60 * 60 * 1000;

async function running() {
  const h = buildAb();
  const exp = await h.createRunning();
  const [a] = visitorIds(exp.id, 'A', 1);
  const [b] = visitorIds(exp.id, 'B', 1);
  return { h, exp, a, b };
}

const send = (
  h: AbHarness,
  body: {
    experiment_id: string;
    vid: string;
    event: AbBeaconDto['event'];
    product_id?: string;
  },
  meta: { ip: string | null; userAgent: string | null } = META,
  slug = 'alpha',
) => h.beacon.record(slug, body as AbBeaconDto, meta);

describe('AbBeaconService: counting', () => {
  it('counts a visitor once, in the variant the SERVER computes', async () => {
    const { h, exp, a, b } = await running();
    expect(
      await send(h, { experiment_id: exp.id, vid: a, event: 'visitor' }),
    ).toBe('counted');
    expect(
      await send(h, { experiment_id: exp.id, vid: b, event: 'visitor' }),
    ).toBe('counted');
    expect(h.totals(exp.id)).toMatchObject({
      A: { visitors: 1 },
      B: { visitors: 1 },
    });
    // The same visitor again, any number of times: still one.
    for (let i = 0; i < 5; i++) {
      expect(
        await send(h, { experiment_id: exp.id, vid: a, event: 'visitor' }),
      ).toBe('duplicate');
    }
    expect(h.totals(exp.id).A.visitors).toBe(1);
    expect(h.db.abExperimentDaily).toHaveLength(2);
  });

  it('a variant forged by the client has no effect (the body has no such field)', async () => {
    const { h, exp, a } = await running();
    expect(abVariant(a, exp.id, 50)).toBe('A');
    await send(h, {
      experiment_id: exp.id,
      vid: a,
      event: 'visitor',
      variant: 'B',
      v: 'B',
    } as never);
    expect(h.totals(exp.id)).toMatchObject({
      A: { visitors: 1 },
      B: { visitors: 0 },
    });
    // And the global ValidationPipe refuses the unknown field outright.
    const errors = await validate(
      plainToInstance(AbBeaconDto, {
        experiment_id: exp.id,
        vid: a,
        event: 'visitor',
        variant: 'B',
      }),
      { whitelist: true, forbidNonWhitelisted: true },
    );
    expect(errors.map((e) => e.property)).toEqual(['variant']);
  });

  it('stores nothing but a keyed hash of the visitor id: no id, no IP, no user agent', async () => {
    const { h, exp, a } = await running();
    await send(h, { experiment_id: exp.id, vid: a, event: 'visitor' });
    const salt = h.db.abExperiment[0].visitor_salt as string;
    expect(h.db.abVisitorEvent).toHaveLength(1);
    const row = h.db.abVisitorEvent[0];
    expect(Object.keys(row).sort()).toEqual(
      ['created_at', 'event', 'experiment_id', 'visitor_hash'].sort(),
    );
    expect(row.visitor_hash).toBe(abVisitorHash(salt, a));
    expect(row.visitor_hash).toMatch(/^[0-9a-f]{32}$/);
    const stored = JSON.stringify([
      h.db.abVisitorEvent,
      h.db.abExperimentDaily,
    ]);
    expect(stored).not.toContain(a);
    expect(stored).not.toContain(META.ip);
    expect(stored).not.toContain('Mozilla');
    // Another experiment hashes the same visitor differently (per-experiment key).
    expect(abVisitorHash('other-salt', a)).not.toBe(row.visitor_hash);
  });

  it('add_to_cart and checkout_started: once each, only after a counted visitor, only for an experiment product', async () => {
    const { h, exp, b } = await running();
    const body = { experiment_id: exp.id, vid: b, product_id: IDS.mug };
    // Not exposed yet.
    expect(await send(h, { ...body, event: 'add_to_cart' })).toBe(
      'not_exposed',
    );
    await send(h, { ...body, event: 'visitor' });
    // A product the experiment does not target, and a missing product.
    expect(
      await send(h, { ...body, product_id: IDS.poster, event: 'add_to_cart' }),
    ).toBe('foreign_product');
    expect(
      await send(h, { experiment_id: exp.id, vid: b, event: 'add_to_cart' }),
    ).toBe('foreign_product');
    expect(await send(h, { ...body, event: 'add_to_cart' })).toBe('counted');
    expect(await send(h, { ...body, event: 'add_to_cart' })).toBe('duplicate');
    expect(await send(h, { ...body, event: 'checkout_started' })).toBe(
      'counted',
    );
    expect(await send(h, { ...body, event: 'checkout_started' })).toBe(
      'duplicate',
    );
    expect(h.totals(exp.id).B).toMatchObject({
      visitors: 1,
      add_to_cart: 1,
      checkout_started: 1,
    });
    expect(h.totals(exp.id).A).toMatchObject({ visitors: 0, add_to_cart: 0 });
  });

  it('target_missing and js_error are warning signals, once per visitor, exposed visitors only', async () => {
    const { h, exp, a, b } = await running();
    expect(
      await send(h, { experiment_id: exp.id, vid: a, event: 'target_missing' }),
    ).toBe('not_exposed');
    await send(h, { experiment_id: exp.id, vid: a, event: 'visitor' });
    await send(h, { experiment_id: exp.id, vid: b, event: 'visitor' });
    for (let i = 0; i < 3; i++) {
      await send(h, { experiment_id: exp.id, vid: a, event: 'target_missing' });
      await send(h, { experiment_id: exp.id, vid: b, event: 'js_error' });
    }
    expect(h.totals(exp.id)).toMatchObject({
      A: { target_missing: 1, js_errors: 0 },
      B: { target_missing: 0, js_errors: 1 },
    });
  });

  it('each event lands on the UTC day of its first request', async () => {
    const { h, exp, a } = await running();
    h.clock.now = new Date('2026-12-06T23:59:30.000Z');
    await send(h, { experiment_id: exp.id, vid: a, event: 'visitor' });
    h.clock.now = new Date('2026-12-07T00:00:30.000Z');
    await send(h, {
      experiment_id: exp.id,
      vid: a,
      event: 'add_to_cart',
      product_id: IDS.mug,
    });
    // The visitor again on the next day is not a new visitor.
    await send(h, { experiment_id: exp.id, vid: a, event: 'visitor' });
    const rows = h.db.abExperimentDaily
      .map((r) => ({
        day: (r.day as Date).toISOString(),
        visitors: r.visitors as number,
        add_to_cart: r.add_to_cart as number,
      }))
      .sort((x, y) => x.day.localeCompare(y.day));
    expect(rows).toEqual([
      { day: '2026-12-06T00:00:00.000Z', visitors: 1, add_to_cart: 0 },
      { day: '2026-12-07T00:00:00.000Z', visitors: 0, add_to_cart: 1 },
    ]);
  });
});

describe('AbBeaconService: what is ignored (always 204 from outside)', () => {
  it('bots and crawlers are never counted', async () => {
    const { h, exp, a } = await running();
    for (const userAgent of [
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'facebookexternalhit/1.1',
      'Mozilla/5.0 Chrome-Lighthouse',
      'AhrefsBot',
    ]) {
      expect(
        await send(
          h,
          { experiment_id: exp.id, vid: a, event: 'visitor' },
          { ip: META.ip, userAgent },
        ),
      ).toBe('bot');
    }
    expect(h.db.abVisitorEvent).toHaveLength(0);
    expect(h.db.abExperimentDaily).toHaveLength(0);
    // A request without a user agent is a browser privacy setting, not a bot.
    expect(
      await send(
        h,
        { experiment_id: exp.id, vid: a, event: 'visitor' },
        { ip: META.ip, userAgent: null },
      ),
    ).toBe('counted');
  });

  it('an experiment that is not RUNNING counts nothing', async () => {
    const h = buildAb();
    const draft = await h.createDraft();
    const [vid] = visitorIds(draft.id, 'B', 1);
    const body = { experiment_id: draft.id, vid, event: 'visitor' as const };
    expect(await send(h, body)).toBe('not_running');
    await h.experiments.start(ADMIN, draft.id);
    await h.experiments.pause(ADMIN, draft.id);
    expect(await send(h, body)).toBe('not_running');
    await h.experiments.end(ADMIN, draft.id);
    expect(await send(h, body)).toBe('not_running');
    expect(h.db.abVisitorEvent).toHaveLength(0);
  });

  it('an unknown experiment and an experiment of another store are silent', async () => {
    const { h, exp, a } = await running();
    expect(
      await send(h, {
        experiment_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        vid: a,
        event: 'visitor',
      }),
    ).toBe('not_running');
    // Right experiment, wrong store slug.
    expect(
      await send(
        h,
        { experiment_id: exp.id, vid: a, event: 'visitor' },
        META,
        'beta',
      ),
    ).toBe('not_running');
    expect(h.db.abVisitorEvent).toHaveLength(0);
  });

  it('unknown store slug: 404 STORE_NOT_FOUND', async () => {
    const { h, exp, a } = await running();
    expect(
      await codeOf(
        send(
          h,
          { experiment_id: exp.id, vid: a, event: 'visitor' },
          META,
          'nope',
        ),
      ),
    ).toBe('STORE_NOT_FOUND');
  });

  it('app off or withdrawn, and a store that is not open: nothing is counted', async () => {
    const { h, exp, a } = await running();
    const body = { experiment_id: exp.id, vid: a, event: 'visitor' as const };
    setApp(h.db, IDS.storeA, { enabled: false });
    expect(await send(h, body)).toBe('app_off');
    setApp(h.db, IDS.storeA, { available: false, enabled: true });
    expect(await send(h, body)).toBe('app_off');
    setApp(h.db, IDS.storeA, { available: true });
    h.db.store[0].is_active = false;
    h.cache.clear();
    expect(await send(h, body)).toBe('not_running');
    expect(h.db.abVisitorEvent).toHaveLength(0);
  });

  it('a database failure is swallowed: the storefront never sees an error', async () => {
    const { h, exp, a } = await running();
    // Warm the lookup cache, then make the dedup read fail.
    await send(h, { experiment_id: exp.id, vid: a, event: 'visitor' });
    const [other] = visitorIds(exp.id, 'B', 1);
    h.prisma.failNext = 'abVisitorEvent.findMany';
    await expect(
      send(h, { experiment_id: exp.id, vid: other, event: 'visitor' }),
    ).resolves.toBe('error');
    // A failure inside the transaction leaves no half-counted visitor.
    h.prisma.failNext = 'abExperimentDaily.upsert';
    await expect(
      send(h, { experiment_id: exp.id, vid: other, event: 'visitor' }),
    ).resolves.toBe('error');
    expect(h.db.abVisitorEvent).toHaveLength(1);
    expect(h.totals(exp.id).B.visitors).toBe(0);
    // The retry counts.
    expect(
      await send(h, { experiment_id: exp.id, vid: other, event: 'visitor' }),
    ).toBe('counted');
  });

  it('a failing experiment or store lookup is a silent error too, never a 500', async () => {
    const { h, exp, a } = await running();
    h.cache.clear();
    h.prisma.failNext = 'abExperiment.findUnique';
    await expect(
      send(h, { experiment_id: exp.id, vid: a, event: 'visitor' }),
    ).resolves.toBe('error');
    // The store lookup of an unknown experiment.
    h.prisma.failNext = 'store.findUnique';
    await expect(
      send(h, {
        experiment_id: '99999999-9999-4999-8999-999999999999',
        vid: a,
        event: 'visitor',
      }),
    ).resolves.toBe('error');
    expect(h.db.abVisitorEvent).toHaveLength(0);
    // An unknown slug is still the one error that leaves the service.
    await expect(
      send(
        h,
        { experiment_id: exp.id, vid: a, event: 'visitor' },
        META,
        'no-such-store',
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('a lost race on creating the daily row is retried once: the event is counted', async () => {
    const { h, exp, a } = await running();
    h.prisma.failNext = 'abExperimentDaily.upsert';
    h.prisma.failNextError = p2002('experiment_id,variant,day');
    expect(
      await send(h, { experiment_id: exp.id, vid: a, event: 'visitor' }),
    ).toBe('counted');
    expect(h.db.abVisitorEvent).toHaveLength(1);
    expect(h.totals(exp.id).A.visitors).toBe(1);
  });
});

describe('AbBeaconService: limits', () => {
  it(`at most ${AB_NEW_VISITORS_PER_IP_HOUR} new visitors per IP, experiment and hour`, async () => {
    const { h, exp } = await running();
    const vids = visitorIds(exp.id, 'B', AB_NEW_VISITORS_PER_IP_HOUR + 3);
    const outcomes: string[] = [];
    for (const vid of vids) {
      outcomes.push(
        await send(h, { experiment_id: exp.id, vid, event: 'visitor' }),
      );
    }
    expect(outcomes.filter((o) => o === 'counted')).toHaveLength(
      AB_NEW_VISITORS_PER_IP_HOUR,
    );
    expect(outcomes.slice(AB_NEW_VISITORS_PER_IP_HOUR)).toEqual([
      'ip_limit',
      'ip_limit',
      'ip_limit',
    ]);
    expect(h.totals(exp.id).B.visitors).toBe(AB_NEW_VISITORS_PER_IP_HOUR);
    // A visitor already counted keeps working from that IP (not "new").
    expect(
      await send(h, {
        experiment_id: exp.id,
        vid: vids[0],
        event: 'add_to_cart',
        product_id: IDS.mug,
      }),
    ).toBe('counted');
    // Another IP is not affected; the window reopens after an hour.
    const last = vids[vids.length - 1];
    expect(
      await send(
        h,
        { experiment_id: exp.id, vid: last, event: 'visitor' },
        { ip: '198.51.100.9', userAgent: META.userAgent },
      ),
    ).toBe('counted');
    h.clock.now = new Date(h.clock.now.getTime() + HOUR_MS + 1);
    expect(
      await send(h, {
        experiment_id: exp.id,
        vid: vids[vids.length - 2],
        event: 'visitor',
      }),
    ).toBe('counted');
  });

  it(`daily cap of ${AB_DAILY_VISITOR_CAP} new visitors: dropped and flagged once for the results`, async () => {
    const { h, exp, a, b } = await running();
    const day = new Date('2026-12-06T00:00:00.000Z');
    h.db.abExperimentDaily.push({
      experiment_id: exp.id,
      variant: 'A',
      day,
      visitors: AB_DAILY_VISITOR_CAP - 1,
      add_to_cart: 0,
      checkout_started: 0,
      orders: 0,
      revenue: 0,
      target_missing: 0,
      js_errors: 0,
      capped: 0,
    });
    // The last free place of the day.
    expect(
      await send(h, { experiment_id: exp.id, vid: a, event: 'visitor' }),
    ).toBe('counted');
    expect(
      await send(h, { experiment_id: exp.id, vid: b, event: 'visitor' }),
    ).toBe('capped');
    const [c] = visitorIds(exp.id, 'B', 2).slice(1);
    expect(
      await send(h, { experiment_id: exp.id, vid: c, event: 'visitor' }),
    ).toBe('capped');
    const rowB = h.db.abExperimentDaily.find((r) => r.variant === 'B');
    // Flagged once, however many requests were dropped.
    expect(rowB).toMatchObject({ visitors: 0, capped: 1 });
    expect(h.db.abVisitorEvent).toHaveLength(1);
    // The next UTC day starts from zero.
    h.clock.now = new Date('2026-12-07T00:00:01.000Z');
    expect(
      await send(h, { experiment_id: exp.id, vid: b, event: 'visitor' }),
    ).toBe('counted');
  });
});

describe('AbBeaconDto (same options as the global ValidationPipe)', () => {
  async function errorsFor(body: Record<string, unknown>): Promise<string[]> {
    const errors = await validate(plainToInstance(AbBeaconDto, body), {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    return errors.map((e) => e.property).sort();
  }
  const ok = {
    experiment_id: 'e0000000-0000-4000-8000-000000000001',
    vid: 'abcdefghijklmnopqrstuv',
    event: 'visitor',
  };

  it('accepts the five events with and without a product id', async () => {
    for (const event of [
      'visitor',
      'add_to_cart',
      'checkout_started',
      'target_missing',
      'js_error',
    ]) {
      expect(await errorsFor({ ...ok, event })).toEqual([]);
    }
    expect(await errorsFor({ ...ok, product_id: IDS.mug })).toEqual([]);
  });

  it('refuses a missing or malformed field and any unknown field', async () => {
    expect(await errorsFor({})).toEqual(['event', 'experiment_id', 'vid']);
    expect(await errorsFor({ ...ok, experiment_id: 'nope' })).toEqual([
      'experiment_id',
    ]);
    for (const vid of ['short', 'has space in the id!', 'x'.repeat(41), 12]) {
      expect(await errorsFor({ ...ok, vid })).toEqual(['vid']);
    }
    expect(await errorsFor({ ...ok, event: 'purchase' })).toEqual(['event']);
    expect(await errorsFor({ ...ok, product_id: 'p1' })).toEqual([
      'product_id',
    ]);
    expect(await errorsFor({ ...ok, ip: '1.2.3.4' })).toEqual(['ip']);
  });
});
