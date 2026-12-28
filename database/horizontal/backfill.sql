-- Preparatory step on a restored maintenance clone. Keep the legacy
-- contact triggers detached and application writes quiesced throughout.
DO $$
BEGIN
    IF current_setting('tokko.horizontal_quiesced',true) IS DISTINCT FROM 'verified'
       OR NOT EXISTS(SELECT FROM tokko_operator.profile_control WHERE mode='off' AND NOT readers_verified)
       OR EXISTS(SELECT FROM cron.job WHERE active AND jobname IN
            ('tokko-contact-ownership','tokko-db2-directory','tokko-campaign-delivery','tokko-saved-data-workers'))
       OR EXISTS(SELECT FROM pg_trigger WHERE tgrelid='public.contacts'::regclass AND NOT tgisinternal AND tgenabled<>'D')
       OR EXISTS(SELECT FROM public.contacts WHERE profile_version IS NOT NULL OR profile_pending)
    THEN RAISE EXCEPTION 'Legacy profile path must be fully drained'; END IF;
END $$;
ALTER TABLE public.contacts ADD COLUMN horizontal_slot integer;

-- Invoke once per transaction with the previous returned UUID. Stop on NULL.
CREATE FUNCTION horizontal.backfill_slots(after_id uuid DEFAULT NULL) RETURNS uuid
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE cursor_id uuid;
BEGIN
    IF current_setting('tokko.horizontal_quiesced',true) IS DISTINCT FROM 'verified' THEN
        RAISE EXCEPTION 'Maintenance window required';
    END IF;
    WITH selected AS (
        SELECT id FROM public.contacts WHERE (after_id IS NULL OR id>after_id)
            AND horizontal_slot IS NULL ORDER BY id LIMIT 500 FOR UPDATE
    ), updated AS (
        UPDATE public.contacts c SET horizontal_slot=horizontal.bucket_for(c.page_id,c.psid)
        FROM selected s WHERE s.id=c.id RETURNING c.id
    ) SELECT id INTO cursor_id FROM updated ORDER BY id DESC LIMIT 1;
    RETURN cursor_id;
END $$;
REVOKE ALL ON FUNCTION horizontal.backfill_slots(uuid) FROM PUBLIC;
