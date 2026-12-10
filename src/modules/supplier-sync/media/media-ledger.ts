import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { RunLostError } from '../runs/dry-run.executor';
import { MEDIA_POLICY, type MediaSourceStatus } from './media.constants';
import {
  MediaLedger,
  type MediaBlobRow,
  type MediaSourceRow,
  type MediaValidators,
} from './media.types';

/** Blob states whose files still exist (count against the quota). */
const LIVE_BLOB_STATES = ['STORED', 'DELETE_PENDING', 'DELETE_DENIED'];
const ETAG_MAX = 200;
const LAST_MODIFIED_MAX = 40;
const ERROR_CODE_MAX = 48;

/*
 * Source and blob rows of the media run (PHASE5-DESIGN 7, 9): the app's own
 * tables SupplierMediaSource and SupplierMediaBlob only. No shop table is
 * named here. The unique indexes are the backstop of the single writer (one
 * active run per connection): a unique violation is "already there".
 */
@Injectable()
export class PrismaMediaLedger extends MediaLedger {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async planSources(input: {
    connection_id: string;
    store_id: string;
    run_id: string;
    urls: string[];
  }): Promise<Map<string, MediaSourceRow>> {
    const out = new Map<string, MediaSourceRow>();
    const urls = [...new Set(input.urls)];
    if (!urls.length) return out;
    await this.prisma.supplierMediaSource.createMany({
      data: urls.map((source_url) => ({
        connection_id: input.connection_id,
        store_id: input.store_id,
        kind: 'image',
        source_url,
        status: 'PENDING',
        wanted_run_id: input.run_id,
      })),
      skipDuplicates: true,
    });
    await this.prisma.supplierMediaSource.updateMany({
      where: {
        connection_id: input.connection_id,
        source_url: { in: urls },
        OR: [{ wanted_run_id: { not: input.run_id } }, { wanted_run_id: null }, { unwanted_count: { gt: 0 } }],
      },
      data: { wanted_run_id: input.run_id, unwanted_count: 0 },
    });
    const rows = await this.prisma.supplierMediaSource.findMany({
      where: { connection_id: input.connection_id, source_url: { in: urls } },
      orderBy: { source_url: 'asc' },
    });
    for (const row of rows) out.set(row.source_url, row);
    return out;
  }

  async markFetching(sourceId: string, owner: string, runId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await this.claim(tx, runId, owner);
      await tx.supplierMediaSource.update({
        where: { id: sourceId },
        data: { status: 'FETCHING', attempts: { increment: 1 } },
      });
    });
  }

  async storeBlob(input: {
    source_id: string;
    store_id: string;
    run_id: string;
    owner: string;
    sha256: string;
    key_base: string;
    widths: number[];
    bytes_total: number;
    bytes_source: number;
    width: number;
    height: number;
    validators: MediaValidators;
  }): Promise<MediaBlobRow> {
    return this.prisma.$transaction(async (tx) => {
      await this.claim(tx, input.run_id, input.owner);
      const where = {
        store_id_sha256_policy: {
          store_id: input.store_id,
          sha256: input.sha256,
          policy: MEDIA_POLICY,
        },
      };
      const blob = await tx.supplierMediaBlob.upsert({
        where,
        create: {
          store_id: input.store_id,
          sha256: input.sha256,
          policy: MEDIA_POLICY,
          key_base: input.key_base,
          widths: [...input.widths].sort((a, b) => a - b),
          bytes_total: input.bytes_total,
          bytes_source: input.bytes_source,
          width: input.width,
          height: input.height,
          state: 'STORED',
          first_run_id: input.run_id,
        },
        // Known content: the files were checked (or written) by the caller,
        // so a LOST or purged blob is live again.
        update: {
          key_base: input.key_base,
          widths: [...input.widths].sort((a, b) => a - b),
          bytes_total: input.bytes_total,
          state: 'STORED',
          unreferenced_at: null,
        },
      });
      const now = new Date();
      await tx.supplierMediaSource.update({
        where: { id: input.source_id },
        data: {
          status: 'STORED',
          blob_id: blob.id,
          error_code: null,
          http_etag: input.validators.etag?.slice(0, ETAG_MAX) ?? null,
          http_last_modified:
            input.validators.last_modified?.slice(0, LAST_MODIFIED_MAX) ?? null,
          content_length: input.bytes_source,
          fetched_at: now,
          checked_at: now,
        },
      });
      return blob;
    });
  }

  async markSource(
    sourceId: string,
    status: Exclude<MediaSourceStatus, 'STORED' | 'FETCHING'>,
    errorCode: string | null,
  ): Promise<void> {
    // blob_id is kept: a copy we already hold stays in use (12).
    await this.prisma.supplierMediaSource.update({
      where: { id: sourceId },
      data: {
        status,
        error_code: errorCode ? errorCode.slice(0, ERROR_CODE_MAX) : null,
        checked_at: new Date(),
      },
    });
  }

  async bytesFetchedSince(connectionId: string, since: Date): Promise<number> {
    const agg = await this.prisma.supplierMediaSource.aggregate({
      where: { connection_id: connectionId, fetched_at: { gte: since } },
      _sum: { content_length: true },
    });
    return agg._sum.content_length ?? 0;
  }

  async bytesStored(storeId: string): Promise<number> {
    const agg = await this.prisma.supplierMediaBlob.aggregate({
      where: { store_id: storeId, state: { in: LIVE_BLOB_STATES } },
      _sum: { bytes_total: true },
    });
    return agg._sum.bytes_total ?? 0;
  }

  /** The run row is RUNNING under this runner; locks it until the commit. */
  private async claim(
    tx: Prisma.TransactionClient,
    runId: string,
    owner: string,
  ): Promise<void> {
    const res = await tx.supplierSyncRun.updateMany({
      where: { id: runId, status: 'RUNNING', claimed_by: owner },
      data: { heartbeat_at: new Date() },
    });
    if (res.count !== 1) throw new RunLostError();
  }
}
