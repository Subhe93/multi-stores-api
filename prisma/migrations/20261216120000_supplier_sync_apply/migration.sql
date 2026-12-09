-- supplier_sync store app: columns and one table for the import writer
-- (plans/namez-business/PHASE2-DESIGN.md, section 4).
-- Additive only, and only on this app's own tables: twelve nullable columns
-- without a default on the ledger tables ("SupplierModel", "SupplierVariant",
-- "SupplierCategoryMap"), one index, and one new table
-- ("SupplierAutoCollection") whose only foreign key points at this app's own
-- "SupplierConnection". No existing shop table is altered, no foreign key to
-- a shop table is added ("product_id", "variant_id" and
-- "creator_category_id" are plain ids on purpose), no row is rewritten (a
-- nullable column without a default is a catalogue-only change in
-- PostgreSQL). Old code neither reads nor writes any of this.
--
-- The ledger tables are written only by the supplier runner and are small or
-- empty when this runs, so the plain CREATE INDEX statement is short.
-- lock_timeout keeps the migration from queueing behind a running sync run:
-- on a timeout it fails cleanly and can simply be run again.
--
-- Rollback (no data of any other table is involved). In this order:
--   DROP TABLE IF EXISTS "SupplierAutoCollection";
--   DROP INDEX IF EXISTS "SupplierModel_product_id_idx";
--   ALTER TABLE "SupplierCategoryMap" DROP COLUMN IF EXISTS "applied_hash",
--     DROP COLUMN IF EXISTS "mode",
--     DROP COLUMN IF EXISTS "creator_category_id";
--   ALTER TABLE "SupplierVariant" DROP COLUMN IF EXISTS "sync_deactivated",
--     DROP COLUMN IF EXISTS "variant_id";
--   ALTER TABLE "SupplierModel" DROP COLUMN IF EXISTS "last_apply_action",
--     DROP COLUMN IF EXISTS "last_apply_run_id",
--     DROP COLUMN IF EXISTS "applied_at",
--     DROP COLUMN IF EXISTS "locks",
--     DROP COLUMN IF EXISTS "applied",
--     DROP COLUMN IF EXISTS "applied_hash",
--     DROP COLUMN IF EXISTS "product_id";
SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "SupplierModel" ADD COLUMN "product_id" TEXT,
ADD COLUMN "applied_hash" VARCHAR(64),
ADD COLUMN "applied" JSONB,
ADD COLUMN "locks" JSONB,
ADD COLUMN "applied_at" TIMESTAMP(3),
ADD COLUMN "last_apply_run_id" TEXT,
ADD COLUMN "last_apply_action" VARCHAR(12);

-- AlterTable
ALTER TABLE "SupplierVariant" ADD COLUMN "variant_id" TEXT,
ADD COLUMN "sync_deactivated" BOOLEAN;

-- AlterTable
ALTER TABLE "SupplierCategoryMap" ADD COLUMN "creator_category_id" TEXT,
ADD COLUMN "mode" VARCHAR(8),
ADD COLUMN "applied_hash" VARCHAR(64);

-- CreateTable
CREATE TABLE "SupplierAutoCollection" (
    "id" TEXT NOT NULL,
    "connection_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "rule_key" VARCHAR(64) NOT NULL,
    "creator_category_id" TEXT,
    "applied_hash" VARCHAR(64),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupplierAutoCollection_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SupplierAutoCollection_connection_id_rule_key_key" ON "SupplierAutoCollection"("connection_id", "rule_key");

-- CreateIndex
CREATE INDEX "SupplierModel_product_id_idx" ON "SupplierModel"("product_id");

-- AddForeignKey
ALTER TABLE "SupplierAutoCollection" ADD CONSTRAINT "SupplierAutoCollection_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "SupplierConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
