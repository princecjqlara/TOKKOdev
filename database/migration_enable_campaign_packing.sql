-- Install ONLY after both export paths read tokko_export_attribution.
BEGIN;
SET LOCAL lock_timeout='750ms';
DO $guard$
BEGIN
    IF NOT EXISTS (SELECT FROM app_private.schema_migrations WHERE version='20261214_001')
       OR EXISTS (SELECT FROM app_private.schema_migrations WHERE version='20261214_002')
       OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid='public.cleanup_outbound_message_events(interval,integer)'::regprocedure)
          IS DISTINCT FROM 'c48ec0b4ab176cfce8e80521c1c181f1' THEN
        RAISE EXCEPTION 'Review outbound retention before enabling packing';
    END IF;
END;
$guard$;

CREATE OR REPLACE FUNCTION public.cleanup_outbound_message_events(
    retention interval DEFAULT '30 days',batch_size integer DEFAULT 20000
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE expired integer;
BEGIN
    IF retention IS NULL OR retention < interval '7 days' OR batch_size IS NULL OR batch_size NOT BETWEEN 1000 AND 100000 THEN
        RAISE EXCEPTION 'Invalid attribution retention or cleanup batch size';
    END IF;
    -- The latest creation time keeps every entry for at least the full
    -- retention period. Blocks never span more than one clock hour.
    WITH doomed AS (
        SELECT id FROM app_private.campaign_message_blocks
        WHERE latest_created_at < now()-retention ORDER BY latest_created_at LIMIT batch_size
        FOR UPDATE SKIP LOCKED
    ), removed AS (
        DELETE FROM app_private.campaign_message_blocks b USING doomed d WHERE b.id=d.id
        RETURNING cardinality(b.message_keys) AS n
    ) SELECT coalesce(sum(n),0) INTO expired FROM removed;
    WITH doomed AS (
        SELECT id FROM public.outbound_message_events WHERE created_at < now()-retention
        LIMIT batch_size FOR UPDATE SKIP LOCKED
    ), removed AS (
        DELETE FROM public.outbound_message_events a USING doomed d WHERE a.id=d.id RETURNING 1
    ) SELECT expired+count(*) INTO expired FROM removed;
    PERFORM app_private.pack_campaign_messages(batch_size);
    RETURN expired;
END;
$$;
REVOKE ALL ON FUNCTION public.cleanup_outbound_message_events(interval,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_outbound_message_events(interval,integer) TO postgres,service_role;
INSERT INTO app_private.schema_migrations(version,description)
VALUES ('20261214_002','Pack settled campaign attribution during hourly retention');
COMMIT;
