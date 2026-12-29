-- Both owners. Private, bounded retention for campaigns locked by the coordinator.
CREATE VIEW horizontal.retained_campaigns AS
    SELECT campaign_id FROM horizontal.campaign_recipients
    UNION SELECT campaign_id FROM horizontal.campaign_delivery_failures;
CREATE VIEW horizontal.terminal_batch AS
    SELECT NULL::jsonb campaigns,NULL::int budget,NULL::int removed WHERE false;
CREATE FUNCTION horizontal.remove_terminal() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET lock_timeout='300ms' AS $$
DECLARE recipients int; failures int;
BEGIN
    IF NEW.budget IS NULL OR NEW.budget NOT BETWEEN 1 AND 256 OR NEW.removed IS NOT NULL
        OR jsonb_array_length(NEW.campaigns) NOT BETWEEN 1 AND 128 OR NEW.campaigns IS NULL
    THEN RAISE EXCEPTION 'Invalid retention batch'; END IF;
    -- Lock and check on the physical owner. The coordinator holds the
    -- terminal campaigns, excludes ambiguous deliveries and blocks moves.
    WITH doomed AS MATERIALIZED (
        SELECT r.campaign_id,r.contact_id
        FROM jsonb_to_recordset(NEW.campaigns) s(id uuid,page_id uuid)
        JOIN horizontal.campaign_recipients r ON r.campaign_id=s.id
        JOIN horizontal.contacts c ON c.id=r.contact_id AND c.page_id=s.page_id
        JOIN horizontal.buckets b ON b.bucket=c.bucket AND b.active
        WHERE r.status IN ('sent','failed') AND r.claim_token IS NULL AND r.claimed_at IS NULL
          AND NOT EXISTS(SELECT FROM horizontal.queue_leases l WHERE l.bucket=b.bucket)
          AND NOT EXISTS(SELECT FROM horizontal.receipt_outbox o WHERE o.bucket=b.bucket AND o.acknowledged_at IS NULL)
        LIMIT NEW.budget FOR UPDATE OF r SKIP LOCKED
    )
    DELETE FROM horizontal.campaign_recipients r USING doomed d
        WHERE r.campaign_id=d.campaign_id AND r.contact_id=d.contact_id;
    GET DIAGNOSTICS recipients=ROW_COUNT;
    WITH doomed AS MATERIALIZED (
        SELECT f.campaign_id,f.contact_id
        FROM jsonb_to_recordset(NEW.campaigns) s(id uuid,page_id uuid)
        JOIN horizontal.campaign_delivery_failures f ON f.campaign_id=s.id
        JOIN horizontal.contacts c ON c.id=f.contact_id AND c.page_id=s.page_id
        JOIN horizontal.buckets b ON b.bucket=c.bucket AND b.active
        WHERE NOT EXISTS(SELECT FROM horizontal.campaign_recipients r
                WHERE r.campaign_id=f.campaign_id AND r.contact_id=f.contact_id)
          AND NOT EXISTS(SELECT FROM horizontal.queue_leases l WHERE l.bucket=b.bucket)
          AND NOT EXISTS(SELECT FROM horizontal.receipt_outbox o WHERE o.bucket=b.bucket AND o.acknowledged_at IS NULL)
        LIMIT NEW.budget-recipients FOR UPDATE OF f SKIP LOCKED
    )
    DELETE FROM horizontal.campaign_delivery_failures f USING doomed d
        WHERE f.campaign_id=d.campaign_id AND f.contact_id=d.contact_id;
    GET DIAGNOSTICS failures=ROW_COUNT;
    NEW.removed:=recipients+failures;
    RETURN NEW;
END $$;
CREATE TRIGGER expire_batch INSTEAD OF INSERT ON horizontal.terminal_batch
    FOR EACH ROW EXECUTE FUNCTION horizontal.remove_terminal();
REVOKE ALL ON FUNCTION horizontal.remove_terminal() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON horizontal.retained_campaigns,horizontal.terminal_batch FROM PUBLIC,anon,authenticated,service_role;
