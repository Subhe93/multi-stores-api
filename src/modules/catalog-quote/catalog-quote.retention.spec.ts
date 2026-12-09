import { Logger } from '@nestjs/common';
import type { RetentionService } from '../retention/retention.service';
import {
  CatalogQuoteRetentionService,
  monthsBefore,
} from './catalog-quote-retention.service';
import {
  buildQuoteMemory,
  OTHER_STORE_ID,
  STORE_ID,
} from './testing/quote-memory.mockspec';

/*
 * Retention task of the quote requests (design 2.4, 8.3): key, the three
 * steps, batch limit, dry run, deadline.
 */

const NOW = new Date('2026-12-09T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

function build() {
  const mem = buildQuoteMemory();
  let n = 0;
  const seed = (over: Record<string, unknown>) => {
    n += 1;
    const id = `req-${n}`;
    mem.requests.push({
      id,
      store_id: STORE_ID,
      status: 'NEW',
      created_at: NOW,
      ...over,
    });
    mem.lines.push({ id: `l-${n}`, request_id: id, position: 0 });
    mem.events.push({ id: `e-${n}`, request_id: id, type: 'CREATED' });
    return id;
  };
  return { mem, seed, service: new CatalogQuoteRetentionService(mem.prisma) };
}

describe('quote request retention', () => {
  it('monthsBefore counts calendar months in UTC', () => {
    expect(monthsBefore(NOW, 24).toISOString()).toBe(
      '2024-12-09T12:00:00.000Z',
    );
    expect(
      monthsBefore(new Date('2026-01-15T00:00:00Z'), 2).toISOString(),
    ).toBe('2025-11-15T00:00:00.000Z');
  });

  it('registers one task under its key; registering reads nothing', () => {
    const { mem } = build();
    const registerTask = jest.fn();
    const service = new CatalogQuoteRetentionService(mem.prisma, {
      registerTask,
    } as unknown as RetentionService);
    service.onModuleInit();
    expect(registerTask).toHaveBeenCalledTimes(1);
    expect(registerTask).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'catalog_quote.requests' }),
    );
    expect(mem.calls).toEqual([]);
    // Without the retention job (a spec, a build without it) nothing happens.
    expect(() =>
      new CatalogQuoteRetentionService(mem.prisma).onModuleInit(),
    ).not.toThrow();
  });

  it('deletes requests older than 24 months, spam older than 30 days and requests of a deleted store; the rest stays', async () => {
    const { mem, seed, service } = build();
    const old = seed({ created_at: new Date('2024-12-09T11:59:59Z') });
    const edge = seed({ created_at: new Date('2024-12-09T12:00:01Z') });
    const spamOld = seed({
      status: 'SPAM',
      created_at: new Date(NOW.getTime() - 31 * DAY),
    });
    const spamYoung = seed({
      status: 'SPAM',
      created_at: new Date(NOW.getTime() - 29 * DAY),
    });
    const notSpam = seed({
      status: 'LOST',
      created_at: new Date(NOW.getTime() - 31 * DAY),
    });
    const orphan = seed({ store_id: OTHER_STORE_ID });
    const fresh = seed({});

    const result = await service.purge(NOW, { limit: 100, dryRun: false });
    expect(result).toEqual({
      purged: 3,
      skipped: 0,
      errors: 0,
      details: { expired: 1, spam: 1, orphans: 1, ip_hashes: 0 },
    });
    const left = mem.requests.map((r) => r.id);
    expect(left).toEqual([edge, spamYoung, notSpam, fresh]);
    for (const gone of [old, spamOld, orphan]) {
      expect(mem.lines.some((l) => l.request_id === gone)).toBe(false);
      expect(mem.events.some((e) => e.request_id === gone)).toBe(false);
    }
    expect(mem.lines).toHaveLength(4);
    // Only the request table is written.
    expect(new Set(mem.writes)).toEqual(new Set(['QuoteRequest.delete']));
  });

  it('clears the address hash of requests older than 48 hours and nothing else of them', async () => {
    const { mem, seed, service } = build();
    const HOUR = 60 * 60 * 1000;
    const stamp = new Date('2026-12-01T00:00:00Z');
    const old = seed({
      ip_hash: 'a'.repeat(64),
      created_at: new Date(NOW.getTime() - 49 * HOUR),
      updated_at: stamp,
      email: 'kept@kund.example',
    });
    const young = seed({
      ip_hash: 'b'.repeat(64),
      created_at: new Date(NOW.getTime() - 47 * HOUR),
      updated_at: stamp,
    });
    seed({ ip_hash: null, created_at: new Date(NOW.getTime() - 60 * HOUR) });

    const dry = await service.purge(NOW, { limit: 100, dryRun: true });
    expect(dry.details).toMatchObject({ ip_hashes: 1 });
    expect(mem.writes).toEqual([]);

    const result = await service.purge(NOW, { limit: 100, dryRun: false });
    expect(result).toEqual({
      purged: 0,
      skipped: 0,
      errors: 0,
      details: { expired: 0, spam: 0, orphans: 0, ip_hashes: 1 },
    });
    const byId = (id: string) => mem.requests.find((r) => r.id === id)!;
    expect(byId(old)).toMatchObject({
      ip_hash: null,
      email: 'kept@kund.example',
      // The dashboard's "last changed" does not move.
      updated_at: stamp,
    });
    expect(byId(young).ip_hash).toBe('b'.repeat(64));
    expect(mem.requests).toHaveLength(3);
    expect(mem.writes).toEqual(['QuoteRequest.update']);
    // A second run finds nothing.
    const again = await service.purge(NOW, { limit: 100, dryRun: false });
    expect(again.details).toMatchObject({ ip_hashes: 0 });
  });

  it('a failing address-hash step is counted and logged without data', async () => {
    const { mem, seed, service } = build();
    seed({ ip_hash: 'a'.repeat(64), created_at: new Date('2026-12-01') });
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const raw = mem.raw as unknown as { $executeRaw: unknown };
    raw.$executeRaw = () => Promise.reject(new Error('secret detail'));
    const result = await service.purge(NOW, { limit: 100, dryRun: false });
    expect(result).toMatchObject({ purged: 0, errors: 1 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).not.toContain('secret detail');
    warn.mockRestore();
  });

  it('one batch per step: the limit caps a run, the next run takes the rest', async () => {
    const { mem, seed, service } = build();
    for (let i = 0; i < 5; i++) {
      seed({ created_at: new Date(Date.UTC(2023, 0, 1 + i)) });
    }
    const first = await service.purge(NOW, { limit: 2, dryRun: false });
    expect(first.purged).toBe(2);
    expect(first.details).toMatchObject({ expired: 2 });
    expect(mem.requests).toHaveLength(3);
    await service.purge(NOW, { limit: 2, dryRun: false });
    const last = await service.purge(NOW, { limit: 2, dryRun: false });
    expect(last.purged).toBe(1);
    expect(mem.requests).toHaveLength(0);
  });

  it('dry run counts and deletes nothing', async () => {
    const { mem, seed, service } = build();
    seed({ created_at: new Date('2020-01-01T00:00:00Z') });
    seed({ status: 'SPAM', created_at: new Date(NOW.getTime() - 40 * DAY) });
    const result = await service.purge(NOW, { limit: 100, dryRun: true });
    expect(result.purged).toBe(2);
    expect(mem.requests).toHaveLength(2);
    expect(mem.writes).toEqual([]);
  });

  it('a passed deadline skips every step without a read', async () => {
    const { mem, seed, service } = build();
    seed({ created_at: new Date('2020-01-01T00:00:00Z') });
    const result = await service.purge(NOW, {
      limit: 100,
      dryRun: false,
      deadline: Date.now() - 1,
    });
    expect(result).toMatchObject({ purged: 0, skipped: 4, errors: 0 });
    expect(mem.calls).toEqual([]);
    expect(mem.requests).toHaveLength(1);
  });

  it('a failing step is counted, logged without data, and the other steps still run', async () => {
    const { mem, seed, service } = build();
    seed({ status: 'SPAM', created_at: new Date(NOW.getTime() - 40 * DAY) });
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const raw = mem.raw as unknown as { $queryRaw: unknown };
    raw.$queryRaw = () => Promise.reject(new Error('secret detail'));
    const result = await service.purge(NOW, { limit: 100, dryRun: false });
    expect(result).toMatchObject({ purged: 1, errors: 1 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).not.toContain('secret detail');
    warn.mockRestore();
  });
});
