-- All routing information is computed server-side. The caller can supply
-- neither a store identifier nor a foreign hostname.
CREATE FUNCTION horizontal.route_contacts(p_page uuid,p_rows jsonb,p_mode text)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE part record; saved jsonb; result jsonb:='[]'; total int:=0;
BEGIN
    IF p_page IS NULL OR jsonb_typeof(p_rows) IS DISTINCT FROM 'array'
       OR jsonb_array_length(p_rows)>500 OR p_mode IS NULL OR p_mode NOT IN ('import','merge','ignore')
       OR (SELECT count(DISTINCT value->>'psid') FROM jsonb_array_elements(p_rows))<>jsonb_array_length(p_rows)
       OR EXISTS(SELECT FROM jsonb_array_elements(p_rows) WHERE (value->>'page_id')::uuid IS DISTINCT FROM p_page
           OR value ?| ARRAY['node','bucket','epoch','profile_version','profile_pending','id','created_at'])
    THEN RAISE EXCEPTION 'Invalid contact input'; END IF;
    PERFORM 1 FROM horizontal.owners WHERE bucket IN (
        SELECT horizontal.bucket_for(p_page,value->>'psid') FROM jsonb_array_elements(p_rows)
    ) ORDER BY bucket FOR SHARE;
    FOR part IN SELECT o.node,jsonb_agg(x||jsonb_build_object('bucket',o.bucket,'epoch',o.epoch)) items
        FROM jsonb_array_elements(p_rows) x JOIN horizontal.owners o
            ON o.bucket=horizontal.bucket_for(p_page,x->>'psid')
        WHERE o.state='ready' GROUP BY o.node ORDER BY o.node
    LOOP
        IF part.node='primary' THEN
            saved:=horizontal.apply_contact_batch(p_page,part.items,p_mode);
        ELSIF part.node='db2' THEN
            INSERT INTO horizontal_peer.write_batch(relation_name,page_id,items,operation)
                VALUES('contacts',p_page,part.items,p_mode) RETURNING write_batch.result INTO STRICT saved;
        ELSE RAISE EXCEPTION 'Unknown contact owner'; END IF;
        IF jsonb_typeof(saved) IS DISTINCT FROM 'array'
            OR (p_mode='merge' AND jsonb_array_length(saved)<>jsonb_array_length(part.items))
            OR EXISTS(SELECT FROM jsonb_array_elements(saved) r
                WHERE (r->>'page_id')::uuid IS DISTINCT FROM p_page OR r->>'id' IS NULL OR NOT EXISTS(
                    SELECT FROM jsonb_array_elements(part.items) i WHERE i->>'psid'=r->>'psid'
                    AND i->>'bucket'=r->>'bucket' AND i->>'epoch'=r->>'epoch'))
        THEN RAISE EXCEPTION 'Invalid contact write response'; END IF;
        total:=total+jsonb_array_length(part.items);
        result:=result||saved;
    END LOOP;
    IF total<>jsonb_array_length(p_rows)
        OR (SELECT count(DISTINCT value->>'psid') FROM jsonb_array_elements(result))<>jsonb_array_length(result)
    THEN RAISE EXCEPTION 'Missing contact owner' USING ERRCODE='40001'; END IF;
    RETURN (SELECT coalesce(jsonb_agg(value-'bucket'-'epoch'),'[]') FROM jsonb_array_elements(result));
END $$;
CREATE FUNCTION public.tokko_horizontal_upsert_contacts(p_page uuid,p_rows jsonb,p_ignore_duplicates boolean)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
    SELECT horizontal.route_contacts(p_page,p_rows,CASE WHEN p_ignore_duplicates THEN 'ignore' ELSE 'merge' END)
$$;

CREATE FUNCTION public.tokko_horizontal_upsert_children(p_relation text,p_rows jsonb,p_ignore_duplicates boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE part record; saved jsonb; result jsonb:='[]'; total int:=0; item jsonb;
BEGIN
    IF p_relation IS NULL OR p_relation NOT IN ('contact_tags','workflow_automation_states','outbound_message_events')
        OR jsonb_typeof(p_rows) IS DISTINCT FROM 'array' OR jsonb_array_length(p_rows)>500
        OR p_ignore_duplicates IS NULL
    THEN RAISE EXCEPTION 'Invalid child input'; END IF;
    IF p_relation='outbound_message_events' THEN
        FOR item IN SELECT value FROM jsonb_array_elements(p_rows) WHERE value->>'contact_id' IS NULL LOOP
            INSERT INTO horizontal.page_outbound_events AS t(page_id,message_id,source_type,source_id,source_name,
                actor_user_id,actor_name,message_kind,sent_at)
            SELECT r.page_id,r.message_id,r.source_type,r.source_id,r.source_name,r.actor_user_id,r.actor_name,
                r.message_kind,coalesce(r.sent_at,now()) FROM jsonb_populate_record(NULL::horizontal.page_outbound_events,item) r
            ON CONFLICT(message_id) DO UPDATE SET source_type=excluded.source_type,source_id=excluded.source_id,
                source_name=excluded.source_name,actor_user_id=excluded.actor_user_id,actor_name=excluded.actor_name,
                message_kind=excluded.message_kind,sent_at=excluded.sent_at
            WHERE NOT p_ignore_duplicates AND t.page_id=excluded.page_id RETURNING to_jsonb(t) INTO saved;
            IF NOT FOUND AND NOT p_ignore_duplicates THEN RAISE EXCEPTION 'Message identity conflict'; END IF;
            IF saved IS NOT NULL THEN result:=result||jsonb_build_array(saved); END IF;
            total:=total+1;
        END LOOP;
    END IF;
    FOR part IN
        WITH scoped AS MATERIALIZED (
            SELECT c.owner_node,c.bucket,c.epoch,c.id FROM horizontal.all_contacts c
            WHERE c.id=ANY(ARRAY(SELECT (value->>'contact_id')::uuid FROM jsonb_array_elements(p_rows)))
        )
        SELECT o.node,jsonb_agg(x||jsonb_build_object('bucket',o.bucket,'epoch',o.epoch)) items
        FROM jsonb_array_elements(p_rows) x JOIN scoped c ON c.id=(x->>'contact_id')::uuid
        JOIN horizontal.owners o ON o.bucket=c.bucket AND o.epoch=c.epoch AND o.node=c.owner_node
        WHERE o.state='ready' GROUP BY o.node ORDER BY o.node
    LOOP
        IF part.node='primary' THEN
            saved:=horizontal.apply_children(p_relation,part.items,p_ignore_duplicates);
        ELSIF part.node='db2' THEN
            INSERT INTO horizontal_peer.write_batch(relation_name,items,operation)
                VALUES(p_relation,part.items,CASE WHEN p_ignore_duplicates THEN 'ignore' ELSE 'merge' END)
                RETURNING write_batch.result INTO STRICT saved;
        ELSE RAISE EXCEPTION 'Missing child owner'; END IF;
        IF jsonb_typeof(saved) IS DISTINCT FROM 'array'
           OR (NOT p_ignore_duplicates AND jsonb_array_length(saved)<>jsonb_array_length(part.items))
        THEN RAISE EXCEPTION 'Incomplete write'; END IF;
        result:=result||saved;
        total:=total+jsonb_array_length(part.items);
    END LOOP;
    IF total<>jsonb_array_length(p_rows) THEN RAISE EXCEPTION 'Missing child identity' USING ERRCODE='40001'; END IF;
    IF p_relation='outbound_message_events' THEN
        FOR item IN SELECT value FROM jsonb_array_elements(result) WHERE value->>'contact_id' IS NOT NULL LOOP
            IF item->>'source_type'<>'campaign' OR EXISTS(SELECT FROM public.tokko_inquiry_events
                    WHERE page_id=(item->>'page_id')::uuid AND contact_id=(item->>'contact_id')::uuid AND kind='inbound') THEN
                PERFORM public.record_tokko_inquiry_events((item->>'page_id')::uuid,(item->>'contact_id')::uuid,
                    jsonb_build_array(jsonb_build_object('message_id',item->>'message_id','kind','outbound',
                    'source',item->>'source_type','occurred_at',item->>'sent_at','time_basis','accepted_send')),false);
            END IF;
        END LOOP;
    END IF;
    RETURN result;
END $$;
REVOKE ALL ON FUNCTION horizontal.route_contacts(uuid,jsonb,text),
    public.tokko_horizontal_upsert_contacts(uuid,jsonb,boolean),
    public.tokko_horizontal_upsert_children(text,jsonb,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_horizontal_upsert_contacts(uuid,jsonb,boolean),
    public.tokko_horizontal_upsert_children(text,jsonb,boolean) TO service_role;
