-- Keep per-contact exceptions and receipts, but update the Page summary once
-- per request. Direct webhook and scan calls still publish immediately.
BEGIN;
SET LOCAL lock_timeout='750ms';
SET LOCAL statement_timeout='5s';
DO $upgrade$
DECLARE
    body text;
    marker text := '-- Duplicate events retain accepted-count semantics';
BEGIN
    SELECT replace(prosrc,chr(13),'') INTO body FROM pg_proc
        WHERE oid='public.record_tokko_inquiry_events(uuid,uuid,jsonb,boolean)'::regprocedure;
    IF NOT EXISTS (SELECT FROM app_private.schema_migrations WHERE version='20261214_003')
       OR EXISTS (SELECT FROM app_private.schema_migrations WHERE version='20261214_006')
       OR md5(body) IS DISTINCT FROM '2b549dbf02e5846ea0f8d4405c887f81'
       OR position(marker in body)=0
       OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc
           WHERE oid='public.tokko_import_inquiry_groups(uuid,jsonb)'::regprocedure)
           IS DISTINCT FROM '0d9bb9336f893633468bbe50e2cd230a'
       OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc
           WHERE oid='public.record_saved_inquiry_batch(uuid,jsonb)'::regprocedure)
           IS DISTINCT FROM '44d52ff36e47e22d12d6bea8c93b3788'
    THEN RAISE EXCEPTION 'Review the inquiry writer and batch baseline';
    END IF;

    -- Reuse the verified validation, Page permissions, attribution, digest
    -- deduplication and out-of-order handling without maintaining a second copy.
    EXECUTE format($sql$
        CREATE FUNCTION app_private.tokko_collect_inquiry_events(
            p_page uuid,p_contact uuid,p_events jsonb,p_new_contact boolean)
        RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,public AS %L
    $sql$, split_part(body,marker,1) || $tail$
        RETURN jsonb_build_object('accepted',inserted,'invalid',invalid,
            'historical_ignored',historical,'changed',changed);
    END;$tail$);
END;
$upgrade$;

CREATE FUNCTION app_private.tokko_collect_inquiry_totals(
    p_page uuid,accepted integer,invalid integer,historical integer,changed integer)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
    IF accepted+invalid+historical=0 THEN RETURN; END IF;
    UPDATE public.tokko_insight_settings SET
        last_received_at=clock_timestamp(),
        last_event_at=CASE WHEN changed>0 THEN
            (SELECT occurred_at FROM public.tokko_inquiry_events
                WHERE page_id=p_page ORDER BY occurred_at DESC LIMIT 1)
            ELSE last_event_at END,
        invalid_events=invalid_events+invalid,
        historical_events_ignored=historical_events_ignored+historical
    WHERE page_id=p_page AND (changed+invalid+historical>0 OR last_received_at IS NULL
        OR last_received_at<clock_timestamp()-interval '1 minute');
END;
$$;
REVOKE ALL ON FUNCTION app_private.tokko_collect_inquiry_events(uuid,uuid,jsonb,boolean),
    app_private.tokko_collect_inquiry_totals(uuid,integer,integer,integer,integer)
    FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION public.record_tokko_inquiry_events(
    p_page uuid,p_contact uuid,p_events jsonb,p_new_contact boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE
    result jsonb := app_private.tokko_collect_inquiry_events(p_page,p_contact,p_events,p_new_contact);
BEGIN
    PERFORM app_private.tokko_collect_inquiry_totals(p_page,(result->>'accepted')::int,
        (result->>'invalid')::int,(result->>'historical_ignored')::int,(result->>'changed')::int);
    RETURN result-'changed';
END;
$$;

CREATE OR REPLACE FUNCTION public.tokko_import_inquiry_groups(p_page uuid,p_groups jsonb)
RETURNS boolean[] LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE
    item jsonb;
    result jsonb;
    outcomes boolean[] := '{}';
    accepted int := 0;
    invalid int := 0;
    historical int := 0;
    changed int := 0;
BEGIN
    IF jsonb_typeof(p_groups) IS DISTINCT FROM 'array' OR jsonb_array_length(p_groups) NOT BETWEEN 1 AND 40 THEN
        RAISE EXCEPTION 'Expected one to forty contact groups';
    END IF;
    FOR item IN SELECT value FROM jsonb_array_elements(p_groups) LOOP
        BEGIN
            result := app_private.tokko_collect_inquiry_events(p_page,(item->>'contact')::uuid,item->'events',false);
        EXCEPTION WHEN data_exception OR insufficient_privilege OR raise_exception OR integrity_constraint_violation THEN
            outcomes := array_append(outcomes,false);
            CONTINUE;
        END;
        outcomes := array_append(outcomes,true);
        accepted := accepted+(result->>'accepted')::int;
        invalid := invalid+(result->>'invalid')::int;
        historical := historical+(result->>'historical_ignored')::int;
        changed := changed+(result->>'changed')::int;
    END LOOP;
    PERFORM app_private.tokko_collect_inquiry_totals(p_page,accepted,invalid,historical,changed);
    RETURN outcomes;
END;
$$;
REVOKE ALL ON FUNCTION public.tokko_import_inquiry_groups(uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_import_inquiry_groups(uuid,jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.record_saved_inquiry_batch(p_page uuid,p_groups jsonb)
RETURNS boolean[] LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
BEGIN
    IF jsonb_typeof(p_groups) IS DISTINCT FROM 'array' OR jsonb_array_length(p_groups) NOT BETWEEN 1 AND 10 THEN
        RAISE EXCEPTION 'Expected one to ten contact groups';
    END IF;
    RETURN public.tokko_import_inquiry_groups(p_page,p_groups);
END;
$$;
INSERT INTO app_private.schema_migrations(version,description)
VALUES ('20261214_006','Consolidate saved inquiry counters while preserving each contact receipt');
COMMIT;
