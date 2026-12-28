-- Coordinator only, after the public views and their optimistic DELETE
-- triggers. Retention keys include Page or campaign scope. Physical row
-- locks belong on campaigns and packed blocks, never on UNION views.
CREATE OR REPLACE FUNCTION public.cleanup_terminal_campaign_recipients(
    retention interval DEFAULT interval '1 day', batch_size integer DEFAULT 50000)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE removed int; failures int:=0;
BEGIN
    IF retention IS NULL OR retention<interval '1 day'
        OR batch_size IS NULL OR batch_size NOT BETWEEN 1 AND 100000
    THEN RAISE EXCEPTION 'Invalid recipient retention or cleanup batch size'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended('tokko:retention:recipients',0)) THEN RETURN 0; END IF;
    PERFORM horizontal.assert_layout();

    -- A stale terminal flag must never discard a queued or leased recipient.
    WITH doomed AS (
        SELECT r.campaign_id,r.contact_id
        FROM public.campaign_recipients r JOIN public.campaigns c ON c.id=r.campaign_id
        JOIN public.contacts p ON p.id=r.contact_id AND p.page_id=c.page_id
        WHERE c.status IN ('completed','cancelled','failed')
          AND NOT coalesce(c.is_loop,false)
          AND coalesce(c.completed_at,c.updated_at,c.created_at)<now()-retention
          AND r.status IN ('sent','failed') AND r.claim_token IS NULL AND r.claimed_at IS NULL
        LIMIT batch_size FOR UPDATE OF c SKIP LOCKED
    )
    DELETE FROM public.campaign_recipients r USING doomed d
    WHERE r.campaign_id=d.campaign_id AND r.contact_id=d.contact_id;
    GET DIAGNOSTICS removed=ROW_COUNT;

    IF removed<batch_size THEN
        WITH doomed AS (
            SELECT f.campaign_id,f.contact_id
            FROM public.campaign_delivery_failures f JOIN public.campaigns c ON c.id=f.campaign_id
            JOIN public.contacts p ON p.id=f.contact_id AND p.page_id=c.page_id
            WHERE c.status IN ('completed','cancelled','failed')
              AND NOT coalesce(c.is_loop,false)
              AND coalesce(c.completed_at,c.updated_at,c.created_at)<now()-retention
              AND NOT EXISTS (SELECT FROM public.campaign_recipients r
                  WHERE r.campaign_id=f.campaign_id AND r.contact_id=f.contact_id)
            LIMIT batch_size-removed FOR UPDATE OF c SKIP LOCKED
        )
        DELETE FROM public.campaign_delivery_failures f USING doomed d
        WHERE f.campaign_id=d.campaign_id AND f.contact_id=d.contact_id;
        GET DIAGNOSTICS failures=ROW_COUNT;
    END IF;
    WITH drained AS (
        SELECT c.id FROM public.campaigns c
        WHERE c.status IN ('completed','cancelled','failed') AND NOT coalesce(c.is_loop,false)
          AND c.recipient_history_purged_at IS NULL
          AND coalesce(c.completed_at,c.updated_at,c.created_at)<now()-retention
          AND NOT EXISTS (SELECT FROM public.campaign_recipients r WHERE r.campaign_id=c.id)
          AND NOT EXISTS (SELECT FROM public.campaign_delivery_failures f WHERE f.campaign_id=c.id)
        LIMIT batch_size FOR UPDATE OF c SKIP LOCKED
    )
    UPDATE public.campaigns c SET recipient_history_purged_at=now() FROM drained d WHERE c.id=d.id;
    RETURN removed+failures;
END $$;

-- Archive only rows actually returned by the routed DELETE. Keep the
-- existing paired keys, one-hour groups, sixteen buckets and 40-key cap.
CREATE OR REPLACE FUNCTION app_private.pack_campaign_messages(batch_size integer)
RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE packed int;
BEGIN
    IF batch_size IS NULL OR batch_size NOT BETWEEN 1 AND 100000 THEN RAISE EXCEPTION 'Invalid batch size'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended('tokko:retention:attribution',0)) THEN RETURN 0; END IF;
    PERFORM horizontal.assert_layout();
    WITH candidates AS (
        SELECT page_id,id,message_id FROM public.outbound_message_events
        WHERE source_type='campaign' AND created_at<now()-interval '1 hour'
        ORDER BY created_at,id LIMIT batch_size
    ), moved AS (
        DELETE FROM public.outbound_message_events a USING candidates c
        WHERE a.page_id=c.page_id AND a.id=c.id AND a.message_id=c.message_id AND a.source_type='campaign'
        RETURNING a.page_id,a.source_id,a.source_name,a.actor_user_id,a.actor_name,a.message_kind,
            a.created_at,app_private.message_key(a.message_id) AS k,
            app_private.message_key(a.contact_id::text||':'||a.message_id) AS ck
    ), ranked AS (
        SELECT *,(app_private.message_bucket(k)%16)::smallint AS bucket,
            (row_number() OVER (PARTITION BY page_id,source_id,source_name,actor_user_id,actor_name,message_kind,
                (app_private.message_bucket(k)%16)::smallint,date_trunc('hour',created_at) ORDER BY k)-1)/40 AS part
        FROM moved
    ), blocks AS (
        INSERT INTO app_private.campaign_message_blocks
            (page_id,bucket,source_id,source_name,actor_user_id,actor_name,message_kind,latest_created_at,message_keys,contact_keys)
        SELECT page_id,bucket,source_id,source_name,actor_user_id,actor_name,message_kind,max(created_at),
            array_agg(k ORDER BY k),array_agg(ck ORDER BY k)
        FROM ranked
        GROUP BY page_id,bucket,source_id,source_name,actor_user_id,actor_name,message_kind,date_trunc('hour',created_at),part
        RETURNING cardinality(message_keys) AS n
    ) SELECT coalesce(sum(n),0) INTO packed FROM blocks;
    RETURN packed;
END $$;

CREATE OR REPLACE FUNCTION public.cleanup_outbound_message_events(
    retention interval DEFAULT interval '30 days', batch_size integer DEFAULT 20000)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE expired int; raw_count int;
BEGIN
    IF retention IS NULL OR retention<interval '7 days'
        OR batch_size IS NULL OR batch_size NOT BETWEEN 1000 AND 100000
    THEN RAISE EXCEPTION 'Invalid attribution retention or cleanup batch size'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended('tokko:retention:attribution',0)) THEN RETURN 0; END IF;
    PERFORM horizontal.assert_layout();
    WITH doomed AS (
        SELECT id FROM app_private.campaign_message_blocks
        WHERE latest_created_at<now()-retention ORDER BY latest_created_at LIMIT batch_size
        FOR UPDATE SKIP LOCKED
    ), removed AS (
        DELETE FROM app_private.campaign_message_blocks b USING doomed d WHERE b.id=d.id
        RETURNING cardinality(b.message_keys) AS n
    ) SELECT coalesce(sum(n),0) INTO expired FROM removed;
    WITH doomed AS (
        SELECT page_id,id,message_id FROM public.outbound_message_events
        WHERE created_at<now()-retention LIMIT batch_size
    )
    DELETE FROM public.outbound_message_events a USING doomed d
    WHERE a.page_id=d.page_id AND a.id=d.id AND a.message_id=d.message_id;
    GET DIAGNOSTICS raw_count=ROW_COUNT;
    PERFORM app_private.pack_campaign_messages(batch_size);
    RETURN expired+raw_count;
END $$;

CREATE OR REPLACE FUNCTION public.cleanup_tokko_inquiry_events(
    retention interval DEFAULT interval '90 days', batch_size integer DEFAULT 20000)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE removed int;
BEGIN
    IF retention IS NULL OR retention<interval '14 days'
        OR batch_size IS NULL OR batch_size NOT BETWEEN 1000 AND 100000
    THEN RAISE EXCEPTION 'Invalid inquiry retention or cleanup batch size'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended('tokko:retention:inquiries',0)) THEN RETURN 0; END IF;
    PERFORM horizontal.assert_layout();
    -- Preserve stage events, episode anchors and the corresponding outbound
    -- history, including episodes that straddle the retention boundary.
    WITH anchor_window AS (
        SELECT (SELECT min(started_at) FROM public.tokko_inquiry_episode_facts)
             - make_interval(days => (SELECT max(returning_after_days) FROM public.tokko_insight_settings)) AS floor_at
    ), doomed AS (
        SELECT e.page_id,e.contact_id,e.id FROM public.tokko_inquiry_events e CROSS JOIN anchor_window w
        WHERE e.occurred_at<now()-retention AND e.kind<>'stage'
          AND NOT (e.kind='inbound' AND e.occurred_at>=w.floor_at)
          AND (e.kind<>'outbound' OR NOT EXISTS (
              SELECT FROM public.tokko_inquiry_events a
              WHERE a.page_id=e.page_id AND a.contact_id=e.contact_id
                AND a.kind='inbound' AND a.occurred_at>=w.floor_at))
        LIMIT batch_size
    )
    DELETE FROM public.tokko_inquiry_events e USING doomed d
    WHERE e.page_id=d.page_id AND e.contact_id=d.contact_id AND e.id=d.id;
    GET DIAGNOSTICS removed=ROW_COUNT;
    RETURN removed;
END $$;

REVOKE ALL ON FUNCTION app_private.pack_campaign_messages(integer) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.cleanup_terminal_campaign_recipients(interval,integer),
    public.cleanup_outbound_message_events(interval,integer),public.cleanup_tokko_inquiry_events(interval,integer)
    FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_outbound_message_events(interval,integer),
    public.cleanup_tokko_inquiry_events(interval,integer) TO service_role;
