import { Injectable } from '@nestjs/common';
import { cleanCode } from '../connectors/normalize.util';
import {
  APPLY_ISSUE_LEVEL,
  AUTO_RULES,
  autoCollectionName,
  autoRef,
  audienceRuleKey,
  BRAND_DISPLAY,
  brandRuleKey,
  CATEGORY_WALK_MAX,
  categoryRef,
  COLLECTION_MAX_DEPTH,
  COLLECTION_NAME_MAX,
  GENDER_CODE_MAP,
  pendingCollectionId,
  type ApplyIssueCode,
  type AudienceKey,
} from './apply.constants';
import {
  ApplyCollectionRules,
  type ApplySettings,
  type AudienceDecision,
  type CollectionIndex,
  type CollectionPlan,
  type CollectionPlanItem,
  type CollectionState,
  type CollectionTarget,
  type LedgerCategoryView,
  type LedgerModelView,
  type PlanIssue,
  type ShopCollection,
} from './apply.types';
import { overrideOf } from '../translate/term-overrides';
import { collectionHash } from './hash';
import { buildCollectionSlugBase, displayName, safeLine } from './text';

// Collections of the import (PHASE2-DESIGN 3.6). Pure: no database, no clock.
//
// Three groups: brand and audience rule collections, and one collection per
// supplier category in mode AUTO. A collection the import owns is written
// only while its name and parent still equal what the import last wrote; a
// collection the owner deleted is not made again; nothing is ever deleted.

/** Target order of a category without a sort order: after every numbered one. */
const SORT_LAST = 1_000_000;

const issue = (
  code: ApplyIssueCode,
  ref: string | null,
  message: string,
  field?: string,
): PlanIssue => ({
  level: APPLY_ISSUE_LEVEL[code],
  code,
  ref,
  ...(field !== undefined ? { field } : {}),
  message,
});

/** The supplier category ids a model names (stored JSON: checked). */
export function modelCategoryIds(model: LedgerModelView): string[] {
  const raw: unknown = model.raw.category_ids;
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v === 'string' && v !== '' && !out.includes(v)) out.push(v);
  }
  return out;
}

/**
 * Collection ids of a model's supplier categories, in primary-collection
 * order (lowest sort order, then category id), without duplicates. The
 * first one is the product's primary collection.
 */
export function categoryLinkIds(
  model: LedgerModelView,
  index: CollectionIndex,
): string[] {
  const found: { cat: string; id: string; sort: number }[] = [];
  for (const cat of modelCategoryIds(model)) {
    const target = index.by_category.get(cat);
    if (!target) continue;
    found.push({
      cat,
      id: target.creator_category_id,
      sort: target.sort_order,
    });
  }
  found.sort(
    (a, b) => a.sort - b.sort || (a.cat < b.cat ? -1 : a.cat > b.cat ? 1 : 0),
  );
  const out: string[] = [];
  for (const f of found) if (!out.includes(f.id)) out.push(f.id);
  return out;
}

/** Name of a supplier category: the text language first, else any language. */
function categoryName(row: LedgerCategoryView, lang: string): string | null {
  const names = row.name_src;
  const own = Object.hasOwn(names, lang)
    ? displayName(names[lang], COLLECTION_NAME_MAX)
    : null;
  if (own !== null) return own;
  for (const key of Object.keys(names).sort()) {
    const name = displayName(names[key], COLLECTION_NAME_MAX);
    if (name !== null) return name;
  }
  return null;
}

/** What the plan knows of one owned collection while it is being built. */
interface Owned {
  item: CollectionPlanItem;
  /** The collection as stored; null when the plan creates it. */
  existing: ShopCollection | null;
}

@Injectable()
export class CollectionRules extends ApplyCollectionRules {
  planCollections(
    state: CollectionState,
    settings: ApplySettings,
  ): CollectionPlan {
    const key = settings.scope.connector_key;
    const locale = settings.scope.primary_locale;
    const byRef = new Map<string, ShopCollection>();
    for (const c of state.shop.values()) {
      if (c.external_ref && !byRef.has(c.external_ref)) {
        byRef.set(c.external_ref, c);
      }
    }
    /** Reference of the parent a stored collection has today. */
    const parentRefOf = (c: ShopCollection): string | null => {
      if (c.parent_id === null) return null;
      const parent = state.shop.get(c.parent_id);
      // A parent the import does not know is named by its id: it can never
      // equal a reference, so such a collection counts as moved by the owner.
      return parent?.external_ref ?? `id:${c.parent_id}`;
    };

    const items: CollectionPlanItem[] = [];
    const targets: CollectionTarget[] = [];
    const issues: PlanIssue[] = [];
    /** Owned collections by reference; only these can be a parent. */
    const owned = new Map<string, Owned>();

    /**
     * Plans one owned collection. Null: the owner deleted it (the ledger row
     * names a collection that is gone), so it is not made again.
     */
    const planOne = (spec: {
      kind: 'auto' | 'category';
      key: string;
      ledger_id: string | null;
      stored_id: string | null;
      stored_hash: string | null;
      /** False: never create (a category the supplier no longer has). */
      may_create: boolean;
      /** False: never rewrite name or parent. */
      may_update: boolean;
      parent_ref: string | null;
      depth: number;
      name: string;
      sort_order: number;
    }): Owned | null => {
      const ref =
        spec.kind === 'auto'
          ? autoRef(key, spec.key)
          : categoryRef(key, spec.key);
      const wantedHash = collectionHash(spec.name, spec.parent_ref);
      const base: Omit<
        CollectionPlanItem,
        'action' | 'creator_category_id' | 'applied_hash' | 'set'
      > = {
        kind: spec.kind,
        key: spec.key,
        ledger_id: spec.ledger_id,
        external_ref: ref,
        parent_ref: spec.parent_ref,
        depth: spec.depth,
        name: spec.name,
        slug_base:
          buildCollectionSlugBase(spec.name, locale) ||
          buildCollectionSlugBase(`${spec.kind}-${spec.key}`, locale),
        sort_order: spec.sort_order,
      };
      const linked = spec.stored_id
        ? state.shop.get(spec.stored_id)
        : undefined;
      let out: Owned;
      if (linked) {
        const storedHash = collectionHash(
          linked.name ?? '',
          parentRefOf(linked),
        );
        const untouched =
          spec.stored_hash !== null && storedHash === spec.stored_hash;
        const set = {
          ...(linked.name !== spec.name ? { name: true } : {}),
          ...(parentRefOf(linked) !== spec.parent_ref ? { parent: true } : {}),
        };
        const rewrite =
          spec.may_update && untouched && Object.keys(set).length > 0;
        out = {
          existing: linked,
          item: rewrite
            ? {
                ...base,
                action: 'UPDATE',
                creator_category_id: linked.id,
                set,
                applied_hash: wantedHash,
              }
            : {
                ...base,
                action: 'NONE',
                creator_category_id: linked.id,
                // Nothing is written: the row keeps the hash it has.
                applied_hash: spec.stored_hash ?? wantedHash,
              },
        };
      } else if (byRef.has(ref)) {
        // The collection exists under its reference but the ledger row does
        // not point at it (a restored backup): only the row is repaired. The
        // wanted hash is stored, so a name that differs reads as the owner's
        // and is left alone.
        const found = byRef.get(ref)!;
        out = {
          existing: found,
          item: {
            ...base,
            action: 'ADOPT',
            creator_category_id: found.id,
            applied_hash: wantedHash,
          },
        };
      } else if (spec.stored_id !== null || !spec.may_create) {
        return null;
      } else {
        out = {
          existing: null,
          item: {
            ...base,
            action: 'CREATE',
            creator_category_id: null,
            applied_hash: wantedHash,
          },
        };
      }
      items.push(out.item);
      owned.set(ref, out);
      return out;
    };

    // -- Rule collections (brand, audience), parents first ---------------------
    const autoRows = new Map(state.auto.map((r) => [r.rule_key, r]));
    for (const rule of AUTO_RULES) {
      const row = autoRows.get(rule.rule_key);
      const parentRef =
        rule.parent !== null && owned.has(autoRef(key, rule.parent))
          ? autoRef(key, rule.parent)
          : null;
      const planned = planOne({
        kind: 'auto',
        key: rule.rule_key,
        ledger_id: row?.id ?? null,
        stored_id: row?.creator_category_id ?? null,
        stored_hash: row?.applied_hash ?? null,
        may_create: true,
        may_update: true,
        parent_ref: parentRef,
        depth: parentRef === null ? 0 : 1,
        name: autoCollectionName(locale, rule.rule_key),
        sort_order: rule.sort_order,
      });
      // Products are linked to the children only; a group parent links nothing.
      if (planned && rule.parent !== null) {
        targets.push({
          source: 'auto',
          key: rule.rule_key,
          external_ref: planned.item.external_ref,
          creator_category_id: planned.item.creator_category_id,
          sort_order: rule.sort_order,
        });
      }
    }

    // -- Supplier categories ----------------------------------------------------
    const rows = new Map<string, LedgerCategoryView>();
    for (const row of state.categories) {
      if (!rows.has(row.supplier_cat_id)) rows.set(row.supplier_cat_id, row);
    }
    const names = new Map<string, string | null>();
    const nameOf = (row: LedgerCategoryView): string | null => {
      if (!names.has(row.supplier_cat_id)) {
        // A curated name (phase 8 (a)) wins over the supplier's own.
        names.set(
          row.supplier_cat_id,
          overrideOf(
            settings.category_names ?? undefined,
            row.supplier_cat_id,
          ) ?? categoryName(row, settings.text_lang),
        );
      }
      return names.get(row.supplier_cat_id) ?? null;
    };
    /**
     * Whether a category gets (or keeps) a collection of the import, before
     * depth is looked at: mode AUTO, a usable name, and its collection was
     * not deleted. A category the supplier no longer has keeps a collection
     * it already has and never gets a new one.
     */
    const canOwn = (row: LedgerCategoryView): boolean => {
      if (row.mode !== 'AUTO' || nameOf(row) === null) return false;
      const has =
        (row.creator_category_id !== null &&
          state.shop.has(row.creator_category_id)) ||
        byRef.has(categoryRef(key, row.supplier_cat_id));
      if (has) return true;
      return row.creator_category_id === null && row.state !== 'MISSING';
    };
    /** Ancestors that can own a collection, nearest first. */
    const chainOf = (row: LedgerCategoryView): LedgerCategoryView[] => {
      const chain: LedgerCategoryView[] = [];
      const seen = new Set<string>([row.supplier_cat_id]);
      let at = row.parent_cat_id;
      for (let i = 0; at !== null && i < CATEGORY_WALK_MAX; i += 1) {
        const parent = rows.get(at);
        // An unknown parent ends the walk; a loop makes the category a root.
        if (!parent) break;
        if (seen.has(at)) return [];
        seen.add(at);
        if (canOwn(parent)) chain.push(parent);
        at = parent.parent_cat_id;
      }
      return chain;
    };

    const sorted = [...rows.values()]
      .map((row) => ({ row, chain: chainOf(row) }))
      .sort(
        (a, b) =>
          a.chain.length - b.chain.length ||
          (a.row.sort_order ?? SORT_LAST) - (b.row.sort_order ?? SORT_LAST) ||
          (a.row.supplier_cat_id < b.row.supplier_cat_id
            ? -1
            : a.row.supplier_cat_id > b.row.supplier_cat_id
              ? 1
              : 0),
      );

    for (const { row, chain } of sorted) {
      const id = row.supplier_cat_id;
      const sort = row.sort_order ?? SORT_LAST;
      if (row.mode === 'IGNORED') continue;
      if (row.mode === 'MAPPED') {
        const mapped = row.creator_category_id;
        if (mapped !== null && state.shop.has(mapped)) {
          targets.push({
            source: 'category',
            key: id,
            external_ref: null,
            creator_category_id: mapped,
            sort_order: sort,
          });
        } else {
          issues.push(
            issue(
              'CATEGORY_UNMAPPED',
              id,
              'The collection this supplier category is mapped to no longer exists',
              'mapped',
            ),
          );
        }
        continue;
      }
      const name = nameOf(row);
      if (name === null) {
        issues.push(
          issue(
            'CATEGORY_UNMAPPED',
            id,
            'The supplier category has no usable name',
            'name',
          ),
        );
        continue;
      }
      if (!canOwn(row)) {
        // Deleted by the owner (the row names a collection that is gone):
        // reported. A category the supplier dropped before it ever had a
        // collection is simply not made.
        if (row.creator_category_id !== null) {
          issues.push(
            issue(
              'CATEGORY_UNMAPPED',
              id,
              'The collection of this supplier category was deleted and is not created again',
              'deleted',
            ),
          );
        }
        continue;
      }
      // Ancestors that really got a collection, nearest first.
      const parents = chain.filter((p) =>
        owned.has(categoryRef(key, p.supplier_cat_id)),
      );
      const depth = parents.length;
      if (depth > COLLECTION_MAX_DEPTH) {
        // Too deep for the platform's three levels: no collection; its
        // products go to the nearest ancestor at the deepest level.
        const anchor = owned.get(
          categoryRef(
            key,
            parents[depth - 1 - COLLECTION_MAX_DEPTH].supplier_cat_id,
          ),
        )!;
        targets.push({
          source: 'category',
          key: id,
          external_ref: anchor.item.external_ref,
          creator_category_id: anchor.item.creator_category_id,
          sort_order: sort,
        });
        issues.push(
          issue(
            'CATEGORY_DEPTH_FLATTENED',
            id,
            `The supplier category is at level ${depth}; its products are linked to its ancestor at level ${COLLECTION_MAX_DEPTH}`,
          ),
        );
        continue;
      }
      const parentRef =
        depth > 0 ? categoryRef(key, parents[0].supplier_cat_id) : null;
      const planned = planOne({
        kind: 'category',
        key: id,
        ledger_id: row.id,
        stored_id: row.creator_category_id,
        stored_hash: row.applied_hash,
        may_create: row.state !== 'MISSING',
        may_update: row.state !== 'MISSING',
        parent_ref: parentRef,
        depth,
        name,
        sort_order: row.sort_order ?? 0,
      });
      if (!planned) continue;
      targets.push({
        source: 'category',
        key: id,
        external_ref: planned.item.external_ref,
        creator_category_id: planned.item.creator_category_id,
        sort_order: sort,
      });
    }

    return { items, targets, issues };
  }

  previewIndex(plan: CollectionPlan): CollectionIndex {
    const index: CollectionIndex = {
      by_category: new Map(),
      by_rule: new Map(),
    };
    for (const target of plan.targets) {
      const id =
        target.creator_category_id ??
        (target.external_ref !== null
          ? pendingCollectionId(target.external_ref)
          : null);
      if (id === null) continue;
      if (target.source === 'auto') index.by_rule.set(target.key, id);
      else {
        index.by_category.set(target.key, {
          creator_category_id: id,
          sort_order: target.sort_order,
        });
      }
    }
    return index;
  }

  brandRule(model: LedgerModelView): string | null {
    const origin =
      typeof model.origin === 'string' ? model.origin.trim().toLowerCase() : '';
    return origin !== '' && Object.hasOwn(BRAND_DISPLAY, origin)
      ? brandRuleKey(origin)
      : null;
  }

  audience(model: LedgerModelView): AudienceDecision {
    const keys: AudienceKey[] = [];
    const mixed = model.raw.children_mixed === true;
    const kidsOnly = model.raw.is_for_children === true && !mixed;
    if (kidsOnly || mixed) keys.push('kids');
    let unmapped: string | null = null;
    // A children's model is "kids" only; a model that mixes child and adult
    // sizes is "kids" and its gender.
    if (!kidsOnly) {
      const code = cleanCode(model.gender);
      if (code !== null) {
        if (Object.hasOwn(GENDER_CODE_MAP, code)) {
          const key = GENDER_CODE_MAP[code];
          if (!keys.includes(key)) keys.push(key);
        } else unmapped = safeLine(code, 32);
      }
    }
    return { keys, unmapped_code: unmapped };
  }

  wantedLinks(
    model: LedgerModelView,
    index: CollectionIndex,
  ): { ids: string[]; issues: PlanIssue[] } {
    const ids = categoryLinkIds(model, index);
    const add = (ruleKey: string | null) => {
      if (ruleKey === null) return;
      const id = index.by_rule.get(ruleKey);
      if (id !== undefined && !ids.includes(id)) ids.push(id);
    };
    add(this.brandRule(model));
    const audience = this.audience(model);
    for (const key of audience.keys) add(audienceRuleKey(key));
    const issues: PlanIssue[] = [];
    if (audience.unmapped_code !== null) {
      issues.push(
        issue(
          'GENDER_UNMAPPED',
          model.supplier_code,
          'The gender code of the model has no audience; no audience collection is linked',
          `gender:${audience.unmapped_code}`,
        ),
      );
    }
    return { ids, issues };
  }
}
