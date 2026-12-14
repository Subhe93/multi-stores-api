-- M187: internal staff note on orders (plans/order-page-shipping/PLAN.md).
-- Additive and idempotent.

ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "internal_note" VARCHAR(2000);
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "internal_note_updated_at" TIMESTAMP(3);
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "internal_note_updated_by" TEXT;
