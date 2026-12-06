-- M181: A/B experiments on storefront product pages (store app ab_testing).
-- Additive only: one enum and five new tables. No existing table is
-- altered, so old code is unaffected (it reads and writes none of this).
-- The two foreign keys to "Product" / "CustomProduct" are in the next
-- migration so that file can be retried alone.
--
-- Locks: only the foreign key to "Store" touches an existing table (a short
-- SHARE ROW EXCLUSIVE lock; the validation scan is over the empty new
-- table). lock_timeout makes the migration fail fast instead of queueing
-- storefront reads behind a long transaction.
--
-- Rollback (the tables are unused by old code and may also simply stay):
--   DROP TABLE IF EXISTS "AbOrderAttribution";
--   DROP TABLE IF EXISTS "AbVisitorEvent";
--   DROP TABLE IF EXISTS "AbExperimentDaily";
--   DROP TABLE IF EXISTS "AbExperimentProduct";
--   DROP TABLE IF EXISTS "AbExperiment";
--   DROP TYPE IF EXISTS "AbExperimentStatus";
--   DELETE FROM "StoreApp" WHERE "app_key" = 'ab_testing';
SET lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "AbExperimentStatus" AS ENUM ('DRAFT', 'RUNNING', 'PAUSED', 'ENDED');

-- CreateTable
CREATE TABLE "AbExperiment" (
    "id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "notes" VARCHAR(1000),
    "status" "AbExperimentStatus" NOT NULL DEFAULT 'DRAFT',
    "split_b" SMALLINT NOT NULL DEFAULT 50,
    "goal" VARCHAR(24) NOT NULL DEFAULT 'add_to_cart',
    "css" TEXT NOT NULL DEFAULT '',
    "js" TEXT NOT NULL DEFAULT '',
    "targets" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "preview_token" VARCHAR(64) NOT NULL,
    "visitor_salt" VARCHAR(64) NOT NULL,
    "started_at" TIMESTAMP(3),
    "paused_at" TIMESTAMP(3),
    "ended_at" TIMESTAMP(3),
    "code_changed_at" TIMESTAMP(3),
    "created_by" TEXT,
    "updated_by" TEXT,
    "ended_by" TEXT,
    "ended_by_role" VARCHAR(16),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AbExperiment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AbExperimentProduct" (
    "id" TEXT NOT NULL,
    "experiment_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "product_id" TEXT,
    "custom_product_id" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "AbExperimentProduct_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AbExperimentDaily" (
    "experiment_id" TEXT NOT NULL,
    "variant" CHAR(1) NOT NULL,
    "day" DATE NOT NULL,
    "visitors" INTEGER NOT NULL DEFAULT 0,
    "add_to_cart" INTEGER NOT NULL DEFAULT 0,
    "checkout_started" INTEGER NOT NULL DEFAULT 0,
    "orders" INTEGER NOT NULL DEFAULT 0,
    "revenue" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "target_missing" INTEGER NOT NULL DEFAULT 0,
    "js_errors" INTEGER NOT NULL DEFAULT 0,
    "capped" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "AbExperimentDaily_pkey" PRIMARY KEY ("experiment_id","variant","day")
);

-- CreateTable
CREATE TABLE "AbVisitorEvent" (
    "experiment_id" TEXT NOT NULL,
    "visitor_hash" CHAR(32) NOT NULL,
    "event" VARCHAR(20) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AbVisitorEvent_pkey" PRIMARY KEY ("experiment_id","visitor_hash","event")
);

-- CreateTable
CREATE TABLE "AbOrderAttribution" (
    "id" TEXT NOT NULL,
    "experiment_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "variant" CHAR(1) NOT NULL,
    "kustom_session_id" TEXT,
    "order_id" TEXT,
    "counted_at" TIMESTAMP(3),
    "revenue" DECIMAL(14,2),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AbOrderAttribution_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AbExperiment_preview_token_key" ON "AbExperiment"("preview_token");

-- CreateIndex
CREATE INDEX "AbExperiment_store_id_status_idx" ON "AbExperiment"("store_id", "status");

-- CreateIndex
CREATE INDEX "AbExperimentProduct_product_id_idx" ON "AbExperimentProduct"("product_id");

-- CreateIndex
CREATE INDEX "AbExperimentProduct_custom_product_id_idx" ON "AbExperimentProduct"("custom_product_id");

-- CreateIndex
CREATE UNIQUE INDEX "AbExperimentProduct_experiment_id_product_id_key" ON "AbExperimentProduct"("experiment_id", "product_id");

-- CreateIndex
CREATE UNIQUE INDEX "AbExperimentProduct_experiment_id_custom_product_id_key" ON "AbExperimentProduct"("experiment_id", "custom_product_id");

-- CreateIndex
CREATE INDEX "AbVisitorEvent_created_at_idx" ON "AbVisitorEvent"("created_at");

-- CreateIndex
CREATE INDEX "AbOrderAttribution_order_id_idx" ON "AbOrderAttribution"("order_id");

-- CreateIndex
CREATE INDEX "AbOrderAttribution_kustom_session_id_idx" ON "AbOrderAttribution"("kustom_session_id");

-- CreateIndex
CREATE INDEX "AbOrderAttribution_counted_at_created_at_idx" ON "AbOrderAttribution"("counted_at", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "AbOrderAttribution_experiment_id_order_id_key" ON "AbOrderAttribution"("experiment_id", "order_id");

-- CreateIndex
CREATE UNIQUE INDEX "AbOrderAttribution_experiment_id_kustom_session_id_key" ON "AbOrderAttribution"("experiment_id", "kustom_session_id");

-- AddForeignKey
ALTER TABLE "AbExperiment" ADD CONSTRAINT "AbExperiment_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "Store"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AbExperimentProduct" ADD CONSTRAINT "AbExperimentProduct_experiment_id_fkey" FOREIGN KEY ("experiment_id") REFERENCES "AbExperiment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AbExperimentDaily" ADD CONSTRAINT "AbExperimentDaily_experiment_id_fkey" FOREIGN KEY ("experiment_id") REFERENCES "AbExperiment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AbVisitorEvent" ADD CONSTRAINT "AbVisitorEvent_experiment_id_fkey" FOREIGN KEY ("experiment_id") REFERENCES "AbExperiment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AbOrderAttribution" ADD CONSTRAINT "AbOrderAttribution_experiment_id_fkey" FOREIGN KEY ("experiment_id") REFERENCES "AbExperiment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Raw-SQL objects (not expressible in the Prisma schema, see
-- prisma/RAW-SQL.md).

-- A row targets exactly one of own product / custom product.
ALTER TABLE "AbExperimentProduct" ADD CONSTRAINT "AbExperimentProduct_target_chk"
    CHECK (("product_id" IS NOT NULL) <> ("custom_product_id" IS NOT NULL));

-- One RUNNING / PAUSED experiment per product: "active" rows hold the
-- product's single slot. The API maps the unique violation to
-- 409 AB_PRODUCT_BUSY; its own pre-check alone is not race-safe.
CREATE UNIQUE INDEX "AbExperimentProduct_active_product_key"
    ON "AbExperimentProduct"("product_id") WHERE "active";
CREATE UNIQUE INDEX "AbExperimentProduct_active_custom_product_key"
    ON "AbExperimentProduct"("custom_product_id") WHERE "active";

-- The split is a percentage that leaves both variants some traffic.
ALTER TABLE "AbExperiment" ADD CONSTRAINT "AbExperiment_split_chk"
    CHECK ("split_b" BETWEEN 1 AND 99);

-- Only the two variants exist.
ALTER TABLE "AbExperimentDaily" ADD CONSTRAINT "AbExperimentDaily_variant_chk"
    CHECK ("variant" IN ('A', 'B'));
ALTER TABLE "AbOrderAttribution" ADD CONSTRAINT "AbOrderAttribution_variant_chk"
    CHECK ("variant" IN ('A', 'B'));
