-- Protect active work. Only the automatic dispatch of repeat history slices
-- and the idle fallback for completed tag scans change.
BEGIN;
SET LOCAL lock_timeout = '500ms';
SET LOCAL statement_timeout = '4s';
DO $upgrade$
DECLARE
    scheduler regprocedure := 'app_private.tokko_saved_data_workers()'::regprocedure;
    scan regprocedure := 'app_private.tag_scan_due(public.pages)'::regprocedure;
    prior text;
    match_import text := 'AND (j.attempted_at IS NULL OR j.attempted_at<=NOW()-INTERVAL ''5 minutes'')';
    match_tag text := 'OR p.messaging_auto_tag_checked_at <= now()-interval ''30 minutes''';
BEGIN
    IF (SELECT max(version) FROM app_private.schema_migrations) IS DISTINCT FROM '20261214_010'
       OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid=scheduler)
           IS DISTINCT FROM '05705aa98b81d082b8d6bfc4156c406f'
       OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid=scan)
           IS DISTINCT FROM 'cdf76fe2913bb51df5da23970021bd62'
    THEN RAISE EXCEPTION 'Unexpected background worker baseline'; END IF;

    -- A healthy continuous backlog can run at most once per two minute ticks.
    -- Preserve the original due test and all recovery, ownership and quota gates.
    prior := pg_get_functiondef(scheduler);
    IF cardinality(string_to_array(prior,match_import)) <> 2 THEN
        RAISE EXCEPTION 'Unexpected import gate';
    END IF;
    EXECUTE replace(prior,match_import,match_import || $gate$
              AND (j.attempted_at IS NULL OR j.processed_count=0 OR j.status='running'
                   OR j.last_error IS NOT NULL OR j.retry_after IS NOT NULL
                   OR NOT EXISTS (
                       SELECT FROM app_private.worker_dispatch_state d
                       WHERE d.url='https://tokkomessenger.vercel.app/api/cron/sync'
                         AND d.healthy AND d.last_requested_at > now()-interval '90 seconds'
                   ))$gate$);

    -- Only completed, quiet Pages get a longer fallback. The other OR terms
    -- still admit fresh activity, errors, cursors and unfinished checkpoints.
    prior := pg_get_functiondef(scan);
    IF cardinality(string_to_array(prior,match_tag)) <> 2 THEN
        RAISE EXCEPTION 'Unexpected scan gate';
    END IF;
    EXECUTE replace(prior,match_tag,$gate$OR p.messaging_auto_tag_checked_at <= now()-interval '60 minutes'
        OR (p.messaging_auto_tag_checked_at <= now()-interval '30 minutes'
            AND EXISTS (SELECT FROM public.contacts recent WHERE recent.page_id=p.id
                AND recent.last_inbound_at >= now()-interval '24 hours' AND recent.last_inbound_at <= now()))$gate$);
END;
$upgrade$;
INSERT INTO app_private.schema_migrations(version,description)
VALUES ('20261215_001','Space ongoing automatic history imports and completed idle tag scans');
COMMIT;
