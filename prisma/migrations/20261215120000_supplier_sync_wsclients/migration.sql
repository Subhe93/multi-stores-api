-- supplier_sync store app: columns for the WSCLIENTS connector
-- (plans/namez-business/WSCLIENTS-CONNECTOR-DESIGN.md).
-- Additive only, and only on this app's own ledger tables ("SupplierModel",
-- "SupplierVariant", "SupplierCategoryMap"): six nullable columns without a
-- default and two indexes. No existing shop table is altered, no foreign key
-- is added, no row is rewritten (a nullable column without a default is a
-- catalogue-only change in PostgreSQL). Old code neither reads nor writes
-- the new columns.
--
-- The ledger tables are written only by the supplier runner and are small or
-- empty when this runs, so the plain CREATE INDEX statements are short.
-- lock_timeout keeps the migration from queueing behind a running sync run:
-- on a timeout it fails cleanly and can simply be run again.
--
-- Rollback (no data of any other table is involved). In this order:
--   DROP INDEX IF EXISTS "SupplierModel_connection_id_sibling_key_idx";
--   DROP INDEX IF EXISTS "SupplierModel_connection_id_model_id_idx";
--   ALTER TABLE "SupplierCategoryMap" DROP COLUMN IF EXISTS "sort_order",
--     DROP COLUMN IF EXISTS "brand";
--   ALTER TABLE "SupplierVariant" DROP COLUMN IF EXISTS "price_detail",
--     DROP COLUMN IF EXISTS "price_base_amount";
--   ALTER TABLE "SupplierModel" DROP COLUMN IF EXISTS "sibling_key",
--     DROP COLUMN IF EXISTS "model_id";
SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "SupplierModel" ADD COLUMN "model_id" VARCHAR(32),
ADD COLUMN "sibling_key" VARCHAR(64);

-- AlterTable
ALTER TABLE "SupplierVariant" ADD COLUMN "price_base_amount" DECIMAL(12,4),
ADD COLUMN "price_detail" JSONB;

-- AlterTable
ALTER TABLE "SupplierCategoryMap" ADD COLUMN "brand" VARCHAR(16),
ADD COLUMN "sort_order" INTEGER;

-- CreateIndex
CREATE INDEX "SupplierModel_connection_id_model_id_idx" ON "SupplierModel"("connection_id", "model_id");

-- CreateIndex
CREATE INDEX "SupplierModel_connection_id_sibling_key_idx" ON "SupplierModel"("connection_id", "sibling_key");
