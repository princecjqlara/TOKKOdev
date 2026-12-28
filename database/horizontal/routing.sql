-- Private coordinator for the existing profile-split deployment. No public DDL.
-- Install after bootstrap.sql and coordinator.sql, before the owner cutover.
CREATE TABLE horizontal.routing_migrations (
    version text PRIMARY KEY, installed_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO horizontal.owners(bucket,node,epoch,state)
    SELECT slot,'primary',1,'ready' FROM generate_series(0,4095) slot;
INSERT INTO horizontal.buckets(bucket,epoch,active)
    SELECT bucket,epoch,true FROM horizontal.owners;
CREATE FUNCTION horizontal.resolve_owner(p_page uuid,p_psid text)
RETURNS TABLE(node text,bucket int,epoch bigint)
LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
BEGIN
    IF p_page IS NULL OR nullif(btrim(p_psid),'') IS NULL THEN
        RAISE EXCEPTION 'Invalid contact identity';
    END IF;
    RETURN QUERY SELECT r.node,r.bucket,r.epoch
        FROM horizontal.owners r LEFT JOIN horizontal.buckets b ON b.bucket=r.bucket
        WHERE r.bucket=horizontal.bucket_for(p_page,p_psid) AND r.state='ready'
          AND r.destination IS NULL AND r.digest IS NULL
          AND ((r.node='primary' AND b.active AND b.epoch=r.epoch)
               OR (r.node='db2' AND b.bucket IS NULL));
    IF NOT FOUND THEN RAISE EXCEPTION 'Unavailable contact placement' USING ERRCODE='40001'; END IF;
END $$;
INSERT INTO horizontal.routing_migrations(version) VALUES('20261229_001');
REVOKE ALL ON SCHEMA horizontal FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON ALL TABLES IN SCHEMA horizontal FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA horizontal FROM PUBLIC,anon,authenticated,service_role;

-- AFTER LINK
-- Private read paths during transition. Keep the public queue physical.
-- Fail on a missing bucket, duplicate owner, stale epoch or unmapped route.
CREATE FUNCTION horizontal.check_placement(p_bucket int,p_node text,p_epoch bigint)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
BEGIN
    IF p_bucket IS NULL OR p_node IS NULL OR p_epoch IS NULL OR NOT EXISTS (
        SELECT FROM horizontal.owners o LEFT JOIN horizontal.buckets b USING(bucket)
        WHERE o.bucket=p_bucket AND o.node=p_node AND o.epoch=p_epoch
        AND o.state='ready' AND o.destination IS NULL AND o.digest IS NULL
        AND ((p_node='primary' AND b.active AND b.epoch=p_epoch)
             OR (p_node='db2' AND b.bucket IS NULL))
    ) THEN RAISE EXCEPTION 'Ownership mismatch' USING ERRCODE='40001'; END IF;
    RETURN true;
END $$;
CREATE VIEW horizontal.contact_routes AS
    SELECT c.id,c.page_id,'primary'::text AS node,b.bucket,b.epoch
    FROM public.contacts c LEFT JOIN horizontal.buckets b
        ON b.bucket=horizontal.bucket_for(c.page_id,c.psid)
    WHERE horizontal.check_placement(b.bucket,'primary',b.epoch)
    UNION ALL
    SELECT c.id,c.page_id,'db2'::text,c.bucket,c.epoch FROM horizontal_peer.live_contacts c
    WHERE horizontal.check_placement(c.bucket,'db2',c.epoch);
CREATE FUNCTION horizontal.check_recipient(p_contact_page uuid,p_campaign_page uuid)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $$
BEGIN
    IF p_contact_page IS NULL OR p_contact_page IS DISTINCT FROM p_campaign_page THEN
        RAISE EXCEPTION 'Missing or mismatched recipient owner' USING ERRCODE='40001';
    END IF;
    RETURN true;
END $$;
CREATE VIEW horizontal.recipient_routes AS
    SELECT r.campaign_id,r.contact_id,r.status,r.claim_token,r.claimed_at,
           r.scheduled_at,r.next_scheduled_at,c.page_id,c.node,c.bucket,c.epoch
    FROM (
        SELECT campaign_id,contact_id,status,claim_token,claimed_at,scheduled_at,next_scheduled_at,
               'primary'::text AS node FROM public.campaign_recipients
        UNION ALL
        SELECT campaign_id,contact_id,status,claim_token,claimed_at,scheduled_at,next_scheduled_at,
               'db2'::text FROM horizontal_peer.live_campaign_recipients
    ) r LEFT JOIN horizontal.contact_routes c ON c.id=r.contact_id AND c.node=r.node
    LEFT JOIN public.campaigns a ON a.id=r.campaign_id
    WHERE horizontal.check_recipient(c.page_id,a.page_id);
REVOKE ALL ON horizontal.contact_routes,horizontal.recipient_routes FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION horizontal.check_placement(int,text,bigint) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION horizontal.check_recipient(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
INSERT INTO horizontal.routing_migrations(version) VALUES('20261229_002');
