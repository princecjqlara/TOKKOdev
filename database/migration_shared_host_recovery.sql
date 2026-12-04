-- 20261204_006. Coordinate only failures Vercel identifies as deployment-wide.
BEGIN;
CREATE TABLE app_private.tokko_host_recovery (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    retry_at timestamptz,
    delay_minutes integer NOT NULL DEFAULT 5,
    probe_id bigint,
    probe_deadline timestamptz,
    recovered_at timestamptz NOT NULL DEFAULT '-infinity'
);
INSERT INTO app_private.tokko_host_recovery DEFAULT VALUES;
REVOKE ALL ON app_private.tokko_host_recovery FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION app_private.tokko_host_due() RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
    SELECT retry_at IS NULL OR retry_at <= statement_timestamp()
    FROM app_private.tokko_host_recovery WHERE singleton
$$;

CREATE FUNCTION app_private.dispatch_tokko_worker_if_available(url text, timeout_milliseconds integer DEFAULT 30000)
RETURNS SETOF bigint LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
    host app_private.tokko_host_recovery;
    failure_at timestamptz;
    probe record;
    dispatched bigint;
    previous_request bigint;
BEGIN
    SELECT * INTO STRICT host FROM app_private.tokko_host_recovery WHERE singleton;
    IF host.retry_at IS NULL THEN
        -- Let the endpoint consume its response once on the healthy path.
        -- Only a newly consumed 402 warrants a second look at its headers.
        SELECT s.last_request_id INTO previous_request
        FROM app_private.worker_dispatch_state s
        WHERE s.url = $1 AND s.last_requested_at > host.recovered_at;
        RETURN QUERY SELECT * FROM app_private.dispatch_tokko_worker($1, $2);
        IF FOUND OR previous_request IS NULL THEN RETURN; END IF;
        IF NOT EXISTS (SELECT 1 FROM app_private.worker_dispatch_state s
            WHERE s.url = $1 AND s.last_request_id IS NULL AND s.last_status = 402) THEN RETURN; END IF;
        SELECT r.created INTO failure_at
        FROM net._http_response r WHERE r.id = previous_request
          AND r.status_code = 402 AND upper(r.headers->>'x-vercel-error') = 'DEPLOYMENT_DISABLED';
        IF failure_at IS NULL THEN RETURN; END IF;
    ELSIF host.retry_at > clock_timestamp() THEN
        RETURN;
    END IF;

    -- Independent cron transactions contend for this row only during recovery.
    SELECT * INTO STRICT host FROM app_private.tokko_host_recovery WHERE singleton FOR UPDATE;
    IF host.retry_at IS NULL THEN
        IF failure_at > host.recovered_at THEN
            UPDATE app_private.tokko_host_recovery
            SET retry_at = failure_at + interval '5 minutes' WHERE singleton;
            RETURN;
        END IF;
        IF failure_at IS NULL THEN
            RETURN QUERY SELECT * FROM app_private.dispatch_tokko_worker($1, $2);
        END IF;
        RETURN;
    END IF;
    IF host.retry_at > clock_timestamp() THEN RETURN; END IF;

    IF host.probe_id IS NOT NULL THEN
        SELECT r.status_code, r.headers, r.created INTO probe
        FROM net._http_response r WHERE r.id = host.probe_id;
        IF NOT FOUND AND clock_timestamp() < host.probe_deadline THEN RETURN; END IF;
        IF probe.status_code = 402 AND upper(probe.headers->>'x-vercel-error') = 'DEPLOYMENT_DISABLED' THEN
            UPDATE app_private.tokko_host_recovery
            SET delay_minutes = least(15, host.delay_minutes * 2),
                retry_at = probe.created + make_interval(mins => least(15, host.delay_minutes * 2)),
                probe_id = NULL, probe_deadline = NULL WHERE singleton;
            RETURN;
        END IF;
        -- A route-specific failure or missing response falls back to the
        -- original endpoint recovery rules. Old responses cannot reopen it.
        UPDATE app_private.tokko_host_recovery
        SET retry_at = NULL, probe_id = NULL, probe_deadline = NULL,
            delay_minutes = 5, recovered_at = clock_timestamp() WHERE singleton;
        RETURN QUERY SELECT * FROM app_private.dispatch_tokko_worker($1, $2);
        RETURN;
    END IF;

    -- Use the next eligible real job as the shared probe. If its own
    -- cooldown suppresses it, another due worker may take the slot.
    SELECT id INTO dispatched FROM app_private.dispatch_tokko_worker($1, $2) id;
    IF dispatched IS NOT NULL THEN
        UPDATE app_private.tokko_host_recovery SET probe_id = dispatched,
            probe_deadline = clock_timestamp() + make_interval(secs => $2 / 1000 + 30) WHERE singleton;
        RETURN NEXT dispatched;
    END IF;
END;
$$;
REVOKE ALL ON FUNCTION app_private.tokko_host_due(),
    app_private.dispatch_tokko_worker_if_available(text,integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app_private.tokko_host_due(),
    app_private.dispatch_tokko_worker_if_available(text,integer) TO postgres;

DO $$
DECLARE
    job record;
    updated text;
    changed integer := 0;
BEGIN
    FOR job IN SELECT jobid, jobname, command FROM cron.job
        WHERE jobname IN ('tokko-campaign-delivery','tokko-messaging-auto-tag','tokko-saved-data-workers')
    LOOP
        IF job.command NOT LIKE '%app_private.dispatch_tokko_worker(%' THEN
            RAISE EXCEPTION 'Unsupported worker dispatch command for %', job.jobname;
        END IF;
        updated := replace(job.command, 'app_private.dispatch_tokko_worker(', 'app_private.dispatch_tokko_worker_if_available(');
        IF job.jobname = 'tokko-saved-data-workers' THEN
            -- Keep the end of the export eligibility branch available for the
            -- independent retention migration, in either installation order.
            IF updated !~* 'FROM\s+\(\s*SELECT ''https://tokkosystem.vercel.app/api/cron/sync'''
                OR updated !~* '\) worker;\s*$' THEN RAISE EXCEPTION 'Unknown saved-data scheduler'; END IF;
            updated := regexp_replace(updated, 'FROM\s+\(\s*SELECT ''https://',
                'FROM (SELECT 1 AS ready WHERE (SELECT app_private.tokko_host_due()) OFFSET 0) gate CROSS JOIN LATERAL (SELECT ''https://', 'i');
            updated := replace(updated, 'WHERE EXISTS (', 'WHERE gate.ready = 1 AND EXISTS (');
            IF position('WHERE gate.ready = 1' IN updated) = 0 THEN RAISE EXCEPTION 'Unknown saved-data predicate'; END IF;
        ELSE
            -- A zero outer LIMIT prevents execution of the eligibility plan.
            updated := regexp_replace(updated, ';\s*$', '') ||
                ' LIMIT (SELECT CASE WHEN app_private.tokko_host_due() THEN NULL::bigint ELSE 0 END);';
        END IF;
        PERFORM cron.alter_job(job.jobid, command := updated);
        changed := changed + 1;
    END LOOP;
    IF changed <> 3 THEN RAISE EXCEPTION 'Expected three worker schedules'; END IF;
END;
$$;
INSERT INTO app_private.schema_migrations(version,description) VALUES
('20261204_006','Coordinate Vercel deployment recovery across database workers');
COMMIT;
