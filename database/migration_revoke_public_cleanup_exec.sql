-- Restore account readiness after cleanup functions were left executable by
-- end-user roles. These bounded maintenance functions remain available to the
-- database owner and server role only.
REVOKE ALL ON FUNCTION public.cleanup_outbound_message_events(INTERVAL, INTEGER)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_outbound_message_events(INTERVAL, INTEGER)
    TO postgres, service_role;

REVOKE ALL ON FUNCTION public.cleanup_tokko_inquiry_events(INTERVAL, INTEGER)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_tokko_inquiry_events(INTERVAL, INTEGER)
    TO postgres, service_role;

DO $$
BEGIN
    IF NOT public.tokko_accounts_ready() THEN
        RAISE EXCEPTION 'Account readiness checks still fail after cleanup function permissions were repaired';
    END IF;
END;
$$;

INSERT INTO app_private.schema_migrations (version, description)
VALUES ('20261208_001', 'Revoke public access to cleanup functions blocking account readiness')
ON CONFLICT (version) DO NOTHING;

NOTIFY pgrst, 'reload schema';
