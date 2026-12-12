BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='10s';
DO $guard$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM app_private.schema_migrations WHERE version='20261213_001')
    OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid='public.record_tokko_inquiry_events(uuid,uuid,jsonb,boolean)'::regprocedure) IS DISTINCT FROM '020a66d5948ca79743190f7533f2fda3'
    OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid='public.messaging_scan_checkpoint(uuid,uuid,text,jsonb)'::regprocedure) IS DISTINCT FROM '726fdcb6a5803e3bc8261635674fb511' THEN
  RAISE EXCEPTION 'Unexpected inquiry ingestion baseline';
 END IF;
END;
$guard$;

CREATE OR REPLACE FUNCTION public.record_tokko_inquiry_events(p_page uuid, p_contact uuid, p_events jsonb, p_new_contact boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE contact_created_at TIMESTAMPTZ; cfg public.tokko_insight_settings; item JSONB; at_time TIMESTAMPTZ; mid TEXT; event_kind TEXT;
 event_source TEXT; event_stage TEXT; actor UUID; basis TEXT; inserted INTEGER:=0; invalid INTEGER:=0; historical INTEGER:=0; changed INTEGER:=0; affected INTEGER; ack RECORD;
 batch jsonb := p_events;
 deferred_echoes jsonb := '[]';
BEGIN
 IF jsonb_typeof(p_events) IS DISTINCT FROM 'array' OR jsonb_array_length(p_events)>100 THEN RAISE EXCEPTION 'Invalid event batch'; END IF;
 SELECT created_at INTO contact_created_at FROM public.contacts WHERE id=p_contact AND page_id=p_page;
 IF NOT FOUND THEN RAISE EXCEPTION 'Contact is outside Page scope' USING ERRCODE='42501'; END IF;
 SELECT * INTO cfg FROM public.tokko_insight_settings WHERE page_id=p_page;
 IF NOT FOUND THEN
  INSERT INTO public.tokko_insight_settings(page_id,started_at) SELECT p_page,started_at FROM app_private.tokko_insight_config ON CONFLICT DO NOTHING;
  SELECT * INTO cfg FROM public.tokko_insight_settings WHERE page_id=p_page;
 END IF;
 LOOP
 FOR item IN SELECT value FROM jsonb_array_elements(batch) LOOP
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
   -- Historical imports can discover an outbound message weeks after it was sent.
   -- Apply the orphan sweeper's seven-day rule after resolving tracked attribution.
   IF event_source='messenger' AND item->>'collector'='saved_history'
      AND at_time < now() - interval '7 days'
      AND NOT EXISTS (SELECT 1 FROM public.tokko_inquiry_events i
          WHERE i.page_id=p_page AND i.contact_id=p_contact AND i.kind='inbound' AND i.occurred_at<=at_time)
      AND NOT EXISTS (SELECT 1 FROM public.tokko_inquiry_events i
          WHERE i.page_id=p_page AND i.message_id=mid) THEN
    IF batch @> '[{"kind":"inbound"}]'::jsonb THEN
     deferred_echoes := deferred_echoes || jsonb_build_array(item);
    END IF;
    CONTINUE;
   END IF;
   IF event_source='campaign' AND NOT EXISTS(SELECT 1 FROM public.tokko_inquiry_events WHERE page_id=p_page AND contact_id=p_contact AND kind='inbound') THEN CONTINUE;END IF;
  END IF;
  INSERT INTO public.tokko_inquiry_events AS saved(page_id,contact_id,message_id,kind,source,stage,occurred_at,time_basis,actor_user_id,new_contact,returning_after_days)
  VALUES(p_page,p_contact,mid,event_kind,event_source,event_stage,at_time,basis,actor,event_kind='inbound' AND (coalesce(p_new_contact,FALSE) OR
   (coalesce(item->>'collector'='saved_history',FALSE) AND coalesce(contact_created_at>=cfg.started_at,FALSE))),cfg.returning_after_days)
  ON CONFLICT(page_id,message_id) DO UPDATE SET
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
 -- A valid inbound later in the same payload may qualify an earlier echo.
 -- This second batch contains only outbound events and cannot defer again.
 EXIT WHEN deferred_echoes='[]'::jsonb;
 batch := deferred_echoes;
 deferred_echoes := '[]';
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
END;$function$;

CREATE OR REPLACE FUNCTION public.messaging_scan_checkpoint(p_page uuid, p_owner uuid, p_action text, p_payload jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE p public.pages; b app_private.messaging_scan_batches; c app_private.messaging_scan_conversations;
 contact public.contacts; item jsonb; fresh jsonb := '[]'; inserted integer; tag_count integer := 0;
BEGIN
 SELECT * INTO p FROM public.pages WHERE id=p_page FOR UPDATE;
 IF NOT FOUND OR p.messaging_auto_tag_owner IS DISTINCT FROM p_owner OR p_owner IS NULL
  OR p.messaging_auto_tag_lease_until IS NULL OR p.messaging_auto_tag_lease_until<=clock_timestamp()
  OR NOT p.messaging_auto_tag_enabled THEN RAISE EXCEPTION 'Stale messaging scan lease' USING ERRCODE='55000'; END IF;
 SELECT * INTO b FROM app_private.messaging_scan_batches WHERE page_id=p_page;
 -- An old application may have advanced the outer scan during rollback.
 IF FOUND AND (b.outer_cursor IS DISTINCT FROM p.messaging_auto_tag_cursor
  OR b.scan_started_at IS DISTINCT FROM p.messaging_auto_tag_scan_started_at) THEN
  DELETE FROM app_private.messaging_scan_batches WHERE page_id=p_page;
  b := NULL;
 END IF;
 IF p_action='start' AND b.page_id IS NULL THEN
  IF jsonb_typeof(p_payload->'conversations') IS DISTINCT FROM 'array'
   OR jsonb_array_length(p_payload->'conversations')>10 THEN RAISE EXCEPTION 'Invalid scan batch'; END IF;
  INSERT INTO app_private.messaging_scan_batches VALUES(p_page,p.messaging_auto_tag_scan_started_at,
   (p_payload->>'since')::timestamptz,p.messaging_auto_tag_cursor,p_payload->>'next_cursor') RETURNING * INTO b;
  INSERT INTO app_private.messaging_scan_conversations(page_id,conversation_id,psid,done)
   SELECT p_page,x->>'id',x->>'psid',coalesce((x->>'done')::boolean,false) OR NOT EXISTS (
    SELECT 1 FROM public.contacts eligible WHERE eligible.page_id=p_page AND eligible.psid=x->>'psid'
     AND eligible.last_inbound_at BETWEEN clock_timestamp()-interval '7 days' AND clock_timestamp())
   FROM jsonb_array_elements(p_payload->'conversations') x;
 ELSIF p_action IN ('history','reset') THEN
  SELECT * INTO c FROM app_private.messaging_scan_conversations
   WHERE page_id=p_page AND conversation_id=p_payload->>'conversation_id' FOR UPDATE;
  IF NOT FOUND OR c.done OR c.revision<>(p_payload->>'revision')::integer THEN
   RAISE EXCEPTION 'Stale conversation checkpoint' USING ERRCODE='55000'; END IF;
  IF p_action='history' THEN
   IF jsonb_typeof(p_payload->'events') IS DISTINCT FROM 'array'
    OR jsonb_array_length(p_payload->'events')>100 THEN RAISE EXCEPTION 'Invalid history slice'; END IF;
   SELECT * INTO contact FROM public.contacts WHERE page_id=p_page AND psid=c.psid;
   IF FOUND THEN
    FOR item IN SELECT value FROM jsonb_array_elements(p_payload->'events') LOOP
     INSERT INTO app_private.messaging_scan_receipts(page_id,conversation_id,fingerprint) VALUES(p_page,c.conversation_id,encode(sha256(convert_to(item::text,'UTF8')),'hex')) ON CONFLICT DO NOTHING;
     GET DIAGNOSTICS inserted=ROW_COUNT;
     IF inserted=1 THEN fresh := fresh || jsonb_build_array(item); END IF;
    END LOOP;
    IF jsonb_array_length(fresh)>0 THEN
     PERFORM public.record_tokko_inquiry_events(p_page,contact.id,fresh,false);
     -- Graph pages arrive newest first. An older inbound discovered on the next page
     -- can qualify a newer deferred echo that the inquiry collector initially skipped.
     UPDATE app_private.messaging_scan_receipts r SET deferred_outbound=e.item
      FROM jsonb_array_elements(fresh) e(item), public.tokko_insight_settings cfg
      WHERE r.page_id=p_page AND r.conversation_id=c.conversation_id AND cfg.page_id=p_page
       AND e.item->>'kind'='outbound' AND length(e.item->>'message_id') BETWEEN 1 AND 500
       AND (e.item->>'occurred_at')::timestamptz BETWEEN cfg.started_at AND clock_timestamp()
       AND r.fingerprint=encode(sha256(convert_to(e.item::text,'UTF8')),'hex')
       AND ((e.item->>'collector'='saved_history' AND coalesce(e.item->>'source','messenger')='messenger'
             AND (e.item->>'occurred_at')::timestamptz < now()-interval '7 days')
            OR EXISTS(SELECT 1 FROM public.outbound_message_events a WHERE a.page_id=p_page AND a.contact_id=contact.id
                AND a.message_id=e.item->>'message_id' AND a.source_type='campaign'))
       AND NOT EXISTS(SELECT 1 FROM public.tokko_inquiry_events i WHERE i.page_id=p_page AND i.message_id=(e.item->>'message_id'));
     FOR item IN SELECT r.deferred_outbound FROM app_private.messaging_scan_receipts r
      WHERE r.page_id=p_page AND r.conversation_id=c.conversation_id AND r.deferred_outbound IS NOT NULL
       AND EXISTS(SELECT 1 FROM public.tokko_inquiry_events i WHERE i.page_id=p_page AND i.contact_id=contact.id
        AND i.kind='inbound' AND i.occurred_at<=(r.deferred_outbound->>'occurred_at')::timestamptz) LOOP
      PERFORM public.record_tokko_inquiry_events(p_page,contact.id,jsonb_build_array(item),false);
      UPDATE app_private.messaging_scan_receipts SET deferred_outbound=NULL WHERE page_id=p_page AND conversation_id=c.conversation_id
       AND fingerprint=encode(sha256(convert_to(item::text,'UTF8')),'hex');
     END LOOP;
    END IF;
    IF contact.last_inbound_at BETWEEN clock_timestamp()-interval '7 days' AND clock_timestamp() THEN
     INSERT INTO public.contact_tags(contact_id,tag_id)
      SELECT DISTINCT contact.id,t.id FROM jsonb_array_elements(p_payload->'events') e
      JOIN public.tags t ON t.owner_type='page' AND t.owner_id=p_page AND t.is_default
       AND t.name=CASE e->>'stage' WHEN 'qualified' THEN 'Qualified' WHEN 'converted' THEN 'Converted'
        WHEN 'order_created' THEN 'Converted' WHEN 'unqualified' THEN 'Not Qualified' WHEN 'lost' THEN 'Lost' END
      WHERE e->>'kind'='stage' ON CONFLICT(contact_id,tag_id) DO NOTHING;
     GET DIAGNOSTICS tag_count=ROW_COUNT;
    END IF;
   END IF;
  END IF;
  UPDATE app_private.messaging_scan_conversations SET continuation=CASE WHEN p_action='reset' THEN NULL ELSE p_payload->>'continuation' END,
   done=CASE WHEN p_action='reset' THEN false ELSE coalesce((p_payload->>'done')::boolean,false) END,
   revision=revision+1 WHERE page_id=p_page AND conversation_id=c.conversation_id;
 ELSIF p_action='finish' THEN
  IF b.page_id IS NULL OR EXISTS(SELECT 1 FROM app_private.messaging_scan_conversations WHERE page_id=p_page AND NOT done)
   THEN RAISE EXCEPTION 'Incomplete scan batch'; END IF;
  UPDATE public.pages SET messaging_auto_tag_checked_at=CASE WHEN b.next_cursor IS NULL THEN b.scan_started_at ELSE messaging_auto_tag_checked_at END,
   messaging_auto_tag_cursor=b.next_cursor,
   messaging_auto_tag_scan_started_at=CASE WHEN b.next_cursor IS NULL THEN NULL ELSE b.scan_started_at END,
   messaging_auto_tag_owner=NULL,messaging_auto_tag_lease_until=NULL,messaging_auto_tag_last_error=NULL,
   messaging_auto_tag_attempted_at=clock_timestamp() WHERE id=p_page;
  DELETE FROM app_private.messaging_scan_batches WHERE page_id=p_page;
  RETURN jsonb_build_object('more',b.next_cursor IS NOT NULL);
 ELSIF p_action='yield' THEN
  UPDATE public.pages SET messaging_auto_tag_owner=NULL,messaging_auto_tag_lease_until=NULL,
   messaging_auto_tag_last_error=NULL,messaging_auto_tag_attempted_at=clock_timestamp() WHERE id=p_page;
 ELSIF p_action NOT IN ('load','start') THEN RAISE EXCEPTION 'Unknown scan action';
 END IF;
 RETURN jsonb_build_object('batch',CASE WHEN b.page_id IS NULL THEN NULL ELSE to_jsonb(b) END,'tagged',tag_count,'conversations',coalesce((
  SELECT jsonb_agg(to_jsonb(s) ORDER BY conversation_id) FROM app_private.messaging_scan_conversations s WHERE page_id=p_page),'[]'));
END; $function$;

INSERT INTO app_private.schema_migrations(version,description) VALUES ('20261213_002','Avoid importing historical Messenger echoes already eligible for orphan cleanup');
COMMIT;
