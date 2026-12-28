CREATE INDEX contacts_bucket ON horizontal.contacts(bucket);
CREATE INDEX contacts_recent ON horizontal.contacts(page_id,last_interaction_at DESC NULLS LAST,id);
CREATE INDEX tag_contacts ON horizontal.contact_tags(tag_id,contact_id);
CREATE INDEX workflow_contact ON horizontal.workflow_automation_states(contact_id);
CREATE INDEX outbound_contact ON horizontal.outbound_message_events(contact_id);
CREATE INDEX inquiry_contact ON horizontal.tokko_inquiry_events(contact_id,occurred_at);
CREATE INDEX campaign_contact ON horizontal.campaign_recipients(contact_id);
CREATE INDEX failure_contact ON horizontal.campaign_delivery_failures(contact_id);

-- Writers take a shared lock on the placement before modifying the contact.
-- Missing fields in a partial resync must not overwrite fields from a webhook.
CREATE FUNCTION horizontal.upsert_contacts(p_page uuid,p_rows jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE x jsonb; slot integer; saved horizontal.contacts; result jsonb:='[]'; e bigint;
BEGIN
    IF p_page IS NULL OR jsonb_typeof(p_rows) IS DISTINCT FROM 'array'
        OR jsonb_array_length(p_rows) NOT BETWEEN 1 AND 500
        OR (SELECT count(DISTINCT value->>'psid') FROM jsonb_array_elements(p_rows))<>jsonb_array_length(p_rows)
    THEN RAISE EXCEPTION 'Invalid upsert'; END IF;
    FOR x IN SELECT value FROM jsonb_array_elements(p_rows) ORDER BY (value->>'bucket')::int,value->>'psid' LOOP
        slot:=horizontal.bucket_for(p_page,x->>'psid');
        e:=(x->>'epoch')::bigint;
        IF slot IS DISTINCT FROM (x->>'bucket')::int OR nullif(btrim(x->>'psid'),'') IS NULL
            OR (x->>'page_id')::uuid IS DISTINCT FROM p_page
            OR x ?| ARRAY['id','profile_version','profile_pending','created_at']
        THEN RAISE EXCEPTION 'Invalid identity'; END IF;
        PERFORM 1 FROM horizontal.buckets WHERE bucket=slot AND epoch=e AND active FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Stale placement' USING ERRCODE='40001'; END IF;
        INSERT INTO horizontal.contacts AS c(page_id,psid,bucket,name,profile_pic,
            last_interaction_at,first_interaction_at,last_inbound_at,best_contact_hours,
            interaction_count,best_contact_hour,best_contact_confidence,tokko_inquiry_origin_mid)
        SELECT p_page,r.psid,slot,r.name,r.profile_pic,r.last_interaction_at,r.first_interaction_at,
            r.last_inbound_at,coalesce(r.best_contact_hours,'[]'),coalesce(r.interaction_count,0),
            r.best_contact_hour,coalesce(r.best_contact_confidence,'none'),r.tokko_inquiry_origin_mid
        FROM jsonb_populate_record(NULL::horizontal.contacts,x) r
        ON CONFLICT(page_id,psid) DO UPDATE SET
            name=CASE WHEN x?'name' THEN excluded.name ELSE c.name END,
            profile_pic=coalesce(excluded.profile_pic,c.profile_pic),
            last_interaction_at=greatest(c.last_interaction_at,excluded.last_interaction_at),
            last_inbound_at=greatest(c.last_inbound_at,excluded.last_inbound_at),
            first_interaction_at=least(c.first_interaction_at,excluded.first_interaction_at),
            best_contact_hours=CASE WHEN x->>'best_contact_hours' IS NOT NULL THEN excluded.best_contact_hours ELSE c.best_contact_hours END,
            interaction_count=coalesce((x->>'interaction_count')::int,c.interaction_count),
            best_contact_hour=CASE WHEN x?'best_contact_hour' THEN excluded.best_contact_hour ELSE c.best_contact_hour END,
            best_contact_confidence=coalesce(x->>'best_contact_confidence',c.best_contact_confidence),
            tokko_inquiry_origin_mid=coalesce(c.tokko_inquiry_origin_mid,excluded.tokko_inquiry_origin_mid),
            updated_at=now()
        RETURNING * INTO STRICT saved;
        result:=result||jsonb_build_array(to_jsonb(saved)||jsonb_build_object('epoch',e));
    END LOOP;
    RETURN result;
END $$;
REVOKE ALL ON FUNCTION horizontal.upsert_contacts(uuid,jsonb) FROM PUBLIC;

CREATE VIEW horizontal.live_contacts AS
    SELECT c.*,b.epoch FROM horizontal.contacts c JOIN horizontal.buckets b USING(bucket) WHERE b.active;
REVOKE ALL ON ALL TABLES IN SCHEMA horizontal FROM PUBLIC;
