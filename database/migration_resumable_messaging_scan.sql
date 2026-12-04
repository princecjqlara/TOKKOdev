-- Additive, service-only history checkpoints. Does not replace claims or schedules.
BEGIN;
CREATE TABLE app_private.messaging_scan_batches (
 page_id uuid PRIMARY KEY REFERENCES public.pages(id) ON DELETE CASCADE,
 scan_started_at timestamptz NOT NULL, since_at timestamptz NOT NULL,
 outer_cursor text, next_cursor text
);
CREATE TABLE app_private.messaging_scan_conversations (
 page_id uuid REFERENCES app_private.messaging_scan_batches ON DELETE CASCADE,
 conversation_id text NOT NULL, psid text, continuation text, done boolean NOT NULL DEFAULT false,
 revision integer NOT NULL DEFAULT 0, PRIMARY KEY(page_id,conversation_id)
);
CREATE TABLE app_private.messaging_scan_receipts (
 page_id uuid, conversation_id text, fingerprint text, deferred_outbound jsonb,
 PRIMARY KEY(page_id,conversation_id,fingerprint),
 FOREIGN KEY(page_id,conversation_id) REFERENCES app_private.messaging_scan_conversations ON DELETE CASCADE
);
REVOKE ALL ON app_private.messaging_scan_batches, app_private.messaging_scan_conversations,
 app_private.messaging_scan_receipts FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.messaging_scan_checkpoint(p_page uuid,p_owner uuid,p_action text,p_payload jsonb DEFAULT '{}')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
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
     -- can qualify a newer campaign echo that the inquiry collector initially skipped.
     UPDATE app_private.messaging_scan_receipts r SET deferred_outbound=e.item
      FROM jsonb_array_elements(fresh) e(item), public.tokko_insight_settings cfg
      WHERE r.page_id=p_page AND r.conversation_id=c.conversation_id AND cfg.page_id=p_page
       AND e.item->>'kind'='outbound' AND length(e.item->>'message_id') BETWEEN 1 AND 500
       AND (e.item->>'occurred_at')::timestamptz BETWEEN cfg.started_at AND clock_timestamp()
       AND r.fingerprint=encode(sha256(convert_to(e.item::text,'UTF8')),'hex')
       AND EXISTS(SELECT 1 FROM public.outbound_message_events a WHERE a.page_id=p_page AND a.contact_id=contact.id
        AND a.message_id=e.item->>'message_id' AND a.source_type='campaign')
       AND NOT EXISTS(SELECT 1 FROM public.tokko_inquiry_events i WHERE i.page_id=p_page AND i.event_key='message:'||(e.item->>'message_id'));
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
END; $$;
REVOKE ALL ON FUNCTION public.messaging_scan_checkpoint(uuid,uuid,text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.messaging_scan_checkpoint(uuid,uuid,text,jsonb) TO service_role;
INSERT INTO app_private.schema_migrations(version,description) VALUES('20261204_007','Atomic resumable Messenger history checkpoints and replay receipts');
NOTIFY pgrst,'reload schema';
COMMIT;
