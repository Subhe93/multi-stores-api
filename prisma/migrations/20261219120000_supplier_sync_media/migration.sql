-- supplier_sync store app: supplier media in our storage
-- (plans/namez-business/PHASE5-DESIGN.md, section 9).
-- Additive only, and only on this app's own tables: six nullable columns
-- without a default on "SupplierModel" and two new tables:
-- "SupplierMediaSource" (its only foreign key points at this app's own
-- "SupplierConnection") and "SupplierMediaBlob" (no foreign key at all: the
-- row outlives a removed connection, as the stored files do). No existing
-- shop table is altered, no foreign key to a shop table is added, no
-- existing column is altered or dropped, no row is rewritten. Old code
-- neither reads nor writes any of this. The run kind MEDIA needs no DDL.
--
-- lock_timeout keeps the migration from queueing behind a running sync run:
-- on a timeout it fails cleanly and can simply be run again.
--
-- Rollback (products keep working: their image addresses are plain strings
-- and the stored files stay where they are). In this order:
--   DROP TABLE IF EXISTS "SupplierMediaSource";
--   DROP TABLE IF EXISTS "SupplierMediaBlob";
--   ALTER TABLE "SupplierModel" DROP COLUMN IF EXISTS "last_media_action",
--     DROP COLUMN IF EXISTS "last_media_run_id",
--     DROP COLUMN IF EXISTS "media_at",
--     DROP COLUMN IF EXISTS "media_lock",
--     DROP COLUMN IF EXISTS "media_hash",
--     DROP COLUMN IF EXISTS "media_applied";
SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "SupplierModel" ADD COLUMN     "last_media_action" VARCHAR(12),
ADD COLUMN     "last_media_run_id" TEXT,
ADD COLUMN     "media_applied" JSONB,
ADD COLUMN     "media_at" TIMESTAMP(3),
ADD COLUMN     "media_hash" VARCHAR(64),
ADD COLUMN     "media_lock" JSONB;

-- CreateTable
CREATE TABLE "SupplierMediaSource" (
    "id" TEXT NOT NULL,
    "connection_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "kind" VARCHAR(8) NOT NULL,
    "source_url" VARCHAR(1024) NOT NULL,
    "status" VARCHAR(12) NOT NULL DEFAULT 'PENDING',
    "blob_id" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "error_code" VARCHAR(48),
    "http_etag" VARCHAR(200),
    "http_last_modified" VARCHAR(40),
    "content_length" INTEGER,
    "wanted_run_id" TEXT,
    "unwanted_count" INTEGER NOT NULL DEFAULT 0,
    "fetched_at" TIMESTAMP(3),
    "checked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupplierMediaSource_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupplierMediaBlob" (
    "id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "sha256" VARCHAR(64) NOT NULL,
    "policy" VARCHAR(8) NOT NULL,
    "key_base" VARCHAR(200) NOT NULL,
    "widths" INTEGER[],
    "bytes_total" INTEGER NOT NULL,
    "bytes_source" INTEGER NOT NULL,
    "width" INTEGER NOT NULL,
    "height" INTEGER NOT NULL,
    "state" VARCHAR(16) NOT NULL DEFAULT 'STORED',
    "unreferenced_at" TIMESTAMP(3),
    "first_run_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupplierMediaBlob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SupplierMediaSource_connection_id_status_idx" ON "SupplierMediaSource"("connection_id", "status");

-- CreateIndex
CREATE INDEX "SupplierMediaSource_blob_id_idx" ON "SupplierMediaSource"("blob_id");

-- CreateIndex
CREATE UNIQUE INDEX "SupplierMediaSource_connection_id_source_url_key" ON "SupplierMediaSource"("connection_id", "source_url");

-- CreateIndex
CREATE INDEX "SupplierMediaBlob_store_id_state_idx" ON "SupplierMediaBlob"("store_id", "state");

-- CreateIndex
CREATE UNIQUE INDEX "SupplierMediaBlob_store_id_sha256_policy_key" ON "SupplierMediaBlob"("store_id", "sha256", "policy");

-- AddForeignKey
ALTER TABLE "SupplierMediaSource" ADD CONSTRAINT "SupplierMediaSource_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "SupplierConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
