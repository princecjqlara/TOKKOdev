-- Coordinator only. Carry the placement from the selection snapshot instead
-- of resolving the same IDs again through DB2 for every 500 contacts.
ALTER FOREIGN TABLE horizontal_peer.live_contacts OPTIONS (ADD fetch_size '16000');
ALTER FOREIGN TABLE horizontal_peer.live_contact_tags OPTIONS (ADD fetch_size '12000');
ALTER FOREIGN TABLE horizontal_peer.live_campaign_recipients OPTIONS (ADD fetch_size '12000');

DO $selection$
DECLARE ddl text; dest regprocedure; expected text;
BEGIN
    SELECT replace(pg_get_functiondef(oid),chr(13),'') INTO STRICT ddl FROM pg_proc
    WHERE oid='app_private.tokko_bulk_contacts(uuid,text,uuid[],uuid[],uuid[],date,date,text)'::regprocedure
        AND md5(replace(prosrc,chr(13),''))='0e4415486fec57c31b1c98fd7e726cf7';
    ddl:=replace(ddl,'app_private.tokko_bulk_contacts','horizontal.bulk_members');
    ddl:=replace(ddl,'RETURNS TABLE(id uuid,','RETURNS TABLE(id uuid,owner_node text,bucket integer,epoch bigint,');
    ddl:=replace(ddl,'SELECT contact.id,','SELECT contact.id,contact.owner_node,contact.bucket,contact.epoch,');
    ddl:=replace(ddl,'FROM public.contacts AS contact','FROM horizontal.all_contacts AS contact');
    EXECUTE ddl;
    REVOKE ALL ON FUNCTION horizontal.bulk_members(uuid,text,uuid[],uuid[],uuid[],date,date,text)
        FROM PUBLIC,anon,authenticated,service_role;
    FOR dest,expected IN VALUES
        ('public.create_filtered_tracked_bulk_campaign(uuid,uuid,text,text,text,text,text,uuid[],uuid[],uuid[],date,date,text,integer,integer)'::regprocedure,
          'acdcdf5fecf3b2468646a2a0d06a6742'),
        ('public.materialize_dynamic_campaign_audience(uuid)'::regprocedure,'39935f4841a4e4b823d2b7baa91f4e19')
    LOOP
        SELECT replace(pg_get_functiondef(oid),chr(13),'') INTO STRICT ddl FROM pg_proc
        WHERE oid=dest AND md5(replace(prosrc,chr(13),''))=expected;
        ddl:=replace(ddl,'OPEN v_selection FOR','PERFORM horizontal.assert_layout(); OPEN v_selection FOR');
        ddl:=replace(ddl,'SELECT contact.id','SELECT contact.id,contact.owner_node,contact.bucket,contact.epoch');
        ddl:=replace(ddl,'FROM public.contacts AS contact','FROM horizontal.all_contacts AS contact');
        ddl:=replace(ddl,'FROM app_private.tokko_bulk_contacts','FROM horizontal.bulk_members');
        IF strpos(ddl,'contact.owner_node')=0 THEN RAISE EXCEPTION 'Missing placement'; END IF;
        EXECUTE ddl;
    END LOOP;
    IF NOT EXISTS(SELECT FROM pg_proc WHERE oid='horizontal.enqueue_audience(uuid,refcursor,boolean)'::regprocedure
        AND md5(replace(prosrc,chr(13),''))='5cc70f3f2810d513c33eb85d5cae063b')
    THEN RAISE EXCEPTION 'Unexpected audience baseline'; END IF;
END $selection$;

CREATE OR REPLACE FUNCTION horizontal.enqueue_audience(p_campaign uuid,p_selection refcursor,p_require_new boolean)
RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE member record; part record; target uuid; items jsonb[]:='{}'; exhausted boolean;
    n integer; routed integer; total bigint:=0;
BEGIN
    PERFORM horizontal.lock_parents(false);
    SELECT page_id INTO STRICT target FROM public.campaigns WHERE id=p_campaign FOR SHARE;
    PERFORM horizontal.lock_page(target);
    LOOP
        FETCH NEXT FROM p_selection INTO member;
        exhausted:=NOT FOUND;
        IF NOT exhausted THEN
            items:=array_append(items,jsonb_build_object('contact_id',member.id,'node',member.owner_node,
                'bucket',member.bucket,'epoch',member.epoch));
        END IF;
        IF cardinality(items)=20000 OR (exhausted AND cardinality(items)>0) THEN
            routed:=0;
            FOR part IN
                WITH requested AS MATERIALIZED (
                    SELECT x,x->>'node' node,(x->>'bucket')::int bucket,(x->>'epoch')::bigint epoch FROM unnest(items) x
                ), pins AS MATERIALIZED (
                    SELECT o.node,o.bucket,o.epoch FROM horizontal.owners o
                    JOIN (SELECT DISTINCT node,bucket,epoch FROM requested) targets USING(node,bucket,epoch)
                    WHERE o.state='ready' ORDER BY o.bucket FOR SHARE OF o
                )
                SELECT node,jsonb_agg(x-'node') payload FROM requested JOIN pins USING(node,bucket,epoch)
                GROUP BY node ORDER BY node
            LOOP
                IF part.node='primary' THEN
                    INSERT INTO horizontal.recipient_batch(campaign,page_id,operation,items)
                        VALUES(p_campaign,target,'enqueue',part.payload) RETURNING affected INTO STRICT n;
                ELSIF part.node='db2' THEN
                    INSERT INTO horizontal_peer.recipient_batch(campaign,page_id,operation,items)
                        VALUES(p_campaign,target,'enqueue',part.payload) RETURNING affected INTO STRICT n;
                ELSE RAISE EXCEPTION 'Invalid owner'; END IF;
                IF n IS NULL OR n NOT BETWEEN 0 AND jsonb_array_length(part.payload)
                    OR (p_require_new AND n<>jsonb_array_length(part.payload))
                THEN RAISE EXCEPTION 'Incomplete audience' USING ERRCODE='40001'; END IF;
                routed:=routed+jsonb_array_length(part.payload);
                total:=total+n;
            END LOOP;
            IF routed<>cardinality(items) THEN RAISE EXCEPTION 'Changed placement' USING ERRCODE='40001'; END IF;
            items:='{}';
        END IF;
        EXIT WHEN exhausted;
    END LOOP;
    CLOSE p_selection;
    RETURN total;
END $$;
