-- Owner-side, private and invoker scoped. No stored command log. An
-- INSTEAD OF trigger returns the result through INSERT ... RETURNING.
CREATE FUNCTION horizontal.apply_contact_batch(p_page uuid,p_rows jsonb,p_mode text)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE result jsonb:='[]'; item jsonb; c horizontal.contacts; slot integer; e bigint;
BEGIN
    IF p_mode='merge' THEN RETURN horizontal.upsert_contacts(p_page,p_rows); END IF;
    IF p_mode NOT IN ('ignore','import') OR p_page IS NULL OR p_mode IS NULL
       OR jsonb_typeof(p_rows) IS DISTINCT FROM 'array' OR jsonb_array_length(p_rows) NOT BETWEEN 1 AND 500
    THEN RAISE EXCEPTION 'Invalid contact batch'; END IF;
    FOR item IN SELECT value FROM jsonb_array_elements(p_rows) ORDER BY (value->>'bucket')::int,value->>'psid'
    LOOP
        slot:=horizontal.bucket_for(p_page,item->>'psid');
        e:=(item->>'epoch')::bigint;
        IF slot IS DISTINCT FROM (item->>'bucket')::int OR (item->>'page_id')::uuid IS DISTINCT FROM p_page
           OR item ?| ARRAY['id','profile_version','profile_pending','created_at']
           OR nullif(btrim(item->>'psid'),'') IS NULL
        THEN RAISE EXCEPTION 'Invalid contact identity'; END IF;
        PERFORM 1 FROM horizontal.buckets WHERE bucket=slot AND epoch=e AND active FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Stale placement' USING ERRCODE='40001'; END IF;
        INSERT INTO horizontal.contacts AS t(page_id,psid,bucket,name,profile_pic,last_interaction_at,
            first_interaction_at,last_inbound_at,best_contact_hour,best_contact_hours,best_contact_confidence,
            interaction_count,tokko_inquiry_origin_mid)
        SELECT p_page,r.psid,slot,r.name,r.profile_pic,r.last_interaction_at,r.first_interaction_at,
            r.last_inbound_at,r.best_contact_hour,coalesce(r.best_contact_hours,'[]'),
            coalesce(r.best_contact_confidence,'none'),coalesce(r.interaction_count,0),r.tokko_inquiry_origin_mid
        FROM jsonb_populate_record(NULL::horizontal.contacts,item) r
        ON CONFLICT(page_id,psid) DO UPDATE SET name=coalesce(excluded.name,t.name),
            last_interaction_at=greatest(t.last_interaction_at,excluded.last_interaction_at),
            last_inbound_at=greatest(t.last_inbound_at,excluded.last_inbound_at),updated_at=now()
        WHERE p_mode='import' AND (t.name IS DISTINCT FROM coalesce(excluded.name,t.name)
            OR t.last_interaction_at IS DISTINCT FROM greatest(t.last_interaction_at,excluded.last_interaction_at)
            OR t.last_inbound_at IS DISTINCT FROM greatest(t.last_inbound_at,excluded.last_inbound_at))
        RETURNING * INTO c;
        IF FOUND THEN result:=result||jsonb_build_array(to_jsonb(c)||jsonb_build_object('epoch',e)); END IF;
    END LOOP;
    RETURN result;
END $$;

CREATE FUNCTION horizontal.apply_children(p_relation text,p_rows jsonb,p_ignore boolean)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE item jsonb; result jsonb:='[]'; saved jsonb; owner_page uuid; cid uuid;
BEGIN
    IF p_relation IS NULL OR p_relation NOT IN ('contact_tags','workflow_automation_states','outbound_message_events')
        OR jsonb_typeof(p_rows) IS DISTINCT FROM 'array' OR jsonb_array_length(p_rows) NOT BETWEEN 1 AND 500
        OR p_ignore IS NULL
    THEN RAISE EXCEPTION 'Invalid child operation'; END IF;
    FOR item IN SELECT value FROM jsonb_array_elements(p_rows) ORDER BY value->>'contact_id',value->>'tag_id' LOOP
        cid:=(item->>'contact_id')::uuid;
        SELECT c.page_id INTO STRICT owner_page FROM horizontal.contacts c
            JOIN horizontal.buckets b USING(bucket)
            WHERE c.id=cid AND b.active AND b.epoch=(item->>'epoch')::bigint
            AND b.bucket=(item->>'bucket')::int FOR SHARE OF b,c;
        IF item ? 'page_id' AND owner_page IS DISTINCT FROM (item->>'page_id')::uuid
        THEN RAISE EXCEPTION 'Cross-Page write'; END IF;
        IF p_relation='contact_tags' THEN
            IF item->>'tag_id' IS NULL THEN RAISE EXCEPTION 'Missing tag'; END IF;
            INSERT INTO horizontal.contact_tags AS t(contact_id,tag_id,created_by)
            VALUES(cid,(item->>'tag_id')::uuid,(item->>'created_by')::uuid)
            ON CONFLICT(contact_id,tag_id) DO UPDATE SET created_by=coalesce(excluded.created_by,t.created_by)
            WHERE NOT p_ignore RETURNING to_jsonb(t) INTO saved;
        ELSIF p_relation='workflow_automation_states' THEN
            INSERT INTO horizontal.workflow_automation_states AS t(automation_id,contact_id,status,
                current_step_index,next_step_at,stopped_at,stopped_reason,last_triggered_at,last_sent_at,
                last_contact_reply_at,completed_at)
            SELECT r.automation_id,cid,coalesce(r.status,'active'),coalesce(r.current_step_index,0),
                r.next_step_at,r.stopped_at,r.stopped_reason,r.last_triggered_at,r.last_sent_at,
                r.last_contact_reply_at,r.completed_at
            FROM jsonb_populate_record(NULL::horizontal.workflow_automation_states,item) r
            ON CONFLICT(automation_id,contact_id) DO UPDATE SET
                status=coalesce(item->>'status',t.status),
                current_step_index=coalesce((item->>'current_step_index')::int,t.current_step_index),
                next_step_at=CASE WHEN item?'next_step_at' THEN excluded.next_step_at ELSE t.next_step_at END,
                stopped_at=CASE WHEN item?'stopped_at' THEN excluded.stopped_at ELSE t.stopped_at END,
                stopped_reason=CASE WHEN item?'stopped_reason' THEN excluded.stopped_reason ELSE t.stopped_reason END,
                last_triggered_at=CASE WHEN item?'last_triggered_at' THEN excluded.last_triggered_at ELSE t.last_triggered_at END,
                last_sent_at=CASE WHEN item?'last_sent_at' THEN excluded.last_sent_at ELSE t.last_sent_at END,
                last_contact_reply_at=CASE WHEN item?'last_contact_reply_at' THEN excluded.last_contact_reply_at ELSE t.last_contact_reply_at END,
                completed_at=CASE WHEN item?'completed_at' THEN excluded.completed_at ELSE t.completed_at END,updated_at=now()
            WHERE NOT p_ignore RETURNING to_jsonb(t) INTO saved;
        ELSE
            INSERT INTO horizontal.outbound_message_events AS t(page_id,contact_id,message_id,source_type,
                source_id,source_name,actor_user_id,actor_name,message_kind,sent_at)
            SELECT owner_page,cid,r.message_id,r.source_type,r.source_id,r.source_name,r.actor_user_id,
                r.actor_name,r.message_kind,coalesce(r.sent_at,now())
            FROM jsonb_populate_record(NULL::horizontal.outbound_message_events,item) r
            ON CONFLICT(message_id) DO UPDATE SET source_type=excluded.source_type,
                source_id=excluded.source_id,source_name=excluded.source_name,actor_user_id=excluded.actor_user_id,
                actor_name=excluded.actor_name,message_kind=excluded.message_kind,sent_at=excluded.sent_at
            WHERE NOT p_ignore AND t.page_id=owner_page AND t.contact_id=cid RETURNING to_jsonb(t) INTO saved;
            IF NOT FOUND AND NOT p_ignore THEN RAISE EXCEPTION 'Conflicting message identity'; END IF;
        END IF;
        IF saved IS NOT NULL THEN result:=result||jsonb_build_array(saved); END IF;
    END LOOP;
    RETURN result;
END $$;

CREATE VIEW horizontal.write_batch AS SELECT NULL::text AS relation_name,NULL::uuid AS page_id,
    NULL::jsonb AS items,NULL::text AS operation,NULL::jsonb AS result WHERE false;
CREATE FUNCTION horizontal.accept_batch() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
    IF NEW.relation_name='contacts' THEN
        NEW.result:=horizontal.apply_contact_batch(NEW.page_id,NEW.items,NEW.operation);
    ELSIF NEW.operation IN ('ignore','merge') THEN
        NEW.result:=horizontal.apply_children(NEW.relation_name,NEW.items,NEW.operation='ignore');
    ELSE RAISE EXCEPTION 'Unknown operation'; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER batch_write INSTEAD OF INSERT ON horizontal.write_batch
    FOR EACH ROW EXECUTE FUNCTION horizontal.accept_batch();
REVOKE ALL ON horizontal.write_batch FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION horizontal.accept_batch(),horizontal.apply_contact_batch(uuid,jsonb,text),
    horizontal.apply_children(text,jsonb,boolean) FROM PUBLIC,anon,authenticated,service_role;
