-- Only the immediate background sender opts in. Keep the ordinary claim RPC
-- intact for existing workers, scheduled sends, AI and fast Pages.
BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='5s';
DO $guard$
BEGIN
    IF (SELECT max(version) FROM app_private.schema_migrations) IS DISTINCT FROM '20261216_002'
       OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid=
          'public.tokko_claim_campaign_slice(uuid,integer,timestamptz,boolean)'::regprocedure)
          IS DISTINCT FROM 'd3a60af9ac002a02e60a67d35ec1d7af'
       OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid=
          'public.claim_campaign_recipients(uuid,integer,timestamptz,boolean,interval)'::regprocedure)
          IS DISTINCT FROM '0b7112c15f8fd31157036d5ba4a96801'
    THEN RAISE EXCEPTION 'Unexpected recovery queue baseline'; END IF;
END;
$guard$;

CREATE FUNCTION public.tokko_claim_recovery_slice(p_campaign_id uuid, p_batch_size integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $body$
DECLARE
    target record;
    token uuid := gen_random_uuid();
    batch jsonb := '[]'::jsonb;
BEGIN
    IF p_batch_size IS NULL OR p_batch_size NOT BETWEEN 1 AND 20 THEN
        RAISE EXCEPTION 'Expected 1 to 20 recipients';
    END IF;
    SELECT status,page_id,scheduled_at,is_loop,use_best_time,background_delivery_enabled
    INTO STRICT target FROM public.campaigns WHERE id=p_campaign_id FOR SHARE;
    IF target.status <> 'sending' THEN
        RETURN jsonb_build_object('status',target.status,'batch',batch);
    END IF;
    IF target.scheduled_at IS NOT NULL OR target.is_loop OR target.use_best_time
       OR target.background_delivery_enabled IS NOT TRUE THEN
        RAISE EXCEPTION 'Expected an immediate background campaign';
    END IF;

    -- Limit the lookahead even on very large Pages. Only lock the selected
    -- rows, and recheck eligibility on the locking read. Always include the
    -- oldest key so an unavailable contact also makes progress.
    WITH candidates AS MATERIALIZED (
        SELECT r.contact_id
        FROM public.campaign_recipients r
        WHERE r.campaign_id=p_campaign_id AND (r.status='pending'
            OR (r.status='processing' AND r.claimed_at<now()-interval '10 minutes'))
        ORDER BY r.contact_id LIMIT 128
    ), recent AS MATERIALIZED (
        SELECT f.contact_id, max(f.failed_at) AS failed_at
        FROM public.campaigns c JOIN public.campaign_delivery_failures f ON f.campaign_id=c.id
        WHERE c.page_id=target.page_id AND f.failed_at BETWEEN now()-interval '24 hours' AND now()
          AND f.diagnostic->>'kind'='recipient_unavailable'
          AND f.contact_id BETWEEN (SELECT contact_id FROM candidates ORDER BY contact_id LIMIT 1)
                               AND (SELECT contact_id FROM candidates ORDER BY contact_id DESC LIMIT 1)
        GROUP BY f.contact_id
    ), ranked AS MATERIALIZED (
        -- One FIFO slot, then contacts with recent replies. Sending a message
        -- can itself update last_interaction_at, so rank only by inbound time.
        SELECT k.contact_id, ct.last_inbound_at,
            (k.contact_id = (SELECT contact_id FROM candidates ORDER BY contact_id LIMIT 1)) AS fifo,
            (f.failed_at IS NOT NULL
             AND (ct.last_inbound_at IS NULL OR ct.last_inbound_at<f.failed_at)
             AND (ct.last_interaction_at IS NULL OR ct.last_interaction_at<f.failed_at)) AS deferred
        FROM candidates k JOIN public.contacts ct ON ct.id=k.contact_id AND ct.page_id=target.page_id
        LEFT JOIN recent f ON f.contact_id=k.contact_id
        ORDER BY fifo DESC,deferred,ct.last_inbound_at DESC NULLS LAST,k.contact_id LIMIT p_batch_size
    ), chosen AS (
        SELECT r.ctid,k.deferred,k.last_inbound_at
        FROM ranked k JOIN public.campaign_recipients r
          ON r.campaign_id=p_campaign_id AND r.contact_id=k.contact_id
        WHERE r.status='pending' OR (r.status='processing' AND r.claimed_at<now()-interval '10 minutes')
        ORDER BY r.contact_id FOR UPDATE OF r SKIP LOCKED
    ), claimed AS (
        UPDATE public.campaign_recipients r
        SET status='processing', claim_token=token, claimed_at=now()
        FROM chosen k WHERE r.ctid=k.ctid
        RETURNING r.contact_id, k.deferred, k.last_inbound_at
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object(
        'contact_id',ct.id,'contact_psid',ct.psid,'contact_name',ct.name,
        'contact_best_hour',ct.best_contact_hour,'claim_token',token
    ) ORDER BY c.deferred,c.last_inbound_at DESC NULLS LAST,c.contact_id),'[]'::jsonb) INTO batch
    FROM claimed c JOIN public.contacts ct ON ct.id=c.contact_id;

    RETURN jsonb_build_object('status',target.status,'batch',batch);
END;
$body$;
REVOKE ALL ON FUNCTION public.tokko_claim_recovery_slice(uuid,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_claim_recovery_slice(uuid,integer) TO service_role;
INSERT INTO app_private.schema_migrations(version,description)
VALUES ('20261216_003','Prioritize immediate recovery claims while preserving recently unavailable recipients');
COMMIT;
