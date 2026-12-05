-- M180: per-product page content (page type PRODUCT_CONTENT owned by a
-- product). Additive only; the new enum value is NOT used in this migration
-- (PG >= 12 rule: a value added by ALTER TYPE may not be used in the same
-- transaction). The foreign keys are in the next migration so that file can
-- be retried alone.
--
-- Old code is unaffected: it selects none of the new columns and meets the
-- new enum value only once new code has created a PRODUCT_CONTENT row.
--
-- Locks: ADD COLUMN (nullable, no default) and the CHECK take a short
-- ACCESS EXCLUSIVE lock on "Page"; the two unique indexes are built over
-- all-NULL columns. lock_timeout makes the migration fail fast instead of
-- queueing storefront page reads behind a long transaction.
--
-- Rollback (only while no PRODUCT_CONTENT row exists; the enum value stays):
--   ALTER TABLE "Page" DROP CONSTRAINT IF EXISTS "Page_content_owner_check";
--   DROP INDEX IF EXISTS "Page_product_id_key";
--   DROP INDEX IF EXISTS "Page_custom_product_id_key";
--   ALTER TABLE "Page" DROP COLUMN IF EXISTS "product_id",
--                      DROP COLUMN IF EXISTS "custom_product_id";
SET lock_timeout = '5s';

ALTER TYPE "PageType" ADD VALUE IF NOT EXISTS 'PRODUCT_CONTENT';

ALTER TABLE "Page" ADD COLUMN "product_id" TEXT, ADD COLUMN "custom_product_id" TEXT;

CREATE UNIQUE INDEX "Page_product_id_key" ON "Page"("product_id");
CREATE UNIQUE INDEX "Page_custom_product_id_key" ON "Page"("custom_product_id");

-- A content page has exactly one owner; other page types have none. The
-- check names no enum value, so it can sit in this migration.
ALTER TABLE "Page" ADD CONSTRAINT "Page_content_owner_check"
  CHECK (num_nonnulls("product_id", "custom_product_id") <= 1);
