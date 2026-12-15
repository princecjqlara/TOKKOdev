-- Rebuild only the two existing failure indexes. Both rebuilds and the
-- reloptions are transactional. Fail fast on busy readers or writers.
BEGIN;
SET LOCAL lock_timeout='300ms';
SET LOCAL statement_timeout='2s';
DO $guard$
BEGIN
    IF (SELECT max(version) FROM app_private.schema_migrations) IS DISTINCT FROM '20261215_001'
       OR (SELECT reloptions FROM pg_class WHERE oid='public.campaign_delivery_failures'::regclass) IS NOT NULL
       OR pg_get_indexdef('public.campaign_delivery_failures_pkey'::regclass) IS DISTINCT FROM
           'CREATE UNIQUE INDEX campaign_delivery_failures_pkey ON public.campaign_delivery_failures USING btree (campaign_id, contact_id)'
       OR pg_get_indexdef('public.idx_campaign_delivery_failures_campaign_failed'::regclass) IS DISTINCT FROM
           'CREATE INDEX idx_campaign_delivery_failures_campaign_failed ON public.campaign_delivery_failures USING btree (campaign_id, failed_at DESC)'
       OR EXISTS (SELECT FROM pg_index WHERE indrelid='public.campaign_delivery_failures'::regclass AND NOT indisvalid)
    THEN RAISE EXCEPTION 'Unexpected failure storage baseline'; END IF;
END;
$guard$;
REINDEX INDEX public.campaign_delivery_failures_pkey;
REINDEX INDEX public.idx_campaign_delivery_failures_campaign_failed;
-- Reuse space earlier after existing expiry jobs or recurring campaign updates.
ALTER TABLE public.campaign_delivery_failures SET (
    autovacuum_vacuum_scale_factor=0.02, autovacuum_vacuum_threshold=500
);
INSERT INTO app_private.schema_migrations(version,description)
VALUES ('20261215_002','Repack existing failure indexes and vacuum obsolete versions earlier');
COMMIT;
