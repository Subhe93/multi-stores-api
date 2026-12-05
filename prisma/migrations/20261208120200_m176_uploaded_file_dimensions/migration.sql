-- M176: pixel size and the client's file name of an uploaded file, recorded
-- from now on for the media library (phase 2). Additive, nullable, no
-- backfill, no rewrite, no index. Old code never reads or writes them.
-- Rollback:
--   ALTER TABLE "UploadedFile" DROP COLUMN IF EXISTS "width";
--   ALTER TABLE "UploadedFile" DROP COLUMN IF EXISTS "height";
--   ALTER TABLE "UploadedFile" DROP COLUMN IF EXISTS "original_name";
ALTER TABLE "UploadedFile" ADD COLUMN IF NOT EXISTS "width" INTEGER;
ALTER TABLE "UploadedFile" ADD COLUMN IF NOT EXISTS "height" INTEGER;
ALTER TABLE "UploadedFile" ADD COLUMN IF NOT EXISTS "original_name" TEXT;
