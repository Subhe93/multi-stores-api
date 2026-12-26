-- M192: smart_search store app, stage 1a (plans/smart-search/PLAN.md):
-- per-store search index (documents, vocabulary, build state, dirty queue).
-- Additive only: four new tables with their indexes. No existing table is
-- altered and no foreign key points at an existing table, so the migration
-- takes no lock on "Product", "Store" or "StoreApp" and adds no referential
-- check to any store's product writes. No extension is created (the GIN
-- indexes use the built-in array operator class). The indexes are created on
-- empty tables: the rows are written later by the API (SearchIndexService),
-- never by this migration. Old code reads and writes none of this. No
-- raw-SQL object (nothing to add to prisma/RAW-SQL.md).
--
-- lock_timeout is a safety habit here (as in the recent migrations): nothing
-- below can queue behind a long transaction on an existing table.
--
-- Rollback (the tables are unused by old code and may also simply stay):
--   DROP TABLE IF EXISTS "StoreSearchDirty";
--   DROP TABLE IF EXISTS "StoreSearchState";
--   DROP TABLE IF EXISTS "StoreSearchTerm";
--   DROP TABLE IF EXISTS "StoreSearchDoc";
--   DELETE FROM "StoreApp" WHERE "app_key" = 'smart_search';
SET lock_timeout = '5s';

-- CreateTable
CREATE TABLE "StoreSearchDoc" (
    "store_id" TEXT NOT NULL,
    "kind" VARCHAR(2) NOT NULL,
    "ref_id" TEXT NOT NULL,
    "locale" VARCHAR(10) NOT NULL,
    "title_norm" TEXT NOT NULL DEFAULT '',
    "title_tokens" TEXT[],
    "key_tokens" TEXT[],
    "body_tokens" TEXT[],
    "codes" TEXT[],
    "source_hash" VARCHAR(64) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StoreSearchDoc_pkey" PRIMARY KEY ("store_id","kind","ref_id","locale")
);

-- CreateTable
CREATE TABLE "StoreSearchTerm" (
    "store_id" TEXT NOT NULL,
    "term" TEXT NOT NULL,
    "doc_count" INTEGER NOT NULL DEFAULT 0,
    "in_title" BOOLEAN NOT NULL DEFAULT false,
    "display" TEXT NOT NULL DEFAULT '',

    CONSTRAINT "StoreSearchTerm_pkey" PRIMARY KEY ("store_id","term")
);

-- CreateTable
CREATE TABLE "StoreSearchState" (
    "store_id" TEXT NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'EMPTY',
    "doc_version" INTEGER NOT NULL DEFAULT 0,
    "doc_count" INTEGER NOT NULL DEFAULT 0,
    "term_count" INTEGER NOT NULL DEFAULT 0,
    "built_at" TIMESTAMP(3),
    "build_started_at" TIMESTAMP(3),
    "last_error" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StoreSearchState_pkey" PRIMARY KEY ("store_id")
);

-- CreateTable
CREATE TABLE "StoreSearchDirty" (
    "store_id" TEXT NOT NULL,
    "queued_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StoreSearchDirty_pkey" PRIMARY KEY ("store_id")
);

-- CreateIndex
CREATE INDEX "StoreSearchDoc_title_tokens_idx" ON "StoreSearchDoc" USING GIN ("title_tokens");

-- CreateIndex
CREATE INDEX "StoreSearchDoc_key_tokens_idx" ON "StoreSearchDoc" USING GIN ("key_tokens");

-- CreateIndex
CREATE INDEX "StoreSearchDoc_body_tokens_idx" ON "StoreSearchDoc" USING GIN ("body_tokens");

-- CreateIndex
CREATE INDEX "StoreSearchDoc_codes_idx" ON "StoreSearchDoc" USING GIN ("codes");

-- CreateIndex
CREATE INDEX "StoreSearchDirty_queued_at_idx" ON "StoreSearchDirty"("queued_at");
