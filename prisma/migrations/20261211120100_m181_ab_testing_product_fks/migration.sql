-- M181: foreign keys of the experiment product rows. Deleting a product (or
-- custom product) removes its experiment rows.
--
-- Adding a foreign key takes a short SHARE ROW EXCLUSIVE lock on "Product"
-- and "CustomProduct" (order and stock path). The validation scan is over
-- "AbExperimentProduct" only, which is empty. lock_timeout makes this fail
-- fast instead of queueing behind a long transaction: on a lock timeout
-- nothing is applied, mark the migration rolled back and run it again. Run
-- outside peak hours.
--
-- Rollback:
--   ALTER TABLE "AbExperimentProduct" DROP CONSTRAINT IF EXISTS "AbExperimentProduct_product_id_fkey";
--   ALTER TABLE "AbExperimentProduct" DROP CONSTRAINT IF EXISTS "AbExperimentProduct_custom_product_id_fkey";
SET lock_timeout = '5s';

-- AddForeignKey
ALTER TABLE "AbExperimentProduct" ADD CONSTRAINT "AbExperimentProduct_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AbExperimentProduct" ADD CONSTRAINT "AbExperimentProduct_custom_product_id_fkey" FOREIGN KEY ("custom_product_id") REFERENCES "CustomProduct"("id") ON DELETE CASCADE ON UPDATE CASCADE;
