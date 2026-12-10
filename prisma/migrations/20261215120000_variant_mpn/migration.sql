-- Per-variant manufacturer part number (feeds / JSON-LD prefer it over
-- Product.mpn). Additive, nullable: no rewrite, no backfill.
--
-- Rollback:
--   ALTER TABLE "ProductVariant" DROP COLUMN IF EXISTS "mpn";

-- AlterTable
ALTER TABLE "ProductVariant" ADD COLUMN "mpn" VARCHAR(70);
