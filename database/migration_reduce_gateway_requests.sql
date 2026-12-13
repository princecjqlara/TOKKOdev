-- Keep the original RPCs callable by currently running workers.
BEGIN;
SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '10s';
DO $guard$
BEGIN
    IF NOT EXISTS (SELECT FROM app_private.schema_migrations WHERE version='20261214_002')
       OR EXISTS (SELECT FROM app_private.schema_migrations WHERE version='20261214_003')
       OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid='public.record_saved_inquiry_batch(uuid,jsonb)'::regprocedure)
            IS DISTINCT FROM '44d52ff36e47e22d12d6bea8c93b3788'
       OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid='public.claim_messaging_auto_tag_page(uuid,uuid)'::regprocedure)
            IS DISTINCT FROM 'd3aef7128210da3278fd1512c53a03c3'
       OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid='public.messaging_scan_checkpoint(uuid,uuid,text,jsonb)'::regprocedure)
            IS DISTINCT FROM '070358fea1f5481201ee29bc8ccd116c' THEN
        RAISE EXCEPTION 'Unexpected import or scan baseline';
    END IF;
END;
$guard$;

-- Preserve the individual contact outcomes and the existing collector.
CREATE FUNCTION public.tokko_import_inquiry_groups(p_page uuid, p_groups jsonb)
RETURNS boolean[] LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE
    chunk jsonb;
    outcomes boolean[] := '{}';
BEGIN
    IF jsonb_typeof(p_groups) IS DISTINCT FROM 'array' OR jsonb_array_length(p_groups) NOT BETWEEN 1 AND 40 THEN
        RAISE EXCEPTION 'Expected one to forty contact groups';
    END IF;
    FOR chunk IN
        SELECT jsonb_agg(value ORDER BY ord) FROM jsonb_array_elements(p_groups) WITH ORDINALITY AS g(value,ord)
        GROUP BY (ord-1)/10 ORDER BY (ord-1)/10
    LOOP
        outcomes := outcomes || public.record_saved_inquiry_batch(p_page,chunk);
    END LOOP;
    RETURN outcomes;
END;
$$;

-- Return only the fields used by this worker. A failed load rolls back the
-- claim, so it cannot leave a new lease waiting for its timeout.
CREATE FUNCTION public.tokko_claim_messaging_scan(p_owner uuid, p_page_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE
    claimed record;
BEGIN
    SELECT id,fb_page_id,access_token,messaging_auto_tag_checked_at,messaging_auto_tag_cursor,
           messaging_auto_tag_scan_started_at
      INTO claimed FROM public.claim_messaging_auto_tag_page(p_owner,p_page_id);
    IF NOT FOUND THEN RETURN NULL; END IF;
    RETURN to_jsonb(claimed) || jsonb_build_object('checkpoint',
        public.messaging_scan_checkpoint(claimed.id,p_owner,'load','{}'::jsonb));
END;
$$;
REVOKE ALL ON FUNCTION public.tokko_import_inquiry_groups(uuid,jsonb),public.tokko_claim_messaging_scan(uuid,uuid)
    FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_import_inquiry_groups(uuid,jsonb),public.tokko_claim_messaging_scan(uuid,uuid)
    TO service_role;
INSERT INTO app_private.schema_migrations(version,description)
VALUES ('20261214_003','Batch saved inquiry groups and return resumable scan state with each Page claim');
NOTIFY pgrst,'reload schema';
COMMIT;
