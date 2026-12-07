-- Bounded retention for the two unbounded event stores.
--
-- outbound_message_events grew to 463 MB in five weeks and had no pruning at
-- all: rows are only re-read to attribute recent conversation exports, so 30
-- days of attribution history is ample.
--
-- tokko_inquiry_events backs the insights reports. Episodes are built from
-- inbound events and correlate outbound/stage events inside each episode, and
-- a returning episode only opens after 30 quiet days, so 90 days keeps every
-- currently-open episode fully computable.
--
-- Both deletes run in bounded batches from the hourly maintenance job, which
-- already snapshots size and records each run. The config columns keep the
-- existing CHECK-compatible defaults and can be tuned without a redeploy.

BEGIN;
ALTER TABLE app_private.database_maintenance_config
 ADD COLUMN IF NOT EXISTS outbound_event_retention INTERVAL NOT NULL DEFAULT INTERVAL '30 days'
     CHECK (outbound_event_retention >= INTERVAL '7 days'),
 ADD COLUMN IF NOT EXISTS inquiry_event_retention INTERVAL NOT NULL DEFAULT INTERVAL '90 days'
     CHECK (inquiry_event_retention >= INTERVAL '14 days'),
 ADD COLUMN IF NOT EXISTS event_delete_batch_size INTEGER NOT NULL DEFAULT 20000
     CHECK (event_delete_batch_size BETWEEN 1000 AND 100000);

-- Date-based drains rather than ctid joins: both tables have a usable
-- timestamp index, and the delete reuses the existing index ordering.
CREATE OR REPLACE FUNCTION public.cleanup_outbound_message_events(
    retention INTERVAL DEFAULT INTERVAL '30 days',
    batch_size INTEGER DEFAULT 20000
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    deleted_count INTEGER;
BEGIN
    IF retention < INTERVAL '7 days' THEN
        RAISE EXCEPTION 'retention must be at least 7 days';
    END IF;
    IF batch_size < 1000 OR batch_size > 100000 THEN
        RAISE EXCEPTION 'batch_size must be between 1000 and 100000';
    END IF;

    WITH doomed AS (
        SELECT id FROM public.outbound_message_events
        WHERE created_at < NOW() - retention
        LIMIT batch_size
    )
    DELETE FROM public.outbound_message_events
    WHERE id IN (SELECT id FROM doomed);

    GET DIAGNOSTICS deleted_count = ROW_COUNT;
    RETURN deleted_count;
END;
$$;

CREATE OR REPLACE FUNCTION public.cleanup_tokko_inquiry_events(
    retention INTERVAL DEFAULT INTERVAL '90 days',
    batch_size INTEGER DEFAULT 20000
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    deleted_count INTEGER;
BEGIN
    IF retention < INTERVAL '14 days' THEN
        RAISE EXCEPTION 'retention must be at least 14 days';
    END IF;
    IF batch_size < 1000 OR batch_size > 100000 THEN
        RAISE EXCEPTION 'batch_size must be between 1000 and 100000';
    END IF;

    -- Keep any event that still anchors an open insight episode: an episode
    -- only resumes after returning_after_days of quiet, and pruning strictly
    -- by age would split an episode that started inside the window but
    -- straddles it. Deleting an episode's oldest inbound event would change
    -- its computed start, so the floor is the newest episode start that the
    -- reports can still reach, minus the longest configured returning gap.
    WITH anchor_window AS (
        SELECT (SELECT max(returning_after_days) FROM public.tokko_insight_settings) AS returning_after_days,
               (SELECT min(started_at) FROM public.tokko_inquiry_episode_facts) AS oldest_episode_start
    ), doomed AS (
        SELECT e.id
        FROM public.tokko_inquiry_events e, anchor_window w
        WHERE e.occurred_at < NOW() - retention
          AND e.kind <> 'stage'
          AND NOT (e.kind = 'inbound'
                   AND e.occurred_at >= w.oldest_episode_start - make_interval(days => w.returning_after_days))
          AND (e.kind <> 'outbound'
               OR NOT EXISTS (
                   SELECT 1 FROM public.tokko_inquiry_events anchor
                   WHERE anchor.page_id = e.page_id
                     AND anchor.contact_id = e.contact_id
                     AND anchor.kind = 'inbound'
                     AND anchor.occurred_at >= w.oldest_episode_start - make_interval(days => w.returning_after_days)))
        LIMIT batch_size
    )
    DELETE FROM public.tokko_inquiry_events
    WHERE id IN (SELECT id FROM doomed);

    GET DIAGNOSTICS deleted_count = ROW_COUNT;
    RETURN deleted_count;
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_outbound_message_events(INTERVAL, INTEGER),
    public.cleanup_tokko_inquiry_events(INTERVAL, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cleanup_outbound_message_events(INTERVAL, INTEGER),
    public.cleanup_tokko_inquiry_events(INTERVAL, INTEGER) TO postgres;

-- Fold both drains into the existing hourly maintenance run so its snapshot
-- and run history cover them, instead of adding another cron entry.
CREATE OR REPLACE FUNCTION app_private.run_database_maintenance()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'app_private'
AS $$
DECLARE
    config app_private.database_maintenance_config%ROWTYPE;
    run_started_at TIMESTAMPTZ := clock_timestamp();
    bytes_before BIGINT;
    bytes_after BIGINT;
    deleted_count INTEGER := 0;
    event_deleted INTEGER := 0;
    snapshot_id BIGINT;
    failure_message TEXT;
BEGIN
    SELECT * INTO STRICT config
    FROM app_private.database_maintenance_config
    WHERE id = 1;

    SELECT pg_database_size(current_database()) INTO bytes_before;

    deleted_count := public.cleanup_terminal_campaign_recipients(
        config.terminal_recipient_retention,
        config.delete_batch_size
    );

    event_deleted := public.cleanup_outbound_message_events(
        config.outbound_event_retention,
        config.event_delete_batch_size
    );
    deleted_count := deleted_count + event_deleted;

    event_deleted := public.cleanup_tokko_inquiry_events(
        config.inquiry_event_retention,
        config.event_delete_batch_size
    );
    deleted_count := deleted_count + event_deleted;

    DELETE FROM app_private.database_health_snapshots
    WHERE captured_at < NOW() - config.snapshot_retention;

    DELETE FROM app_private.database_maintenance_runs
    WHERE started_at < NOW() - config.run_retention;

    DELETE FROM cron.job_run_details
    WHERE end_time IS NOT NULL
      AND end_time < NOW() - config.cron_log_retention;

    snapshot_id := app_private.capture_database_health();
    SELECT pg_database_size(current_database()) INTO bytes_after;

    INSERT INTO app_private.database_maintenance_runs (
        started_at,
        status,
        rows_deleted,
        database_bytes_before,
        database_bytes_after
    ) VALUES (
        run_started_at,
        'success',
        deleted_count,
        bytes_before,
        bytes_after
    );

    RETURN JSONB_BUILD_OBJECT(
        'status', 'success',
        'rows_deleted', deleted_count,
        'database_bytes', bytes_after,
        'snapshot_id', snapshot_id
    );
EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS failure_message = MESSAGE_TEXT;

    INSERT INTO app_private.database_maintenance_runs (
        started_at,
        status,
        rows_deleted,
        database_bytes_before,
        database_bytes_after,
        error_message
    ) VALUES (
        run_started_at,
        'failed',
        deleted_count,
        bytes_before,
        pg_database_size(current_database()),
        failure_message
    );

    RETURN JSONB_BUILD_OBJECT('status', 'failed', 'error', failure_message);
END;
$$;

-- Churn concentrates in the newest partitions of these tables; frequent
-- vacuums keep the freed pages in the free space map for reuse.
ALTER TABLE outbound_message_events SET (
    autovacuum_vacuum_scale_factor = 0.01,
    autovacuum_vacuum_threshold = 2000,
    autovacuum_analyze_scale_factor = 0.005
);

INSERT INTO app_private.schema_migrations(version,description)
VALUES('20261208_002','Bound outbound attribution and inquiry event retention in hourly maintenance')
ON CONFLICT(version) DO NOTHING;
NOTIFY pgrst,'reload schema';
COMMIT;
