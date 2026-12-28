-- Coordinator only. Install after the routed writers and public contact views.
-- Keep the Page lease and checkpoint in the transaction that routes the writes.
CREATE OR REPLACE FUNCTION public.finish_contact_import_slice(p_page_id uuid, p_owner uuid, p_contacts jsonb, p_next_cursor text, p_next_folder text)
 RETURNS SETOF public.page_contact_imports
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE v_job public.page_contact_imports%ROWTYPE; v_count INTEGER; v_rows jsonb;
BEGIN
    SELECT * INTO v_job FROM public.page_contact_imports WHERE page_id=p_page_id FOR UPDATE;
    IF NOT FOUND OR p_owner IS NULL OR v_job.lease_until IS NULL
        OR v_job.lease_owner IS DISTINCT FROM p_owner OR v_job.lease_until<=now() THEN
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
    -- Rebuild a Page-scoped payload. The caller cannot choose a store, bucket or contact ID.
    SELECT coalesce(jsonb_agg(jsonb_build_object(
        'page_id',p_page_id,'psid',r.psid,'name',r.name,'last_interaction_at',r.last_interaction_at,
        'last_inbound_at',r.last_inbound_at,'best_contact_hour',r.best_contact_hour,
        'best_contact_confidence',CASE WHEN r.best_contact_hour IS NULL THEN 'none' ELSE 'inferred' END,
        'best_contact_hours',CASE WHEN r.best_contact_hour IS NULL THEN '[]'::jsonb
            ELSE jsonb_build_array(jsonb_build_object('hour',r.best_contact_hour,'count',1)) END,
        'interaction_count',CASE WHEN r.best_contact_hour IS NULL THEN 0 ELSE 1 END
    )), '[]'::jsonb) INTO v_rows
    FROM jsonb_to_recordset(p_contacts) AS r(psid text,name text,last_interaction_at timestamptz,
        last_inbound_at timestamptz,best_contact_hour integer);
    IF jsonb_array_length(v_rows)>0 THEN
        PERFORM horizontal.route_contacts(p_page_id,v_rows,'import');
    END IF;
    -- Progress measures contacts examined, including unchanged contacts.
    v_count:=jsonb_array_length(p_contacts);
    UPDATE public.page_contact_imports SET processed_count=processed_count+v_count,
        cursor=p_next_cursor,folder=COALESCE(p_next_folder,folder),
        status=CASE WHEN p_next_folder IS NULL THEN 'completed' ELSE 'queued' END,
        completed_at=CASE WHEN p_next_folder IS NULL THEN now() ELSE NULL END,
        retry_after=NULL,last_error=NULL,lease_owner=NULL,lease_until=NULL WHERE page_id=p_page_id;
    IF p_next_folder IS NULL THEN
        UPDATE public.pages SET last_synced_at=GREATEST(last_synced_at,v_job.started_at),updated_at=now() WHERE id=p_page_id;
    END IF;
    PERFORM public.release_page_sync_lease(p_page_id,p_owner::text);
    RETURN QUERY SELECT * FROM public.page_contact_imports WHERE page_id=p_page_id;
END $function$;

CREATE OR REPLACE FUNCTION public.messaging_scan_checkpoint(p_page uuid, p_owner uuid, p_action text, p_payload jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE p public.pages; b app_private.messaging_scan_batches; c app_private.messaging_scan_conversations;
 contact public.contacts; item jsonb; fresh jsonb := '[]'; inserted integer; tag_count integer := 0; tag_rows jsonb;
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
  IF NOT FOUND OR c.done OR c.revision IS DISTINCT FROM (p_payload->>'revision')::integer THEN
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
                AND a.message_id=e.item->>'message_id' AND a.source_type='campaign')
            OR EXISTS(SELECT FROM app_private.campaign_message(p_page,e.item->>'message_id',contact.id)))
       AND NOT EXISTS(SELECT 1 FROM public.tokko_inquiry_events i WHERE i.page_id=p_page AND i.message_digest=sha256(convert_to(e.item->>'message_id','UTF8')));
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
     SELECT jsonb_agg(jsonb_build_object('page_id',p_page,'contact_id',contact.id,'tag_id',eligible.id))
     INTO tag_rows FROM (
      SELECT DISTINCT t.id FROM jsonb_array_elements(p_payload->'events') e
      JOIN public.tags t ON t.owner_type='page' AND t.owner_id=p_page AND t.is_default
       AND t.name=CASE e->>'stage' WHEN 'qualified' THEN 'Qualified' WHEN 'converted' THEN 'Converted'
        WHEN 'order_created' THEN 'Converted' WHEN 'unqualified' THEN 'Not Qualified' WHEN 'lost' THEN 'Lost' END
      WHERE e->>'kind'='stage'
     ) eligible;
     IF tag_rows IS NOT NULL THEN
      -- Ignore existing links and count only links the owner actually inserted.
      tag_count:=jsonb_array_length(public.tokko_horizontal_upsert_children('contact_tags',tag_rows,true));
     END IF;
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

REVOKE ALL ON FUNCTION public.finish_contact_import_slice(uuid,uuid,jsonb,text,text),
    public.messaging_scan_checkpoint(uuid,uuid,text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.finish_contact_import_slice(uuid,uuid,jsonb,text,text),
    public.messaging_scan_checkpoint(uuid,uuid,text,jsonb) TO service_role;
