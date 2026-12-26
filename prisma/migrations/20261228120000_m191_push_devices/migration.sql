-- M191: push devices of the ShopsDoor Orders app (Expo push tokens), used to
-- notify the store owner's phones about a new / paid order.
-- Additive only: one new table with its indexes and foreign key. No change to
-- existing tables, no data migration. No raw-SQL object (nothing to add to
-- prisma/RAW-SQL.md).

-- CreateTable
CREATE TABLE "PushDevice" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "expo_push_token" VARCHAR(255) NOT NULL,
    "platform" VARCHAR(16) NOT NULL,
    "locale" VARCHAR(5) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PushDevice_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PushDevice_expo_push_token_key" ON "PushDevice"("expo_push_token");

-- CreateIndex
CREATE INDEX "PushDevice_user_id_idx" ON "PushDevice"("user_id");

-- AddForeignKey
ALTER TABLE "PushDevice" ADD CONSTRAINT "PushDevice_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
