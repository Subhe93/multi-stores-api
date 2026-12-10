/*
 * The media ledger on a real database (plans/namez-business/PHASE5-DESIGN.md,
 * test T-D3): one source row per address, one blob per content, the claim
 * check of every own-table transaction, and the byte sums of the budget.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (listing-index/testing/loadtest-db.mockspec.ts). It writes only
 * rows of its own namespace and removes them again. No shop table is
 * written here; no file is written (the ledger does not touch storage).
 */
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import { RunLostError } from '../runs/dry-run.executor';
import { openWriterDb, writtenTable, type WriterDb } from '../apply/writer-db.mockspec';
import { PrismaMediaLedger } from './media-ledger';
import type { PrismaService } from '../../../prisma/prisma.service';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(300_000);

const SHA_A = 'a1'.repeat(32);
const SHA_B = 'b2'.repeat(32);
const url = (n: number) => `https://media.example.invalid/roly/${n}.jpg`;

describeDb('media ledger on the database (T-D3)', () => {
  let db: WriterDb;
  let ledger: PrismaMediaLedger;

  const dropMediaRows = async () => {
    // Sources go with the connection (cascade); blobs have no foreign key.
    await db.prisma.supplierMediaSource.deleteMany({
      where: { store_id: db.scope.store_id },
    });
    await db.prisma.supplierMediaBlob.deleteMany({
      where: { store_id: db.scope.store_id },
    });
  };

  const blobInput = (sourceId: string, sha256: string) => ({
    source_id: sourceId,
    store_id: db.scope.store_id,
    run_id: db.scope.run_id,
    owner: db.scope.owner,
    sha256,
    key_base: `uploads/presized/${db.scope.store_id}/${sha256.slice(0, 40)}-p1`,
    widths: [960, 320, 640],
    bytes_total: 30_000,
    bytes_source: 120_000,
    width: 1200,
    height: 1200,
    validators: { etag: '"v1"', last_modified: null },
  });

  beforeAll(async () => {
    db = await openWriterDb('nb-p5d');
    await dropMediaRows();
    ledger = new PrismaMediaLedger(db.prisma as unknown as PrismaService);
  });

  afterAll(async () => {
    if (!db) return;
    await dropMediaRows();
    await db.cleanup();
    await db.close();
  });

  beforeEach(async () => {
    await dropMediaRows();
    // Recorded statements of an earlier test never leak into this one.
    db.log.take();
  });

  it('plans one source row per address, also when an address repeats', async () => {
    const first = await ledger.planSources({
      connection_id: db.scope.connection_id,
      store_id: db.scope.store_id,
      run_id: db.scope.run_id,
      urls: [url(1), url(2), url(1)],
    });
    expect([...first.keys()].sort()).toEqual([url(1), url(2)]);
    for (const row of first.values()) {
      expect(row.status).toBe('PENDING');
      expect(row.wanted_run_id).toBe(db.scope.run_id);
    }

    // A known address keeps its row (and its id); unwanted_count resets.
    await db.prisma.supplierMediaSource.update({
      where: { id: first.get(url(1))!.id },
      data: { unwanted_count: 1, wanted_run_id: 'an-older-run' },
    });
    const second = await ledger.planSources({
      connection_id: db.scope.connection_id,
      store_id: db.scope.store_id,
      run_id: db.scope.run_id,
      urls: [url(1), url(3)],
    });
    expect(second.get(url(1))!.id).toBe(first.get(url(1))!.id);
    expect(second.get(url(1))!.unwanted_count).toBe(0);
    expect(second.get(url(1))!.wanted_run_id).toBe(db.scope.run_id);

    const rows = await db.prisma.supplierMediaSource.findMany({
      where: { connection_id: db.scope.connection_id },
      orderBy: { source_url: 'asc' },
      select: { source_url: true },
    });
    expect(rows.map((r) => r.source_url)).toEqual([url(1), url(2), url(3)]);
  });

  it('stores equal bytes behind two addresses as ONE blob', async () => {
    const sources = await ledger.planSources({
      connection_id: db.scope.connection_id,
      store_id: db.scope.store_id,
      run_id: db.scope.run_id,
      urls: [url(1), url(2), url(3)],
    });
    const s1 = sources.get(url(1))!;
    const s2 = sources.get(url(2))!;
    const s3 = sources.get(url(3))!;

    await ledger.markFetching(s1.id, db.scope.owner, db.scope.run_id);
    const b1 = await ledger.storeBlob(blobInput(s1.id, SHA_A));
    await ledger.markFetching(s2.id, db.scope.owner, db.scope.run_id);
    const b2 = await ledger.storeBlob(blobInput(s2.id, SHA_A));
    await ledger.markFetching(s3.id, db.scope.owner, db.scope.run_id);
    const b3 = await ledger.storeBlob(blobInput(s3.id, SHA_B));

    expect(b2.id).toBe(b1.id);
    expect(b3.id).not.toBe(b1.id);
    expect(b1.widths).toEqual([320, 640, 960]);

    const blobs = await db.prisma.supplierMediaBlob.findMany({
      where: { store_id: db.scope.store_id },
      orderBy: { sha256: 'asc' },
      select: { sha256: true, state: true, first_run_id: true },
    });
    expect(blobs).toEqual([
      { sha256: SHA_A, state: 'STORED', first_run_id: db.scope.run_id },
      { sha256: SHA_B, state: 'STORED', first_run_id: db.scope.run_id },
    ]);

    const rows = await db.prisma.supplierMediaSource.findMany({
      where: { connection_id: db.scope.connection_id },
      orderBy: { source_url: 'asc' },
      select: { source_url: true, status: true, blob_id: true, attempts: true, content_length: true },
    });
    expect(rows).toEqual([
      { source_url: url(1), status: 'STORED', blob_id: b1.id, attempts: 1, content_length: 120_000 },
      { source_url: url(2), status: 'STORED', blob_id: b1.id, attempts: 1, content_length: 120_000 },
      { source_url: url(3), status: 'STORED', blob_id: b3.id, attempts: 1, content_length: 120_000 },
    ]);

    // Quota and daily budget read the same rows: two blobs, three downloads.
    expect(await ledger.bytesStored(db.scope.store_id)).toBe(60_000);
    expect(
      await ledger.bytesFetchedSince(db.scope.connection_id, new Date(Date.now() - 3_600_000)),
    ).toBe(360_000);
  });

  it('a LOST blob that is stored again is live again (same row)', async () => {
    const sources = await ledger.planSources({
      connection_id: db.scope.connection_id,
      store_id: db.scope.store_id,
      run_id: db.scope.run_id,
      urls: [url(1)],
    });
    const s1 = sources.get(url(1))!;
    const first = await ledger.storeBlob(blobInput(s1.id, SHA_A));
    await db.prisma.supplierMediaBlob.update({
      where: { id: first.id },
      data: { state: 'LOST', unreferenced_at: new Date() },
    });
    expect(await ledger.bytesStored(db.scope.store_id)).toBe(0);
    const again = await ledger.storeBlob(blobInput(s1.id, SHA_A));
    expect(again.id).toBe(first.id);
    expect(again.state).toBe('STORED');
    expect(again.unreferenced_at).toBeNull();
    expect(await ledger.bytesStored(db.scope.store_id)).toBe(30_000);
  });

  it('a failed source keeps the blob it already had', async () => {
    const sources = await ledger.planSources({
      connection_id: db.scope.connection_id,
      store_id: db.scope.store_id,
      run_id: db.scope.run_id,
      urls: [url(1)],
    });
    const s1 = sources.get(url(1))!;
    const blob = await ledger.storeBlob(blobInput(s1.id, SHA_A));
    await ledger.markSource(s1.id, 'SOURCE_GONE', 'MEDIA_SOURCE_GONE');
    const row = await db.prisma.supplierMediaSource.findUniqueOrThrow({
      where: { id: s1.id },
      select: { status: true, blob_id: true, error_code: true },
    });
    expect(row).toEqual({ status: 'SOURCE_GONE', blob_id: blob.id, error_code: 'MEDIA_SOURCE_GONE' });
  });

  it('refuses to write when the claim is lost, and writes nothing', async () => {
    const sources = await ledger.planSources({
      connection_id: db.scope.connection_id,
      store_id: db.scope.store_id,
      run_id: db.scope.run_id,
      urls: [url(1)],
    });
    const s1 = sources.get(url(1))!;
    await expect(
      ledger.markFetching(s1.id, 'someone-else#9', db.scope.run_id),
    ).rejects.toBeInstanceOf(RunLostError);
    await expect(
      ledger.storeBlob({ ...blobInput(s1.id, SHA_A), owner: 'someone-else#9' }),
    ).rejects.toBeInstanceOf(RunLostError);

    const row = await db.prisma.supplierMediaSource.findUniqueOrThrow({
      where: { id: s1.id },
      select: { status: true, attempts: true, blob_id: true },
    });
    expect(row).toEqual({ status: 'PENDING', attempts: 0, blob_id: null });
    expect(
      await db.prisma.supplierMediaBlob.count({ where: { store_id: db.scope.store_id } }),
    ).toBe(0);
  });

  it('names no shop table in any statement', async () => {
    db.log.take();
    const sources = await ledger.planSources({
      connection_id: db.scope.connection_id,
      store_id: db.scope.store_id,
      run_id: db.scope.run_id,
      urls: [url(1), url(2)],
    });
    const s1 = sources.get(url(1))!;
    await ledger.markFetching(s1.id, db.scope.owner, db.scope.run_id);
    await ledger.storeBlob(blobInput(s1.id, SHA_A));
    await ledger.markSource(sources.get(url(2))!.id, 'FAILED', 'MEDIA_HTTP');
    await ledger.bytesStored(db.scope.store_id);
    const log = db.log.take();
    const written = [...new Set(log.map(writtenTable).filter((t): t is string => t !== null))].sort();
    expect(written).toEqual(['SupplierMediaBlob', 'SupplierMediaSource', 'SupplierSyncRun']);
    for (const q of log) {
      expect(q).not.toMatch(/"Product(Image|Variant|Translation)?"/);
    }
  });
});
