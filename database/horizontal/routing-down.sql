-- Only for the private, unused routing installation. Reverse on primary first.
-- The operator verifies both ledgers and that DB2 still has no assignments.
DO $guard$
BEGIN
    IF (SELECT array_agg(version ORDER BY version) FROM horizontal.routing_migrations)
          IS DISTINCT FROM ARRAY['20261229_001','20261229_002']
       OR (SELECT count(*) FROM horizontal.owners WHERE node='primary' AND epoch=1
              AND state='ready' AND destination IS NULL AND digest IS NULL)<>4096
       OR (SELECT count(*) FROM horizontal.buckets WHERE active AND epoch=1)<>4096
       OR to_regclass('horizontal.contacts') IS NOT NULL
       OR EXISTS(SELECT FROM horizontal.counted_claims)
       OR EXISTS(SELECT FROM horizontal.delivery_totals)
       OR EXISTS(SELECT FROM horizontal_peer.live_contacts)
       OR EXISTS(SELECT FROM horizontal_peer.live_campaign_recipients)
       OR (SELECT relkind FROM pg_class WHERE oid='public.campaign_recipients'::regclass)<>'r'
    THEN RAISE EXCEPTION 'Router is in use or no longer at initial state'; END IF;
END $guard$;
DROP VIEW horizontal.recipient_routes,horizontal.contact_routes RESTRICT;
DROP FUNCTION horizontal.check_recipient(uuid,uuid),horizontal.check_placement(int,text,bigint) RESTRICT;
DROP FOREIGN TABLE horizontal_peer.live_contacts,horizontal_peer.live_contact_tags,
    horizontal_peer.live_workflow_automation_states,horizontal_peer.live_campaign_recipients,
    horizontal_peer.live_campaign_delivery_failures,horizontal_peer.live_contact_interaction_hourly_stats,
    horizontal_peer.live_tokko_inquiry_events,horizontal_peer.live_outbound_message_events,
    horizontal_peer.write_batch,horizontal_peer.recipient_batch,horizontal_peer.claim_batch,
    horizontal_peer.write_insight,horizontal_peer.mutate RESTRICT;
-- BASE ONLY
DROP SCHEMA horizontal_peer RESTRICT;
DROP USER MAPPING FOR CURRENT_USER SERVER tokko_horizontal_store;
DROP SERVER tokko_horizontal_store RESTRICT;
DROP FUNCTION horizontal.resolve_owner(uuid,text),horizontal.apply_receipt(uuid,uuid,uuid,text),
    horizontal.bucket_for(uuid,text) RESTRICT;
DROP TABLE horizontal.counted_claims,horizontal.delivery_totals,horizontal.owners,
    horizontal.buckets,horizontal.routing_migrations RESTRICT;
DROP SCHEMA horizontal RESTRICT;

-- DB2 ONLY
DO $guard$
BEGIN
    IF (SELECT array_agg(version ORDER BY version) FROM horizontal.routing_migrations)
           IS DISTINCT FROM ARRAY['20261229_001']
       OR (SELECT max(version) FROM horizontal.schema_migrations)<>'20261229_002'
       OR EXISTS(SELECT FROM horizontal.buckets)
       OR EXISTS(SELECT FROM horizontal.contacts)
       OR EXISTS(SELECT FROM horizontal.campaign_recipients)
       OR EXISTS(SELECT FROM horizontal.queue_leases)
       OR EXISTS(SELECT FROM horizontal.campaign_gates)
       OR EXISTS(SELECT FROM pg_class WHERE relnamespace='horizontal'::regnamespace
            AND relkind='v' AND has_table_privilege('tokko_horizontal_link',oid,'INSERT'))
    THEN RAISE EXCEPTION 'Peer link has been activated'; END IF;
END $guard$;
REVOKE SELECT ON horizontal.live_contacts,horizontal.live_contact_tags,horizontal.live_workflow_automation_states,
    horizontal.live_campaign_recipients,horizontal.live_campaign_delivery_failures,
    horizontal.live_contact_interaction_hourly_stats,horizontal.live_tokko_inquiry_events,
    horizontal.live_outbound_message_events,horizontal.write_batch,horizontal.recipient_batch,
    horizontal.claim_batch,horizontal.write_insight,horizontal.mutate FROM tokko_horizontal_link;
REVOKE USAGE ON SCHEMA horizontal FROM tokko_horizontal_link;
REVOKE CONNECT ON DATABASE postgres FROM tokko_horizontal_link;
DROP ROLE tokko_horizontal_link;
DROP TABLE horizontal.routing_migrations RESTRICT;
