-- supplier_sync store app: listing index of a synced catalog
-- (plans/namez-business/LISTING-FIX-DESIGN.md).
-- Additive only: five new tables. No existing table is altered and no
-- foreign key points at an existing table, so the migration takes no lock on
-- "Product", "Store" or "Market" and adds no referential check to any
-- store's product writes. Old code reads and writes none of this.
--
-- lock_timeout is a safety habit here (as in the recent migrations): nothing
-- below can queue behind a long transaction on an existing table.
--
-- Rollback (the tables are unused by old code and may also simply stay):
--   DROP TABLE IF EXISTS "SupplierListingState";
--   DROP TABLE IF EXISTS "SupplierListingFacetValue";
--   DROP TABLE IF EXISTS "SupplierListingTitle";
--   DROP TABLE IF EXISTS "SupplierListingPrice";
--   DROP TABLE IF EXISTS "SupplierListingItem";
--   DELETE FROM "StoreApp" WHERE "app_key" = 'supplier_sync';
SET lock_timeout = '5s';

-- CreateTable
CREATE TABLE "SupplierListingItem" (
    "product_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "product_created_at" TIMESTAMP(3) NOT NULL,
    "category_id" TEXT,
    "category_key" TEXT,
    "has_variants" BOOLEAN NOT NULL DEFAULT false,
    "in_stock" BOOLEAN NOT NULL DEFAULT true,
    "link_ids" TEXT[],
    "color_keys" TEXT[],
    "size_keys" TEXT[],
    "pair_keys" TEXT[],
    "color_keys_in" TEXT[],
    "size_keys_in" TEXT[],
    "pair_keys_in" TEXT[],
    "build_id" TEXT NOT NULL,
    "source_updated_at" TIMESTAMP(3) NOT NULL,
    "indexed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupplierListingItem_pkey" PRIMARY KEY ("product_id")
);

-- CreateTable
CREATE TABLE "SupplierListingPrice" (
    "product_id" TEXT NOT NULL,
    "market_key" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "price" DECIMAL(14,3) NOT NULL,
    "hidden" BOOLEAN NOT NULL DEFAULT false,
    "indexed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupplierListingPrice_pkey" PRIMARY KEY ("product_id","market_key")
);

-- CreateTable
CREATE TABLE "SupplierListingTitle" (
    "product_id" TEXT NOT NULL,
    "locale" VARCHAR(10) NOT NULL,
    "store_id" TEXT NOT NULL,
    "title" TEXT,
    "sort_title" TEXT NOT NULL DEFAULT '',
    "name_rank" INTEGER,

    CONSTRAINT "SupplierListingTitle_pkey" PRIMARY KEY ("product_id","locale")
);

-- CreateTable
CREATE TABLE "SupplierListingFacetValue" (
    "store_id" TEXT NOT NULL,
    "dim" VARCHAR(8) NOT NULL,
    "key" TEXT NOT NULL,
    "locale" VARCHAR(10) NOT NULL DEFAULT '',
    "label" TEXT NOT NULL,
    "swatch" TEXT,
    "swatch2" TEXT,

    CONSTRAINT "SupplierListingFacetValue_pkey" PRIMARY KEY ("store_id","dim","key","locale")
);

-- CreateTable
CREATE TABLE "SupplierListingState" (
    "store_id" TEXT NOT NULL,
    "status" VARCHAR(16) NOT NULL,
    "build_id" TEXT,
    "product_count" INTEGER NOT NULL DEFAULT 0,
    "built_at" TIMESTAMP(3),
    "ranks_dirty" BOOLEAN NOT NULL DEFAULT false,
    "locales" TEXT[],
    "markets" JSONB NOT NULL DEFAULT '{}',
    "last_error" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupplierListingState_pkey" PRIMARY KEY ("store_id")
);

-- CreateIndex
CREATE INDEX "SupplierListingItem_store_id_idx" ON "SupplierListingItem"("store_id");

-- CreateIndex
CREATE INDEX "SupplierListingPrice_store_id_market_key_idx" ON "SupplierListingPrice"("store_id", "market_key");

-- CreateIndex
CREATE INDEX "SupplierListingTitle_store_id_locale_idx" ON "SupplierListingTitle"("store_id", "locale");

-- AddForeignKey (new table to new table)
ALTER TABLE "SupplierListingPrice" ADD CONSTRAINT "SupplierListingPrice_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "SupplierListingItem"("product_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey (new table to new table)
ALTER TABLE "SupplierListingTitle" ADD CONSTRAINT "SupplierListingTitle_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "SupplierListingItem"("product_id") ON DELETE CASCADE ON UPDATE CASCADE;
