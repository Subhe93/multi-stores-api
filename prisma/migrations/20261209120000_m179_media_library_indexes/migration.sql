-- M179: indexes for the media library. Additive only: no column, no data
-- change; old code is unaffected.
--   1-2. Keyset pagination of "UploadedFile" by (created_at, id), newest
--        first, per store and per uploader.
--   3.   "ProductImage" had no secondary index; product search and tile
--        captions of the library (and every product read) filter on
--        product_id. The table takes a short write lock while it builds.
-- Rollback:
--   DROP INDEX IF EXISTS "UploadedFile_store_id_created_at_id_idx";
--   DROP INDEX IF EXISTS "UploadedFile_user_id_created_at_id_idx";
--   DROP INDEX IF EXISTS "ProductImage_product_id_idx";
CREATE INDEX IF NOT EXISTS "UploadedFile_store_id_created_at_id_idx" ON "UploadedFile"("store_id", "created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "UploadedFile_user_id_created_at_id_idx" ON "UploadedFile"("user_id", "created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "ProductImage_product_id_idx" ON "ProductImage"("product_id");
