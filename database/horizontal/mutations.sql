-- Apply guarded changes to the physical row on its current owner. The full
-- preimage protects a lease or a concurrent webhook even after a foreign read.
CREATE VIEW horizontal.mutate AS SELECT NULL::text relation_name,NULL::integer slot,
    NULL::bigint placement_epoch,NULL::jsonb prior,NULL::jsonb replacement,NULL::boolean applied WHERE false;
CREATE FUNCTION horizontal.apply_mutation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' SET bytea_output='hex' AS $$
DECLARE t text:=NEW.relation_name; before_row jsonb:=NEW.prior; after_row jsonb:=NEW.replacement;
    predicate text; assignments text; cid uuid; affected int;
BEGIN
    IF t IS NULL OR t NOT IN ('contacts','contact_tags','campaign_recipients','campaign_delivery_failures',
        'workflow_automation_states','outbound_message_events','tokko_inquiry_events','contact_interaction_hourly_stats')
        OR jsonb_typeof(before_row) IS DISTINCT FROM 'object'
        OR (after_row IS NOT NULL AND jsonb_typeof(after_row)<>'object')
    THEN RAISE EXCEPTION 'Invalid mutation'; END IF;
    IF t='contacts' THEN
        cid:=(before_row->>'id')::uuid;
        before_row:=before_row||jsonb_build_object('bucket',NEW.slot);
        after_row:=after_row||jsonb_build_object('bucket',NEW.slot);
    ELSE cid:=(before_row->>'contact_id')::uuid;
    END IF;
    PERFORM 1 FROM horizontal.buckets b JOIN horizontal.contacts c USING(bucket)
        WHERE b.active AND b.bucket=NEW.slot AND b.epoch=NEW.placement_epoch AND c.id=cid
        FOR SHARE OF b;
    IF NOT FOUND THEN RAISE EXCEPTION 'Stale owner' USING ERRCODE='40001'; END IF;
    predicate:=CASE
        WHEN t IN ('campaign_recipients','campaign_delivery_failures') THEN
            'r.campaign_id=($1->>''campaign_id'')::uuid AND r.contact_id=($1->>''contact_id'')::uuid'
        WHEN t='contact_interaction_hourly_stats' THEN
            'r.contact_id=($1->>''contact_id'')::uuid AND r.page_id=($1->>''page_id'')::uuid
             AND r.hour_of_day=($1->>''hour_of_day'')::smallint AND r.is_from_contact=($1->>''is_from_contact'')::boolean'
        WHEN t='tokko_inquiry_events' THEN 'r.id=($1->>''id'')::bigint'
        ELSE 'r.id=($1->>''id'')::uuid' END || ' AND to_jsonb(r)=$1';
    IF after_row IS NULL THEN
        IF t='campaign_recipients' AND (before_row->>'status'='processing' OR before_row->>'claim_token' IS NOT NULL
            OR before_row->>'claimed_at' IS NOT NULL)
        THEN RAISE EXCEPTION 'Claimed recipient cannot be removed'; END IF;
        -- Adopted primary tables may still have legacy cascading constraints.
        -- Lock the parent before checking references so a concurrent child
        -- cannot enter between the check and the physical DELETE.
        IF t='contacts' THEN
            PERFORM 1 FROM horizontal.contacts c WHERE c.id=cid AND to_jsonb(c)=before_row FOR UPDATE;
            IF NOT FOUND THEN RAISE EXCEPTION 'Concurrent owner mutation' USING ERRCODE='40001'; END IF;
            IF EXISTS(SELECT FROM horizontal.campaign_recipients WHERE contact_id=cid)
                OR EXISTS(SELECT FROM horizontal.campaign_delivery_failures WHERE contact_id=cid)
                OR EXISTS(SELECT FROM horizontal.contact_tags WHERE contact_id=cid)
                OR EXISTS(SELECT FROM horizontal.workflow_automation_states WHERE contact_id=cid)
                OR EXISTS(SELECT FROM horizontal.outbound_message_events WHERE contact_id=cid)
                OR EXISTS(SELECT FROM horizontal.tokko_inquiry_events WHERE contact_id=cid)
                OR EXISTS(SELECT FROM horizontal.contact_interaction_hourly_stats WHERE contact_id=cid)
            THEN RAISE EXCEPTION 'Contact still has dependent records'; END IF;
        END IF;
        EXECUTE format('DELETE FROM horizontal.%I r WHERE %s',t,predicate) USING before_row;
    ELSE
        IF EXISTS(SELECT FROM jsonb_each(before_row) a FULL JOIN jsonb_each(after_row) b USING(key)
            WHERE a.key IS NULL OR b.key IS NULL OR (a.value IS DISTINCT FROM b.value AND
                key IN ('id','contact_id','page_id','psid','bucket','campaign_id','automation_id','tag_id',
                        'hour_of_day','is_from_contact','message_digest','created_at')))
        THEN RAISE EXCEPTION 'Immutable record identity'; END IF;
        SELECT string_agg(format('%I=v.%I',key,key),',') INTO assignments FROM jsonb_each(after_row)
            WHERE before_row->key IS DISTINCT FROM value;
        IF assignments IS NULL THEN
            EXECUTE format('SELECT 1 FROM horizontal.%I r WHERE %s FOR UPDATE',t,predicate) USING before_row;
        ELSE
            EXECUTE format('UPDATE horizontal.%I r SET %s FROM jsonb_populate_record(NULL::horizontal.%I,$2) v WHERE %s',
                t,assignments,t,predicate) USING before_row,after_row;
        END IF;
    END IF;
    GET DIAGNOSTICS affected=ROW_COUNT;
    IF affected<>1 THEN RAISE EXCEPTION 'Concurrent owner mutation' USING ERRCODE='40001'; END IF;
    -- Batch completion already writes diagnostics. Mirror only direct status
    -- edits arriving through the compatibility view, never receipt replays.
    IF t='campaign_recipients' AND after_row->>'status'='failed'
        AND coalesce(after_row->>'error_message','')<>'Campaign cancelled by user'
        AND (before_row->'status' IS DISTINCT FROM after_row->'status'
            OR before_row->'error_message' IS DISTINCT FROM after_row->'error_message')
    THEN
        INSERT INTO horizontal.campaign_delivery_failures AS f(campaign_id,contact_id,error_message)
            VALUES((after_row->>'campaign_id')::uuid,cid,
                coalesce(nullif(after_row->>'error_message',''),'Unknown delivery error'))
        ON CONFLICT(campaign_id,contact_id) DO UPDATE SET error_message=excluded.error_message,
            failed_at=now(),attempt_count=least(32767,f.attempt_count+1);
    END IF;
    NEW.applied:=true;
    RETURN NEW;
END $$;
CREATE TRIGGER mutate_row INSTEAD OF INSERT ON horizontal.mutate
    FOR EACH ROW EXECUTE FUNCTION horizontal.apply_mutation();
REVOKE ALL ON horizontal.mutate FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION horizontal.apply_mutation() FROM PUBLIC,anon,authenticated,service_role;

-- COORDINATOR ONLY
CREATE FUNCTION horizontal.mutate_view() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' SET bytea_output='hex' AS $$
DECLARE prior_row jsonb:=to_jsonb(OLD); next_row jsonb; cid uuid; owner horizontal.owners; ok boolean;
BEGIN
    IF TG_OP='UPDATE' THEN
        IF TG_TABLE_NAME='contacts' THEN
            NEW.last_inbound_at:=greatest(OLD.last_inbound_at,NEW.last_inbound_at);
            NEW.updated_at:=now();
        ELSIF TG_TABLE_NAME='workflow_automation_states' THEN
            NEW.updated_at:=now();
        END IF;
        next_row:=to_jsonb(NEW);
    END IF;
    IF TG_TABLE_NAME='contacts' THEN
        IF TG_OP='UPDATE' AND (NEW.profile_version IS NOT NULL OR NEW.profile_pending IS DISTINCT FROM false)
        THEN RAISE EXCEPTION 'Profile split retired'; END IF;
        cid:=(prior_row->>'id')::uuid;
        prior_row:=prior_row-'profile_version'-'profile_pending';
        next_row:=next_row-'profile_version'-'profile_pending';
    ELSE cid:=(prior_row->>'contact_id')::uuid;
    END IF;
    IF TG_TABLE_NAME='outbound_message_events' AND cid IS NULL AND TG_OP='DELETE' THEN
        DELETE FROM horizontal.page_outbound_events r WHERE r.id=(prior_row->>'id')::uuid AND to_jsonb(r)=prior_row;
        IF NOT FOUND THEN RAISE EXCEPTION 'Page event changed' USING ERRCODE='40001'; END IF;
        RETURN OLD;
    END IF;
    SELECT o.* INTO STRICT owner FROM horizontal.all_contacts c JOIN horizontal.owners o
        ON o.bucket=c.bucket AND o.node=c.owner_node AND o.epoch=c.epoch
        WHERE c.id=cid AND o.state='ready' FOR SHARE OF o;
    IF owner.node='primary' THEN
        INSERT INTO horizontal.mutate(relation_name,slot,placement_epoch,prior,replacement)
        VALUES(TG_TABLE_NAME,owner.bucket,owner.epoch,prior_row,next_row) RETURNING applied INTO STRICT ok;
    ELSIF owner.node='db2' THEN
        INSERT INTO horizontal_peer.mutate(relation_name,slot,placement_epoch,prior,replacement)
        VALUES(TG_TABLE_NAME,owner.bucket,owner.epoch,prior_row,next_row) RETURNING applied INTO STRICT ok;
    END IF;
    IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'Unconfirmed change' USING ERRCODE='40001'; END IF;
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION horizontal.mutate_view() FROM PUBLIC,anon,authenticated,service_role;
DO $$
DECLARE t text; namespace text;
BEGIN
    FOREACH t IN ARRAY ARRAY['contacts','contact_tags','workflow_automation_states','campaign_recipients',
        'campaign_delivery_failures','contact_interaction_hourly_stats','tokko_inquiry_events','outbound_message_events']
    LOOP
        namespace:=CASE WHEN t='contact_interaction_hourly_stats' THEN 'app_private' ELSE 'public' END;
        EXECUTE format('CREATE TRIGGER owner_mutation INSTEAD OF UPDATE OR DELETE ON %I.%I
            FOR EACH ROW EXECUTE FUNCTION horizontal.mutate_view()',namespace,t);
        IF namespace='public' THEN EXECUTE format('GRANT UPDATE,DELETE ON %I.%I TO service_role',namespace,t); END IF;
    END LOOP;
END $$;
