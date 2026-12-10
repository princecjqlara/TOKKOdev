-- Keep orphan Messenger echoes from growing tokko_inquiry_events again.
--
-- The Insights report only reads events inside an inquiry episode, and an
-- episode starts at an inbound message. A Page-sent Messenger echo for a
-- contact that has never messaged the Page (campaign audiences, bulk sends,
-- untracked conversations) therefore sits outside every episode forever.
-- A one-off deletion emptied that backlog on 2026-12-10; this cleanup keeps
-- the backlog empty.
--
-- The 7-day grace window mirrors the resumable history scan: Graph pages
-- arrive newest first, so an older inbound discovered on a later page can
-- still qualify a newer echo. Only echoes older than the window that still
-- have no preceding inbound are removed.

CREATE OR REPLACE FUNCTION public.cleanup_orphan_tokko_inquiry_events(
    retention INTERVAL DEFAULT INTERVAL '7 days',
    batch_size INTEGER DEFAULT 20000
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    deleted_count INTEGER;
BEGIN
    IF retention < INTERVAL '1 day' THEN
        RAISE EXCEPTION 'retention must be at least 1 day';
    END IF;
    IF batch_size < 1000 OR batch_size > 100000 THEN
        RAISE EXCEPTION 'batch_size must be between 1000 and 100000';
    END IF;

    WITH doomed AS (
        SELECT echo.id
        FROM public.tokko_inquiry_events AS echo
        WHERE echo.kind = 'outbound'
          AND echo.source = 'messenger'
          AND echo.occurred_at < NOW() - retention
          AND NOT EXISTS (
              SELECT 1
              FROM public.tokko_inquiry_events AS inbound
              WHERE inbound.page_id = echo.page_id
                AND inbound.contact_id = echo.contact_id
                AND inbound.kind = 'inbound'
                AND inbound.occurred_at <= echo.occurred_at
          )
        LIMIT batch_size
    )
    DELETE FROM public.tokko_inquiry_events AS echo
    USING doomed
    WHERE echo.id = doomed.id;

    GET DIAGNOSTICS deleted_count = ROW_COUNT;
    RETURN deleted_count;
END;
$$;

-- Bounded maintenance helpers stay owner/service-role only so the account
-- readiness gate keeps passing (see migration_revoke_public_cleanup_exec.sql).
REVOKE ALL ON FUNCTION public.cleanup_orphan_tokko_inquiry_events(INTERVAL, INTEGER)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_orphan_tokko_inquiry_events(INTERVAL, INTEGER)
    TO postgres, service_role;

-- Run the orphan sweep every maintenance hour after the age-based cleanups.
CREATE OR REPLACE FUNCTION app_private.run_database_maintenance()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app_private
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

    event_deleted := public.cleanup_orphan_tokko_inquiry_events(
        INTERVAL '7 days',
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

REVOKE ALL ON FUNCTION app_private.run_database_maintenance() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app_private.run_database_maintenance() TO postgres;

INSERT INTO app_private.schema_migrations (version, description)
VALUES ('20261210_002', 'Sweep orphaned Messenger inquiry echoes after a 7-day grace window')
ON CONFLICT (version) DO NOTHING;

DO $$
BEGIN
    IF NOT public.tokko_accounts_ready() THEN
        RAISE EXCEPTION 'Account readiness checks fail after the orphan echo cleanup migration';
    END IF;
END;
$$;

NOTIFY pgrst, 'reload schema';
