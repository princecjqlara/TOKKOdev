BEGIN;

CREATE FUNCTION public.record_inbound_contact_hour(p_page uuid, p_contact uuid, p_at timestamptz)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog AS $$
DECLARE
    best_hour integer;
    confidence text;
BEGIN
    -- Serialize recalculations for the same contact, including simultaneous deliveries.
    PERFORM 1 FROM public.contacts WHERE id = p_contact AND page_id = p_page FOR UPDATE;
    IF NOT FOUND OR p_at IS NULL THEN
        RAISE EXCEPTION 'Invalid contact interaction' USING ERRCODE = '22023';
    END IF;

    INSERT INTO public.contact_interactions(contact_id,page_id,interaction_at,hour_of_day,day_of_week,is_from_contact)
    VALUES (p_contact,p_page,p_at,extract(hour FROM p_at AT TIME ZONE 'Asia/Manila'),
            extract(dow FROM p_at AT TIME ZONE 'Asia/Manila'),true);

    SELECT hour_of_day, CASE WHEN sum(interaction_count) OVER () >= 5 THEN 'high'
                             WHEN sum(interaction_count) OVER () >= 2 THEN 'medium'
                             ELSE 'inferred' END
    INTO STRICT best_hour, confidence
    FROM app_private.contact_interaction_hourly_stats
    WHERE contact_id = p_contact AND page_id = p_page AND is_from_contact
    ORDER BY interaction_count DESC, hour_of_day ASC LIMIT 1;

    UPDATE public.contacts SET best_contact_hour = best_hour, best_contact_confidence = confidence
    WHERE id = p_contact AND (best_contact_hour, best_contact_confidence) IS DISTINCT FROM (best_hour, confidence);
END;
$$;
REVOKE ALL ON FUNCTION public.record_inbound_contact_hour(uuid,uuid,timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_inbound_contact_hour(uuid,uuid,timestamptz) TO service_role;
INSERT INTO app_private.schema_migrations(version,description)
VALUES ('20261205_003','Record inbound interaction and calculate contact hour from bounded counters atomically');
NOTIFY pgrst, 'reload schema';
COMMIT;
