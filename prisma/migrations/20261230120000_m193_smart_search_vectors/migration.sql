-- M193: smart_search store app, stage 2 (plans/smart-search/PLAN.md):
-- per-store product embeddings for the "near / related" results (local
-- model, no provider), and the build state of those vectors.
-- Additive only: two new tables. No existing table is altered and no foreign
-- key points at an existing table, so the migration takes no lock on
-- "Product", "Store" or "StoreApp". No extension is created: the vectors are
-- plain bytea (384 signed bytes per product) and the cosine is computed in
-- the API process. The tables start empty; rows are written later by the API
-- (SearchVectorService), only for a store whose owner switched the
-- "semantic" setting on. Old code reads and writes none of this. No raw-SQL
-- object (nothing to add to prisma/RAW-SQL.md).
--
-- lock_timeout is a safety habit here (as in the recent migrations): nothing
-- below can queue behind a long transaction on an existing table.
--
-- Rollback (the tables are unused by old code and may also simply stay):
--   DROP TABLE IF EXISTS "StoreSearchVectorState";
--   DROP TABLE IF EXISTS "StoreSearchVector";
SET lock_timeout = '5s';

-- CreateTable
CREATE TABLE "StoreSearchVector" (
    "store_id" TEXT NOT NULL,
    "kind" VARCHAR(2) NOT NULL,
    "ref_id" TEXT NOT NULL,
    "model_key" VARCHAR(40) NOT NULL,
    "locale" VARCHAR(10) NOT NULL,
    "text_hash" VARCHAR(64) NOT NULL,
    "dims" SMALLINT NOT NULL,
    "embedding" BYTEA NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StoreSearchVector_pkey" PRIMARY KEY ("store_id","kind","ref_id")
);

-- CreateTable
CREATE TABLE "StoreSearchVectorState" (
    "store_id" TEXT NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'EMPTY',
    "model_key" VARCHAR(40) NOT NULL DEFAULT '',
    "vec_version" INTEGER NOT NULL DEFAULT 0,
    "vec_count" INTEGER NOT NULL DEFAULT 0,
    "pending_count" INTEGER NOT NULL DEFAULT 0,
    "synced_doc_version" INTEGER NOT NULL DEFAULT -1,
    "built_at" TIMESTAMP(3),
    "build_started_at" TIMESTAMP(3),
    "last_error" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StoreSearchVectorState_pkey" PRIMARY KEY ("store_id")
);
