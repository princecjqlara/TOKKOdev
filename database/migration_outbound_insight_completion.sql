-- A duplicate attribution row may acquire a contact after its initial send.
-- Skip only updates that leave every insight-relevant input unchanged.
BEGIN;
CREATE OR REPLACE FUNCTION app_private.tokko_capture_outbound_insight()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
 IF TG_OP='UPDATE' AND NEW.source_type IS NOT DISTINCT FROM OLD.source_type
  AND NEW.actor_user_id IS NOT DISTINCT FROM OLD.actor_user_id
  AND NEW.page_id IS NOT DISTINCT FROM OLD.page_id
  AND NEW.contact_id IS NOT DISTINCT FROM OLD.contact_id
  AND NEW.message_id IS NOT DISTINCT FROM OLD.message_id
  AND NEW.sent_at IS NOT DISTINCT FROM OLD.sent_at THEN RETURN NEW;END IF;
 IF NEW.source_type='campaign' AND NOT EXISTS(SELECT 1 FROM public.tokko_inquiry_events WHERE page_id=NEW.page_id AND contact_id=NEW.contact_id AND kind='inbound') THEN RETURN NEW;END IF;
 IF NEW.contact_id IS NOT NULL THEN
  PERFORM public.record_tokko_inquiry_events(NEW.page_id,NEW.contact_id,jsonb_build_array(jsonb_build_object(
   'message_id',NEW.message_id,'kind','outbound','source',NEW.source_type,'occurred_at',NEW.sent_at,'time_basis','accepted_send')),FALSE);
 END IF;RETURN NEW;
END;$$;
REVOKE ALL ON FUNCTION app_private.tokko_capture_outbound_insight() FROM PUBLIC,anon,authenticated;
INSERT INTO app_private.schema_migrations(version,description)
VALUES('20261204_004','Preserve inquiry attribution when a previously unlinked outbound message gains its contact')
ON CONFLICT(version) DO NOTHING;
COMMIT;
