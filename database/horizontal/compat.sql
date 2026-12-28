-- Coordinator only, AFTER adoption and FDW link. The public relations
-- must already have been moved. Never replace an existing public table.
CREATE TABLE horizontal.page_outbound_events (
    LIKE horizontal.outbound_message_events INCLUDING DEFAULTS INCLUDING CONSTRAINTS INCLUDING INDEXES,
    CHECK(contact_id IS NULL)
);
ALTER TABLE horizontal.page_outbound_events ALTER COLUMN contact_id DROP NOT NULL;
REVOKE ALL ON horizontal.page_outbound_events FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION horizontal.assert_layout() RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
    IF (SELECT count(*) FROM horizontal.owners WHERE state='ready' AND node IN ('primary','db2'))<>4096
    THEN RAISE EXCEPTION 'Contact ownership transition in progress' USING ERRCODE='40001'; END IF;
    RETURN true;
END $$;
REVOKE ALL ON FUNCTION horizontal.assert_layout() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION horizontal.assert_layout() TO service_role;

CREATE VIEW horizontal.all_contacts AS
    SELECT c.*,'primary'::text AS owner_node FROM horizontal.live_contacts c
    UNION ALL SELECT r.*,'db2'::text FROM horizontal_peer.live_contacts r;
REVOKE ALL ON horizontal.all_contacts FROM PUBLIC,anon,authenticated,service_role;
CREATE VIEW public.contacts AS
    SELECT id,page_id,psid,name,profile_pic,last_interaction_at,created_at,updated_at,
        first_interaction_at,best_contact_hours,interaction_count,best_contact_hour,best_contact_confidence,
        last_inbound_at,tokko_inquiry_origin_mid,NULL::uuid AS profile_version,false AS profile_pending
    FROM horizontal.all_contacts WHERE (SELECT horizontal.assert_layout());
REVOKE ALL ON public.contacts FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON public.contacts TO service_role;
DO $$
DECLARE t text; namespace text;
BEGIN
    FOREACH t IN ARRAY ARRAY['contact_tags','workflow_automation_states','campaign_recipients',
        'campaign_delivery_failures','contact_interaction_hourly_stats','tokko_inquiry_events','outbound_message_events']
    LOOP
        namespace:=CASE WHEN t='contact_interaction_hourly_stats' THEN 'app_private' ELSE 'public' END;
        EXECUTE format('CREATE VIEW %I.%I AS SELECT * FROM (
            SELECT * FROM horizontal.%I UNION ALL SELECT * FROM horizontal_peer.%I %s
            ) v WHERE (SELECT horizontal.assert_layout())',
            namespace,t,'live_'||t,'live_'||t,
            CASE WHEN t='outbound_message_events' THEN 'UNION ALL SELECT * FROM horizontal.page_outbound_events' ELSE '' END);
        EXECUTE format('REVOKE ALL ON %I.%I FROM PUBLIC,anon,authenticated,service_role',namespace,t);
        IF namespace='public' THEN EXECUTE format('GRANT SELECT ON %I.%I TO service_role',namespace,t); END IF;
    END LOOP;
END $$;
