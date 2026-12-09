import { IsOptional, IsString, MaxLength } from 'class-validator';

// Routes of the category mapping screen (PHASE2-DESIGN section 17), under
// /stores/my/supplier-sync:
//
//   GET /categories       -> SupplierCategoriesAnswer
//   PUT /categories/:id   {mode, creator_category_id?} -> SupplierCategoryView
//
// `:id` is the supplier's category id (SupplierCategoryMap.supplier_cat_id),
// at most CATEGORY_ID_MAX characters, checked in the service. Only type and
// length validators here; the mode (CATEGORY_MODES) and the collection (it
// must belong to the store) are checked in the service, by code.

export const CATEGORY_ID_MAX = 64;

export class UpdateCategoryMapDto {
  /** 'AUTO' | 'MAPPED' | 'IGNORED'. */
  @IsString()
  @MaxLength(8)
  mode!: string;

  /** Required with MAPPED, refused with the other modes. */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  creator_category_id?: string;
}

/** The collection a supplier category points at. */
export interface CategoryCollectionView {
  id: string;
  /** Name in the store's primary locale; null without that translation. */
  name: string | null;
  slug: string;
  /** The import created it (it carries a reference of the connector). */
  managed: boolean;
}

export interface SupplierCategoryView {
  /** The supplier's category id (the key of the PUT route). */
  id: string;
  parent_id: string | null;
  /** Name in the first source language; null when the supplier sent none. */
  name: string | null;
  /** Brand tree the category came from. */
  brand: string | null;
  sort_order: number | null;
  /** Level in the supplier's tree, root = 0. */
  depth: number;
  /** 'ACTIVE' | 'MISSING'. */
  state: string;
  /** 'AUTO' | 'MAPPED' | 'IGNORED'. */
  mode: string;
  /** Null: none yet, or the collection was deleted. */
  collection: CategoryCollectionView | null;
  /** Ledger models whose category list holds the id. */
  model_count: number;
}

export interface SupplierCategoriesAnswer {
  /** Parents before their children, siblings by sort order. */
  items: SupplierCategoryView[];
  total: number;
}
