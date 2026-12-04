BEGIN;

-- The importer already visits ten contacts at a time. Preserve their separate
-- failure outcomes while using one PostgREST request for the group.
CREATE FUNCTION public.record_saved_inquiry_batch(p_page uuid, p_groups jsonb)
RETURNS boolean[] LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE
    item jsonb;
    outcomes boolean[] := '{}';
BEGIN
    IF jsonb_typeof(p_groups) IS DISTINCT FROM 'array' OR jsonb_array_length(p_groups) NOT BETWEEN 1 AND 10 THEN
        RAISE EXCEPTION 'Expected one to ten contact groups';
    END IF;
    FOR item IN SELECT value FROM jsonb_array_elements(p_groups) LOOP
        BEGIN
            PERFORM public.record_tokko_inquiry_events(p_page, (item->>'contact')::uuid, item->'events', false);
            outcomes := array_append(outcomes, true);
        EXCEPTION WHEN data_exception OR insufficient_privilege OR raise_exception OR integrity_constraint_violation THEN
            outcomes := array_append(outcomes, false);
        END;
    END LOOP;
    RETURN outcomes;
END;
$$;
REVOKE ALL ON FUNCTION public.record_saved_inquiry_batch(uuid,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_saved_inquiry_batch(uuid,jsonb) TO service_role;
INSERT INTO app_private.schema_migrations(version,description)
VALUES ('20261205_002','Batch saved inquiry ingestion for up to ten contacts per request');
NOTIFY pgrst, 'reload schema';
COMMIT;
