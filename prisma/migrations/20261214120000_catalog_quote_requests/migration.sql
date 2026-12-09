-- catalog_quote store app: quote requests
-- (plans/namez-business/PHASE6-DESIGN.md, section 2).
-- Additive only: four new tables. No existing table is altered and no foreign
-- key points at an existing table, so the migration takes no lock on "Store",
-- "Product" or "ProductVariant" and adds no referential check to any store's
-- writes. Foreign keys exist only between the new tables (line and event to
-- their request, ON DELETE CASCADE). Old code reads and writes none of this.
--
-- lock_timeout is a safety habit here (as in the recent migrations): nothing
-- below can queue behind a long transaction on an existing table.
--
-- Rollback (the tables are unused by old code and may also simply stay; no
-- data of any existing table is involved):
--   DROP TABLE IF EXISTS "QuoteRequestEvent", "QuoteRequestLine",
--     "QuoteRequest", "QuoteCounter";
SET lock_timeout = '5s';

-- CreateTable
CREATE TABLE "QuoteRequest" (
    "id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "seq_year" INTEGER NOT NULL,
    "seq_no" INTEGER NOT NULL,
    "number" VARCHAR(24) NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'NEW',
    "name" VARCHAR(120) NOT NULL,
    "company" VARCHAR(160) NOT NULL,
    "org_number" VARCHAR(32),
    "email" VARCHAR(254) NOT NULL,
    "phone" VARCHAR(40),
    "message" TEXT,
    "needed_by" DATE,
    "print_choice" VARCHAR(16),
    "locale" VARCHAR(8) NOT NULL,
    "host" VARCHAR(253),
    "market_id" TEXT,
    "currency" VARCHAR(3) NOT NULL,
    "total_pieces" INTEGER NOT NULL,
    "estimated_total" DECIMAL(14,2) NOT NULL,
    "pricing" JSONB NOT NULL DEFAULT '{}',
    "ip_hash" VARCHAR(64),
    "idempotency_key" VARCHAR(64) NOT NULL,
    "payload_hash" VARCHAR(64) NOT NULL,
    "mail_owner_status" VARCHAR(12) NOT NULL DEFAULT 'PENDING',
    "mail_owner_at" TIMESTAMP(3),
    "mail_customer_status" VARCHAR(12) NOT NULL DEFAULT 'PENDING',
    "mail_customer_at" TIMESTAMP(3),
    "internal_note" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "QuoteRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "QuoteRequestLine" (
    "id" TEXT NOT NULL,
    "request_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "product_id" TEXT NOT NULL,
    "variant_id" TEXT,
    "title" VARCHAR(300) NOT NULL,
    "product_slug" VARCHAR(300),
    "supplier_ref" VARCHAR(96),
    "model_ref" VARCHAR(96),
    "colour" VARCHAR(120),
    "size" VARCHAR(120),
    "options" JSONB,
    "image_url" VARCHAR(1024),
    "quantity" INTEGER NOT NULL,
    "list_unit_price" DECIMAL(12,2) NOT NULL,
    "unit_price" DECIMAL(12,2) NOT NULL,
    "tier_label" VARCHAR(40),
    "tier_pct" DECIMAL(5,2) NOT NULL DEFAULT 0,
    "line_total" DECIMAL(14,2) NOT NULL,

    CONSTRAINT "QuoteRequestLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "QuoteRequestEvent" (
    "id" TEXT NOT NULL,
    "request_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "actor_id" TEXT,
    "actor_role" VARCHAR(8) NOT NULL DEFAULT 'SYSTEM',
    "type" VARCHAR(16) NOT NULL,
    "data" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "QuoteRequestEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "QuoteCounter" (
    "id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "year" INTEGER NOT NULL,
    "last_no" INTEGER NOT NULL DEFAULT 0,
    "ip_salt" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "QuoteCounter_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "QuoteRequest_store_id_status_created_at_idx" ON "QuoteRequest"("store_id", "status", "created_at");

-- CreateIndex
CREATE INDEX "QuoteRequest_store_id_created_at_idx" ON "QuoteRequest"("store_id", "created_at");

-- CreateIndex
CREATE INDEX "QuoteRequest_store_id_ip_hash_created_at_idx" ON "QuoteRequest"("store_id", "ip_hash", "created_at");

-- CreateIndex
CREATE INDEX "QuoteRequest_created_at_idx" ON "QuoteRequest"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "QuoteRequest_store_id_idempotency_key_key" ON "QuoteRequest"("store_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "QuoteRequest_store_id_seq_year_seq_no_key" ON "QuoteRequest"("store_id", "seq_year", "seq_no");

-- CreateIndex
CREATE INDEX "QuoteRequestLine_request_id_position_idx" ON "QuoteRequestLine"("request_id", "position");

-- CreateIndex
CREATE INDEX "QuoteRequestEvent_request_id_created_at_idx" ON "QuoteRequestEvent"("request_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "QuoteCounter_store_id_year_key" ON "QuoteCounter"("store_id", "year");

-- AddForeignKey
ALTER TABLE "QuoteRequestLine" ADD CONSTRAINT "QuoteRequestLine_request_id_fkey" FOREIGN KEY ("request_id") REFERENCES "QuoteRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuoteRequestEvent" ADD CONSTRAINT "QuoteRequestEvent_request_id_fkey" FOREIGN KEY ("request_id") REFERENCES "QuoteRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

