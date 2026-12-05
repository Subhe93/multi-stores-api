-- M180: foreign keys of the product content owner columns. Deleting a
-- product (or custom product) removes its content page, and with it the
-- sections and versions (existing cascades of "Page").
--
-- Adding a foreign key takes a short SHARE ROW EXCLUSIVE lock on "Product"
-- and "CustomProduct" (order and stock path). The validation scan is over
-- "Page" only, whose new columns are all NULL. lock_timeout makes this fail
-- fast instead of queueing behind a long transaction: on a lock timeout
-- nothing is applied, mark the migration rolled back and run it again. Run
-- outside peak hours.
--
-- Rollback:
--   ALTER TABLE "Page" DROP CONSTRAINT IF EXISTS "Page_product_id_fkey";
--   ALTER TABLE "Page" DROP CONSTRAINT IF EXISTS "Page_custom_product_id_fkey";
SET lock_timeout = '5s';

ALTER TABLE "Page" ADD CONSTRAINT "Page_product_id_fkey"
  FOREIGN KEY ("product_id") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Page" ADD CONSTRAINT "Page_custom_product_id_fkey"
  FOREIGN KEY ("custom_product_id") REFERENCES "CustomProduct"("id") ON DELETE CASCADE ON UPDATE CASCADE;
