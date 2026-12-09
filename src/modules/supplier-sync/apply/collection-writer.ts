import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  resolveSlugBase,
  uniqueCollectionSlug,
  type SlugDb,
} from '../../../common/slug/wp-slug';
import { PrismaService } from '../../../prisma/prisma.service';
import { cutText, pgSafeText } from '../connectors/normalize.util';
import {
  APPLY_ISSUE_LEVEL,
  CATEGORY_WALK_MAX,
  COLLECTION_MAX_DEPTH,
  COLLECTION_NAME_MAX,
  COLLECTIONS_PER_TX,
  EXTERNAL_REF_MAX,
  isPendingCollectionId,
  refPrefix,
  type ApplyIssueCode,
} from './apply.constants';
import {
  ApplyCollectionWriter,
  ApplyOwnershipError,
  ApplyTxRunner,
  type CollectionApplyResult,
  type CollectionIndex,
  type CollectionPlan,
  type CollectionPlanItem,
  type CollectionState,
  type PlanIssue,
  type ShopCollection,
  type WriteScope,
} from './apply.types';
import {
  readAutoRows,
  readCategoryRows,
  saveAutoLink,
  saveCategoryLink,
} from './auto-collection.store';

/*
 * The collections stage of an apply (plans/namez-business/PHASE2-DESIGN.md,
 * sections 3.6, 6 and 9.4): the rule collections (brand, audience) and one
 * collection per supplier category in mode AUTO.
 *
 * What this file may write:
 *   - a collection of the run's creator that carries a reference of the run's
 *     connector (`sup:<connector>:...`), and its name in the primary locale;
 *   - the two ledger tables of the import (through auto-collection.store).
 * Nothing else. A collection the owner mapped a category to (MAPPED) is only
 * ever read. Nothing is deleted. Product links are not written here: they
 * are part of a model's plan and of its transaction (product writer).
 *
 * Ownership: every id written was read under `scope.creator_id` in
 * `readState` (or created in this call), every collection statement is
 * bounded by that creator as well, and an UPDATE or ADOPT additionally
 * needs the stored reference to equal the plan's. Anything else raises
 * ApplyOwnershipError before a statement is sent.
 */

type Tx = Prisma.TransactionClient;

/** What the writer knows of a collection: enough for slugs and depths. */
interface Node {
  slug: string;
  parent_id: string | null;
}

/** State of one `apply` call, shared by its transactions. */
interface Session {
  scope: WriteScope;
  prefix: string;
  /** Collections read under the creator, or created here. */
  owned: Map<string, { external_ref: string | null }>;
  /** Owned collections and ancestors read on the way. */
  nodes: Map<string, Node>;
  /** Reference -> collection id the links of that reference go to. */
  idByRef: Map<string, string>;
  /** Ids of the category map rows read under the connection. */
  categoryRowIds: Set<string>;
  /** Slugs of the creator's collections; null until a create needs them. */
  slugs: Set<string> | null;
  created: number;
  updated: number;
  adopted: number;
  statements: number;
  issues: PlanIssue[];
}

@Injectable()
export class CollectionWriter extends ApplyCollectionWriter {
  constructor(
    private readonly prisma: PrismaService,
    private readonly txRunner: ApplyTxRunner,
  ) {
    super();
  }

  /**
   * Three reads: the category map, the rule rows, and the creator's
   * collections that carry a reference of this connector or are named by
   * one of those rows. A named id of another creator is simply not found.
   */
  async readState(scope: WriteScope): Promise<CollectionState> {
    const categories = await readCategoryRows(this.prisma, scope);
    const auto = await readAutoRows(this.prisma, scope);
    const named = new Set<string>();
    for (const row of [...categories, ...auto]) {
      if (row.creator_category_id) named.add(row.creator_category_id);
    }
    const rows = await this.prisma.creatorCategory.findMany({
      where: {
        creator_id: scope.creator_id,
        OR: [
          { external_ref: { startsWith: refPrefix(scope.connector_key) } },
          ...(named.size ? [{ id: { in: [...named] } }] : []),
        ],
      },
      select: {
        id: true,
        external_ref: true,
        parent_id: true,
        slug: true,
        translations: {
          where: { locale: scope.primary_locale },
          select: { name: true },
        },
      },
    });
    const shop = new Map<string, ShopCollection>();
    for (const r of rows) {
      shop.set(r.id, {
        id: r.id,
        external_ref: r.external_ref,
        parent_id: r.parent_id,
        slug: r.slug,
        name: r.translations[0]?.name ?? null,
      });
    }
    return { categories, auto, shop };
  }

  async apply(
    scope: WriteScope,
    state: CollectionState,
    plan: CollectionPlan,
  ): Promise<CollectionApplyResult> {
    const s: Session = {
      scope,
      prefix: refPrefix(scope.connector_key),
      owned: new Map(),
      nodes: new Map(),
      idByRef: new Map(),
      categoryRowIds: new Set(state.categories.map((c) => c.id)),
      slugs: null,
      created: 0,
      updated: 0,
      adopted: 0,
      statements: 0,
      issues: [],
    };
    for (const c of state.shop.values()) {
      s.owned.set(c.id, { external_ref: c.external_ref });
      s.nodes.set(c.id, { slug: c.slug, parent_id: c.parent_id });
      if (c.external_ref?.startsWith(s.prefix)) {
        s.idByRef.set(c.external_ref, c.id);
      }
    }
    // Every item is checked before the first statement, so a plan that names
    // a foreign row writes nothing at all.
    for (const item of plan.items) this.assertItem(s, item);

    const writes = plan.items.filter((i) => i.action !== 'NONE');
    for (let i = 0; i < writes.length; i += COLLECTIONS_PER_TX) {
      const chunk = writes.slice(i, i + COLLECTIONS_PER_TX);
      await this.txRunner.run(scope, async (tx) => {
        await this.adoptExisting(tx, s, chunk);
        for (const item of chunk) await this.writeItem(tx, s, item);
      });
    }

    return {
      index: this.buildIndex(s, plan),
      created: s.created,
      updated: s.updated,
      adopted: s.adopted,
      // Every collection of the import is PUBLIC: a new one or a renamed or
      // moved one is something the storefront shows.
      public_changed: s.created + s.updated > 0,
      statements: s.statements,
      issues: s.issues,
    };
  }

  /** Refuses an item that points outside the run's connector or creator. */
  private assertItem(s: Session, item: CollectionPlanItem): void {
    if (
      !item.external_ref.startsWith(s.prefix) ||
      item.external_ref.length > EXTERNAL_REF_MAX
    ) {
      throw new ApplyOwnershipError('collection reference');
    }
    if (item.kind === 'category') {
      // A category row is never created here: the fetch side owns the map.
      if (item.action !== 'NONE' && !item.ledger_id) {
        throw new ApplyOwnershipError('category map row');
      }
      if (item.ledger_id && !s.categoryRowIds.has(item.ledger_id)) {
        throw new ApplyOwnershipError('category map row');
      }
    }
    if (item.action === 'CREATE') return;
    const id = item.creator_category_id;
    if (id === null) {
      // A NONE item without a collection writes nothing and links nothing.
      if (item.action === 'NONE') return;
      throw new ApplyOwnershipError('collection');
    }
    const row = s.owned.get(id);
    if (!row) throw new ApplyOwnershipError('collection');
    // To be written, the stored reference must be the plan's: a collection of
    // the owner (a MAPPED target, or any other) can never be renamed, moved
    // or adopted. An item that writes nothing may name one (a category put
    // back to AUTO while its row still names the owner's collection): it is
    // only linked to.
    if (item.action !== 'NONE' && row.external_ref !== item.external_ref) {
      throw new ApplyOwnershipError('collection');
    }
    s.idByRef.set(item.external_ref, id);
  }

  /**
   * One read per transaction that creates something: collections that carry
   * one of the references already (the state was read before another attempt
   * committed, or `apply` is called twice with one state). They are adopted
   * instead of inserted, so a repeat can never hit the unique key.
   */
  private async adoptExisting(
    tx: Tx,
    s: Session,
    chunk: CollectionPlanItem[],
  ): Promise<void> {
    const refs = chunk
      .filter((i) => i.action === 'CREATE' && !s.idByRef.has(i.external_ref))
      .map((i) => i.external_ref);
    if (!refs.length) return;
    s.statements += 1;
    const rows = await tx.creatorCategory.findMany({
      where: { creator_id: s.scope.creator_id, external_ref: { in: refs } },
      select: { id: true, external_ref: true, parent_id: true, slug: true },
    });
    for (const r of rows) {
      if (!r.external_ref) continue;
      s.owned.set(r.id, { external_ref: r.external_ref });
      s.nodes.set(r.id, { slug: r.slug, parent_id: r.parent_id });
      s.idByRef.set(r.external_ref, r.id);
    }
  }

  private async writeItem(
    tx: Tx,
    s: Session,
    item: CollectionPlanItem,
  ): Promise<void> {
    // The parent is an earlier item of the plan. Without a collection for it
    // (it was left out below) this one is left out as well.
    let parentId: string | null = null;
    if (item.parent_ref !== null) {
      parentId = s.idByRef.get(item.parent_ref) ?? null;
      if (parentId === null) {
        if (item.action === 'CREATE' && !s.idByRef.has(item.external_ref)) {
          this.issue(s, 'CATEGORY_UNMAPPED', item, 'parent has no collection');
          return;
        }
      }
    }

    const existing = s.idByRef.get(item.external_ref) ?? null;
    if (item.action === 'CREATE' && existing === null) {
      await this.create(tx, s, item, parentId);
      return;
    }
    if (existing === null) throw new ApplyOwnershipError('collection');
    if (item.action === 'UPDATE') {
      await this.update(tx, s, item, existing, parentId);
      return;
    }
    // ADOPT, or a CREATE whose collection exists already: only the ledger.
    await this.saveLink(tx, s, item, existing);
    s.adopted += 1;
  }

  private async create(
    tx: Tx,
    s: Session,
    item: CollectionPlanItem,
    parentId: string | null,
  ): Promise<void> {
    const name = collectionName(item.name);
    if (!name) {
      this.issue(s, 'CATEGORY_UNMAPPED', item, 'no usable name');
      return;
    }
    // The real depth of the parent decides, not the planned one: the owner
    // may have moved a collection of the import further down.
    if (parentId !== null) {
      const parentDepth = await this.depthOf(tx, s, parentId);
      if (parentDepth === null || parentDepth + 1 > COLLECTION_MAX_DEPTH) {
        // No collection: what would be linked to it goes to the parent.
        s.idByRef.set(item.external_ref, parentId);
        this.issue(s, 'CATEGORY_DEPTH_FLATTENED', item, 'parent is too deep');
        return;
      }
    }

    const { slug: base } = resolveSlugBase({
      candidates: [item.slug_base, name],
      locale: s.scope.primary_locale,
      prefix: 'collection',
    });
    const slug = await uniqueCollectionSlug(
      await this.slugDb(tx, s),
      s.scope.creator_id,
      base,
      this.ancestorSlugs(s, parentId),
    );
    if (slug !== base) {
      this.issue(s, 'SLUG_COLLISION', item, 'slug taken, a free one was used');
    }

    s.statements += 2;
    const row = await tx.creatorCategory.create({
      data: {
        creator_id: s.scope.creator_id,
        parent_id: parentId,
        slug,
        sort_order: item.sort_order,
        external_ref: item.external_ref,
        match_rule: 'MANUAL',
        visibility: 'PUBLIC',
        is_active: true,
        // An empty collection of the import stays out of the sitemap.
        noindex_when_empty: true,
      },
      select: { id: true },
    });
    await tx.creatorCategoryTranslation.create({
      data: {
        creator_category_id: row.id,
        locale: s.scope.primary_locale,
        name,
      },
      select: { id: true },
    });
    s.owned.set(row.id, { external_ref: item.external_ref });
    s.nodes.set(row.id, { slug, parent_id: parentId });
    s.idByRef.set(item.external_ref, row.id);
    s.slugs?.add(slug);
    await this.saveLink(tx, s, item, row.id);
    s.created += 1;
  }

  private async update(
    tx: Tx,
    s: Session,
    item: CollectionPlanItem,
    id: string,
    parentId: string | null,
  ): Promise<void> {
    const name = item.set?.name ? collectionName(item.name) : null;
    let moveParent = item.set?.parent === true;
    if (moveParent && item.parent_ref !== null && parentId === null) {
      // The wanted parent has no collection: the collection stays where it is.
      moveParent = false;
    }
    if (moveParent && !(await this.canMove(tx, s, id, parentId))) {
      this.issue(s, 'CATEGORY_DEPTH_FLATTENED', item, 'move would be too deep');
      moveParent = false;
    }

    if (name !== null || moveParent) {
      // Bounded by the creator; it also locks the row, so the name below is
      // never written next to a concurrent delete.
      s.statements += 1;
      const res = await tx.creatorCategory.updateMany({
        where: { id, creator_id: s.scope.creator_id },
        data: {
          ...(moveParent ? { parent_id: parentId } : {}),
          updated_at: new Date(),
        },
      });
      // Deleted since the read: nothing is written; the next run plans it anew.
      if (res.count !== 1) return;
      if (name !== null) {
        s.statements += 1;
        await tx.creatorCategoryTranslation.upsert({
          where: {
            creator_category_id_locale: {
              creator_category_id: id,
              locale: s.scope.primary_locale,
            },
          },
          create: {
            creator_category_id: id,
            locale: s.scope.primary_locale,
            name,
          },
          update: { name },
          select: { id: true },
        });
      }
      if (moveParent) {
        const node = s.nodes.get(id);
        if (node) node.parent_id = parentId;
      }
      s.updated += 1;
    }
    await this.saveLink(tx, s, item, id);
  }

  /** The ledger row of an item: which collection, and the hash as written. */
  private async saveLink(
    tx: Tx,
    s: Session,
    item: CollectionPlanItem,
    id: string,
  ): Promise<void> {
    const link = { creator_category_id: id, applied_hash: item.applied_hash };
    s.statements += 1;
    if (item.kind === 'auto') {
      await saveAutoLink(tx, s.scope, item.key, link);
      return;
    }
    if (!item.ledger_id) throw new ApplyOwnershipError('category map row');
    await saveCategoryLink(tx, s.scope, item.ledger_id, link);
  }

  /**
   * Level of a collection (root = 0), from the rows known so far; an
   * ancestor not read yet (a collection of the owner) is read under the
   * creator. Null: the chain is broken, loops or is longer than any tree the
   * platform allows.
   */
  private async depthOf(
    tx: Tx,
    s: Session,
    id: string,
  ): Promise<number | null> {
    const seen = new Set<string>();
    let cursor = id;
    for (let depth = 0; depth <= CATEGORY_WALK_MAX; depth += 1) {
      if (seen.has(cursor)) return null;
      seen.add(cursor);
      let node = s.nodes.get(cursor);
      if (!node) {
        s.statements += 1;
        const row = await tx.creatorCategory.findFirst({
          where: { id: cursor, creator_id: s.scope.creator_id },
          select: { slug: true, parent_id: true },
        });
        if (!row) return null;
        node = { slug: row.slug, parent_id: row.parent_id };
        s.nodes.set(cursor, node);
      }
      if (node.parent_id === null) return depth;
      cursor = node.parent_id;
    }
    return null;
  }

  /** A move keeps the tree a tree of at most three levels. */
  private async canMove(
    tx: Tx,
    s: Session,
    id: string,
    parentId: string | null,
  ): Promise<boolean> {
    let depth = 0;
    if (parentId !== null) {
      if (parentId === id) return false;
      const parentDepth = await this.depthOf(tx, s, parentId);
      if (parentDepth === null) return false;
      // The new parent must not sit below the collection itself.
      let cursor: string | null = parentId;
      while (cursor !== null) {
        if (cursor === id) return false;
        cursor = s.nodes.get(cursor)?.parent_id ?? null;
      }
      depth = parentDepth + 1;
    }
    return depth + this.heightBelow(s, id) <= COLLECTION_MAX_DEPTH;
  }

  /** Levels below a collection, among the collections known to the call. */
  private heightBelow(s: Session, id: string, guard = 0): number {
    if (guard > CATEGORY_WALK_MAX) return guard;
    let height = 0;
    for (const [childId, node] of s.nodes) {
      if (node.parent_id !== id || childId === id) continue;
      height = Math.max(height, 1 + this.heightBelow(s, childId, guard + 1));
    }
    return height;
  }

  /** Slugs of the ancestors of a new collection, nearest first. */
  private ancestorSlugs(s: Session, parentId: string | null): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    let cursor = parentId;
    while (cursor && !seen.has(cursor) && out.length <= COLLECTION_MAX_DEPTH) {
      seen.add(cursor);
      const node = s.nodes.get(cursor);
      if (!node) break;
      out.push(node.slug);
      cursor = node.parent_id;
    }
    return out;
  }

  /**
   * What `uniqueCollectionSlug` asks its database: "is this slug taken for
   * the creator?". Answered from one read of the creator's collection slugs
   * per `apply` call (plus the slugs created since), so a create costs no
   * slug statement of its own. A slug taken by the owner in the same moment
   * fails the insert on the unique key and with it the transaction; the next
   * attempt reads again.
   */
  private async slugDb(tx: Tx, s: Session): Promise<SlugDb> {
    if (s.slugs === null) {
      s.statements += 1;
      const rows = await tx.creatorCategory.findMany({
        where: { creator_id: s.scope.creator_id },
        select: { slug: true },
      });
      s.slugs = new Set(rows.map((r) => r.slug));
    }
    const taken = s.slugs;
    const lookup = {
      creatorCategory: {
        findFirst: (args: { where: { slug: string } }) =>
          Promise.resolve(taken.has(args.where.slug) ? { id: 'taken' } : null),
      },
    };
    return lookup as unknown as SlugDb;
  }

  /** The ids links go to, from the plan's targets. Never a pending id. */
  private buildIndex(s: Session, plan: CollectionPlan): CollectionIndex {
    const index: CollectionIndex = {
      by_category: new Map(),
      by_rule: new Map(),
    };
    for (const t of plan.targets) {
      // The import's own collection wins; a MAPPED target has no reference.
      const id =
        t.external_ref !== null
          ? (s.idByRef.get(t.external_ref) ?? null)
          : t.creator_category_id;
      // No collection (left out above): the category links nowhere.
      if (id === null) continue;
      if (isPendingCollectionId(id) || !s.owned.has(id)) {
        throw new ApplyOwnershipError('collection');
      }
      if (t.source === 'auto') index.by_rule.set(t.key, id);
      else {
        index.by_category.set(t.key, {
          creator_category_id: id,
          sort_order: t.sort_order,
        });
      }
    }
    return index;
  }

  /** An issue names a code, the rule key or category id and a fixed text. */
  private issue(
    s: Session,
    code: ApplyIssueCode,
    item: CollectionPlanItem,
    message: string,
  ): void {
    s.issues.push({
      level: APPLY_ISSUE_LEVEL[code],
      code,
      ref: item.key,
      field: 'collection',
      message,
    });
  }
}

/** A collection name as the column takes it: safe for PostgreSQL, bounded. */
function collectionName(raw: string): string | null {
  const name = cutText(pgSafeText(raw).trim(), COLLECTION_NAME_MAX);
  return name === '' ? null : name;
}
