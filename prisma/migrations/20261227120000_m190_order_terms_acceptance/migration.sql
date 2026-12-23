-- M190: mandatory terms-acceptance checkbox at checkout (per store, off by
-- default). Additive only: both columns are nullable, existing rows stay NULL
-- and no data is backfilled.
-- Order.terms_acceptance: what the shopper accepted (time, links, version,
-- displayed text, hash, source, IP, user agent).
-- KustomCheckoutSession.terms_context: the same links / version / text
-- snapshotted when a Kustom-first session is created.
ALTER TABLE "Order" ADD COLUMN "terms_acceptance" JSONB;
ALTER TABLE "KustomCheckoutSession" ADD COLUMN "terms_context" JSONB;
