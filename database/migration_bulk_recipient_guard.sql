-- Primary only. Execute in a transaction, first with ROLLBACK.
SET LOCAL lock_timeout='750ms';
SET LOCAL statement_timeout='12s';
LOCK TABLE app_private.schema_migrations IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
    IF (SELECT max(version) FROM app_private.schema_migrations) IS DISTINCT FROM '20261230_004'
       OR (SELECT max(version) FROM horizontal.routing_migrations) IS DISTINCT FROM '20261229_013'
       OR to_regprocedure('public.tokko_horizontal_check_dispatch(uuid,uuid,uuid,uuid[])') IS NULL
       OR to_regclass('app_private.bulk_deliveries') IS NOT NULL
    THEN RAISE EXCEPTION 'Review bulk delivery prerequisites'; END IF;
END $$;

-- The recipient digest includes the Page. The message digest includes the
-- recipient. Neither contains raw text, PSIDs or customer profile fields.
CREATE TABLE app_private.bulk_deliveries (
    receipt bytea PRIMARY KEY,
    attempt uuid NOT NULL,
    campaign_id uuid NOT NULL,
    recipient bytea NOT NULL,
    message bytea UNIQUE,
    finalized_at timestamptz,
    UNIQUE(campaign_id,recipient)
);
CREATE INDEX bulk_finalized ON app_private.bulk_deliveries(finalized_at) WHERE finalized_at IS NOT NULL;
REVOKE ALL ON app_private.bulk_deliveries FROM PUBLIC,anon,authenticated,service_role;

-- The existing ledger removes a hold inside the receipt transaction, or
-- the token-bound release removes it for a provably unsent contact. Rollback
-- of either operation rolls back the corresponding guard change too.
CREATE FUNCTION app_private.settle_bulk_delivery() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
    IF EXISTS(SELECT FROM horizontal.accounted_receipts WHERE receipt=OLD.receipt) THEN
        UPDATE app_private.bulk_deliveries SET finalized_at=clock_timestamp() WHERE receipt=OLD.receipt;
    ELSE
        DELETE FROM app_private.bulk_deliveries WHERE receipt=OLD.receipt AND finalized_at IS NULL;
    END IF;
    RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION app_private.settle_bulk_delivery() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER settle_bulk_delivery AFTER DELETE ON horizontal.dispatch_holds
    FOR EACH ROW EXECUTE FUNCTION app_private.settle_bulk_delivery();

CREATE FUNCTION public.tokko_horizontal_check_dispatch_once(
    p_campaign_id uuid,p_page_owner uuid,p_claim_token uuid,p_contacts uuid[],p_keys jsonb,p_attempt uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE cutoff timestamptz := statement_timestamp()-interval '10 minutes';
BEGIN
    IF p_attempt IS NULL OR p_contacts IS NULL OR cardinality(p_contacts) NOT BETWEEN 1 AND 100
        OR jsonb_typeof(p_keys) IS DISTINCT FROM 'array'
        OR jsonb_array_length(p_keys)<>cardinality(p_contacts)
        OR EXISTS(SELECT FROM jsonb_array_elements(p_keys) k
            WHERE coalesce(k->>'recipient','') !~ '^[0-9a-f]{64}$'
               OR coalesce(k->>'message','') !~ '^[0-9a-f]{64}$')
    THEN RETURN false; END IF;

    -- A hold made by a previous build also excludes a new first send.
    IF EXISTS(SELECT FROM unnest(p_contacts) id JOIN horizontal.dispatch_holds h
        ON h.member_key=sha256(uuid_send(p_campaign_id)||uuid_send(id)))
    THEN RAISE EXCEPTION 'Existing dispatch hold' USING ERRCODE='TKDUP'; END IF;
    IF public.tokko_horizontal_check_dispatch(p_campaign_id,p_page_owner,p_claim_token,p_contacts)
        IS NOT TRUE THEN RETURN false; END IF;

    -- Keep same-campaign protection across Stops and restarts. Only settled
    -- sends can age out of the separate cross-campaign submission window.
    UPDATE app_private.bulk_deliveries SET message=NULL WHERE finalized_at<cutoff
        AND message IN (SELECT decode(k->>'message','hex') FROM jsonb_array_elements(p_keys) k);
    DELETE FROM app_private.bulk_deliveries WHERE receipt IN (
        SELECT d.receipt FROM app_private.bulk_deliveries d LEFT JOIN public.campaigns c ON c.id=d.campaign_id
        WHERE d.finalized_at<cutoff AND (c.id IS NULL OR c.status IN ('completed','cancelled'))
        ORDER BY d.finalized_at LIMIT 200 FOR UPDATE OF d SKIP LOCKED
    );
    -- A uniqueness conflict rolls back every new hold in this group. Never
    -- tell a competing worker that it may dispatch on an existing receipt.
    INSERT INTO app_private.bulk_deliveries(receipt,attempt,campaign_id,recipient,message)
    SELECT sha256(uuid_send(p_campaign_id)||uuid_send(p_claim_token)||uuid_send(id)),
           p_attempt,p_campaign_id,decode(k->>'recipient','hex'),decode(k->>'message','hex')
    FROM unnest(p_contacts) WITH ORDINALITY AS r(id,i)
    JOIN jsonb_array_elements(p_keys) WITH ORDINALITY AS keys(k,i) USING(i)
    ORDER BY id;
    IF horizontal.delivery_state(p_campaign_id,p_page_owner)<>'sending'
    THEN RAISE EXCEPTION 'Page lease changed' USING ERRCODE='40001'; END IF;
    RETURN true;
EXCEPTION WHEN unique_violation THEN
    -- Concurrent calls may collide first on dispatch_holds.receipt, before
    -- they reach the per-recipient or message uniqueness checks above.
    RAISE EXCEPTION 'Duplicate bulk delivery' USING ERRCODE='TKDUP';
END $$;
-- A lost RPC response cannot tell us whether another invocation is already
-- sending under this claim. Release only unheld contacts or our own unsent
-- reservations. The campaign lock serializes this check with new dispatches.
CREATE FUNCTION public.tokko_horizontal_release_unsent(
    p_campaign_id uuid,p_claim_token uuid,p_contacts uuid[],p_attempt uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE unsent uuid[];
BEGIN
    IF p_attempt IS NULL OR p_claim_token IS NULL OR p_contacts IS NULL
        OR cardinality(p_contacts) NOT BETWEEN 1 AND 100
        OR (SELECT count(DISTINCT id) FROM unnest(p_contacts) id)<>cardinality(p_contacts)
    THEN RAISE EXCEPTION 'Invalid release'; END IF;
    PERFORM 1 FROM public.campaigns WHERE id=p_campaign_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Unknown campaign'; END IF;
    SELECT array_agg(id) INTO unsent FROM unnest(p_contacts) id
    LEFT JOIN horizontal.dispatch_holds h ON h.member_key=sha256(uuid_send(p_campaign_id)||uuid_send(id))
    LEFT JOIN app_private.bulk_deliveries d ON d.receipt=h.receipt
    WHERE h.receipt IS NULL OR (d.attempt=p_attempt AND d.finalized_at IS NULL
        AND h.receipt=sha256(uuid_send(p_campaign_id)||uuid_send(p_claim_token)||uuid_send(id)));
    IF unsent IS NULL THEN RETURN 0; END IF;
    RETURN public.tokko_horizontal_release_campaign_claims(p_campaign_id,p_claim_token,unsent);
END $$;
REVOKE ALL ON FUNCTION public.tokko_horizontal_check_dispatch_once(uuid,uuid,uuid,uuid[],jsonb,uuid),
    public.tokko_horizontal_release_unsent(uuid,uuid,uuid[],uuid)
    FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_horizontal_check_dispatch_once(uuid,uuid,uuid,uuid[],jsonb,uuid),
    public.tokko_horizontal_release_unsent(uuid,uuid,uuid[],uuid) TO service_role;
INSERT INTO app_private.schema_migrations(version,description)
VALUES ('20261230_005','Reserve individual immediate bulk deliveries across campaigns and worker restarts');
NOTIFY pgrst,'reload schema';
