-- The existing queue functions retain all claim, lease and completion rules.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';
DO $guard$
BEGIN
    IF (SELECT max(version) FROM app_private.schema_migrations) IS DISTINCT FROM '20261214_009'
        OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid =
            'public.claim_campaign_recipients(uuid,integer,timestamptz,boolean,interval)'::regprocedure)
            IS DISTINCT FROM '0b7112c15f8fd31157036d5ba4a96801'
        OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid =
            'public.finish_campaign_recipient_batch(uuid,uuid,jsonb)'::regprocedure)
            IS DISTINCT FROM '1c0d30ca753fc78dc37df7c048994ee4' THEN
        RAISE EXCEPTION 'Unexpected queue revision';
    END IF;
END;
$guard$;

CREATE FUNCTION public.tokko_claim_campaign_slice(p_campaign_id uuid, p_batch_size integer,
    p_due_at timestamptz, p_include_unscheduled boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $body$
DECLARE
    current_status text;
    batch jsonb := '[]'::jsonb;
BEGIN
    SELECT status INTO STRICT current_status FROM public.campaigns
        WHERE id=p_campaign_id FOR SHARE;
    IF current_status='sending' THEN
        SELECT coalesce(jsonb_agg(r),'[]'::jsonb) INTO batch
        FROM public.claim_campaign_recipients(p_campaign_id,p_batch_size,p_due_at,p_include_unscheduled) r;
    END IF;
    RETURN jsonb_build_object('status',current_status,'batch',batch);
END;
$body$;
REVOKE ALL ON FUNCTION public.tokko_claim_campaign_slice(uuid,integer,timestamptz,boolean)
    FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_claim_campaign_slice(uuid,integer,timestamptz,boolean) TO service_role;

CREATE FUNCTION public.tokko_save_campaign_checkpoint(p_campaign_id uuid,p_claim_token uuid,p_results jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $body$
DECLARE
    completed integer;
    current_status text;
BEGIN
    -- A Stop must never discard receipts for requests already accepted.
    completed := public.finish_campaign_recipient_batch(p_campaign_id,p_claim_token,p_results);
    SELECT status INTO STRICT current_status FROM public.campaigns WHERE id=p_campaign_id;
    RETURN jsonb_build_object('completed',completed,'status',current_status);
END;
$body$;
REVOKE ALL ON FUNCTION public.tokko_save_campaign_checkpoint(uuid,uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_save_campaign_checkpoint(uuid,uuid,jsonb) TO service_role;

-- Serialize simultaneous first starts for one Page. Scheduled, recurring,
-- AI, already started and manually stopped campaigns keep their current rules.
CREATE FUNCTION app_private.prevent_duplicate_bulk_start() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $body$
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('tokko_bulk_start:' || NEW.page_id::text,0));
    IF EXISTS (
        SELECT FROM public.campaigns active
        WHERE active.page_id=NEW.page_id AND active.id<>NEW.id
          AND active.status='sending' AND active.background_delivery_enabled
          AND NOT active.is_loop AND active.scheduled_at IS NULL
          AND active.message_text IS NOT DISTINCT FROM NEW.message_text
          AND active.template_name IS NOT DISTINCT FROM NEW.template_name
          AND active.template_language IS NOT DISTINCT FROM NEW.template_language
          AND active.template_media_header IS NOT DISTINCT FROM NEW.template_media_header
          AND active.template_media_headers IS NOT DISTINCT FROM NEW.template_media_headers
          AND EXISTS (
              SELECT FROM public.campaign_recipients old_queue
              JOIN public.campaign_recipients new_queue ON new_queue.campaign_id=NEW.id
                 AND new_queue.contact_id=old_queue.contact_id
              WHERE old_queue.campaign_id=active.id AND old_queue.status IN ('pending','processing')
                 AND new_queue.status IN ('pending','processing')
          )
    ) THEN
        RAISE EXCEPTION 'An active campaign already queues the same message for overlapping contacts.'
            USING ERRCODE='TK409';
    END IF;
    RETURN NEW;
END;
$body$;
REVOKE ALL ON FUNCTION app_private.prevent_duplicate_bulk_start() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER tokko_prevent_duplicate_bulk_start BEFORE UPDATE OF status ON public.campaigns
FOR EACH ROW WHEN (OLD.status='draft' AND NEW.status='sending' AND OLD.started_at IS NULL
    AND OLD.last_error IS NULL AND NEW.background_delivery_enabled AND NOT NEW.is_loop
    AND NEW.scheduled_at IS NULL AND NOT coalesce(NEW.use_ai_message,false)
    AND NOT coalesce(NEW.use_best_time,false) AND coalesce(NEW.recurrence,'none')='none'
    AND (NEW.message_text IS NOT NULL OR NEW.template_name IS NOT NULL))
EXECUTE FUNCTION app_private.prevent_duplicate_bulk_start();

INSERT INTO app_private.schema_migrations(version,description)
VALUES ('20261214_010','Bundle bulk delivery status checks with queue calls and prevent duplicate immediate starts');
NOTIFY pgrst, 'reload schema';
COMMIT;
