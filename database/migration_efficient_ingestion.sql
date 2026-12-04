-- Backward compatible: retain every event, queue and counter.
BEGIN;
CREATE OR REPLACE FUNCTION public.finish_contact_import_slice(p_page_id UUID,p_owner UUID,p_contacts JSONB,
    p_next_cursor TEXT,p_next_folder TEXT)
RETURNS SETOF public.page_contact_imports LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE v_job page_contact_imports%ROWTYPE; v_count INTEGER;
BEGIN
    SELECT * INTO v_job FROM page_contact_imports WHERE page_id=p_page_id FOR UPDATE;
    IF NOT FOUND OR v_job.lease_owner IS DISTINCT FROM p_owner OR v_job.lease_until<=now() THEN
        RAISE EXCEPTION 'Import lease expired; retry the current checkpoint' USING ERRCODE='40001';
    END IF;
    IF p_contacts IS NULL OR jsonb_typeof(p_contacts)<>'array' OR jsonb_array_length(p_contacts)>500 THEN
        RAISE EXCEPTION 'Expected at most 500 contacts' USING ERRCODE='22023';
    END IF;
    IF p_next_folder IS NOT NULL AND p_next_folder NOT IN ('inbox','other','page_done','spam') THEN
        RAISE EXCEPTION 'Invalid Messenger folder' USING ERRCODE='22023';
    END IF;
    IF p_next_cursor IS NOT NULL AND (p_next_folder IS DISTINCT FROM v_job.folder OR p_next_cursor IS NOT DISTINCT FROM v_job.cursor) THEN
        RAISE EXCEPTION 'Invalid or repeated contact continuation' USING ERRCODE='22023';
    END IF;
    IF p_next_cursor IS NULL AND p_next_folder IS DISTINCT FROM (CASE v_job.folder
        WHEN 'inbox' THEN 'other' WHEN 'other' THEN 'page_done' WHEN 'page_done' THEN 'spam' ELSE NULL END) THEN
        RAISE EXCEPTION 'Messenger folders must be completed in order' USING ERRCODE='22023';
    END IF;
    INSERT INTO contacts AS existing(page_id,psid,name,last_interaction_at,last_inbound_at,
        best_contact_hour,best_contact_confidence,best_contact_hours,interaction_count,updated_at)
    SELECT p_page_id,r.psid,r.name,r.last_interaction_at,r.last_inbound_at,r.best_contact_hour,
        CASE WHEN r.best_contact_hour IS NULL THEN 'none' ELSE 'inferred' END,
        CASE WHEN r.best_contact_hour IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(jsonb_build_object('hour',r.best_contact_hour,'count',1)) END,
        CASE WHEN r.best_contact_hour IS NULL THEN 0 ELSE 1 END,now()
    FROM jsonb_to_recordset(p_contacts) AS r(psid TEXT,name TEXT,last_interaction_at TIMESTAMPTZ,last_inbound_at TIMESTAMPTZ,best_contact_hour INTEGER)
    ON CONFLICT(page_id,psid) DO UPDATE SET name=COALESCE(EXCLUDED.name,existing.name),
        last_interaction_at=GREATEST(existing.last_interaction_at,EXCLUDED.last_interaction_at),
        last_inbound_at=GREATEST(existing.last_inbound_at,EXCLUDED.last_inbound_at),updated_at=now()
    WHERE existing.name IS DISTINCT FROM COALESCE(EXCLUDED.name,existing.name)
       OR existing.last_interaction_at IS DISTINCT FROM GREATEST(existing.last_interaction_at,EXCLUDED.last_interaction_at)
       OR existing.last_inbound_at IS DISTINCT FROM GREATEST(existing.last_inbound_at,EXCLUDED.last_inbound_at);
    -- Progress measures contacts examined, including unchanged contacts.
    v_count:=jsonb_array_length(p_contacts);
    UPDATE page_contact_imports SET processed_count=processed_count+v_count,
        cursor=p_next_cursor,folder=COALESCE(p_next_folder,folder),
        status=CASE WHEN p_next_folder IS NULL THEN 'completed' ELSE 'queued' END,
        completed_at=CASE WHEN p_next_folder IS NULL THEN now() ELSE NULL END,
        retry_after=NULL,last_error=NULL,lease_owner=NULL,lease_until=NULL WHERE page_id=p_page_id;
    IF p_next_folder IS NULL THEN
        UPDATE pages SET last_synced_at=GREATEST(last_synced_at,v_job.started_at),updated_at=now() WHERE id=p_page_id;
    END IF;
    PERFORM release_page_sync_lease(p_page_id,p_owner::text);
    RETURN QUERY SELECT * FROM page_contact_imports WHERE page_id=p_page_id;
END $$;

CREATE OR REPLACE FUNCTION public.record_tokko_inquiry_events(p_page UUID,p_contact UUID,p_events JSONB,p_new_contact BOOLEAN DEFAULT FALSE)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE cfg public.tokko_insight_settings; item JSONB; at_time TIMESTAMPTZ; mid TEXT; event_kind TEXT;
 event_source TEXT; event_stage TEXT; actor UUID; basis TEXT; inserted INTEGER:=0; invalid INTEGER:=0; historical INTEGER:=0; changed INTEGER:=0; affected INTEGER; ack RECORD;
BEGIN
 IF jsonb_typeof(p_events) IS DISTINCT FROM 'array' OR jsonb_array_length(p_events)>100 THEN RAISE EXCEPTION 'Invalid event batch'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.contacts WHERE id=p_contact AND page_id=p_page) THEN RAISE EXCEPTION 'Contact is outside Page scope' USING ERRCODE='42501'; END IF;
 INSERT INTO public.tokko_insight_settings(page_id,started_at) SELECT p_page,started_at FROM app_private.tokko_insight_config ON CONFLICT DO NOTHING;
 SELECT * INTO cfg FROM public.tokko_insight_settings WHERE page_id=p_page;
 FOR item IN SELECT value FROM jsonb_array_elements(p_events) LOOP
  mid:=nullif(item->>'message_id',''); event_kind:=item->>'kind'; event_source:=coalesce(item->>'source','messenger');
  event_stage:=nullif(item->>'stage',''); basis:=coalesce(item->>'time_basis','provider'); actor:=NULL;
  IF mid IS NULL OR length(mid)>500 OR event_kind IS NULL OR event_kind NOT IN ('inbound','outbound','stage') OR event_source NOT IN ('messenger','manual','campaign','automation','welcome') OR basis NOT IN ('provider','accepted_send') THEN invalid:=invalid+1;CONTINUE;END IF;
  IF (event_kind='stage' AND (event_stage IS NULL OR event_stage NOT IN ('qualified','converted','unqualified','lost','order_created'))) OR (event_kind<>'stage' AND event_stage IS NOT NULL) THEN invalid:=invalid+1;CONTINUE;END IF;
  BEGIN at_time:=(item->>'occurred_at')::timestamptz; EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN at_time:=NULL;END;
  IF at_time IS NULL OR at_time>clock_timestamp() THEN invalid:=invalid+1;CONTINUE;END IF;
  IF at_time<cfg.started_at THEN historical:=historical+1;CONTINUE;END IF;
  IF event_kind='outbound' THEN
   SELECT source_type,actor_user_id INTO ack FROM public.outbound_message_events WHERE page_id=p_page AND contact_id=p_contact AND message_id=mid;
   IF FOUND THEN event_source:=ack.source_type;actor:=ack.actor_user_id;END IF;
   -- A bulk send alone never creates a tracked inquiry or fills the event store
   -- for the historical audience. Its later echo remains correctly attributed.
   IF event_source='campaign' AND NOT EXISTS(SELECT 1 FROM public.tokko_inquiry_events WHERE page_id=p_page AND contact_id=p_contact AND kind='inbound') THEN CONTINUE;END IF;
  END IF;
  INSERT INTO public.tokko_inquiry_events AS saved(page_id,contact_id,event_key,message_id,kind,source,stage,occurred_at,time_basis,actor_user_id,new_contact,returning_after_days)
  VALUES(p_page,p_contact,'message:'||mid,mid,event_kind,event_source,event_stage,at_time,basis,actor,event_kind='inbound' AND (coalesce(p_new_contact,FALSE) OR
   (coalesce(item->>'collector'='saved_history',FALSE) AND EXISTS(SELECT 1 FROM public.contacts WHERE id=p_contact AND created_at>=cfg.started_at))),cfg.returning_after_days)
  ON CONFLICT(page_id,event_key) DO UPDATE SET
   source=CASE WHEN saved.source='messenger' THEN EXCLUDED.source ELSE saved.source END,
   actor_user_id=coalesce(saved.actor_user_id,EXCLUDED.actor_user_id),
   occurred_at=CASE WHEN saved.time_basis='accepted_send' AND EXCLUDED.time_basis='provider' THEN EXCLUDED.occurred_at ELSE saved.occurred_at END,
   time_basis=CASE WHEN EXCLUDED.time_basis='provider' THEN 'provider' ELSE saved.time_basis END,
   new_contact=saved.new_contact OR EXCLUDED.new_contact
  WHERE saved.contact_id=EXCLUDED.contact_id AND saved.kind=EXCLUDED.kind
   AND ROW(saved.source,saved.actor_user_id,saved.occurred_at,saved.time_basis,saved.new_contact)
    IS DISTINCT FROM ROW(
     CASE WHEN saved.source='messenger' THEN EXCLUDED.source ELSE saved.source END,
     coalesce(saved.actor_user_id,EXCLUDED.actor_user_id),
     CASE WHEN saved.time_basis='accepted_send' AND EXCLUDED.time_basis='provider' THEN EXCLUDED.occurred_at ELSE saved.occurred_at END,
     CASE WHEN EXCLUDED.time_basis='provider' THEN 'provider' ELSE saved.time_basis END,
     saved.new_contact OR EXCLUDED.new_contact);
  GET DIAGNOSTICS affected=ROW_COUNT;
  changed:=changed+affected;
  inserted:=inserted+1;
 END LOOP;
 -- Duplicate events retain accepted-count semantics without rewriting rows.
 IF inserted+invalid+historical>0 AND (changed+invalid+historical>0
  OR cfg.last_received_at IS NULL OR cfg.last_received_at<clock_timestamp()-INTERVAL '1 minute') THEN
 UPDATE public.tokko_insight_settings SET last_received_at=clock_timestamp(),
  last_event_at=CASE WHEN changed>0 THEN
   (SELECT occurred_at FROM public.tokko_inquiry_events WHERE page_id=p_page ORDER BY occurred_at DESC LIMIT 1)
   ELSE last_event_at END,
  invalid_events=invalid_events+invalid,historical_events_ignored=historical_events_ignored+historical WHERE page_id=p_page;
 END IF;
 RETURN jsonb_build_object('accepted',inserted,'invalid',invalid,'historical_ignored',historical);
END;$$;

CREATE OR REPLACE FUNCTION app_private.tokko_capture_outbound_insight()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
 IF TG_OP='UPDATE' AND NEW.source_type IS NOT DISTINCT FROM OLD.source_type
  AND NEW.actor_user_id IS NOT DISTINCT FROM OLD.actor_user_id THEN RETURN NEW;END IF;
 IF NEW.source_type='campaign' AND NOT EXISTS(SELECT 1 FROM public.tokko_inquiry_events WHERE page_id=NEW.page_id AND contact_id=NEW.contact_id AND kind='inbound') THEN RETURN NEW;END IF;
 IF NEW.contact_id IS NOT NULL THEN
  PERFORM public.record_tokko_inquiry_events(NEW.page_id,NEW.contact_id,jsonb_build_array(jsonb_build_object(
   'message_id',NEW.message_id,'kind','outbound','source',NEW.source_type,'occurred_at',NEW.sent_at,'time_basis','accepted_send')),FALSE);
 END IF;RETURN NEW;
END;$$;
DROP TRIGGER IF EXISTS tokko_capture_outbound_insight ON public.outbound_message_events;
CREATE TRIGGER tokko_capture_outbound_insight AFTER INSERT OR UPDATE OF source_type,actor_user_id ON public.outbound_message_events
FOR EACH ROW EXECUTE FUNCTION app_private.tokko_capture_outbound_insight();
REVOKE ALL ON FUNCTION public.finish_contact_import_slice(UUID,UUID,JSONB,TEXT,TEXT),
 public.record_tokko_inquiry_events(UUID,UUID,JSONB,BOOLEAN),app_private.tokko_capture_outbound_insight()
 FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.finish_contact_import_slice(UUID,UUID,JSONB,TEXT,TEXT),
 public.record_tokko_inquiry_events(UUID,UUID,JSONB,BOOLEAN) TO service_role,postgres;
INSERT INTO app_private.schema_migrations(version,description)
VALUES('20261204_001','Avoid unchanged contact and inquiry rewrites while preserving import progress and attribution')
ON CONFLICT(version) DO NOTHING;
NOTIFY pgrst,'reload schema';
COMMIT;
