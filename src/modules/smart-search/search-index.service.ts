import { Injectable, Logger } from '@nestjs/common';
import {
  CreatorCategoryVisibility,
  ProductStatus,
  StoreType,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  buildSearchDocs,
  displayOf,
  supplierCodeOf,
  type SearchDocDraft,
  type SearchSource,
  type SpellingCounts,
} from './search-doc-builder';

/** Products read (and built) per round trip. */
export const REBUILD_BATCH_SIZE = 100;
/** Rows per createMany / `in` list. */
const WRITE_CHUNK = 500;
/** Most vocabulary terms kept per store (title words first, then common ones). */
export const MAX_TERMS_PER_STORE = 50_000;
/** A build lease older than this belongs to a dead process and is taken over. */
export const BUILD_LEASE_MS = 15 * 60 * 1000;
const LAST_ERROR_MAX = 500;

export type SearchIndexStatus = 'EMPTY' | 'BUILDING' | 'READY';

export type RebuildOutcome =
  | {
      outcome: 'built';
      docs: number;
      terms: number;
      changed: boolean;
      /** Wall-clock time of the build, lease to READY. */
      duration_ms: number;
    }
  | { outcome: 'busy' }
  | { outcome: 'no-store' }
  | { outcome: 'error'; error: string };

export interface SearchIndexStateView {
  status: SearchIndexStatus;
  doc_version: number;
  doc_count: number;
  term_count: number;
  built_at: Date | null;
  /** A build is running now. */
  building: boolean;
  /** The last build failed (it is retried by the worker). */
  has_error: boolean;
}

interface TermStat {
  count: number;
  inTitle: boolean;
  /** StoreSearchTerm.display ('' = written like the term). */
  display: string;
}

const docKey = (d: { kind: string; ref_id: string; locale: string }) =>
  `${d.kind}\u001f${d.ref_id}\u001f${d.locale}`;

function chunks<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** Lets pending requests run between two batches of a long build. */
const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Walks a table in id order, REBUILD_BATCH_SIZE rows at a time: `read` gets
 * the id of the last row of the previous batch (undefined for the first).
 */
async function eachBatch<T extends { id: string }>(
  read: (cursor: string | undefined) => Promise<T[]>,
  handle: (batch: T[]) => Promise<void>,
): Promise<void> {
  let cursor: string | undefined;
  for (;;) {
    const batch: T[] = await read(cursor);
    if (!batch.length) return;
    cursor = batch[batch.length - 1].id;
    await handle(batch);
    if (batch.length < REBUILD_BATCH_SIZE) return;
    await breathe();
  }
}

/**
 * Writer of the search index of the smart_search app (plans/smart-search/
 * PLAN.md, stage 1a). `rebuildStore` reads the PUBLISHED products of ONE
 * store in batches, builds their documents (search-doc-builder.ts), writes
 * only the rows whose content hash changed, removes the rows of products
 * that are gone, refreshes the store vocabulary and raises doc_version.
 *
 * Reads existing tables, writes the four StoreSearch* tables only, and
 * every statement on those is filtered by store_id. Memory is bounded by
 * one batch of products plus the hashes and the vocabulary of one store.
 *
 * A stale document is harmless by design: the listing re-applies its own
 * where to every id the search returns, so a product that was unpublished
 * since the last build is never shown.
 */
@Injectable()
export class SearchIndexService {
  private readonly logger = new Logger(SearchIndexService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** State of a store's index for the owner card (EMPTY when never built). */
  async stateOf(
    storeId: string,
    now: Date = new Date(),
  ): Promise<SearchIndexStateView> {
    const row = await this.prisma.storeSearchState.findUnique({
      where: { store_id: storeId },
    });
    return {
      status: statusOf(row?.status),
      doc_version: row?.doc_version ?? 0,
      doc_count: row?.doc_count ?? 0,
      term_count: row?.term_count ?? 0,
      built_at: row?.built_at ?? null,
      building: leaseActive(row?.build_started_at ?? null, now),
      has_error: Boolean(row?.last_error),
    };
  }

  /**
   * Full pass over one store. Never throws: the outcome says what happened
   * and a failure is also kept in StoreSearchState.last_error. A READY index
   * stays READY (and keeps answering from its current rows) while it is
   * being rebuilt.
   */
  async rebuildStore(
    storeId: string,
    now: Date = new Date(),
  ): Promise<RebuildOutcome> {
    let leased = false;
    const startedAt = Date.now();
    try {
      const store = await this.prisma.store.findUnique({
        where: { id: storeId },
        select: { id: true, creator_id: true, store_type: true },
      });
      if (!store) {
        await this.purgeStore(storeId);
        return { outcome: 'no-store' };
      }

      // Lease: one build per store at a time, also across instances.
      await this.prisma.storeSearchState.upsert({
        where: { store_id: storeId },
        create: { store_id: storeId },
        update: {},
      });
      const lease = await this.prisma.storeSearchState.updateMany({
        where: {
          store_id: storeId,
          OR: [
            { build_started_at: null },
            {
              build_started_at: {
                lt: new Date(now.getTime() - BUILD_LEASE_MS),
              },
            },
          ],
        },
        data: { build_started_at: now },
      });
      if (lease.count === 0) return { outcome: 'busy' };
      leased = true;
      await this.prisma.storeSearchState.updateMany({
        where: { store_id: storeId, status: 'EMPTY' },
        data: { status: 'BUILDING' },
      });

      const result = await this.build(store);

      await this.prisma.storeSearchState.update({
        where: { store_id: storeId },
        data: {
          status: 'READY',
          // Unchanged content keeps the version, and with it the caches.
          ...(result.changed ? { doc_version: { increment: 1 } } : {}),
          doc_count: result.docs,
          term_count: result.terms,
          built_at: new Date(),
          build_started_at: null,
          last_error: null,
        },
      });
      // StoreSearchState.build_started_at is the lease and is null again
      // by now (a finished build must not look like a running one), and the
      // table has no duration column: the duration is kept in the log and
      // in the outcome.
      const duration_ms = Math.max(0, Date.now() - startedAt);
      this.logger.log(
        `Search index of store ${storeId} built in ${duration_ms} ms (${result.docs} docs, ${result.terms} terms, ${result.changed ? 'changed' : 'unchanged'})`,
      );
      return { outcome: 'built', ...result, duration_ms };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `Search index build of store ${storeId} failed: ${error}`,
      );
      if (leased) {
        try {
          await this.prisma.storeSearchState.update({
            where: { store_id: storeId },
            data: {
              build_started_at: null,
              last_error: error.slice(0, LAST_ERROR_MAX),
            },
          });
        } catch {
          // The lease then simply expires after BUILD_LEASE_MS.
        }
      }
      return { outcome: 'error', error };
    }
  }

  /**
   * Forgets the last failure, so the worker does not wait out its back-off
   * (the owner asked for a rebuild).
   */
  async clearError(storeId: string): Promise<void> {
    await this.prisma.storeSearchState.updateMany({
      where: { store_id: storeId, last_error: { not: null } },
      data: { last_error: null },
    });
  }

  /** Removes every search row of a store (the store no longer exists). */
  async purgeStore(storeId: string): Promise<void> {
    await this.prisma.storeSearchDoc.deleteMany({
      where: { store_id: storeId },
    });
    await this.prisma.storeSearchTerm.deleteMany({
      where: { store_id: storeId },
    });
    await this.prisma.storeSearchDirty.deleteMany({
      where: { store_id: storeId },
    });
    await this.prisma.storeSearchState.deleteMany({
      where: { store_id: storeId },
    });
    // Stage 2: the store's vectors and their build state.
    await this.prisma.storeSearchVector.deleteMany({
      where: { store_id: storeId },
    });
    await this.prisma.storeSearchVectorState.deleteMany({
      where: { store_id: storeId },
    });
  }

  private async build(store: {
    id: string;
    creator_id: string;
    store_type: StoreType;
  }): Promise<{ docs: number; terms: number; changed: boolean }> {
    const storeId = store.id;
    const existing = new Map<string, string>();
    for (const row of await this.prisma.storeSearchDoc.findMany({
      where: { store_id: storeId },
      select: { kind: true, ref_id: true, locale: true, source_hash: true },
    })) {
      existing.set(docKey(row), row.source_hash);
    }

    const collections = await this.collectionNames(store.creator_id);
    const categories = new Map<string, Record<string, string>>();
    const seen = new Set<string>();
    const vocabulary = new Map<string, TermStat>();
    // Written forms of the store's words, for the display column.
    const spellings: SpellingCounts = new Map();
    let changed = false;

    const flush = async (sources: SearchSource[]) => {
      const creates: SearchDocDraft[] = [];
      const updates: SearchDocDraft[] = [];
      for (const source of sources) {
        for (const doc of buildSearchDocs(source, spellings)) {
          const key = docKey(doc);
          if (seen.has(key)) continue;
          seen.add(key);
          countTerms(vocabulary, doc);
          const hash = existing.get(key);
          if (hash === undefined) creates.push(doc);
          else if (hash !== doc.source_hash) updates.push(doc);
        }
      }
      if (creates.length) {
        changed = true;
        for (const part of chunks(creates, WRITE_CHUNK)) {
          await this.prisma.storeSearchDoc.createMany({
            data: part.map((doc) => ({ store_id: storeId, ...doc })),
            skipDuplicates: true,
          });
        }
      }
      for (const doc of updates) {
        changed = true;
        await this.prisma.storeSearchDoc.updateMany({
          where: {
            store_id: storeId,
            kind: doc.kind,
            ref_id: doc.ref_id,
            locale: doc.locale,
          },
          data: {
            title_norm: doc.title_norm,
            title_tokens: doc.title_tokens,
            key_tokens: doc.key_tokens,
            body_tokens: doc.body_tokens,
            codes: doc.codes,
            source_hash: doc.source_hash,
            updated_at: new Date(),
          },
        });
      }
    };

    // Own products of the store (what the list calls ownWhere).
    await eachBatch(
      (cursor) =>
        this.prisma.product.findMany({
          where: {
            creator_id: store.creator_id,
            status: ProductStatus.PUBLISHED,
          },
          orderBy: { id: 'asc' },
          take: REBUILD_BATCH_SIZE,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          select: {
            id: true,
            sku: true,
            mpn: true,
            gtin: true,
            // Read for the supplier code inside it only (supplierCodeOf).
            external_ref: true,
            brand: true,
            category_id: true,
            translations: {
              select: {
                locale: true,
                title: true,
                description: true,
                short_description: true,
                variant_option_labels: true,
              },
            },
            tags: { select: { tag: true } },
            variants: {
              where: { is_active: true },
              select: {
                sku: true,
                mpn: true,
                external_ref: true,
                options: true,
              },
            },
            creator_categories: { select: { creator_category_id: true } },
          },
        }),
      async (batch) => {
        await this.loadCategoryNames(
          categories,
          batch.map((p) => p.category_id),
        );
        await flush(
          batch.map((p) => ({
            kind: 'p' as const,
            id: p.id,
            translations: p.translations,
            brand: p.brand,
            codes: [
              p.sku,
              p.mpn,
              p.gtin,
              supplierCodeOf(p.external_ref),
              ...p.variants.flatMap((v) => [
                v.sku,
                v.mpn,
                supplierCodeOf(v.external_ref),
              ]),
            ],
            tags: p.tags.map((t) => t.tag),
            collections: p.creator_categories.flatMap(
              (link) => collections.get(link.creator_category_id) ?? [],
            ),
            category: categories.get(p.category_id) ?? null,
            variantOptions: p.variants.map((v) => v.options),
          })),
        );
      },
    );

    // Custom products (provider resells): never listed by an INDEPENDENT store.
    if (store.store_type !== StoreType.INDEPENDENT) {
      await eachBatch(
        (cursor) =>
          this.prisma.customProduct.findMany({
            where: {
              creator_id: store.creator_id,
              status: ProductStatus.PUBLISHED,
            },
            orderBy: { id: 'asc' },
            take: REBUILD_BATCH_SIZE,
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            select: {
              id: true,
              translations: {
                select: { locale: true, title: true, description: true },
              },
              creator_categories: { select: { creator_category_id: true } },
              selected_variants: {
                select: {
                  variant: { select: { options: true, is_active: true } },
                },
              },
              product: { select: { brand: true, category_id: true } },
            },
          }),
        async (batch) => {
          await this.loadCategoryNames(
            categories,
            batch.map((c) => c.product.category_id),
          );
          await flush(
            batch.map((c) => ({
              kind: 'cp' as const,
              id: c.id,
              translations: c.translations,
              brand: c.product.brand,
              codes: [],
              tags: [],
              collections: c.creator_categories.flatMap(
                (link) => collections.get(link.creator_category_id) ?? [],
              ),
              category: categories.get(c.product.category_id) ?? null,
              variantOptions: c.selected_variants
                .filter((s) => s.variant.is_active)
                .map((s) => s.variant.options),
            })),
          );
        },
      );
    }

    // Rows of products that are gone, unpublished or lost a translation.
    const stale = [...existing.keys()].filter((key) => !seen.has(key));
    if (stale.length) {
      changed = true;
      const groups = new Map<string, string[]>();
      for (const key of stale) {
        const [kind, refId, locale] = key.split('\u001f');
        const group = `${kind}\u001f${locale}`;
        const ids = groups.get(group);
        if (ids) ids.push(refId);
        else groups.set(group, [refId]);
      }
      for (const [group, ids] of groups) {
        const [kind, locale] = group.split('\u001f');
        for (const part of chunks(ids, WRITE_CHUNK)) {
          await this.prisma.storeSearchDoc.deleteMany({
            where: { store_id: storeId, kind, locale, ref_id: { in: part } },
          });
        }
      }
    }

    for (const [term, stat] of vocabulary) {
      stat.display = displayOf(term, spellings);
    }
    spellings.clear();
    const terms = await this.writeVocabulary(storeId, vocabulary);
    return {
      docs: seen.size,
      terms: terms.count,
      changed: changed || terms.changed,
    };
  }

  /**
   * Names per locale of what a link to a collection row says about a
   * product: the row's own names, plus the names of every active tag-rule
   * collection that lists the row. Only PUBLIC rows give names: an INTERNAL
   * row is a private label of the creator, never a storefront page, and
   * its name must not become a search word (it could be shown back to a
   * shopper as a correction or a suggestion). A product linked to an
   * INTERNAL label still gets the names of the PUBLIC tag-rule collections
   * that list the label.
   */
  private async collectionNames(
    creatorId: string,
  ): Promise<Map<string, Record<string, string>[]>> {
    const rows = await this.prisma.creatorCategory.findMany({
      where: { creator_id: creatorId, is_active: true },
      select: {
        id: true,
        match_rule: true,
        match_tags: true,
        visibility: true,
        translations: { select: { locale: true, name: true } },
      },
    });
    const out = new Map<string, Record<string, string>[]>();
    const add = (id: string, names: Record<string, string>) => {
      const list = out.get(id);
      if (list) list.push(names);
      else out.set(id, [names]);
    };
    for (const row of rows) {
      if (row.visibility !== CreatorCategoryVisibility.PUBLIC) continue;
      const names: Record<string, string> = {};
      for (const tr of row.translations) names[tr.locale] = tr.name;
      if (!Object.keys(names).length) continue;
      add(row.id, names);
      if (row.match_rule === 'TAGS') {
        for (const tagId of row.match_tags) add(tagId, names);
      }
    }
    return out;
  }

  private async loadCategoryNames(
    known: Map<string, Record<string, string>>,
    ids: string[],
  ): Promise<void> {
    const missing = [...new Set(ids)].filter((id) => !known.has(id));
    if (!missing.length) return;
    for (const id of missing) known.set(id, {});
    const rows = await this.prisma.categoryTranslation.findMany({
      where: { category_id: { in: missing } },
      select: { category_id: true, locale: true, name: true },
    });
    for (const row of rows) known.get(row.category_id)![row.locale] = row.name;
  }

  /**
   * Brings StoreSearchTerm of the store in line with the vocabulary of this
   * build: only new, changed and gone terms are written.
   */
  private async writeVocabulary(
    storeId: string,
    vocabulary: Map<string, TermStat>,
  ): Promise<{ count: number; changed: boolean }> {
    let wanted = [...vocabulary.entries()];
    if (wanted.length > MAX_TERMS_PER_STORE) {
      wanted = wanted
        .sort(
          (a, b) =>
            Number(b[1].inTitle) - Number(a[1].inTitle) ||
            b[1].count - a[1].count ||
            (a[0] < b[0] ? -1 : 1),
        )
        .slice(0, MAX_TERMS_PER_STORE);
    }
    const current = new Map<string, TermStat>();
    for (const row of await this.prisma.storeSearchTerm.findMany({
      where: { store_id: storeId },
      select: { term: true, doc_count: true, in_title: true, display: true },
    })) {
      current.set(row.term, {
        count: row.doc_count,
        inTitle: row.in_title,
        display: row.display,
      });
    }

    const creates: { term: string; stat: TermStat }[] = [];
    // Changed terms grouped by their new values: one updateMany per group.
    const updates = new Map<string, { stat: TermStat; terms: string[] }>();
    for (const [term, stat] of wanted) {
      const had = current.get(term);
      current.delete(term);
      if (!had) {
        creates.push({ term, stat });
      } else if (
        had.count !== stat.count ||
        had.inTitle !== stat.inTitle ||
        had.display !== stat.display
      ) {
        const group = `${stat.count}:${stat.inTitle ? 1 : 0}:${stat.display}`;
        const entry = updates.get(group);
        if (entry) entry.terms.push(term);
        else updates.set(group, { stat, terms: [term] });
      }
    }
    const gone = [...current.keys()];

    for (const part of chunks(gone, WRITE_CHUNK)) {
      await this.prisma.storeSearchTerm.deleteMany({
        where: { store_id: storeId, term: { in: part } },
      });
    }
    for (const part of chunks(creates, WRITE_CHUNK)) {
      await this.prisma.storeSearchTerm.createMany({
        data: part.map(({ term, stat }) => ({
          store_id: storeId,
          term,
          doc_count: stat.count,
          in_title: stat.inTitle,
          display: stat.display,
        })),
        skipDuplicates: true,
      });
    }
    for (const { stat, terms } of updates.values()) {
      for (const part of chunks(terms, WRITE_CHUNK)) {
        await this.prisma.storeSearchTerm.updateMany({
          where: { store_id: storeId, term: { in: part } },
          data: {
            doc_count: stat.count,
            in_title: stat.inTitle,
            display: stat.display,
          },
        });
      }
    }
    return {
      count: wanted.length,
      changed: gone.length > 0 || creates.length > 0 || updates.size > 0,
    };
  }
}

function countTerms(vocabulary: Map<string, TermStat>, doc: SearchDocDraft) {
  const inDoc = new Map<string, boolean>();
  for (const t of doc.title_tokens) inDoc.set(t, true);
  for (const t of doc.key_tokens) if (!inDoc.has(t)) inDoc.set(t, false);
  for (const t of doc.body_tokens) if (!inDoc.has(t)) inDoc.set(t, false);
  for (const [term, inTitle] of inDoc) {
    const stat = vocabulary.get(term);
    if (stat) {
      stat.count++;
      if (inTitle) stat.inTitle = true;
    } else {
      vocabulary.set(term, { count: 1, inTitle, display: '' });
    }
  }
}

function statusOf(value: string | undefined): SearchIndexStatus {
  return value === 'READY' || value === 'BUILDING' ? value : 'EMPTY';
}

function leaseActive(startedAt: Date | null, now: Date): boolean {
  return (
    startedAt !== null && now.getTime() - startedAt.getTime() < BUILD_LEASE_MS
  );
}
