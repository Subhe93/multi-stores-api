/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return -- in-memory Prisma fake rows are untyped in tests */
/**
 * M183: the review-request mail to the buyer and the new-review mail to the
 * owner, as hourly retention tasks over the in-memory Prisma double.
 */
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../../prisma/prisma.service';
import type { MailService } from '../mail/mail.service';
import type { RetentionService } from '../retention/retention.service';
import type { RetentionTask } from '../retention/retention.types';
import type { StoreAppsService } from '../store-apps/store-apps.service';
import { IDS, reviewRow, type FakePrisma } from './reviews-fake-db.mockspec';
import { buildReviews, type ReviewsHarness } from './reviews-harness.mockspec';
import {
  REVIEW_OWNER_NOTIFY_TASK,
  REVIEW_REQUEST_TASK,
  ReviewNotificationsService,
} from './review-notifications.service';
import {
  REVIEW_OWNER_TEXT,
  REVIEW_REQUEST_TEXT,
} from './review-mail.templates';

// loadOrderForEmail reads the full order include (items, addresses, …) that
// the fake does not model; this stand-in reads the same facts from the fake.
let mockFakePrisma: FakePrisma | null = null;
jest.mock('../mail/order-mail.helpers', () => {
  const actual = jest.requireActual('../mail/order-mail.helpers');
  return {
    ...actual,
    loadOrderForEmail: jest.fn((_prisma: unknown, orderId: string) => {
      const db = mockFakePrisma!.db;
      const order = db.order.find((o) => o.id === orderId);
      if (!order) return Promise.resolve(null);
      const customer = db.customer.find((c) => c.id === order.customer_id);
      const user = db.user.find((u) => u.id === customer?.user_id);
      const store = db.store.find((s) => s.id === order.store_id);
      const lang = db.storeLanguageConfig.find(
        (l) => l.store_id === order.store_id,
      );
      return Promise.resolve({
        ...order,
        customer: customer ? { ...customer, user } : null,
        storeCtx: store
          ? {
              id: store.id,
              slug: store.slug,
              name: store.name,
              logoUrl: store.logo_url ?? undefined,
              primaryLocale: lang?.primary_locale,
            }
          : null,
        ...(order.market_id ? { marketLocales: order.marketLocales } : {}),
      });
    }),
  };
});

const A = IDS.storeA;
const DAY = 24 * 3600 * 1000;
const HOUR = 3600 * 1000;
const NOW = new Date('2026-12-12T12:00:00.000Z');

interface Sent {
  to: string;
  subject: string;
  html: string;
  text: string;
  storeId?: string;
  event?: string;
  orderId?: string;
  brandFooter?: { locale?: string };
  sensitive?: string[];
}

function setup(
  opts: {
    settings?: Record<string, unknown>;
    available?: boolean;
    enabled?: boolean;
    retention?: boolean;
  } = {},
) {
  const h: ReviewsHarness = buildReviews();
  mockFakePrisma = h.prisma;
  const db = h.prisma.db;
  for (const s of db.store) {
    s.name = s.id === A ? 'Alpha Shop' : 'Beta Shop';
    s.logo_url = null;
    s.notification_email = null;
  }
  db.storeApp.push({
    id: 'app-a',
    store_id: A,
    app_key: 'reviews',
    available: opts.available ?? true,
    enabled: opts.enabled ?? true,
    settings: opts.settings ?? { request_email: true, request_delay_days: 7 },
  });
  // Every order starts undelivered and never asked.
  for (const o of db.order) o.review_request_sent_at = null;

  const clock = { now: NOW };
  const sent: Sent[] = [];
  // `outcome.ok = false` makes the next sends fail (FAILED EmailLog row).
  const outcome = { ok: true };
  const mail = {
    send: jest.fn((args: Sent) => {
      sent.push(args);
      // MailService writes one EmailLog row per attempt.
      db.emailLog.push({
        id: `log-${db.emailLog.length + 1}`,
        store_id: args.storeId ?? null,
        event: args.event ?? null,
        order_id: args.orderId ?? null,
        status: outcome.ok ? 'SENT' : 'FAILED',
        created_at: clock.now,
      });
      return Promise.resolve({ sent: outcome.ok });
    }),
    emailLogoUrl: jest.fn((url: string | null | undefined) =>
      Promise.resolve(url ? `https://api.example.test${url}` : undefined),
    ),
  };
  const tasks: RetentionTask[] = [];
  const retention =
    opts.retention === false
      ? undefined
      : { registerTask: jest.fn((t: RetentionTask) => tasks.push(t)) };
  const config = {
    get: (key: string) =>
      key === 'DASHBOARD_URL'
        ? 'https://dashboard.example.test/'
        : h.config.get(key),
  };
  const svc = new ReviewNotificationsService(
    h.prisma as unknown as PrismaService,
    mail as unknown as MailService,
    h.apps as unknown as StoreAppsService,
    config as unknown as ConfigService,
    h.service,
    retention as unknown as RetentionService,
  );
  return { h, db, svc, mail, sent, clock, tasks, retention, outcome };
}

type World = ReturnType<typeof setup>;

/** Marks an order DELIVERED `ago` ms before NOW (timeline row + status). */
function deliver(w: World, orderId: string, ago: number, over: object = {}) {
  const order = w.db.order.find((o) => o.id === orderId)!;
  Object.assign(order, { status: 'DELIVERED' }, over);
  w.db.orderTimeline.push({
    id: `tl-${orderId}-${w.db.orderTimeline.length}`,
    order_id: orderId,
    status: 'DELIVERED',
    created_at: new Date(NOW.getTime() - ago),
  });
  return order;
}

const marker = (w: World, orderId: string) =>
  w.db.order.find((o) => o.id === orderId)!.review_request_sent_at;

describe('ReviewNotificationsService: registration', () => {
  it('registers both tasks with keys the admin run endpoint accepts', () => {
    const w = setup();
    w.svc.onModuleInit();
    expect(w.tasks.map((t) => t.key)).toEqual([
      REVIEW_REQUEST_TASK,
      REVIEW_OWNER_NOTIFY_TASK,
    ]);
    for (const key of [REVIEW_REQUEST_TASK, REVIEW_OWNER_NOTIFY_TASK]) {
      expect(key).toMatch(/^[a-z0-9_-]{1,64}$/);
    }
  });

  it('no RetentionService: init does not throw', () => {
    const w = setup({ retention: false });
    expect(() => w.svc.onModuleInit()).not.toThrow();
  });

  it('the registered tasks call the runners', async () => {
    const w = setup();
    w.svc.onModuleInit();
    deliver(w, IDS.annaOrder, 7 * DAY + HOUR);
    const res = await w.tasks[0].run(NOW, { dryRun: false, limit: 500 });
    expect(res.purged).toBe(1);
  });
});

describe('ReviewNotificationsService: review request (A1)', () => {
  it('sends once for a DELIVERED order inside the window; a second run sends nothing', async () => {
    const w = setup();
    deliver(w, IDS.annaOrder, 7 * DAY + HOUR);
    const first = await w.svc.runRequestEmails(NOW);
    expect(first).toMatchObject({ purged: 1, errors: 0 });
    expect(w.sent).toHaveLength(1);
    expect(marker(w, IDS.annaOrder)).toEqual(NOW);
    const mail = w.sent[0];
    expect(mail).toMatchObject({
      to: 'anna.svensson@example.test',
      storeId: A,
      event: 'review_request',
      orderId: IDS.annaOrder,
    });
    // Store primary locale (sv) without a market.
    expect(mail.subject).toBe(
      REVIEW_REQUEST_TEXT.sv.subject.replace('{store}', 'Alpha Shop'),
    );
    // One link per distinct product (necklace twice in the order -> once).
    expect(mail.text.match(/#token=/g)).toHaveLength(3);
    expect(mail.text).toContain('• Namnhalsband: ');
    expect(mail.text).toContain('• Mugg: ');
    expect(mail.sensitive).toHaveLength(3);

    const again = await w.svc.runRequestEmails(new Date(NOW.getTime() + HOUR));
    expect(again.purged).toBe(0);
    expect(w.sent).toHaveLength(1);
  });

  it('a claim lost to a concurrent run sends nothing', async () => {
    const w = setup();
    deliver(w, IDS.annaOrder, 7 * DAY + HOUR);
    w.h.prisma.order.updateMany.mockImplementationOnce(() =>
      Promise.resolve({ count: 0 }),
    );
    const res = await w.svc.runRequestEmails(NOW);
    expect(res.details!.alreadyClaimed).toBe(1);
    expect(w.sent).toHaveLength(0);
  });

  it.each([
    ['too new (delivered 6 days ago)', 6 * DAY],
    ['older than delay + 72 h', 7 * DAY + 73 * HOUR],
  ])('outside the window: %s -> nothing', async (_label, ago) => {
    const w = setup();
    deliver(w, IDS.annaOrder, ago);
    await w.svc.runRequestEmails(NOW);
    expect(w.sent).toHaveLength(0);
    expect(marker(w, IDS.annaOrder)).toBeNull();
  });

  it('the delay setting moves the window', async () => {
    const w = setup({
      settings: { request_email: true, request_delay_days: 1 },
    });
    deliver(w, IDS.annaOrder, DAY + HOUR);
    await w.svc.runRequestEmails(NOW);
    expect(w.sent).toHaveLength(1);
  });

  it.each([
    ['request_email off', { settings: { request_email: false } }],
    ['request_email missing (default off)', { settings: {} }],
    ['app disabled', { enabled: false }],
    ['app unavailable', { available: false }],
  ])('%s -> nothing', async (_label, opts) => {
    const w = setup(opts);
    deliver(w, IDS.annaOrder, 7 * DAY + HOUR);
    const res = await w.svc.runRequestEmails(NOW);
    expect(res.purged).toBe(0);
    expect(w.sent).toHaveLength(0);
    expect(marker(w, IDS.annaOrder)).toBeNull();
  });

  it.each([
    ['test order', { is_test: true }],
    ['trashed order', { deleted_at: new Date('2026-12-01') }],
    ['unpaid order', { payment_status: 'pending' }],
  ])('%s -> nothing, nothing claimed', async (_label, over) => {
    const w = setup();
    deliver(w, IDS.annaOrder, 7 * DAY + HOUR, over);
    await w.svc.runRequestEmails(NOW);
    expect(w.sent).toHaveLength(0);
    expect(marker(w, IDS.annaOrder)).toBeNull();
  });

  it.each(['CANCELLED', 'REFUNDED', 'RETURNED'])(
    'an order now %s (delivered before) -> nothing',
    async (status) => {
      const w = setup();
      deliver(w, IDS.annaOrder, 7 * DAY + HOUR, { status });
      await w.svc.runRequestEmails(NOW);
      expect(w.sent).toHaveLength(0);
      expect(marker(w, IDS.annaOrder)).toBeNull();
    },
  );

  it.each([
    ['blocked buyer', { status: 'BLOCKED' }],
    ['buyer of another store', { store_id: IDS.storeB }],
  ])('%s -> claimed, not sent', async (_label, over) => {
    const w = setup();
    Object.assign(w.db.user.find((u) => u.id === IDS.annaUser)!, over);
    deliver(w, IDS.annaOrder, 7 * DAY + HOUR);
    const res = await w.svc.runRequestEmails(NOW);
    expect(res.details!.buyerNotOk).toBe(1);
    expect(w.sent).toHaveLength(0);
    expect(marker(w, IDS.annaOrder)).toEqual(NOW);
  });

  it('every product already reviewed -> claimed, not sent', async () => {
    const w = setup();
    for (const product of [IDS.necklace, IDS.ring]) {
      w.h
        .reviews()
        .push(reviewRow({ product_id: product, customer_id: IDS.anna }));
    }
    w.h
      .reviews()
      .push(
        reviewRow({ custom_product_id: IDS.customMug, customer_id: IDS.anna }),
      );
    deliver(w, IDS.annaOrder, 7 * DAY + HOUR);
    const res = await w.svc.runRequestEmails(NOW);
    expect(res.details!.nothingToReview).toBe(1);
    expect(w.sent).toHaveLength(0);
    expect(marker(w, IDS.annaOrder)).toEqual(NOW);
  });

  it('links only for products not reviewed yet', async () => {
    const w = setup();
    w.h.reviews().push(
      reviewRow({
        product_id: IDS.ring,
        customer_id: IDS.anna,
        status: 'PENDING',
      }),
    );
    deliver(w, IDS.annaOrder, 7 * DAY + HOUR);
    await w.svc.runRequestEmails(NOW);
    expect(w.sent[0].text.match(/#token=/g)).toHaveLength(2);
    expect(w.sent[0].text).not.toContain('• Ring:');
  });

  it('locale: the market order locale wins over the store primary', async () => {
    const w = setup();
    deliver(w, IDS.annaOrder, 7 * DAY + HOUR, {
      market_id: 'market-1',
      locale: 'de',
      marketLocales: { default_locale: 'sv', locales: ['sv', 'de'] },
    });
    await w.svc.runRequestEmails(NOW);
    expect(w.sent[0].subject).toBe(
      REVIEW_REQUEST_TEXT.de.subject.replace('{store}', 'Alpha Shop'),
    );
    // Product titles follow the mail language where translated.
    expect(w.sent[0].text).toContain('• Namenskette: ');
    expect(w.sent[0].brandFooter?.locale).toBe('de');
  });

  it('locale: a ku store gets the Kurmanji text', async () => {
    const w = setup();
    w.db.storeLanguageConfig.find((l) => l.store_id === A)!.primary_locale =
      'ku';
    deliver(w, IDS.annaOrder, 7 * DAY + HOUR);
    await w.svc.runRequestEmails(NOW);
    expect(w.sent[0].subject).toBe(
      REVIEW_REQUEST_TEXT.ku.subject.replace('{store}', 'Alpha Shop'),
    );
    expect(w.sent[0].text).toContain(REVIEW_REQUEST_TEXT.ku.title);
  });

  it('M183 review fix: a paused or suspended store sends nothing and claims nothing', async () => {
    for (const status of ['PAUSED', 'SUSPENDED']) {
      const w = setup();
      w.db.store.find((s) => s.id === A)!.status = status;
      deliver(w, IDS.annaOrder, 7 * DAY + HOUR);
      const res = await w.svc.runRequestEmails(NOW);
      expect(res.purged).toBe(0);
      expect(w.sent).toHaveLength(0);
      expect(marker(w, IDS.annaOrder)).toBeNull();
    }
  });

  it('dryRun counts and claims nothing', async () => {
    const w = setup();
    deliver(w, IDS.annaOrder, 7 * DAY + HOUR);
    const res = await w.svc.runRequestEmails(NOW, { dryRun: true });
    expect(res.purged).toBe(1);
    expect(w.sent).toHaveLength(0);
    expect(marker(w, IDS.annaOrder)).toBeNull();
  });

  it('a passed deadline stops the loop', async () => {
    const w = setup();
    deliver(w, IDS.annaOrder, 7 * DAY + HOUR);
    const res = await w.svc.runRequestEmails(NOW, {
      deadline: Date.now() - 1,
    });
    expect(res.purged).toBe(0);
    expect(w.sent).toHaveLength(0);
  });

  it('a throwing order is counted; the next order still goes out', async () => {
    const w = setup();
    deliver(w, IDS.annaOrder, 7 * DAY + HOUR);
    deliver(w, IDS.bertilOrder, 7 * DAY + 2 * HOUR);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    w.mail.send.mockImplementationOnce(() =>
      Promise.reject(new Error('smtp down')),
    );
    const res = await w.svc.runRequestEmails(NOW);
    expect(res).toMatchObject({ purged: 1, errors: 1 });
    expect(w.mail.send).toHaveBeenCalledTimes(2);
    expect(w.sent.map((s) => s.orderId)).toEqual([IDS.bertilOrder]);
    warn.mockRestore();
  });

  it('never writes a URL or token to the application log', async () => {
    const w = setup();
    deliver(w, IDS.annaOrder, 7 * DAY + HOUR);
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    await w.svc.runRequestEmails(NOW);
    const lines = [...log.mock.calls, ...warn.mock.calls]
      .map((c) => String(c[0]))
      .join('\n');
    expect(lines).toContain(
      `review request: store=${A} order=${IDS.annaOrder} links=3 sent=true`,
    );
    expect(lines).not.toContain('token');
    expect(lines).not.toContain('http');
    log.mockRestore();
    warn.mockRestore();
  });
});

describe('ReviewNotificationsService: owner notification (A2)', () => {
  /** A PENDING review of store A created `ago` ms before the clock. */
  const pending = (w: World, ago: number, over: Record<string, unknown> = {}) =>
    w.h.reviews().push(
      reviewRow({
        status: 'PENDING',
        published_at: null,
        product_id: IDS.necklace,
        created_at: new Date(w.clock.now.getTime() - ago),
        ...over,
      }),
    );

  it('first run mails the PENDING reviews of the last two hours, to the creator email by default', async () => {
    const w = setup({ settings: {} });
    pending(w, 30 * 60 * 1000, { rating: 4, display_name: 'Anna S.' });
    pending(w, 3 * HOUR, { display_name: 'Old' });
    const res = await w.svc.runOwnerNotify(NOW);
    expect(res.purged).toBe(1);
    expect(w.sent).toHaveLength(1);
    const mail = w.sent[0];
    expect(mail).toMatchObject({
      to: 'owner-a@example.test',
      storeId: A,
      event: 'review_pending_owner',
    });
    expect(mail.orderId).toBeUndefined();
    expect(mail.subject).toBe(
      REVIEW_OWNER_TEXT.sv.subject
        .replace('{count}', '1')
        .replace('{store}', 'Alpha Shop'),
    );
    // 1 new, 2 waiting in total.
    expect(mail.text).toContain(': 1.');
    expect(mail.text).toContain(': 2.');
    expect(mail.text).toContain('★★★★☆ Namnhalsband — Anna S.');
    expect(mail.text).not.toContain('Old');
    expect(mail.text).toContain(
      'https://dashboard.example.test/creator/reviews',
    );
  });

  it('the store notifications address wins over the creator email', async () => {
    const w = setup({ settings: {} });
    w.db.store.find((s) => s.id === A)!.notification_email =
      ' orders@alpha.test ';
    pending(w, 60 * 1000);
    await w.svc.runOwnerNotify(NOW);
    expect(w.sent[0].to).toBe('orders@alpha.test');
  });

  it('a second run within 55 minutes sends nothing; an hour later only newer reviews count', async () => {
    const w = setup({ settings: {} });
    pending(w, 10 * 60 * 1000);
    await w.svc.runOwnerNotify(NOW);
    expect(w.sent).toHaveLength(1);

    w.clock.now = new Date(NOW.getTime() + 30 * 60 * 1000);
    pending(w, 60 * 1000);
    const debounced = await w.svc.runOwnerNotify(w.clock.now);
    expect(debounced.details!.debounced).toBe(1);
    expect(w.sent).toHaveLength(1);

    w.clock.now = new Date(NOW.getTime() + HOUR);
    const later = await w.svc.runOwnerNotify(w.clock.now);
    expect(later.purged).toBe(1);
    expect(w.sent).toHaveLength(2);
    // Only the review written after the first mail is new; 2 wait in total.
    expect(w.sent[1].subject).toContain('(1)');
    expect(w.sent[1].text).toContain(': 2.');

    // Nothing new after that: no mail.
    w.clock.now = new Date(NOW.getTime() + 2 * HOUR);
    const quiet = await w.svc.runOwnerNotify(w.clock.now);
    expect(quiet.details!.nothingNew).toBe(1);
    expect(w.sent).toHaveLength(2);
  });

  it('M183 review fix: a failed owner mail is not the watermark; the next hour announces the same reviews', async () => {
    const w = setup({ settings: {} });
    pending(w, 10 * 60 * 1000, { display_name: 'Lost?' });
    w.outcome.ok = false;
    const failed = await w.svc.runOwnerNotify(NOW);
    expect(failed.details!.notSent).toBe(1);
    expect(w.sent).toHaveLength(1);

    w.outcome.ok = true;
    w.clock.now = new Date(NOW.getTime() + HOUR);
    const retry = await w.svc.runOwnerNotify(w.clock.now);
    expect(retry.purged).toBe(1);
    expect(w.sent).toHaveLength(2);
    expect(w.sent[1].subject).toContain('(1)');
    expect(w.sent[1].text).toContain('Lost?');
  });

  it('notify_owner false -> nothing', async () => {
    const w = setup({ settings: { notify_owner: false } });
    pending(w, 60 * 1000);
    await w.svc.runOwnerNotify(NOW);
    expect(w.sent).toHaveLength(0);
  });

  it('app off -> nothing', async () => {
    const w = setup({ settings: {}, enabled: false });
    pending(w, 60 * 1000);
    await w.svc.runOwnerNotify(NOW);
    expect(w.sent).toHaveLength(0);
  });

  it('at most 5 items; the count says how many are new; other stores never count', async () => {
    const w = setup({ settings: {} });
    for (let i = 0; i < 7; i++) {
      pending(w, (i + 1) * 60 * 1000, { display_name: `Buyer ${i}` });
    }
    pending(w, 60 * 1000, { store_id: IDS.storeB, display_name: 'Beta' });
    await w.svc.runOwnerNotify(NOW);
    const mail = w.sent[0];
    expect(mail.subject).toContain('(7)');
    expect(mail.text.match(/^• /gm)).toHaveLength(5);
    // Newest first.
    expect(mail.text).toContain('Buyer 0');
    expect(mail.text).not.toContain('Buyer 6');
    expect(mail.text).not.toContain('Beta');
  });

  it('dryRun sends nothing and writes no EmailLog row', async () => {
    const w = setup({ settings: {} });
    pending(w, 60 * 1000);
    const res = await w.svc.runOwnerNotify(NOW, { dryRun: true });
    expect(res.purged).toBe(1);
    expect(w.sent).toHaveLength(0);
    expect(w.db.emailLog).toHaveLength(0);
  });

  it('an approved or rejected review is not announced', async () => {
    const w = setup({ settings: {} });
    pending(w, 60 * 1000, { status: 'APPROVED' });
    pending(w, 60 * 1000, { status: 'REJECTED' });
    await w.svc.runOwnerNotify(NOW);
    expect(w.sent).toHaveLength(0);
  });
});
