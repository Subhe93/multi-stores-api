-- supplier_sync store app: connection, runs and ledger
-- (plans/namez-business/PHASE1-DESIGN.md, section 1).
-- Additive only: six new tables. No existing table is altered and no foreign
-- key points at an existing table, so the migration takes no lock on "Store",
-- "Product" or "ProductVariant" and adds no referential check to any store's
-- writes. Foreign keys exist only between the new tables. Old code reads and
-- writes none of this.
--
-- lock_timeout is a safety habit here (as in the recent migrations): nothing
-- below can queue behind a long transaction on an existing table.
--
-- The last statement is a partial unique index Prisma cannot model: at most
-- one QUEUED / RUNNING run per connection. `prisma migrate dev` will offer to
-- drop it: delete that statement from any generated migration.
--
-- Rollback (the tables are unused by old code and may also simply stay; no
-- data of any existing table is involved). In this order:
--   DROP TABLE IF EXISTS "SupplierSyncIssue", "SupplierSyncRun",
--     "SupplierCategoryMap", "SupplierVariant", "SupplierModel",
--     "SupplierConnection";
SET lock_timeout = '5s';

-- CreateTable
CREATE TABLE "SupplierConnection" (
    "id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "connector_key" VARCHAR(32) NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'UNVERIFIED',
    "credentials_enc" TEXT,
    "credentials_hint" VARCHAR(64),
    "credentials_set_at" TIMESTAMP(3),
    "last_verified_at" TIMESTAMP(3),
    "last_check_at" TIMESTAMP(3),
    "last_error_code" VARCHAR(48),
    "verify_info" JSONB,
    "config" JSONB NOT NULL DEFAULT '{}',
    "lock_until" TIMESTAMP(3),
    "created_by" TEXT,
    "updated_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupplierConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupplierSyncRun" (
    "id" TEXT NOT NULL,
    "connection_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "kind" VARCHAR(24) NOT NULL,
    "mode" VARCHAR(8) NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'QUEUED',
    "options" JSONB NOT NULL DEFAULT '{}',
    "claimed_by" VARCHAR(128),
    "heartbeat_at" TIMESTAMP(3),
    "attempt" INTEGER NOT NULL DEFAULT 0,
    "cursor" JSONB,
    "progress" JSONB,
    "stats" JSONB,
    "report" JSONB,
    "report_bytes" INTEGER,
    "issue_count" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "cancel_requested_at" TIMESTAMP(3),
    "created_by" TEXT,
    "started_at" TIMESTAMP(3),
    "finished_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupplierSyncRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupplierSyncIssue" (
    "id" TEXT NOT NULL,
    "run_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "level" VARCHAR(8) NOT NULL,
    "code" VARCHAR(48) NOT NULL,
    "supplier_ref" VARCHAR(128),
    "message" VARCHAR(500) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupplierSyncIssue_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupplierModel" (
    "id" TEXT NOT NULL,
    "connection_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "supplier_code" VARCHAR(64) NOT NULL,
    "origin" VARCHAR(16),
    "gender" VARCHAR(64),
    "family" VARCHAR(64),
    "source_modified" VARCHAR(40),
    "source_hash" VARCHAR(64) NOT NULL,
    "raw" JSONB NOT NULL,
    "variant_count" INTEGER NOT NULL DEFAULT 0,
    "state" VARCHAR(12) NOT NULL DEFAULT 'ACTIVE',
    "missing_count" INTEGER NOT NULL DEFAULT 0,
    "first_seen_run_id" TEXT,
    "last_seen_run_id" TEXT,
    "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupplierModel_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupplierVariant" (
    "id" TEXT NOT NULL,
    "connection_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "model_code" VARCHAR(64) NOT NULL,
    "supplier_sku" VARCHAR(64) NOT NULL,
    "color_code" VARCHAR(32),
    "size_code" VARCHAR(32),
    "ean" VARCHAR(32),
    "cost_amount" DECIMAL(12,4),
    "cost_currency" VARCHAR(3) NOT NULL,
    "source_hash" VARCHAR(64) NOT NULL,
    "raw" JSONB NOT NULL,
    "state" VARCHAR(12) NOT NULL DEFAULT 'ACTIVE',
    "last_seen_run_id" TEXT,
    "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupplierVariant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupplierCategoryMap" (
    "id" TEXT NOT NULL,
    "connection_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "supplier_cat_id" VARCHAR(64) NOT NULL,
    "parent_cat_id" VARCHAR(64),
    "name_src" JSONB NOT NULL,
    "source_hash" VARCHAR(64) NOT NULL,
    "state" VARCHAR(12) NOT NULL DEFAULT 'ACTIVE',
    "last_seen_run_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupplierCategoryMap_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SupplierConnection_store_id_connector_key_key" ON "SupplierConnection"("store_id", "connector_key");

-- CreateIndex
CREATE INDEX "SupplierSyncRun_connection_id_created_at_idx" ON "SupplierSyncRun"("connection_id", "created_at");

-- CreateIndex
CREATE INDEX "SupplierSyncRun_status_heartbeat_at_idx" ON "SupplierSyncRun"("status", "heartbeat_at");

-- CreateIndex
CREATE INDEX "SupplierSyncIssue_run_id_level_idx" ON "SupplierSyncIssue"("run_id", "level");

-- CreateIndex
CREATE INDEX "SupplierModel_store_id_idx" ON "SupplierModel"("store_id");

-- CreateIndex
CREATE UNIQUE INDEX "SupplierModel_connection_id_supplier_code_key" ON "SupplierModel"("connection_id", "supplier_code");

-- CreateIndex
CREATE INDEX "SupplierVariant_connection_id_model_code_idx" ON "SupplierVariant"("connection_id", "model_code");

-- CreateIndex
CREATE UNIQUE INDEX "SupplierVariant_connection_id_supplier_sku_key" ON "SupplierVariant"("connection_id", "supplier_sku");

-- CreateIndex
CREATE UNIQUE INDEX "SupplierCategoryMap_connection_id_supplier_cat_id_key" ON "SupplierCategoryMap"("connection_id", "supplier_cat_id");

-- AddForeignKey
ALTER TABLE "SupplierSyncRun" ADD CONSTRAINT "SupplierSyncRun_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "SupplierConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierSyncIssue" ADD CONSTRAINT "SupplierSyncIssue_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "SupplierSyncRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierModel" ADD CONSTRAINT "SupplierModel_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "SupplierConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierVariant" ADD CONSTRAINT "SupplierVariant_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "SupplierConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierCategoryMap" ADD CONSTRAINT "SupplierCategoryMap_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "SupplierConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- One active run per connection (raw SQL, not in schema.prisma).
CREATE UNIQUE INDEX "SupplierSyncRun_one_active_per_connection" ON "SupplierSyncRun"("connection_id") WHERE "status" IN ('QUEUED', 'RUNNING');
