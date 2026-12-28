-- The existing checkpoint wrapper calls finish_campaign_recipient_batch.
-- Count each token/contact pair at most once, even for a partial batch replay.
CREATE TABLE horizontal.accounted_receipts (
    receipt bytea PRIMARY KEY,payload_hash bytea NOT NULL,processed_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON horizontal.accounted_receipts FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION horizontal.route_recipients(p_campaign uuid,p_token uuid,p_rows jsonb,p_mode text)
RETURNS integer LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE target_page uuid; part record; n int; processed int:=0; routed int:=0;
BEGIN
    IF jsonb_typeof(p_rows) IS DISTINCT FROM 'array' OR jsonb_array_length(p_rows)>500
        OR p_mode IS NULL OR p_mode NOT IN ('enqueue','complete','recurring','loop')
        OR (p_mode='enqueue')<>(p_token IS NULL)
        OR (SELECT count(DISTINCT value->>'contact_id') FROM jsonb_array_elements(p_rows))<>jsonb_array_length(p_rows)
    THEN RAISE EXCEPTION 'Invalid recipient selection'; END IF;
    SELECT page_id INTO STRICT target_page FROM public.campaigns WHERE id=p_campaign FOR SHARE;
    FOR part IN
        WITH scoped AS MATERIALIZED (
            SELECT c.owner_node,c.bucket,c.epoch,c.id FROM horizontal.all_contacts c
            WHERE c.page_id=target_page AND c.id=ANY(ARRAY(SELECT (value->>'contact_id')::uuid FROM jsonb_array_elements(p_rows)))
        )
        SELECT o.node,jsonb_agg(x||jsonb_build_object('bucket',o.bucket,'epoch',o.epoch)) items
        FROM jsonb_array_elements(p_rows) x JOIN scoped c ON c.id=(x->>'contact_id')::uuid
        JOIN horizontal.owners o ON o.bucket=c.bucket AND o.epoch=c.epoch AND o.node=c.owner_node
        WHERE o.state='ready' GROUP BY o.node ORDER BY o.node
    LOOP
        IF part.node='primary' THEN
            INSERT INTO horizontal.recipient_batch(campaign,page_id,claim_token,operation,items)
                VALUES(p_campaign,target_page,p_token,p_mode,part.items) RETURNING affected INTO STRICT n;
        ELSIF part.node='db2' THEN
            INSERT INTO horizontal_peer.recipient_batch(campaign,page_id,claim_token,operation,items)
                VALUES(p_campaign,target_page,p_token,p_mode,part.items) RETURNING affected INTO STRICT n;
        ELSE RAISE EXCEPTION 'Invalid owner'; END IF;
        IF n IS NULL OR n<0 OR n>jsonb_array_length(part.items)
            OR (p_mode<>'enqueue' AND n<>jsonb_array_length(part.items))
        THEN RAISE EXCEPTION 'Incomplete recipient operation'; END IF;
        processed:=processed+n;
        routed:=routed+jsonb_array_length(part.items);
    END LOOP;
    IF routed<>jsonb_array_length(p_rows) THEN RAISE EXCEPTION 'Invalid audience or changed placement' USING ERRCODE='40001'; END IF;
    RETURN processed;
END $$;
REVOKE ALL ON FUNCTION horizontal.route_recipients(uuid,uuid,jsonb,text) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION public.finish_campaign_recipient_batch(p_campaign_id uuid,p_claim_token uuid,p_results jsonb)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE mode text; entry jsonb; outstanding jsonb:='[]'; key_hash bytea; content_hash bytea;
BEGIN
    IF p_claim_token IS NULL OR jsonb_typeof(p_results) IS DISTINCT FROM 'array' OR jsonb_array_length(p_results)>500
       OR EXISTS(SELECT FROM jsonb_array_elements(p_results) WHERE jsonb_typeof(value->'success') IS DISTINCT FROM 'boolean')
       OR (SELECT count(DISTINCT (value->>'contact_id')::uuid) FROM jsonb_array_elements(p_results))<>jsonb_array_length(p_results)
    THEN RAISE EXCEPTION 'Invalid delivery results'; END IF;
    SELECT CASE WHEN is_loop OR coalesce(recurrence,'none')<>'none' THEN 'recurring' ELSE 'complete' END
        INTO mode FROM public.campaigns WHERE id=p_campaign_id FOR UPDATE;
    IF NOT FOUND THEN RETURN 0; END IF;
    FOR entry IN SELECT value FROM jsonb_array_elements(p_results) LOOP
        key_hash:=sha256(uuid_send(p_campaign_id)||uuid_send(p_claim_token)||uuid_send((entry->>'contact_id')::uuid));
        content_hash:=sha256(convert_to(entry::text,'UTF8'));
        INSERT INTO horizontal.accounted_receipts VALUES(key_hash,content_hash,now()) ON CONFLICT DO NOTHING;
        IF FOUND THEN outstanding:=outstanding||jsonb_build_array(entry);
        ELSIF NOT EXISTS(SELECT FROM horizontal.accounted_receipts WHERE receipt=key_hash AND payload_hash=content_hash)
        THEN RAISE EXCEPTION 'Conflicting checkpoint'; END IF;
    END LOOP;
    IF jsonb_array_length(outstanding)>0 THEN
        PERFORM horizontal.route_recipients(p_campaign_id,p_claim_token,outstanding,mode);
        WITH outcomes AS (
            SELECT success,CASE WHEN diagnostic->>'kind' IN ('recipient_unavailable','conversation_unavailable',
                'messaging_policy','page_configuration','rate_limited','provider_failure','transport_failure',
                'backend_failure','unknown') THEN diagnostic->>'kind'
                ELSE app_private.classify_delivery_failure(error_message) END kind
            FROM jsonb_to_recordset(outstanding) r(success boolean,diagnostic jsonb,error_message text)
        )
        UPDATE public.campaigns c SET
            sent_count=sent_count+(SELECT count(*)::int FROM outcomes WHERE success),
            failed_count=failed_count+(SELECT count(*)::int FROM outcomes WHERE NOT success),
            failure_counts=coalesce((SELECT jsonb_object_agg(kind,n) FROM (
                SELECT kind,sum(n) AS n FROM (
                    SELECT key kind,value::bigint n FROM jsonb_each_text(c.failure_counts)
                    UNION ALL SELECT kind,count(*) FROM outcomes WHERE NOT success GROUP BY kind
                ) changes GROUP BY kind
            ) merged),'{}'::jsonb),updated_at=now()
        WHERE c.id=p_campaign_id;
    END IF;
    RETURN jsonb_array_length(p_results);
END $$;
CREATE OR REPLACE FUNCTION public.finish_campaign_recipient(p_campaign_id uuid,p_contact_id uuid,p_claim_token uuid,
    p_success boolean,p_error_message text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
    RETURN public.finish_campaign_recipient_batch(p_campaign_id,p_claim_token,jsonb_build_array(
        jsonb_build_object('contact_id',p_contact_id,'success',p_success,'error_message',p_error_message)))=1;
EXCEPTION WHEN serialization_failure THEN RETURN false;
END $$;
CREATE OR REPLACE FUNCTION public.finish_loop_campaign_recipient(p_campaign_id uuid,p_contact_id uuid,p_claim_token uuid,
    p_success boolean,p_next_scheduled_at timestamptz DEFAULT NULL,p_error_message text DEFAULT NULL,p_message_id text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
    RETURN horizontal.route_recipients(p_campaign_id,p_claim_token,jsonb_build_array(jsonb_build_object(
        'contact_id',p_contact_id,'success',p_success,'next_scheduled_at',p_next_scheduled_at,
        'error_message',p_error_message,'message_id',p_message_id)),'loop')=1;
EXCEPTION WHEN serialization_failure THEN RETURN false;
END $$;
-- The optional message ID covers both call shapes. An older overload with
-- overlapping defaults would make six-argument calls ambiguous. Fail on dependencies.
DROP FUNCTION IF EXISTS public.finish_loop_campaign_recipient(uuid,uuid,uuid,boolean,timestamptz,text) RESTRICT;
REVOKE ALL ON FUNCTION public.finish_campaign_recipient_batch(uuid,uuid,jsonb),
    public.finish_campaign_recipient(uuid,uuid,uuid,boolean,text),
    public.finish_loop_campaign_recipient(uuid,uuid,uuid,boolean,timestamptz,text,text)
    FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.finish_campaign_recipient_batch(uuid,uuid,jsonb),
    public.finish_campaign_recipient(uuid,uuid,uuid,boolean,text),
    public.finish_loop_campaign_recipient(uuid,uuid,uuid,boolean,timestamptz,text,text)
    TO service_role;
