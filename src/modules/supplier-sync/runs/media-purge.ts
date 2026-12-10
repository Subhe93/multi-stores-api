import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  MEDIA_PURGE_AGE_MS,
  MEDIA_PURGE_BATCH,
} from '../media/media.constants';
import { keyOfWidth } from '../media/media-keys';
import { MediaStore } from '../media/media.types';
import { emptyPurgeCounts, type MediaPurgeCounts } from './media-report';

/** Statement timeout of the reference check's reads (one batch of 200). */
export const PURGE_CHECK_STATEMENT_TIMEOUT = '30s';
const PURGE_CHECK_TX_TIMEOUT_MS = 120_000;

/*
 * Explicit deletion of stored media files (PHASE5-DESIGN 14). A normal run
 * deletes no file; only a run with `purge` set calls this.
 *
 *   'unreferenced': blobs of the store unreferenced for more than 30 days;
 *   'all':          every blob of the store (mode off, permission withdrawn),
 *                   without the 30-day wait.
 *
 * Batches of 200, each with a read-only reference check before anything is
 * deleted:
 *   - ProductImage rows whose address contains the blob's key, in ANY store
 *     (someone may have pasted the address elsewhere);
 *   - quote lines whose picture address contains it (quotes are kept for 24
 *     months and snapshot product pictures);
 *   - the media_applied of the store's ledger models;
 *   - the store's own products: their option config (colour pictures,
 *     `imageMap`) and the description of every translation.
 * The reads run in one read-only transaction with a statement timeout: a
 * slow check fails the purge (nothing deleted), it never deletes blind.
 * Known limit: collection, page-builder and theme images are not searched;
 * an address pasted there by hand can break after an explicit purge.
 * A referenced blob is kept and its unreferenced mark cleared. Otherwise
 * every width is deleted through the media store (only keys under the
 * store's own prefix). A refused delete (production's key cannot delete
 * today) ends as DELETE_DENIED: a list for the platform admin.
 */
@Injectable()
export class MediaPurge {
  constructor(
    private readonly prisma: PrismaService,
    private readonly media: MediaStore,
  ) {}

  async run(input: {
    store_id: string;
    mode: 'unreferenced' | 'all';
    now: Date;
    signal: AbortSignal;
  }): Promise<MediaPurgeCounts> {
    const counts = emptyPurgeCounts();
    const olderThan = new Date(input.now.getTime() - MEDIA_PURGE_AGE_MS);
    let afterId = '';
    for (;;) {
      if (input.signal.aborted) break;
      const where: Prisma.SupplierMediaBlobWhereInput =
        input.mode === 'all'
          ? {
              store_id: input.store_id,
              state: {
                in: ['STORED', 'LOST', 'DELETE_DENIED', 'DELETE_PENDING'],
              },
              id: { gt: afterId },
            }
          : {
              store_id: input.store_id,
              state: { in: ['STORED', 'DELETE_DENIED'] },
              unreferenced_at: { lt: olderThan },
              id: { gt: afterId },
            };
      const blobs = await this.prisma.supplierMediaBlob.findMany({
        where,
        orderBy: { id: 'asc' },
        take: MEDIA_PURGE_BATCH,
        select: { id: true, key_base: true, widths: true, state: true },
      });
      if (!blobs.length) break;
      afterId = blobs[blobs.length - 1].id;
      counts.checked += blobs.length;
      const referenced = await this.referenced(
        input.store_id,
        blobs.map((b) => b.key_base),
      );
      const keep = blobs.filter((b) => referenced.has(b.key_base));
      if (keep.length) {
        counts.kept_referenced += keep.length;
        await this.prisma.supplierMediaBlob.updateMany({
          where: {
            store_id: input.store_id,
            id: { in: keep.map((b) => b.id) },
          },
          data: { unreferenced_at: null },
        });
      }
      for (const blob of blobs) {
        if (referenced.has(blob.key_base)) continue;
        if (input.signal.aborted) break;
        await this.prisma.supplierMediaBlob.updateMany({
          where: { id: blob.id, store_id: input.store_id },
          data: { state: 'DELETE_PENDING' },
        });
        let denied = false;
        let missingAll = true;
        for (const w of blob.widths) {
          const res = await this.media.delete(
            input.store_id,
            keyOfWidth(blob.key_base, w),
          );
          if (res === 'denied') denied = true;
          if (res !== 'missing') missingAll = false;
        }
        if (denied) counts.denied += 1;
        else if (missingAll) counts.missing += 1;
        else counts.deleted += 1;
        const ops: Prisma.PrismaPromise<unknown>[] = [
          this.prisma.supplierMediaBlob.updateMany({
            where: { id: blob.id, store_id: input.store_id },
            data: { state: denied ? 'DELETE_DENIED' : 'DELETED' },
          }),
        ];
        if (!denied) {
          // A source that wants the content again fetches it again.
          ops.push(
            this.prisma.supplierMediaSource.updateMany({
              where: { store_id: input.store_id, blob_id: blob.id },
              data: { blob_id: null, status: 'PENDING' },
            }),
          );
        }
        await this.prisma.$transaction(ops);
      }
      if (blobs.length < MEDIA_PURGE_BATCH) break;
    }
    return counts;
  }

  /** Key bases among `bases` that something still names (read-only). */
  private async referenced(
    storeId: string,
    bases: string[],
  ): Promise<Set<string>> {
    const out = new Set<string>();
    if (!bases.length) return out;
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT set_config('statement_timeout', ${PURGE_CHECK_STATEMENT_TIMEOUT}, true) AS statement_timeout`;
        const images = await tx.productImage.findMany({
          where: { OR: bases.map((b) => ({ url: { contains: b } })) },
          select: { url: true },
        });
        const quotes = await tx.quoteRequestLine.findMany({
          where: { OR: bases.map((b) => ({ image_url: { contains: b } })) },
          select: { image_url: true },
        });
        const models = await tx.$queryRaw<Array<{ key_base: string }>>`
          SELECT DISTINCT k."key_base"
          FROM unnest(${bases}::text[]) AS k("key_base")
          JOIN "SupplierModel" m
            ON m."store_id" = ${storeId}
           AND m."media_applied" IS NOT NULL
           AND strpos(m."media_applied"::text, k."key_base") > 0`;
        // The store's own products (one creator has one store): colour
        // pictures in the option config, and pictures in descriptions.
        const products = await tx.$queryRaw<Array<{ key_base: string }>>`
          SELECT DISTINCT k."key_base"
          FROM unnest(${bases}::text[]) AS k("key_base")
          JOIN "Store" s ON s."id" = ${storeId}
          JOIN "Product" p ON p."creator_id" = s."creator_id"
          WHERE (p."variant_option_config" IS NOT NULL
                 AND strpos(p."variant_option_config"::text, k."key_base") > 0)
             OR EXISTS (
                  SELECT 1 FROM "ProductTranslation" t
                  WHERE t."product_id" = p."id"
                    AND strpos(t."description", k."key_base") > 0
                )`;
        const texts = [
          ...images.map((i) => i.url),
          ...quotes.map((q) => q.image_url ?? ''),
        ];
        for (const b of bases) {
          if (texts.some((t) => t.includes(b))) out.add(b);
        }
        for (const r of models) out.add(r.key_base);
        for (const r of products) out.add(r.key_base);
        return out;
      },
      { timeout: PURGE_CHECK_TX_TIMEOUT_MS },
    );
  }
}
