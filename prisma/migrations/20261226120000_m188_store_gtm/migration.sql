-- M188: Google Tag Manager per store. Public container id only (no secret);
-- NULL = no container. gtm_mode: 'off' | 'preview' | 'live'.
ALTER TABLE "Store" ADD COLUMN "gtm_container_id" VARCHAR(16);
ALTER TABLE "Store" ADD COLUMN "gtm_mode" VARCHAR(8) NOT NULL DEFAULT 'off';
ALTER TABLE "Store" ADD CONSTRAINT "Store_gtm_mode_check" CHECK ("gtm_mode" IN ('off', 'preview', 'live'));
