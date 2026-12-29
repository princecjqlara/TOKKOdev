-- One indexable array per Page. Keep the online exclusion, owner checks,
-- message locks and receipts. Never advance a cursor on partial success.
DO $reads$
DECLARE ddl text; a int; b int;
BEGIN
    SELECT replace(pg_get_functiondef(oid),chr(13),'') INTO STRICT ddl FROM pg_proc
    WHERE oid='public.messaging_scan_checkpoint(uuid,uuid,text,jsonb)'::regprocedure
      AND md5(replace(prosrc,chr(13),''))='ed998a75503ffa9975bec4323c2f244a';
    a:=strpos(ddl,'  INSERT INTO app_private.messaging_scan_conversations(page_id');
    b:=strpos(ddl,' ELSIF p_action IN (''history'',''reset'')');
    IF a=0 OR b<=a THEN RAISE EXCEPTION 'Missing scan scope'; END IF;
    ddl:=left(ddl,a-1)||$start$
  WITH requested AS MATERIALIZED (
    SELECT value x FROM jsonb_array_elements(p_payload->'conversations')
  ), eligible AS MATERIALIZED (
    SELECT psid FROM public.contacts WHERE page_id=p_page
      AND psid=ANY(ARRAY(SELECT x->>'psid' FROM requested))
      AND last_inbound_at BETWEEN clock_timestamp()-interval '7 days' AND clock_timestamp()
  )
  INSERT INTO app_private.messaging_scan_conversations(page_id,conversation_id,psid,done)
  SELECT p_page,x->>'id',x->>'psid',coalesce((x->>'done')::boolean,false)
    OR NOT EXISTS(SELECT FROM eligible WHERE psid=x->>'psid') FROM requested;
$start$||substr(ddl,b);
    -- Recheck deferred echoes using the same bounded digest set as the collector.
    ddl:=replace(ddl,'UPDATE app_private.messaging_scan_receipts r SET deferred_outbound=e.item',
        $defer$WITH seen AS MATERIALIZED (
         SELECT message_digest FROM public.tokko_inquiry_events
         WHERE page_id=p_page AND message_digest=ANY(ARRAY(
            SELECT sha256(convert_to(value->>'message_id','UTF8')) FROM jsonb_array_elements(fresh)
            WHERE value->>'kind'='outbound'))
       )
       UPDATE app_private.messaging_scan_receipts r SET deferred_outbound=e.item$defer$);
    ddl:=replace(ddl,'FROM public.tokko_inquiry_events i WHERE i.page_id=p_page AND i.message_digest=',
        'FROM seen i WHERE i.message_digest=');
    IF strpos(ddl,'FROM seen i')=0 THEN RAISE EXCEPTION 'Missing deferred echo check'; END IF;
    EXECUTE ddl;
    SELECT replace(pg_get_functiondef(oid),chr(13),'') INTO STRICT ddl FROM pg_proc
    WHERE oid='app_private.tokko_collect_inquiry_events(uuid,uuid,jsonb,boolean)'::regprocedure
      AND md5(replace(prosrc,chr(13),''))='d4b0e6a779f4ef7a027adc696350bd3b';
    a:=strpos(ddl,'    SELECT coalesce(jsonb_object_agg(mid,e.contact_id)');
    b:=strpos(ddl,'    SELECT coalesce(jsonb_object_agg(mid,b.actor_user_id)');
    IF a=0 OR b<=a THEN RAISE EXCEPTION 'Missing inquiry scope'; END IF;
    ddl:=left(ddl,a-1)||$dedup$
    WITH keys AS MATERIALIZED (
        SELECT mid,sha256(convert_to(mid,'UTF8')) digest FROM unnest(mids) mid
    ), matches AS MATERIALIZED (
        SELECT message_digest,contact_id FROM public.tokko_inquiry_events
        WHERE page_id=p_page AND message_digest=ANY(ARRAY(SELECT digest FROM keys))
    )
    SELECT coalesce(jsonb_object_agg(k.mid,m.contact_id),'{}') INTO existing
    FROM keys k JOIN matches m ON m.message_digest=k.digest;
$dedup$||substr(ddl,b);
    EXECUTE ddl;
END $reads$;

-- Scope PostgREST deadlines to these RPCs only. Keep the global timeout.
ALTER FUNCTION public.messaging_scan_checkpoint(uuid,uuid,text,jsonb) SET statement_timeout='20s';
ALTER FUNCTION public.tokko_claim_messaging_scan(uuid,uuid) SET statement_timeout='12s';
ALTER FUNCTION public.record_tokko_inquiry_events(uuid,uuid,jsonb,boolean) SET statement_timeout='20s';
ALTER FUNCTION public.record_webhook_echo_inquiries(uuid,text,jsonb) SET statement_timeout='20s';
ALTER FUNCTION public.tokko_horizontal_enqueue_recipients(uuid,jsonb) SET statement_timeout='20s';
ALTER FUNCTION public.create_filtered_tracked_bulk_campaign(uuid,uuid,text,text,text,text,text,uuid[],uuid[],uuid[],date,date,text,integer,integer)
    SET statement_timeout='55s';
