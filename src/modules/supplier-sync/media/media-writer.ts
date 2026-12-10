import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { validateOptionConfig } from '../../personalization/personalization-config.validator';
import {
  ApplyLockTimeoutError,
  ApplyOwnershipError,
  ApplyRunLostError,
  ApplyTxRunner,
  type WriteScope,
} from '../apply/apply.types';
import { assertOwned } from '../apply/tx';
import { pgSafeJson, pgSafeText, setOwn } from '../connectors/normalize.util';
import type { MediaWritePlan } from './media-planner';
import {
  MediaShopWriter,
  type MediaModelPlan,
  type MediaModelWriteResult,
} from './media.types';

/*
 * The only writer of ProductImage rows and of the colour imageMap of
 * Product.variant_option_config for the media run (PHASE5-DESIGN 4.2, 4.3,
 * 10.5, 13). One model, one transaction through ApplyTxRunner (local lock
 * and statement timeouts, claim check). Inside it the product (under the
 * store's creator), its product-level image rows and its option config are
 * read AGAIN, and the plan is applied to what is stored now:
 *
 *   - a removal or a replacement touches only a row that still carries the
 *     address the run wrote; an owner row is never named;
 *   - an appended row goes after the highest sort_order; the featured flag
 *     is set only when the product has no featured image left;
 *   - an imageMap entry is set or removed only while it still holds the
 *     value the plan was made from (`colors_before`); otherwise the owner
 *     changed it in between and it is left alone;
 *   - the config write is conditional on the config read in this
 *     transaction (equal JSON), and the merged config passes
 *     validateOptionConfig first;
 *   - the model's media columns of the ledger are written last.
 *
 * Shop tables: client calls on productImage and product only, each bounded
 * by the product id read under the creator. No raw SQL. A Product column
 * other than variant_option_config is never written; ProductVariant never.
 */

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const json = (v: unknown): Prisma.InputJsonValue =>
  pgSafeJson(v) as unknown as Prisma.InputJsonValue;

/** A row changed between the plan and the write: nothing was written. */
export class MediaStaleError extends Error {
  constructor(readonly reason: string) {
    super(`A row changed since the media plan was made (${reason})`);
    this.name = 'MediaStaleError';
  }
}

function hasExtras(plan: MediaModelPlan): plan is MediaWritePlan {
  return 'colors_before' in plan && 'color_option' in plan;
}

/** The colour entry's imageMap after the plan, against the config stored now. */
export function applyColorPlan(
  stored: unknown,
  plan: MediaModelPlan,
): { config: unknown[]; changed: boolean } | null {
  if (!Array.isArray(stored)) return null;
  const option = hasExtras(plan) ? plan.color_option : null;
  const before = hasExtras(plan) ? plan.colors_before : {};
  if (option === null) return null;
  let changed = false;
  const config = (stored as unknown[]).map((entry) => {
    if (!isObject(entry) || entry.name !== option) return entry;
    const map: Record<string, unknown> = {};
    if (isObject(entry.imageMap)) {
      for (const [k, v] of Object.entries(entry.imageMap)) setOwn(map, k, v);
    }
    const expected = (value: string): string | undefined =>
      Object.hasOwn(before, value) ? (before[value] ?? undefined) : undefined;
    for (const [value, url] of Object.entries(plan.colors.set)) {
      const cur = Object.hasOwn(map, value) ? map[value] : undefined;
      if (cur !== expected(value)) continue;
      if (cur === url) continue;
      setOwn(map, value, pgSafeText(url));
      changed = true;
    }
    for (const value of plan.colors.remove) {
      const cur = Object.hasOwn(map, value) ? map[value] : undefined;
      if (cur === undefined || cur !== expected(value)) continue;
      delete map[value];
      changed = true;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(entry)) setOwn(out, k, v);
    setOwn(out, 'imageMap', map);
    return out;
  });
  return { config, changed };
}

@Injectable()
export class MediaWriter extends MediaShopWriter {
  constructor(private readonly tx: ApplyTxRunner) {
    super();
  }

  async writeModel(
    scope: {
      run_id: string;
      owner: string;
      store_id: string;
      creator_id: string;
      connection_id: string;
    },
    plan: MediaModelPlan,
  ): Promise<MediaModelWriteResult> {
    const writeScope: WriteScope = {
      run_id: scope.run_id,
      owner: scope.owner,
      connection_id: scope.connection_id,
      connector_key: '',
      store_id: scope.store_id,
      creator_id: scope.creator_id,
      primary_locale: '',
    };
    try {
      return await this.tx.run(writeScope, async (tx) => {
        const product = await tx.product.findFirst({
          where: { id: plan.product_id, creator_id: scope.creator_id },
          select: { id: true, status: true, variant_option_config: true },
        });
        if (!product) throw new ApplyOwnershipError('product');
        assertOwned('product', [product.id], [plan.product_id]);
        const pid = product.id;
        let shopWrote = false;

        // -- Gallery rows (product level only) ---------------------------------
        const images = await tx.productImage.findMany({
          where: { product_id: pid, variant_id: null },
          orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
          select: { id: true, url: true, sort_order: true, is_featured: true },
        });
        const removeSet = new Set(plan.gallery.remove);
        const removeIds = images.filter((i) => removeSet.has(i.url)).map((i) => i.id);
        if (removeIds.length) {
          assertOwned('image', images.map((i) => i.id), removeIds);
          await tx.productImage.deleteMany({
            where: { product_id: pid, id: { in: removeIds } },
          });
          shopWrote = true;
        }
        const remaining = images.filter((i) => !removeIds.includes(i.id));
        const urls = new Set(remaining.map((i) => i.url));
        for (const { from, to } of plan.gallery.replace) {
          if (from === to || !urls.has(from) || urls.has(to)) continue;
          const res = await tx.productImage.updateMany({
            where: { product_id: pid, variant_id: null, url: from },
            data: { url: pgSafeText(to) },
          });
          if (res.count > 0) {
            urls.delete(from);
            urls.add(to);
            for (const r of remaining) if (r.url === from) r.url = to;
            shopWrote = true;
          }
        }
        const adds = [...new Set(plan.gallery.add)].filter((u) => !urls.has(u));
        const featuredLeft = remaining.some((i) => i.is_featured);
        if (adds.length) {
          let next = remaining.reduce((m, i) => Math.max(m, i.sort_order), -1) + 1;
          const featureNew =
            plan.gallery.feature_first && !featuredLeft && remaining.length === 0;
          await tx.productImage.createMany({
            data: adds.map((url, i) => ({
              product_id: pid,
              url: pgSafeText(url),
              sort_order: next++,
              is_featured: featureNew && i === 0,
            })),
          });
          shopWrote = true;
        }
        if (plan.gallery.feature_first && !featuredLeft && remaining.length > 0) {
          // A removal left the product without a featured image: the first
          // remaining row (lowest sort_order) becomes featured.
          await tx.productImage.updateMany({
            where: { product_id: pid, id: remaining[0].id },
            data: { is_featured: true },
          });
          shopWrote = true;
        }

        // -- Colour pictures (imageMap of the colour option) --------------------
        if (Object.keys(plan.colors.set).length || plan.colors.remove.length) {
          const merged = applyColorPlan(product.variant_option_config, plan);
          if (merged?.changed && validateOptionConfig(merged.config).length === 0) {
            const stored = product.variant_option_config;
            const res = await tx.product.updateMany({
              where: {
                id: pid,
                creator_id: scope.creator_id,
                variant_option_config: {
                  equals:
                    stored === null || stored === undefined
                      ? Prisma.AnyNull
                      : (stored as Prisma.InputJsonValue),
                },
              },
              data: { variant_option_config: json(merged.config) },
            });
            if (res.count !== 1) throw new MediaStaleError('option_config');
            shopWrote = true;
          }
        }

        // -- Ledger: the model's media columns (own table) ----------------------
        const action = shopWrote ? 'WRITE' : 'UNCHANGED';
        const led = await tx.supplierModel.updateMany({
          where: {
            connection_id: scope.connection_id,
            store_id: scope.store_id,
            supplier_code: plan.model_code,
            product_id: pid,
          },
          data: {
            media_applied: json(plan.next_applied),
            media_hash: plan.next_hash,
            media_at: new Date(),
            last_media_run_id: scope.run_id,
            last_media_action: action,
          },
        });
        if (led.count !== 1) throw new MediaStaleError('ledger');
        return {
          action,
          published: shopWrote && String(product.status) === 'PUBLISHED',
        } as MediaModelWriteResult;
      });
    } catch (e) {
      if (e instanceof ApplyRunLostError) throw e;
      if (e instanceof ApplyLockTimeoutError) {
        return { action: 'ERROR', code: 'WRITE_LOCK_TIMEOUT', published: false };
      }
      return { action: 'ERROR', code: 'WRITE_FAILED', published: false };
    }
  }
}
