BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '8s';

-- Resolve the contact and record the ordered events in the same transaction.
-- An untracked recipient never creates a contact or an inquiry.
CREATE FUNCTION public.record_webhook_echo_inquiries(p_page uuid, p_psid text, p_events jsonb)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    contact_id uuid;
BEGIN
    IF jsonb_typeof(p_events) IS DISTINCT FROM 'array' OR jsonb_array_length(p_events) NOT BETWEEN 1 AND 100 THEN
        RAISE EXCEPTION 'Invalid webhook echo batch';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_events) e WHERE
        coalesce(e->>'kind','') NOT IN ('outbound','stage')) THEN
        RAISE EXCEPTION 'Expected outbound webhook evidence';
    END IF;
    SELECT id INTO contact_id FROM public.contacts WHERE page_id=p_page AND psid=p_psid;
    IF FOUND THEN
        PERFORM public.record_tokko_inquiry_events(p_page,contact_id,p_events,false);
    END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.record_webhook_echo_inquiries(uuid,text,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_webhook_echo_inquiries(uuid,text,jsonb) TO service_role;
INSERT INTO app_private.schema_migrations(version,description)
VALUES('20261206_001','Record contiguous Messenger echoes for one Page contact in a single request');
NOTIFY pgrst, 'reload schema';
COMMIT;
