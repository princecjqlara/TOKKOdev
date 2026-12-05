-- pg_cron stores its command text in each run record. Keep the reviewed SQL
-- once per worker and retain the same result rows and invoking role.
BEGIN ISOLATION LEVEL REPEATABLE READ;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';
DO $migration$
DECLARE
    worker record;
    job cron.job%ROWTYPE;
    routine text;
    invocation text;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('tokko_compact_worker_commands', 0));
    IF EXISTS (SELECT 1 FROM app_private.schema_migrations WHERE version = '20261205_004') THEN
        RETURN;
    END IF;
    IF (SELECT count(*) FROM app_private.schema_migrations
        WHERE version IN ('20261204_005','20261204_008')) <> 2 THEN
        RAISE EXCEPTION 'Expected worker origin and export retention migrations';
    END IF;

    FOR worker IN SELECT * FROM (VALUES
        ('tokko-campaign-delivery', '184230cfcc1e0660460d6a5a6b7bb4b8'),
        ('tokko-messaging-auto-tag', '693952f31c943907434ed1b90e84ad49'),
        ('tokko-saved-data-workers', '5d3aec9968b3de8e538bc1cc4ab47575')
    ) AS workers(name, reviewed_command_md5)
    LOOP
        SELECT * INTO STRICT job FROM cron.job WHERE jobname = worker.name;
        IF job.username <> 'postgres' OR md5(job.command) <> worker.reviewed_command_md5 THEN
            RAISE EXCEPTION 'Unexpected command or role for %', worker.name;
        END IF;
        routine := format('app_private.%I', replace(worker.name, '-', '_'));
        EXECUTE format('CREATE FUNCTION %s() RETURNS TABLE(request_id bigint)
            LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS %L',
            routine, job.command);
        EXECUTE format('REVOKE ALL ON FUNCTION %s() FROM PUBLIC, anon, authenticated, service_role', routine);
        invocation := format('SELECT * FROM %s();', routine);
        PERFORM cron.alter_job(job.jobid, command := invocation);
    END LOOP;

    INSERT INTO app_private.schema_migrations(version,description)
    VALUES ('20261205_004', 'Store each reviewed worker command once and keep compact pg_cron run history');
END
$migration$;
COMMIT;
