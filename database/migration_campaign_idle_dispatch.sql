-- Coordinator only. Run in a transaction, first with rollback.
SET LOCAL lock_timeout='750ms';
SET LOCAL statement_timeout='12s';
LOCK TABLE app_private.schema_migrations IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
    IF (SELECT max(version) FROM app_private.schema_migrations) IS DISTINCT FROM '20261230_003'
       OR (SELECT max(version) FROM horizontal.routing_migrations) IS DISTINCT FROM '20261229_013'
       OR to_regprocedure('app_private.campaign_fully_held(public.campaigns)') IS NOT NULL
    THEN RAISE EXCEPTION 'Review coordinator idle dispatch prerequisites'; END IF;
END $$;

-- A dispatch receipt means delivery is uncertain. Never release it or infer
-- success. Suppress only the timer wakeup, with fresh proof on every tick.
CREATE FUNCTION app_private.campaign_fully_held(c public.campaigns)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE
    remaining bigint := c.total_recipients::bigint - c.sent_count - c.failed_count;
    verified boolean;
BEGIN
    -- Leave finalization, scheduled delivery and audience preparation alone.
    IF (c.status='sending' AND c.background_delivery_enabled AND c.scheduled_at IS NULL
        AND NOT c.is_loop AND NOT c.use_best_time AND c.recurrence='none'
        AND c.audience_mode='specific' AND c.audience_materialized_at IS NOT NULL
        AND remaining BETWEEN 1 AND 512) IS NOT TRUE THEN RETURN false; END IF;

    -- Avoid a routed queue query if too few holds exist on the coordinator.
    IF (SELECT count(*) FROM (SELECT 1 FROM horizontal.dispatch_holds LIMIT remaining) h)
        < remaining THEN RETURN false; END IF;

    SELECT count(*)=remaining AND count(DISTINCT r.contact_id)=remaining
           AND count(h.receipt)=remaining INTO verified
    FROM (
        SELECT contact_id, status, claim_token FROM public.campaign_recipients
        WHERE campaign_id=c.id AND status IN ('pending','processing')
        LIMIT remaining+1
    ) r
    LEFT JOIN horizontal.dispatch_holds h ON r.status='processing'
        AND h.member_key=sha256(uuid_send(c.id)||uuid_send(r.contact_id))
        AND h.receipt=sha256(uuid_send(c.id)||uuid_send(r.claim_token)||uuid_send(r.contact_id));
    RETURN verified;
EXCEPTION WHEN OTHERS THEN
    -- A failed optional check must not prevent the existing worker from running.
    RETURN false;
END $$;
REVOKE ALL ON FUNCTION app_private.campaign_fully_held(public.campaigns)
    FROM PUBLIC,anon,authenticated,service_role;

-- Preserve host gating, page leases, cooldowns and both original due paths.
DO $patch$
DECLARE ddl text;
    anchor constant text:='WHERE campaign.is_loop = FALSE';
BEGIN
    SELECT replace(pg_get_functiondef(oid),chr(13),'') INTO STRICT ddl FROM pg_proc
    WHERE oid='app_private.tokko_campaign_delivery()'::regprocedure
      AND md5(replace(prosrc,chr(13),''))='7b10dd236cb5ef0495a29a2ceb4e7d22';
    IF array_length(string_to_array(ddl,anchor),1) IS DISTINCT FROM 2 THEN
        RAISE EXCEPTION 'Review campaign scheduler predicate';
    END IF;
    EXECUTE replace(ddl,anchor,anchor||'
          AND NOT app_private.campaign_fully_held(campaign)');
END $patch$;
INSERT INTO app_private.schema_migrations(version,description)
VALUES ('20261230_004','Skip idle timer dispatch for fully held immediate campaigns');
