-- Primary only. Apply inside a transaction after backing up both definitions.
SET LOCAL lock_timeout='1s';
DO $guard$
BEGIN
    IF (SELECT max(version) FROM horizontal.routing_migrations) IS DISTINCT FROM '20261229_008'
        OR NOT horizontal.assert_layout()
        OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc
            WHERE oid='public.cleanup_tokko_inquiry_events(interval,integer)'::regprocedure)
            IS DISTINCT FROM 'ce6633b92582ea05f7aa110227a4667e'
        OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc
            WHERE oid='public.cleanup_orphan_tokko_inquiry_events(interval,integer)'::regprocedure)
            IS DISTINCT FROM '6608a8f3d53ca3313f2517374a5f192f'
    THEN RAISE EXCEPTION 'Unexpected inquiry retention baseline'; END IF;
END $guard$;

-- Each routed delete can require two inter-database round trips. Leave
-- headroom for the other cleanup steps in the 120 second hourly job.
UPDATE app_private.database_maintenance_config SET delete_batch_size=least(delete_batch_size,16) WHERE id=1;

CREATE OR REPLACE FUNCTION public.cleanup_tokko_inquiry_events(
    retention interval DEFAULT interval '90 days', batch_size integer DEFAULT 20000)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $body$
DECLARE removed int; cutoff timestamptz:=now()-retention;
BEGIN
    IF retention IS NULL OR retention<interval '14 days'
        OR batch_size IS NULL OR batch_size NOT BETWEEN 1000 AND 100000
    THEN RAISE EXCEPTION 'Invalid inquiry retention or cleanup batch size'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended('tokko:retention:inquiries',0)) THEN RETURN 0; END IF;
    PERFORM horizontal.assert_layout();
    IF NOT EXISTS(SELECT FROM public.tokko_inquiry_events WHERE occurred_at<cutoff AND kind<>'stage')
    THEN RETURN 0; END IF;

    -- The first episode begins at the earliest inbound event. Avoid
    -- calculating every episode and re-reading DB2 for each outbound row.
    WITH inbound AS MATERIALIZED (
        SELECT page_id,contact_id,min(occurred_at) AS first_at,max(occurred_at) AS last_at
        FROM public.tokko_inquiry_events WHERE kind='inbound' GROUP BY page_id,contact_id
    ), anchor_window AS (
        SELECT min(first_at)-make_interval(days => (SELECT max(returning_after_days)
            FROM public.tokko_insight_settings)) AS floor_at FROM inbound
    ), doomed AS MATERIALIZED (
        SELECT e.page_id,e.contact_id,e.id FROM public.tokko_inquiry_events e
        LEFT JOIN inbound i USING(page_id,contact_id) CROSS JOIN anchor_window w
        WHERE e.occurred_at<cutoff AND e.kind<>'stage'
          AND NOT (e.kind='inbound' AND e.occurred_at>=w.floor_at)
          AND (e.kind<>'outbound' OR (i.last_at>=w.floor_at) IS NOT TRUE)
        LIMIT least(batch_size,128)
    )
    DELETE FROM public.tokko_inquiry_events e USING doomed d
    WHERE EXISTS(SELECT FROM doomed)
        AND (e.page_id,e.contact_id,e.id)=(d.page_id,d.contact_id,d.id);
    GET DIAGNOSTICS removed=ROW_COUNT;
    RETURN removed;
END $body$;

CREATE OR REPLACE FUNCTION public.cleanup_orphan_tokko_inquiry_events(
    retention interval DEFAULT interval '7 days', batch_size integer DEFAULT 20000)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $body$
DECLARE removed int; cutoff timestamptz:=now()-retention;
BEGIN
    IF retention IS NULL OR retention<interval '1 day'
        OR batch_size IS NULL OR batch_size NOT BETWEEN 1000 AND 100000
    THEN RAISE EXCEPTION 'Invalid orphan retention or cleanup batch size'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended('tokko:retention:inquiries',0)) THEN RETURN 0; END IF;
    PERFORM horizontal.assert_layout();
    -- Let DB2 group its rows locally. If neither store has a potential
    -- orphan, the combined view cannot have one. Otherwise check the
    -- authoritative combined view again before deleting any records.
    PERFORM count(*) FROM (
        SELECT page_id,contact_id FROM horizontal_peer.live_tokko_inquiry_events
        GROUP BY page_id,contact_id
        HAVING min(occurred_at) FILTER(WHERE kind='outbound' AND source='messenger')<cutoff
          AND (min(occurred_at) FILTER(WHERE kind='inbound') IS NULL OR
            min(occurred_at) FILTER(WHERE kind='outbound' AND source='messenger')
            <min(occurred_at) FILTER(WHERE kind='inbound'))
    ) peer_candidates HAVING count(*)>0;
    IF NOT FOUND AND NOT EXISTS(
        SELECT FROM horizontal.live_tokko_inquiry_events GROUP BY page_id,contact_id
        HAVING min(occurred_at) FILTER(WHERE kind='outbound' AND source='messenger')<cutoff
          AND (min(occurred_at) FILTER(WHERE kind='inbound') IS NULL OR
            min(occurred_at) FILTER(WHERE kind='outbound' AND source='messenger')
            <min(occurred_at) FILTER(WHERE kind='inbound'))
    ) THEN RETURN 0; END IF;
    WITH inbound AS MATERIALIZED (
        SELECT page_id,contact_id,min(occurred_at) AS first_at
        FROM public.tokko_inquiry_events WHERE kind='inbound' GROUP BY page_id,contact_id
    ), doomed AS MATERIALIZED (
        SELECT e.page_id,e.contact_id,e.id FROM public.tokko_inquiry_events e
        LEFT JOIN inbound i USING(page_id,contact_id)
        WHERE e.kind='outbound' AND e.source='messenger' AND e.occurred_at<cutoff
          AND (i.first_at IS NULL OR i.first_at>e.occurred_at)
        LIMIT least(batch_size,128)
    )
    DELETE FROM public.tokko_inquiry_events e USING doomed d
    WHERE EXISTS(SELECT FROM doomed)
        AND (e.page_id,e.contact_id,e.id)=(d.page_id,d.contact_id,d.id);
    GET DIAGNOSTICS removed=ROW_COUNT;
    RETURN removed;
END $body$;
-- CREATE OR REPLACE preserves the installed owners and ACLs.
INSERT INTO horizontal.routing_migrations(version) VALUES('20261229_009');
