-- M186: blog authors (plans/blog/M186-BLOG-AUTHORS-SCHEMA-DESIGN.md §2).
-- DDL only, additive and idempotent. The M184 typed author names are
-- converted by BlogAuthorsService (TypeScript, see §2.4), not here.
-- BlogPost.author_name stays one release as a read-only fallback (drop in M187+).

ALTER TYPE "PageType" ADD VALUE IF NOT EXISTS 'BLOG_AUTHOR_TEMPLATE';

CREATE TABLE IF NOT EXISTS "BlogAuthor" (
    "id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "slug" VARCHAR(200) NOT NULL,
    "avatar_url" VARCHAR(1024),
    "links" JSONB NOT NULL DEFAULT '{}',
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "external_ref" VARCHAR(191),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "BlogAuthor_pkey" PRIMARY KEY ("id")
);
CREATE TABLE IF NOT EXISTS "BlogAuthorTranslation" (
    "id" TEXT NOT NULL,
    "author_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "locale" VARCHAR(5) NOT NULL,
    "name" VARCHAR(80),
    "job_title" VARCHAR(100),
    "bio" VARCHAR(1000),
    CONSTRAINT "BlogAuthorTranslation_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "BlogPost" ADD COLUMN IF NOT EXISTS "author_id" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "BlogAuthor_id_store_id_key" ON "BlogAuthor"("id", "store_id");
CREATE UNIQUE INDEX IF NOT EXISTS "BlogAuthor_store_id_slug_key" ON "BlogAuthor"("store_id", "slug");
CREATE UNIQUE INDEX IF NOT EXISTS "BlogAuthor_store_id_external_ref_key" ON "BlogAuthor"("store_id", "external_ref");
CREATE INDEX IF NOT EXISTS "BlogAuthor_store_id_sort_order_idx" ON "BlogAuthor"("store_id", "sort_order");
CREATE UNIQUE INDEX IF NOT EXISTS "BlogAuthorTranslation_author_id_locale_key" ON "BlogAuthorTranslation"("author_id", "locale");
CREATE INDEX IF NOT EXISTS "BlogPost_store_id_author_id_published_at_idx" ON "BlogPost"("store_id", "author_id", "published_at" DESC);

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'BlogAuthor_store_id_fkey') THEN
    ALTER TABLE "BlogAuthor" ADD CONSTRAINT "BlogAuthor_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "Store"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'BlogAuthorTranslation_author_id_store_id_fkey') THEN
    ALTER TABLE "BlogAuthorTranslation" ADD CONSTRAINT "BlogAuthorTranslation_author_id_store_id_fkey"
      FOREIGN KEY ("author_id", "store_id") REFERENCES "BlogAuthor"("id", "store_id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'BlogPost_author_id_fkey') THEN
    ALTER TABLE "BlogPost" ADD CONSTRAINT "BlogPost_author_id_fkey"
      FOREIGN KEY ("author_id") REFERENCES "BlogAuthor"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
