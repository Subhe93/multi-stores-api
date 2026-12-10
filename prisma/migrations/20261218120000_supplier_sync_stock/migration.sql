-- supplier_sync store app: stock values, schedules, admin hold and report
-- retention (plans/namez-business/PHASE4-DESIGN.md, section 4).
-- Additive only, and only on this app's own tables: six nullable columns
-- without a default on "SupplierVariant", two on "SupplierConnection", one
-- on "SupplierSyncRun", and one new table "SupplierSyncSchedule" whose only
-- foreign key points at this app's own "SupplierConnection". No existing
-- shop table is altered, no foreign key to a shop table is added, no
-- existing column is altered or dropped, no row is rewritten (a nullable
-- column without a default is a catalogue-only change in PostgreSQL). Old
-- code neither reads nor writes any of this. The new run kinds CATALOG and
-- STOCK need no DDL ("SupplierSyncRun"."kind" is text).
--
-- lock_timeout keeps the migration from queueing behind a running sync run:
-- on a timeout it fails cleanly and can simply be run again.
--
-- Rollback (no data of any other table is involved; stock numbers already
-- written to "ProductVariant"."stock_quantity" stay as ordinary shop data).
-- In this order:
--   DROP TABLE IF EXISTS "SupplierSyncSchedule";
--   ALTER TABLE "SupplierSyncRun" DROP COLUMN IF EXISTS "report_pruned_at";
--   ALTER TABLE "SupplierConnection" DROP COLUMN IF EXISTS "hold_note",
--     DROP COLUMN IF EXISTS "hold_at";
--   ALTER TABLE "SupplierVariant" DROP COLUMN IF EXISTS "stock_changed_at",
--     DROP COLUMN IF EXISTS "stock_absent_since",
--     DROP COLUMN IF EXISTS "stock_incoming_qty",
--     DROP COLUMN IF EXISTS "stock_incoming_on",
--     DROP COLUMN IF EXISTS "stock_detail",
--     DROP COLUMN IF EXISTS "stock_qty";
SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "SupplierConnection" ADD COLUMN     "hold_at" TIMESTAMP(3),
ADD COLUMN     "hold_note" VARCHAR(200);

-- AlterTable
ALTER TABLE "SupplierSyncRun" ADD COLUMN     "report_pruned_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "SupplierVariant" ADD COLUMN     "stock_absent_since" TIMESTAMP(3),
ADD COLUMN     "stock_changed_at" TIMESTAMP(3),
ADD COLUMN     "stock_detail" JSONB,
ADD COLUMN     "stock_incoming_on" VARCHAR(10),
ADD COLUMN     "stock_incoming_qty" INTEGER,
ADD COLUMN     "stock_qty" INTEGER;

-- CreateTable
CREATE TABLE "SupplierSyncSchedule" (
    "id" TEXT NOT NULL,
    "connection_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "kind" VARCHAR(24) NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "settings" JSONB NOT NULL DEFAULT '{}',
    "due_at" TIMESTAMP(3),
    "slot_tries" INTEGER NOT NULL DEFAULT 0,
    "last_queued_at" TIMESTAMP(3),
    "last_run_id" TEXT,
    "last_ok_at" TIMESTAMP(3),
    "last_ok_run_id" TEXT,
    "last_failed_at" TIMESTAMP(3),
    "last_error_code" VARCHAR(48),
    "fail_streak" INTEGER NOT NULL DEFAULT 0,
    "down_since" TIMESTAMP(3),
    "mail_count" INTEGER NOT NULL DEFAULT 0,
    "last_mail_at" TIMESTAMP(3),
    "last_mail_code" VARCHAR(48),
    "throttle_level" INTEGER NOT NULL DEFAULT 0,
    "state" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupplierSyncSchedule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SupplierSyncSchedule_enabled_due_at_idx" ON "SupplierSyncSchedule"("enabled", "due_at");

-- CreateIndex
CREATE UNIQUE INDEX "SupplierSyncSchedule_connection_id_kind_key" ON "SupplierSyncSchedule"("connection_id", "kind");

-- AddForeignKey
ALTER TABLE "SupplierSyncSchedule" ADD CONSTRAINT "SupplierSyncSchedule_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "SupplierConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
