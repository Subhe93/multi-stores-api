-- M184 blog app (plans/blog/BLOG-DESIGN.md §3.2). Additive only: new enum,
-- eight new tables, their indexes and foreign keys, and four CHECK
-- constraints. No change to existing tables, no data migration.

-- CreateEnum
CREATE TYPE "BlogPostStatus" AS ENUM ('DRAFT', 'SCHEDULED', 'PUBLISHED');

-- CreateTable
CREATE TABLE "BlogPost" (
    "id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "status" "BlogPostStatus" NOT NULL DEFAULT 'DRAFT',
    "published_at" TIMESTAMP(3),
    "category_id" TEXT,
    "cover_url" VARCHAR(1024),
    "author_name" VARCHAR(80),
    "is_featured" BOOLEAN NOT NULL DEFAULT false,
    "external_ref" VARCHAR(191),
    "created_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BlogPost_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BlogPostTranslation" (
    "id" TEXT NOT NULL,
    "post_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "locale" VARCHAR(5) NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "slug" TEXT NOT NULL,
    "excerpt" VARCHAR(500),
    "auto_excerpt" VARCHAR(500) NOT NULL DEFAULT '',
    "body" TEXT NOT NULL DEFAULT '',
    "cover_alt" VARCHAR(200),
    "meta_title" VARCHAR(120),
    "meta_desc" VARCHAR(320),
    "reading_minutes" SMALLINT NOT NULL DEFAULT 1,
    "is_published" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BlogPostTranslation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BlogCategory" (
    "id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "parent_id" TEXT,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "external_ref" VARCHAR(191),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BlogCategory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BlogCategoryTranslation" (
    "id" TEXT NOT NULL,
    "category_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "locale" VARCHAR(5) NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "slug" TEXT NOT NULL,
    "description" VARCHAR(1000),
    "meta_title" VARCHAR(120),
    "meta_desc" VARCHAR(320),

    CONSTRAINT "BlogCategoryTranslation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BlogTag" (
    "id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "external_ref" VARCHAR(191),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BlogTag_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BlogTagTranslation" (
    "id" TEXT NOT NULL,
    "tag_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "locale" VARCHAR(5) NOT NULL,
    "name" VARCHAR(50) NOT NULL,
    "slug" VARCHAR(200) NOT NULL,
    "description" VARCHAR(1000),

    CONSTRAINT "BlogTagTranslation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BlogPostTag" (
    "post_id" TEXT NOT NULL,
    "tag_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "BlogPostTag_pkey" PRIMARY KEY ("post_id","tag_id")
);

-- CreateTable
CREATE TABLE "BlogPostProduct" (
    "id" TEXT NOT NULL,
    "post_id" TEXT NOT NULL,
    "product_id" TEXT,
    "custom_product_id" TEXT,
    "sort_order" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "BlogPostProduct_pkey" PRIMARY KEY ("id")
);

-- Raw-SQL constraints (not expressible in the Prisma schema).
ALTER TABLE "BlogPost" ADD CONSTRAINT "BlogPost_published_at_chk"
    CHECK ("status" = 'DRAFT' OR "published_at" IS NOT NULL);
ALTER TABLE "BlogPostTranslation" ADD CONSTRAINT "BlogPostTranslation_reading_minutes_chk"
    CHECK ("reading_minutes" >= 1);
ALTER TABLE "BlogPostProduct" ADD CONSTRAINT "BlogPostProduct_target_chk"
    CHECK (("product_id" IS NOT NULL) <> ("custom_product_id" IS NOT NULL));
ALTER TABLE "BlogCategory" ADD CONSTRAINT "BlogCategory_parent_chk"
    CHECK ("parent_id" IS NULL OR "parent_id" <> "id");

-- CreateIndex
CREATE INDEX "BlogPost_store_id_status_published_at_idx" ON "BlogPost"("store_id", "status", "published_at" DESC);

-- CreateIndex
CREATE INDEX "BlogPost_store_id_category_id_published_at_idx" ON "BlogPost"("store_id", "category_id", "published_at" DESC);

-- CreateIndex
CREATE INDEX "BlogPost_store_id_updated_at_idx" ON "BlogPost"("store_id", "updated_at" DESC);

-- CreateIndex
CREATE INDEX "BlogPost_store_id_is_featured_idx" ON "BlogPost"("store_id", "is_featured");

-- CreateIndex
CREATE UNIQUE INDEX "BlogPost_id_store_id_key" ON "BlogPost"("id", "store_id");

-- CreateIndex
CREATE UNIQUE INDEX "BlogPost_store_id_external_ref_key" ON "BlogPost"("store_id", "external_ref");

-- CreateIndex
CREATE INDEX "BlogPostTranslation_slug_idx" ON "BlogPostTranslation"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "BlogPostTranslation_post_id_locale_key" ON "BlogPostTranslation"("post_id", "locale");

-- CreateIndex
CREATE UNIQUE INDEX "BlogPostTranslation_store_id_locale_slug_key" ON "BlogPostTranslation"("store_id", "locale", "slug");

-- CreateIndex
CREATE INDEX "BlogCategory_store_id_parent_id_sort_order_idx" ON "BlogCategory"("store_id", "parent_id", "sort_order");

-- CreateIndex
CREATE UNIQUE INDEX "BlogCategory_id_store_id_key" ON "BlogCategory"("id", "store_id");

-- CreateIndex
CREATE UNIQUE INDEX "BlogCategory_store_id_external_ref_key" ON "BlogCategory"("store_id", "external_ref");

-- CreateIndex
CREATE UNIQUE INDEX "BlogCategoryTranslation_category_id_locale_key" ON "BlogCategoryTranslation"("category_id", "locale");

-- CreateIndex
CREATE UNIQUE INDEX "BlogCategoryTranslation_store_id_locale_slug_key" ON "BlogCategoryTranslation"("store_id", "locale", "slug");

-- CreateIndex
CREATE UNIQUE INDEX "BlogTag_id_store_id_key" ON "BlogTag"("id", "store_id");

-- CreateIndex
CREATE UNIQUE INDEX "BlogTag_store_id_external_ref_key" ON "BlogTag"("store_id", "external_ref");

-- CreateIndex
CREATE UNIQUE INDEX "BlogTagTranslation_tag_id_locale_key" ON "BlogTagTranslation"("tag_id", "locale");

-- CreateIndex
CREATE UNIQUE INDEX "BlogTagTranslation_store_id_locale_slug_key" ON "BlogTagTranslation"("store_id", "locale", "slug");

-- CreateIndex
CREATE INDEX "BlogPostTag_tag_id_idx" ON "BlogPostTag"("tag_id");

-- CreateIndex
CREATE INDEX "BlogPostTag_store_id_tag_id_idx" ON "BlogPostTag"("store_id", "tag_id");

-- CreateIndex
CREATE INDEX "BlogPostProduct_product_id_idx" ON "BlogPostProduct"("product_id");

-- CreateIndex
CREATE INDEX "BlogPostProduct_custom_product_id_idx" ON "BlogPostProduct"("custom_product_id");

-- CreateIndex
CREATE UNIQUE INDEX "BlogPostProduct_post_id_product_id_key" ON "BlogPostProduct"("post_id", "product_id");

-- CreateIndex
CREATE UNIQUE INDEX "BlogPostProduct_post_id_custom_product_id_key" ON "BlogPostProduct"("post_id", "custom_product_id");

-- AddForeignKey
ALTER TABLE "BlogPost" ADD CONSTRAINT "BlogPost_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "Store"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BlogPost" ADD CONSTRAINT "BlogPost_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "BlogCategory"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BlogPostTranslation" ADD CONSTRAINT "BlogPostTranslation_post_id_store_id_fkey" FOREIGN KEY ("post_id", "store_id") REFERENCES "BlogPost"("id", "store_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BlogCategory" ADD CONSTRAINT "BlogCategory_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "Store"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BlogCategory" ADD CONSTRAINT "BlogCategory_parent_id_store_id_fkey" FOREIGN KEY ("parent_id", "store_id") REFERENCES "BlogCategory"("id", "store_id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "BlogCategoryTranslation" ADD CONSTRAINT "BlogCategoryTranslation_category_id_store_id_fkey" FOREIGN KEY ("category_id", "store_id") REFERENCES "BlogCategory"("id", "store_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BlogTag" ADD CONSTRAINT "BlogTag_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "Store"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BlogTagTranslation" ADD CONSTRAINT "BlogTagTranslation_tag_id_store_id_fkey" FOREIGN KEY ("tag_id", "store_id") REFERENCES "BlogTag"("id", "store_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BlogPostTag" ADD CONSTRAINT "BlogPostTag_post_id_store_id_fkey" FOREIGN KEY ("post_id", "store_id") REFERENCES "BlogPost"("id", "store_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BlogPostTag" ADD CONSTRAINT "BlogPostTag_tag_id_store_id_fkey" FOREIGN KEY ("tag_id", "store_id") REFERENCES "BlogTag"("id", "store_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BlogPostProduct" ADD CONSTRAINT "BlogPostProduct_post_id_fkey" FOREIGN KEY ("post_id") REFERENCES "BlogPost"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BlogPostProduct" ADD CONSTRAINT "BlogPostProduct_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BlogPostProduct" ADD CONSTRAINT "BlogPostProduct_custom_product_id_fkey" FOREIGN KEY ("custom_product_id") REFERENCES "CustomProduct"("id") ON DELETE CASCADE ON UPDATE CASCADE;

