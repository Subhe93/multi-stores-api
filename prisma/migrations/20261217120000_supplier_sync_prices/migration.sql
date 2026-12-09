-- supplier_sync store app: sale prices and the REPRICE run
-- (plans/namez-business/PHASE3-DESIGN.md, section 11).
-- Additive only, and only on this app's own tables: nine nullable columns
-- without a default on the ledger tables ("SupplierVariant",
-- "SupplierModel") and two new tables ("SupplierPriceRuleSet",
-- "SupplierPendingPrice") whose only foreign key points at this app's own
-- "SupplierConnection". No existing shop table is altered, no foreign key to
-- a shop table is added, no existing column is altered or dropped, no row is
-- rewritten (a nullable column without a default is a catalogue-only change
-- in PostgreSQL). Old code neither reads nor writes any of this.
--
-- lock_timeout keeps the migration from queueing behind a running sync run:
-- on a timeout it fails cleanly and can simply be run again.
--
-- The last two statements are partial unique indexes Prisma cannot model:
-- at most one DRAFT and at most one APPLIED rule set per connection.
-- `prisma migrate dev` will offer to drop them: delete those statements from
-- any generated migration.
--
-- Rollback (no data of any other table is involved; the prices themselves
-- live in the shop tables and stay). In this order:
--   DROP INDEX IF EXISTS "SupplierPriceRuleSet_one_applied_per_connection";
--   DROP INDEX IF EXISTS "SupplierPriceRuleSet_one_draft_per_connection";
--   DROP TABLE IF EXISTS "SupplierPendingPrice";
--   DROP TABLE IF EXISTS "SupplierPriceRuleSet";
--   ALTER TABLE "SupplierModel" DROP COLUMN IF EXISTS "price_state",
--     DROP COLUMN IF EXISTS "price_action",
--     DROP COLUMN IF EXISTS "price_run_id";
--   ALTER TABLE "SupplierVariant" DROP COLUMN IF EXISTS "sale_at",
--     DROP COLUMN IF EXISTS "sale_alt",
--     DROP COLUMN IF EXISTS "sale_state",
--     DROP COLUMN IF EXISTS "sale_rule_version",
--     DROP COLUMN IF EXISTS "sale_base_amount",
--     DROP COLUMN IF EXISTS "sale_amount";
SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "SupplierModel" ADD COLUMN "price_run_id" TEXT,
ADD COLUMN "price_action" VARCHAR(12),
ADD COLUMN "price_state" JSONB;

-- AlterTable
ALTER TABLE "SupplierVariant" ADD COLUMN "sale_amount" DECIMAL(12,2),
ADD COLUMN "sale_base_amount" DECIMAL(12,4),
ADD COLUMN "sale_rule_version" INTEGER,
ADD COLUMN "sale_state" VARCHAR(12),
ADD COLUMN "sale_alt" JSONB,
ADD COLUMN "sale_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "SupplierPriceRuleSet" (
    "id" TEXT NOT NULL,
    "connection_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "status" VARCHAR(12) NOT NULL DEFAULT 'DRAFT',
    "rules" JSONB NOT NULL,
    "fingerprint" VARCHAR(64) NOT NULL,
    "note" VARCHAR(200),
    "created_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "frozen_at" TIMESTAMP(3),
    "applied_at" TIMESTAMP(3),
    "applied_run_id" TEXT,

    CONSTRAINT "SupplierPriceRuleSet_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupplierPendingPrice" (
    "id" TEXT NOT NULL,
    "connection_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "supplier_sku" VARCHAR(64) NOT NULL,
    "model_code" VARCHAR(64) NOT NULL,
    "currency" VARCHAR(3) NOT NULL,
    "old_amount" DECIMAL(12,2) NOT NULL,
    "new_amount" DECIMAL(12,2) NOT NULL,
    "change_pct" DECIMAL(7,2) NOT NULL,
    "base_amount" DECIMAL(12,4) NOT NULL,
    "status" VARCHAR(12) NOT NULL DEFAULT 'PENDING',
    "run_id" TEXT,
    "decided_by" TEXT,
    "decided_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupplierPendingPrice_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SupplierPriceRuleSet_connection_id_version_key" ON "SupplierPriceRuleSet"("connection_id", "version");

-- CreateIndex
CREATE INDEX "SupplierPendingPrice_connection_id_status_idx" ON "SupplierPendingPrice"("connection_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "SupplierPendingPrice_connection_id_supplier_sku_currency_key" ON "SupplierPendingPrice"("connection_id", "supplier_sku", "currency");

-- AddForeignKey
ALTER TABLE "SupplierPriceRuleSet" ADD CONSTRAINT "SupplierPriceRuleSet_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "SupplierConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierPendingPrice" ADD CONSTRAINT "SupplierPendingPrice_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "SupplierConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- One draft and one applied rule set per connection (raw SQL, not in
-- schema.prisma).
CREATE UNIQUE INDEX "SupplierPriceRuleSet_one_draft_per_connection" ON "SupplierPriceRuleSet"("connection_id") WHERE "status" = 'DRAFT';
CREATE UNIQUE INDEX "SupplierPriceRuleSet_one_applied_per_connection" ON "SupplierPriceRuleSet"("connection_id") WHERE "status" = 'APPLIED';
