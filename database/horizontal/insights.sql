-- Install on both owners. Keep the ordered event loop, including deferred
-- history echoes, in one owner transaction and one FDW request per contact.
CREATE FUNCTION horizontal.collect_events(p_page uuid,p_contact uuid,p_created timestamptz,p_item jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE
    batch jsonb:=p_item->'events'; deferred jsonb:='[]'; item jsonb;
    started_at timestamptz:=(p_item->>'started_at')::timestamptz;
    days integer:=(p_item->>'days')::integer;
    mid text; event_kind text; event_source text; event_stage text;
    at_time timestamptz; basis text; actor uuid; ack record;
    accepted int:=0; invalid int:=0; historical int:=0; changed int:=0; affected int;
BEGIN
    IF jsonb_typeof(batch) IS DISTINCT FROM 'array' OR jsonb_array_length(batch)>100
        OR started_at IS NULL OR days IS NULL OR days NOT BETWEEN 1 AND 365
        OR jsonb_array_length(p_item->'ids') IS DISTINCT FROM jsonb_array_length(batch)
    THEN RAISE EXCEPTION 'Invalid inquiry batch'; END IF;
    LOOP
        FOR item IN SELECT value FROM jsonb_array_elements(batch) LOOP
            mid:=nullif(item->>'message_id','');
            event_kind:=item->>'kind';
            event_source:=coalesce(item->>'source','messenger');
            event_stage:=nullif(item->>'stage','');
            basis:=coalesce(item->>'time_basis','provider');
            actor:=NULL;
            IF mid IS NULL OR length(mid)>500 OR event_kind IS NULL
                OR event_kind NOT IN ('inbound','outbound','stage')
                OR event_source NOT IN ('messenger','manual','campaign','automation','welcome')
                OR basis NOT IN ('provider','accepted_send')
                OR (event_kind='stage' AND (event_stage IS NULL OR event_stage NOT IN
                    ('qualified','converted','unqualified','lost','order_created')))
                OR (event_kind<>'stage' AND event_stage IS NOT NULL)
            THEN invalid:=invalid+1; CONTINUE; END IF;
            BEGIN
                at_time:=(item->>'occurred_at')::timestamptz;
            EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN at_time:=NULL;
            END;
            IF at_time IS NULL OR at_time>clock_timestamp() THEN invalid:=invalid+1; CONTINUE; END IF;
            IF at_time<started_at THEN historical:=historical+1; CONTINUE; END IF;
            IF event_kind='outbound' THEN
                SELECT source_type,actor_user_id INTO ack FROM horizontal.outbound_message_events
                    WHERE page_id=p_page AND contact_id=p_contact AND message_id=mid;
                IF FOUND THEN
                    event_source:=ack.source_type; actor:=ack.actor_user_id;
                ELSIF p_item->'campaigns' ? mid THEN
                    event_source:='campaign'; actor:=(p_item->'campaigns'->>mid)::uuid;
                END IF;
                IF event_source='messenger' AND item->>'collector'='saved_history'
                    AND at_time<now()-interval '7 days' AND NOT (p_item->'other' ? mid)
                    AND NOT EXISTS(SELECT FROM horizontal.tokko_inquiry_events i
                        WHERE i.page_id=p_page AND i.message_digest=sha256(convert_to(mid,'UTF8')))
                    AND NOT EXISTS(SELECT FROM horizontal.tokko_inquiry_events i WHERE i.page_id=p_page
                        AND i.contact_id=p_contact AND i.kind='inbound' AND i.occurred_at<=at_time)
                THEN
                    IF batch @> '[{"kind":"inbound"}]'::jsonb THEN
                        deferred:=deferred||jsonb_build_array(item);
                    END IF;
                    CONTINUE;
                END IF;
                IF event_source='campaign' AND NOT EXISTS(SELECT FROM horizontal.tokko_inquiry_events
                    WHERE page_id=p_page AND contact_id=p_contact AND kind='inbound')
                THEN CONTINUE; END IF;
            END IF;
            -- A digest already attached to another contact is an accepted no-op.
            accepted:=accepted+1;
            IF p_item->'other'->>mid IS DISTINCT FROM p_contact::text AND p_item->'other' ? mid
            THEN CONTINUE; END IF;
            INSERT INTO horizontal.tokko_inquiry_events AS saved(id,page_id,contact_id,message_digest,kind,
                source,stage,occurred_at,time_basis,actor_user_id,new_contact,returning_after_days)
            OVERRIDING SYSTEM VALUE
            VALUES ((p_item->'ids'->>(accepted-1))::bigint,p_page,p_contact,sha256(convert_to(mid,'UTF8')),
                event_kind,event_source,event_stage,at_time,basis,actor,
                event_kind='inbound' AND (coalesce((p_item->>'new_contact')::boolean,false) OR
                    (coalesce(item->>'collector'='saved_history',false) AND coalesce(p_created>=started_at,false))),days)
            ON CONFLICT(page_id,message_digest) DO UPDATE SET
                source=CASE WHEN saved.source='messenger' THEN excluded.source ELSE saved.source END,
                actor_user_id=coalesce(saved.actor_user_id,excluded.actor_user_id),
                occurred_at=CASE WHEN saved.time_basis='accepted_send' AND excluded.time_basis='provider'
                    THEN excluded.occurred_at ELSE saved.occurred_at END,
                time_basis=CASE WHEN excluded.time_basis='provider' THEN 'provider' ELSE saved.time_basis END,
                new_contact=saved.new_contact OR excluded.new_contact
            WHERE saved.contact_id=excluded.contact_id AND saved.kind=excluded.kind AND (
                (saved.source='messenger' AND excluded.source<>'messenger')
                OR (saved.actor_user_id IS NULL AND excluded.actor_user_id IS NOT NULL)
                OR (saved.time_basis='accepted_send' AND excluded.time_basis='provider')
                OR (NOT saved.new_contact AND excluded.new_contact));
            GET DIAGNOSTICS affected=ROW_COUNT;
            changed:=changed+affected;
        END LOOP;
        EXIT WHEN deferred='[]'::jsonb;
        batch:=deferred; deferred:='[]';
    END LOOP;
    RETURN jsonb_build_object('accepted',accepted,'invalid',invalid,'historical_ignored',historical,'changed',changed);
END $$;

CREATE VIEW horizontal.write_insight AS SELECT NULL::text operation,NULL::uuid page_id,NULL::uuid contact_id,
    NULL::integer bucket,NULL::bigint epoch,NULL::jsonb item,NULL::jsonb result WHERE false;
CREATE FUNCTION horizontal.accept_insight() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
    created timestamptz; recorded timestamptz; best_hour integer; confidence text;
BEGIN
    PERFORM 1 FROM horizontal.buckets WHERE bucket=NEW.bucket AND active AND epoch=NEW.epoch FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Stale placement' USING ERRCODE='40001'; END IF;
    -- Serialize counter increments and the following ranking on the same contact.
    SELECT c.created_at INTO created FROM horizontal.contacts c
        WHERE c.id=NEW.contact_id AND c.page_id=NEW.page_id AND c.bucket=NEW.bucket FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Invalid contact interaction' USING ERRCODE='22023'; END IF;
    IF NEW.operation='events' THEN
        NEW.result:=horizontal.collect_events(NEW.page_id,NEW.contact_id,created,NEW.item);
    ELSIF NEW.operation IN ('hour','inbound') THEN
        recorded:=(NEW.item->>'at')::timestamptz;
        INSERT INTO horizontal.contact_interaction_hourly_stats AS stats
            (contact_id,page_id,hour_of_day,is_from_contact,interaction_count,first_interaction_at,last_interaction_at)
        VALUES(NEW.contact_id,NEW.page_id,(NEW.item->>'hour')::integer,
            (NEW.item->>'inbound')::boolean,1,recorded,recorded)
        ON CONFLICT(contact_id,page_id,hour_of_day,is_from_contact) DO UPDATE SET
            interaction_count=stats.interaction_count+1,
            first_interaction_at=least(stats.first_interaction_at,recorded),
            last_interaction_at=greatest(stats.last_interaction_at,recorded);
        IF NEW.operation='inbound' THEN
            SELECT hour_of_day,CASE WHEN sum(interaction_count) OVER ()>=5 THEN 'high'
                WHEN sum(interaction_count) OVER ()>=2 THEN 'medium' ELSE 'inferred' END
            INTO STRICT best_hour,confidence FROM horizontal.contact_interaction_hourly_stats
            WHERE contact_id=NEW.contact_id AND page_id=NEW.page_id AND is_from_contact
            ORDER BY interaction_count DESC,hour_of_day ASC LIMIT 1;
            UPDATE horizontal.contacts SET best_contact_hour=best_hour,best_contact_confidence=confidence
            WHERE id=NEW.contact_id AND (best_contact_hour,best_contact_confidence) IS DISTINCT FROM (best_hour,confidence);
        END IF;
        NEW.result:='true';
    ELSE RAISE EXCEPTION 'Unknown insight operation'; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER insight_write INSTEAD OF INSERT ON horizontal.write_insight
    FOR EACH ROW EXECUTE FUNCTION horizontal.accept_insight();
REVOKE ALL ON horizontal.write_insight FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION horizontal.accept_insight(),horizontal.collect_events(uuid,uuid,timestamptz,jsonb)
    FROM PUBLIC,anon,authenticated,service_role;
